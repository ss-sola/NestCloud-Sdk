import {
  outboundHeaders,
  LIVE_CONTEXT_HEADER,
  type LiveRpcTarget,
} from '@/context/outbound-headers';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { IncomingMessage } from 'node:http';
import type { Request } from 'express';
import { LIVE_WIRE } from '@/observability/transport/protocol';
import type { LiveParent, LiveWatch } from '@/observability/transport/types';

export { LIVE_CONTEXT_HEADER };
const MAX_WATCHES = LIVE_WIRE.maxWatches;
const MAX_HEADER_BYTES = 4096;
const MAX_AGE_MS = 15_000;
const CLOCK_SKEW_MS = 5_000;
const MAX_RECENT_HOPS = 4096;
const ID = /^[A-Za-z0-9_:-]{1,64}$/;
const SIGNATURE = /^[A-Za-z0-9_-]{43}$/;
const TRACEPARENT = /^00-((?!0{32})[a-f0-9]{32})-(?!0{16})[a-f0-9]{16}-[a-f0-9]{2}$/;
const INTERNAL_SERVICES = new Set<string>([...LIVE_WIRE.services, 'config-service']);

interface ActiveWatch {
  key: Buffer;
  expiresAt: number;
  traceId?: string;
  seen: Map<string, number>;
}

interface Binding {
  watch: ActiveWatch;
  id: string;
  tuple: string;
}

function trustedRpc({ service, fixedUrl }: LiveRpcTarget): boolean {
  if (!INTERNAL_SERVICES.has(service)) return false;
  if (!fixedUrl) return true; // 命名服务的注册发现地址。
  try {
    const url = new URL(fixedUrl);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      !url.username &&
      !url.password &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    );
  } catch {
    return false;
  }
}

function validParent({ watchId, requestId, parentId }: LiveParent) {
  return ID.test(watchId) && ID.test(requestId) && (parentId === '' || ID.test(parentId));
}

function sign(watch: ActiveWatch, prefix: string, tuple: string) {
  return createHmac('sha256', watch.key).update(prefix).update(tuple).digest('base64url');
}

// 标记属于单跳内部上下文，业务代码、请求快照和下一跳均不能直接读到。
function takeHeader(req: Request) {
  const headers = req.headers;
  if (!headers) return;
  const value = headers[LIVE_CONTEXT_HEADER];
  // Node 在解析 HTTP 时已将字段名规范为小写，无标记的常用路径只读一个键。
  if (value === undefined && req instanceof IncomingMessage) return;
  delete headers[LIVE_CONTEXT_HEADER];
  let duplicate = false;
  if (!(req instanceof IncomingMessage)) {
    for (const name of Object.keys(headers)) {
      if (name.toLowerCase() !== LIVE_CONTEXT_HEADER) continue;
      delete headers[name];
      duplicate = true;
    }
  }
  // headersDistinct 是 Node 的惰性属性，在修改原始数组前读取。
  const distinct = req.headersDistinct;
  if (distinct) delete distinct[LIVE_CONTEXT_HEADER];
  const raw = req.rawHeaders;
  let count = 0;
  if (raw) {
    for (let i = raw.length - 2; i >= 0; i -= 2) {
      if (raw[i].toLowerCase() !== LIVE_CONTEXT_HEADER) continue;
      raw.splice(i, 2);
      count++;
    }
  }
  if (!duplicate && count <= 1 && typeof value === 'string') return value;
}

function acceptOnce(watch: ActiveWatch, signature: string, now: number) {
  for (const [id, until] of watch.seen) {
    if (until >= now) break;
    watch.seen.delete(id);
  }
  if (watch.seen.has(signature) || watch.seen.size >= MAX_RECENT_HOPS) return false;
  watch.seen.set(signature, now + MAX_AGE_MS + CLOCK_SKEW_MS);
  return true;
}

class LivePropagation {
  readonly #watches = new Map<string, ActiveWatch>();

  watch(rule: LiveWatch, key: string) {
    const now = Date.now();
    for (const [id, watch] of this.#watches) {
      if (watch.expiresAt <= now) this.stop(id);
    }
    if (
      !ID.test(rule.id) ||
      !/^[a-f\d]{64}$/i.test(key) ||
      !Number.isSafeInteger(rule.expiresAt) ||
      rule.expiresAt <= now
    )
      return;
    const existing = this.#watches.get(rule.id);
    if (!existing && this.#watches.size >= MAX_WATCHES) return;
    const secret = Buffer.from(key, 'hex');
    const traceId = rule.traceId?.toLowerCase();
    if (existing && timingSafeEqual(existing.key, secret)) {
      existing.expiresAt = rule.expiresAt;
      existing.traceId = traceId;
      return;
    }
    this.stop(rule.id);
    this.#watches.set(rule.id, {
      key: secret,
      expiresAt: rule.expiresAt,
      traceId,
      seen: new Map(),
    });
  }

  stop(id: string) {
    const active = this.#watches.get(id);
    if (!active) return;
    this.#watches.delete(id);
    active.key.fill(0);
    active.seen.clear();
  }

  dispose() {
    for (const id of this.#watches.keys()) this.stop(id);
    outboundHeaders.disable();
  }

  run<T>(parents: LiveParent[], run: () => T): T {
    if ((!this.#watches.size || !parents.length) && !outboundHeaders.getStore()) return run();
    const bindings: Binding[] = [];
    const seen = new Set<string>();
    for (const parent of parents) {
      const { watchId, requestId, parentId } = parent;
      const watch = this.#watches.get(watchId);
      if (!watch || seen.has(watchId) || !validParent(parent)) continue;
      bindings.push({ id: watchId, watch, tuple: [watchId, requestId, parentId].join('.') });
      seen.add(watchId);
      if (bindings.length === MAX_WATCHES) break;
    }
    if (!bindings.length) return outboundHeaders.exit(run);
    return outboundHeaders.run((headers, rpc) => this.inject(bindings, headers, rpc), run);
  }

  /** 每次尝试只签名 SDK 本次生成的 traceparent，不改变 OTel 的传递语义。 */
  private inject(
    bindings: readonly Binding[],
    headers: Record<string, string>,
    rpc?: LiveRpcTarget,
  ) {
    if (!this.#watches.size) return;
    if (rpc && !trustedRpc(rpc)) return;
    const traceparent = headers.traceparent;
    const traceId = TRACEPARENT.exec(traceparent)?.[1];
    if (!traceId) return;
    const now = Date.now();
    const version = '1.' + now;
    const prefix = version + ';' + traceparent + ';';
    const parts = [version];
    for (const { id, watch, tuple } of bindings) {
      if (
        this.#watches.get(id) !== watch ||
        watch.expiresAt <= now ||
        (watch.traceId && watch.traceId !== traceId)
      )
        continue;
      parts.push(tuple + '.' + sign(watch, prefix, tuple));
    }
    if (parts.length > 1) {
      const value = parts.join(';');
      if (value.length <= MAX_HEADER_BYTES) headers[LIVE_CONTEXT_HEADER] = value;
    }
  }

  consume(req: Request): LiveParent[] {
    const value = takeHeader(req);
    // Node 可能将重复的同名字段合并成逗号分隔字符串，不接受其中任何片段。
    if (
      !value ||
      !this.#watches.size ||
      value.length > MAX_HEADER_BYTES ||
      /[^A-Za-z0-9_:.;-]/.test(value)
    )
      return [];
    const traceparent = req.headers.traceparent;
    if (typeof traceparent !== 'string') return [];
    const traceId = TRACEPARENT.exec(traceparent)?.[1];
    if (!traceId) return [];
    const [version, ...parts] = value.split(';');
    if (!/^1\.\d{13}$/.test(version) || parts.length > MAX_WATCHES) return [];
    const now = Date.now();
    const age = now - Number(version.slice(2));
    if (age > MAX_AGE_MS || age < -CLOCK_SKEW_MS) return [];
    const prefix = version + ';' + traceparent + ';';
    const result: LiveParent[] = [];
    const seen = new Set<string>();
    for (const part of parts) {
      const fields = part.split('.');
      if (fields.length !== 4) continue;
      const [watchId, requestId, parentId, signature] = fields;
      const watch = this.#watches.get(watchId);
      if (
        !watch ||
        watch.expiresAt <= now ||
        seen.has(watchId) ||
        (watch.traceId && watch.traceId !== traceId)
      )
        continue;
      const parent = { watchId, requestId, parentId };
      if (!validParent(parent) || !SIGNATURE.test(signature)) continue;
      const tuple = part.slice(0, -(signature.length + 1));
      const expected = sign(watch, prefix, tuple);
      if (
        !timingSafeEqual(Buffer.from(signature), Buffer.from(expected)) ||
        !acceptOnce(watch, signature, now)
      )
        continue;
      seen.add(watchId);
      result.push(parent);
    }
    return result;
  }
}

export const livePropagation = new LivePropagation();
