import { getMetadataStorage } from 'class-validator';
import { types } from 'node:util';
import { TraceMethodDetailsUtil } from '@/observability/tracing/trace-method-details.util';
import { ResponseUtil } from '@/common/response/response.util';

const OMITTED = '[OMITTED]';
const TRUNCATED = '[TRUNCATED]';
const REDACTED = '[REDACTED]';
const MAX_DEPTH = 5;
const MAX_FIELDS = 48;
const MAX_ARRAY_ITEMS = 10;
const MAX_STRING_LENGTH = 144;
const MAX_KEY = 64;
const MAX_BYTES = 8 * 1024;
const MAX_PROTECTED_VALUES = 256;
const SENSITIVE =
  /auth|cookie|credential|password|passwd|secret|token|apikey|privatekey|accesskey|session|signature|signingkey|passphrase|pin(?:code)?$|verifycode|verificationcode|connectionstring|databaseurl|redisurl|clientkey|csrf|xsrf|bearer|rawheaders|requestheaders|responseheaders|transaction|queryrunner|datasource|^(?:req|res|request|response|headers|connection|socket|db|trx|tx|pwd|otp|sid|key)$/i;
const SENSITIVE_METHOD =
  /auth|login|logout|credential|cookie|password|passwd|secret|session|token|sign(?:ature|ing)?key|privatekey|apikey|config|transaction|queryrunner|connection|monitorfetch/i;
const SENSITIVE_TEXT =
  /(?:^|[\s?&;,])(?:bearer|basic)\s+|(?:password|passwd|secret|session|cookie|auth|token|key|signature|credential|sid)\s*[:=]|[a-z0-9_-]{28,}|^\s*[[{]|[\r\n]/i;
const RESOURCE_KEYS = [
  'query',
  'connect',
  'release',
  'commit',
  'rollback',
  'pipe',
  'read',
  'write',
  'destroy',
  'subscribe',
  'getConnection',
  'createQueryBuilder',
];
const SAFE_HEADERS = [
  'content-type',
  'content-length',
  'content-encoding',
  'accept',
  'accept-language',
  'cache-control',
];

type Snapshot = string | number | boolean | null | Snapshot[] | { [key: string]: Snapshot };

/** 只读数据属性，避免触发 getter、toJSON 和 Proxy。 */
export function dataField(object: unknown, key: string): unknown {
  if (!object || typeof object !== 'object' || types.isProxy(object)) return;
  return Object.getOwnPropertyDescriptor(object, key)?.value;
}

function isResource(value: object) {
  if (
    Object.hasOwn(value, 'isTransaction') ||
    Object.hasOwn(value, 'isTransactionActive') ||
    Object.hasOwn(value, '_readableState') ||
    Object.hasOwn(value, '_writableState') ||
    Object.hasOwn(value, 'rawHeaders') ||
    Object.hasOwn(value, 'queryRunner') ||
    Object.hasOwn(value, 'connectionParameters')
  )
    return true;
  return RESOURCE_KEYS.some((key) => typeof dataField(value, key) === 'function');
}

/** 这些接口可以计时，正文可能是未标识字段的凭据、配置或其他监听的事件。 */
export function sensitiveRoute(path: string) {
  return /\/(?:control-plane|call-graph|trace-logs?|observability|config(?:s|-files|-versions|-center)?|auth(?:entication)?|login|logout|sign-?in|sign-?out)(?:\/|$)|password|passwd|credential|secret|token|(?:api|access|private|signing)[-_]?key/i.test(
    path,
  );
}

export function sensitiveMethod(name: string) {
  return SENSITIVE_METHOD.test(name);
}

/** SDK 静态日志的字符串策略与实时快照共用；实时监听额外拒绝内嵌凭据和长随机串。 */
function safeText(value: string) {
  if (SENSITIVE_TEXT.test(value)) return REDACTED;
  const section = TraceMethodDetailsUtil.capture(() => value);
  return section.state === 'captured' && typeof section.value === 'string'
    ? section.value
    : TRUNCATED;
}

/** 同一请求里，敏感属性被拆成位置参数后仍应屏蔽。请求结束立即释放字符串。 */
export class SnapshotExclusions {
  readonly objects = new WeakSet<object>();
  readonly values = new Set<string>();
  private readonly wideKeys = new WeakMap<object, readonly string[]>();

  /** 只复用同一请求内宽对象的字段前缀。值和可枚举性每次重新读取，避免沿用修改前的数据。 */
  keys(object: object, schema?: ReadonlySet<string>): Iterable<string> {
    if (schema) return schema;
    const cached = this.wideKeys.get(object);
    if (cached && cached.every((key) => Object.prototype.propertyIsEnumerable.call(object, key)))
      return cached;
    const keys: string[] = [];
    for (const key in object) {
      if (!Object.hasOwn(object, key)) continue;
      keys.push(key);
      if (keys.length > MAX_FIELDS) {
        this.wideKeys.set(object, keys);
        break;
      }
    }
    return keys;
  }

  matches(value: string) {
    // 无调用数限制的长请求也不无限积累比对值。达到上限后统一隐藏字符串。
    return this.values.size >= MAX_PROTECTED_VALUES || this.values.has(value);
  }

  add(value: unknown) {
    if (value && typeof value === 'object') this.objects.add(value);
    if (
      typeof value === 'string' &&
      value.length &&
      value.length <= MAX_STRING_LENGTH &&
      this.values.size < MAX_PROTECTED_VALUES
    )
      this.values.add(value);
  }

  protectHeaders(headers: unknown) {
    this.add(headers);
    const authorization = dataField(headers, 'authorization');
    if (typeof authorization === 'string') {
      this.add(authorization);
      this.add(authorization.slice(authorization.indexOf(' ') + 1));
    }
    for (const name of ['x-api-key', 'x-auth-token', 'x-access-token', 'x-session-id'])
      this.add(dataField(headers, name));
    const cookie = dataField(headers, 'cookie');
    if (typeof cookie === 'string') {
      this.add(cookie);
      for (const entry of cookie.split(';', 64))
        this.add(entry.slice(entry.indexOf('=') + 1).trim());
    }
  }
}

// Nest 的 ValidationPipe 会把普通查询参数转换为 Form 实例。
// 只读取声明过校验规则的自有数据字段，不展开任意类、数据库实体或访问器。
const formFields = new WeakMap<object, ReadonlySet<string>>();
function validatedFields(prototype: object): ReadonlySet<string> | undefined {
  const cached = formFields.get(prototype);
  if (cached) return cached;
  const type = dataField(prototype, 'constructor');
  if (typeof type !== 'function' || types.isProxy(type) || !/(?:Form|Dto|DTO)$/.test(type.name))
    return;
  const metadata = getMetadataStorage().getTargetValidationMetadatas(type, '', false, false);
  if (!metadata.length) return;
  const names = new Set(metadata.map((item) => item.propertyName));
  formFields.set(prototype, names);
  return names;
}

/** 每个方法的入参和结果共用数量预算。配置为 0 时仍保留深度和体积保护。 */
export class RecorderSnapshot {
  private remaining: number;
  private bytes = MAX_BYTES;
  private readonly visiting = new WeakSet<object>();
  constructor(
    limit: number,
    private readonly excluded: SnapshotExclusions,
    private readonly hide = false,
  ) {
    this.remaining = limit > 0 ? limit : Infinity;
  }

  capture(value: unknown): Snapshot | undefined {
    if (this.hide) return OMITTED;
    if (value === undefined) return;
    try {
      return this.copy(value, 0);
    } catch {
      return OMITTED;
    }
  }

  /** 管理端概览只投影有明确含义的计数，不透传实例地址、元数据和配置。 */
  overview(value: unknown): Snapshot {
    try {
      const wrapped = dataField(value, 'data');
      const body = wrapped ?? value;
      const counts: Record<string, number> = {};
      for (const key of ['serviceCount', 'instanceCount', 'groupCount', 'auditCount']) {
        const item = dataField(body, key);
        if (typeof item === 'number' && Number.isSafeInteger(item) && item >= 0) counts[key] = item;
      }
      if (!Object.keys(counts).length) return OMITTED;
      const code = dataField(value, 'code');
      return this.copy(
        wrapped ? { code: typeof code === 'number' ? code : undefined, data: counts } : counts,
        0,
      );
    } catch {
      return OMITTED;
    }
  }

  headers(value: unknown) {
    if (this.hide) return;
    const allowed: Record<string, unknown> = Object.create(null);
    for (const key of SAFE_HEADERS) {
      const field = dataField(value, key);
      if (typeof field === 'string' || typeof field === 'number') allowed[key] = field;
    }
    return this.capture(allowed);
  }

  private copy(value: unknown, depth: number): Snapshot {
    if (this.remaining <= 0 || this.bytes < 32) return TRUNCATED;
    this.remaining--;
    this.bytes -= 24;
    if (depth > MAX_DEPTH) return TRUNCATED;
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : OMITTED;
    if (typeof value === 'string') {
      // Set.has 会先计算字符串哈希。超长值无需为脱敏比对扫描整个字符串。
      if (value.length > MAX_STRING_LENGTH) return TRUNCATED;
      const text = this.excluded.matches(value) ? REDACTED : safeText(value);
      this.bytes -= Buffer.byteLength(JSON.stringify(text));
      return this.bytes < 0 ? TRUNCATED : text;
    }
    if (
      !value ||
      typeof value !== 'object' ||
      types.isProxy(value) ||
      this.excluded.objects.has(value)
    )
      return OMITTED;
    if (this.visiting.has(value)) return TRUNCATED;
    const array = Array.isArray(value);
    const prototype = Object.getPrototypeOf(value);
    let fieldsToShow: ReadonlySet<string> | undefined;
    if (!array) {
      if (isResource(value)) return OMITTED;
      if (
        prototype !== null &&
        prototype !== Object.prototype &&
        prototype !== ResponseUtil.prototype
      ) {
        fieldsToShow = validatedFields(prototype);
        if (!fieldsToShow) return OMITTED;
      }
    }
    this.visiting.add(value);
    try {
      if (array) {
        const result: Snapshot[] = [];
        for (let i = 0; i < value.length; i++) {
          if (i >= MAX_ARRAY_ITEMS || this.remaining <= 0 || this.bytes < 32) {
            result.push(
              i >= MAX_ARRAY_ITEMS ? { truncated: true, total: value.length } : TRUNCATED,
            );
            break;
          }
          result.push(this.copy(dataField(value, String(i)), depth + 1));
        }
        return result;
      }
      const object: Record<string, Snapshot> = Object.create(null);
      let fields = 0;
      for (const key of this.excluded.keys(value, fieldsToShow)) {
        if (fieldsToShow && !Object.prototype.propertyIsEnumerable.call(value, key)) continue;
        if (
          ++fields > MAX_FIELDS ||
          this.remaining <= 0 ||
          this.bytes < 32 ||
          key.length > MAX_KEY
        ) {
          object['…'] = TRUNCATED;
          break;
        }
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        this.bytes -= Buffer.byteLength(JSON.stringify(key)) + 12;
        if (this.bytes < 0 || SENSITIVE_TEXT.test(key)) {
          object['…'] = TRUNCATED;
          break;
        }
        if (SENSITIVE.test(key.replace(/[^a-z0-9]/gi, ''))) {
          this.excluded.add(dataField(value, key));
          object[key] = REDACTED;
          this.remaining--;
          continue;
        }
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (descriptor && 'value' in descriptor)
          object[key] = this.copy(descriptor.value, depth + 1);
      }
      return object;
    } finally {
      this.visiting.delete(value);
    }
  }
}
