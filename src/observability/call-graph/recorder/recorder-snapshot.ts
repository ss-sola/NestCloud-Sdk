import { getMetadataStorage } from 'class-validator';
import { types } from 'node:util';
import { LIVE_CONTEXT_HEADER } from '@/context/outbound-headers';
import { credential, credentialPositions } from '../credentials';
import type { LiveNode } from '../../transport/types';
import { ResponseUtil } from '@/common/response/response.util';

const OMITTED = '[OMITTED]';
const TRUNCATED = '[TRUNCATED]';
const REDACTED = '[REDACTED]';
const MAX_DEPTH = 5;
const MAX_FIELDS = 48;
const MAX_ARRAY_ITEMS = 10;
const MAX_STRING_LENGTH = 144;
const MAX_HEADER_LENGTH = 2048;
const MAX_KEY = 64;
const MAX_BYTES = 8 * 1024;
const MAX_PROTECTED_VALUES = 256;
const SECRET_TEXT =
  /(?:^|[\s?&;,])(?:bearer|basic)\s+\S|\beyJ[\w-]+\.[\w-]+\.[\w-]+|-----BEGIN [A-Z ]*PRIVATE KEY-----|:\/\/[^/@\s]+:[^/@\s]+@/i;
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

/** 同一请求里，敏感属性被拆成位置参数后仍应屏蔽。请求结束立即释放字符串。 */
export class SnapshotExclusions {
  readonly objects = new WeakSet<object>();
  readonly values = new Set<string | number>();
  private readonly wideKeys = new WeakMap<object, readonly string[]>();

  /** 只复用同一请求内宽对象的字段前缀。值和可枚举性每次重新读取，避免沿用修改前的数据。 */
  private keys(object: object): readonly string[] {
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

  /** 普通对象和经过校验的表单共用同一套字段范围，保护扫描不读取额外属性。 */
  fields(object: object) {
    if (isResource(object)) return;
    const proto = Object.getPrototypeOf(object);
    if (!proto || proto === Object.prototype || proto === ResponseUtil.prototype)
      return this.keys(object);
    return validatedFields(proto);
  }

  matches(value: string | number) {
    return this.values.size >= MAX_PROTECTED_VALUES || this.values.has(value);
  }

  add(value: unknown) {
    if (value && typeof value === 'object') {
      this.objects.add(value);
      // 重复的查询参数会解析成数组，业务方法可能只接收其中一个值。
      if (!types.isProxy(value) && Array.isArray(value)) {
        for (let i = 0; i < Math.min(value.length, MAX_ARRAY_ITEMS); i++) {
          const item = dataField(value, String(i));
          if (typeof item === 'string' || typeof item === 'number') this.add(item);
        }
      }
      return;
    }
    if (this.values.size >= MAX_PROTECTED_VALUES) return;
    if (
      typeof value === 'number' ||
      (typeof value === 'string' && value.length && value.length <= MAX_HEADER_LENGTH)
    )
      this.values.add(value);
  }

  /** 先识别凭据，再复制值，避免字段顺序导致同一个凭据在别名字段下泄露。 */
  protect(input: unknown) {
    const seen = new WeakSet<object>();
    let remaining = MAX_PROTECTED_VALUES;
    const visit = (value: unknown, depth: number) => {
      if (
        !value ||
        typeof value !== 'object' ||
        types.isProxy(value) ||
        seen.has(value) ||
        this.objects.has(value) ||
        depth > MAX_DEPTH ||
        remaining <= 0
      )
        return;
      seen.add(value);
      if (Array.isArray(value)) {
        for (let i = 0; i < Math.min(value.length, MAX_ARRAY_ITEMS) && remaining > 0; i++) {
          remaining--;
          visit(dataField(value, String(i)), depth + 1);
        }
        return;
      }
      const fields = this.fields(value);
      if (!fields) return;
      for (const key of fields) {
        if (--remaining < 0 || key.length > MAX_KEY) break;
        if (!Object.prototype.propertyIsEnumerable.call(value, key)) continue;
        const item = dataField(value, key);
        if (sensitiveField(value, key, item)) this.add(item);
        else visit(item, depth + 1);
      }
    };
    visit(input, 0);
  }

  headerFields(headers: object) {
    const fields: Record<string, unknown> = Object.create(null);
    for (const name of this.keys(headers)) {
      if (name.toLowerCase() === LIVE_CONTEXT_HEADER) continue;
      const field = dataField(headers, name);
      if (
        typeof field !== 'string' &&
        typeof field !== 'number' &&
        (types.isProxy(field) || !Array.isArray(field))
      )
        continue;
      fields[name] = field;
      if (!credential(name)) continue;
      const remember = (item: unknown) => {
        if (typeof item !== 'string') return;
        this.add(item);
        if (/authorization/i.test(name)) this.add(item.slice(item.indexOf(' ') + 1));
        if (/cookie/i.test(name)) {
          for (const entry of item.split(';', /^set-cookie$/i.test(name) ? 1 : 64)) {
            const index = entry.indexOf('=');
            if (index >= 0) this.add(entry.slice(index + 1).trim());
          }
        }
      };
      if (!types.isProxy(field) && Array.isArray(field)) {
        for (let i = 0; i < Math.min(field.length, MAX_ARRAY_ITEMS); i++)
          remember(dataField(field, String(i)));
      } else remember(field);
    }
    return fields;
  }
}

function containsAssignment(text: string) {
  if (!/[=:]/.test(text)) return false;
  for (const match of text.matchAll(/([\w.\-一-鿿]+)["']?\s*[:=]/g)) {
    if (credential(match[1])) return true;
  }
  return false;
}

function sensitiveField(object: object, key: string, value: unknown) {
  if (credential(key)) return true;
  // 配置项可能使用 { key: 'DbPassword', value: '...' }，普通业务 key 仍可见。
  if (/^value$/i.test(key)) {
    const name = dataField(object, 'key') ?? dataField(object, 'name');
    return typeof name === 'string' && credential(name);
  }
  return /^key$/i.test(key) && typeof value === 'string' && /^[\w+/=-]{32,}$/.test(value);
}

/** 每个方法的入参和结果共用数量预算。配置为 0 时仍保留深度和体积保护。 */
export class RecorderSnapshot {
  private remaining: number;
  private bytes = MAX_BYTES;
  private readonly visiting = new WeakSet<object>();
  constructor(
    private readonly limit: number,
    private readonly excluded: SnapshotExclusions,
    private readonly stringLimit = MAX_STRING_LENGTH,
  ) {
    this.remaining = limit > 0 ? limit : Infinity;
  }

  capture(value: unknown): Snapshot | undefined {
    if (value === undefined) return;
    try {
      if (value && typeof value === 'object') this.excluded.protect(value);
      return this.copy(value, 0);
    } catch {
      return OMITTED;
    }
  }

  argumentsFor(node: LiveNode, args: unknown[]) {
    const positions = credentialPositions(node);
    if (!positions) return this.capture(args);
    const safe = args.slice();
    for (const i of positions) {
      if (i >= safe.length) break;
      this.excluded.add(safe[i]);
      safe[i] = REDACTED;
    }
    return this.capture(safe);
  }

  result(method: string, value: unknown) {
    // 发放凭据的方法可能直接返回字符串而不是带字段名的对象。
    if (
      typeof value === 'string' &&
      /(?:token|password|secret|privatekey|apikey|login|signin|signjwt)$/i.test(method)
    ) {
      this.excluded.add(value);
      return REDACTED;
    }
    return this.capture(value);
  }

  /** 请求头和响应头各有独立预算，避免长 UA 或 Cookie 挤掉业务正文。 */
  headers(value: unknown) {
    if (!value || typeof value !== 'object' || types.isProxy(value)) return;
    const fields = this.excluded.headerFields(value);
    return new RecorderSnapshot(this.limit, this.excluded, MAX_HEADER_LENGTH).capture(fields);
  }

  private text(value: string, depth: number): string {
    if (value.length > this.stringLimit) return TRUNCATED;
    if (this.excluded.matches(value)) return REDACTED;
    // 嵌套 JSON 使用同一套字段规则和预算，不直接透传配置原文。
    if (/^\s*[[{]/.test(value)) {
      try {
        if (depth >= MAX_DEPTH) return TRUNCATED;
        const data: unknown = JSON.parse(value);
        this.excluded.protect(data);
        return JSON.stringify(this.copy(data, depth + 1));
      } catch {
        return REDACTED;
      }
    }
    if (SECRET_TEXT.test(value)) return REDACTED;
    // 代理 URL、Referer 和 Location 可能带有查询凭据。保留路径和其余参数。
    if (/[?&#]/.test(value) && value.includes('=') && !/[\r\n]/.test(value)) {
      try {
        return value.replace(/(^|[?&#])([^?&#=]+)=([^&#]*)/g, (part, separator, key, raw) => {
          const name = decodeURIComponent(key);
          const item = decodeURIComponent(raw.replaceAll('+', ' '));
          if (
            credential(name) ||
            /^key$/i.test(name) ||
            this.excluded.matches(item) ||
            SECRET_TEXT.test(item) ||
            containsAssignment(item)
          ) {
            this.excluded.add(item);
            return separator + key + '=' + REDACTED;
          }
          return part;
        });
      } catch {
        // 编码错误只影响当前 URL，不丢弃同级字段。
        return REDACTED;
      }
    }
    return containsAssignment(value) ? REDACTED : value;
  }

  private copy(value: unknown, depth: number): Snapshot {
    if (this.remaining <= 0 || this.bytes < 32) return TRUNCATED;
    this.remaining--;
    this.bytes -= 24;
    if (depth > MAX_DEPTH) return TRUNCATED;
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number') {
      if (this.excluded.matches(value)) return REDACTED;
      return Number.isFinite(value) ? value : OMITTED;
    }
    if (typeof value === 'string') {
      const text = this.text(value, depth);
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
    this.visiting.add(value);
    try {
      if (Array.isArray(value)) {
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
      const fieldsToShow = this.excluded.fields(value);
      if (!fieldsToShow) return OMITTED;
      const object: Record<string, Snapshot> = Object.create(null);
      let fields = 0;
      for (const key of fieldsToShow) {
        if (!Object.prototype.propertyIsEnumerable.call(value, key)) continue;
        if (key.toLowerCase() === LIVE_CONTEXT_HEADER) continue;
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
        if (this.bytes < 0 || SECRET_TEXT.test(key) || /[\r\n]/.test(key)) {
          object['…'] = TRUNCATED;
          break;
        }
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !('value' in descriptor)) continue;
        if (sensitiveField(value, key, descriptor.value)) {
          this.excluded.add(descriptor.value);
          object[key] = REDACTED;
          this.remaining--;
          continue;
        }
        object[key] = this.copy(descriptor.value, depth + 1);
      }
      return object;
    } finally {
      this.visiting.delete(value);
    }
  }
}
