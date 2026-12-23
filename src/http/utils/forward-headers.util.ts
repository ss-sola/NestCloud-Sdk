import { LIVE_CONTEXT_HEADER } from '@/context/outbound-headers';

/** 转发请求时需剔除的 header（与入站请求绑定，不适用于出站请求） */
const HEADERS_TO_STRIP = [
  'host',
  'content-length',
  'content-type',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'upgrade',
  'idempotency-key',
  'x-operation-id',
  'traceparent',
  'tracestate',
  LIVE_CONTEXT_HEADER,
];

export function stripLiveHeader({ headers }: { headers?: Record<string, unknown> }) {
  if (!headers) return;
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase() === LIVE_CONTEXT_HEADER) delete headers[name];
  }
}

export function filterForwardHeaders(
  allHeaders: Record<string, unknown>,
): Record<string, string | string[]> {
  const filtered: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(allHeaders)) {
    if (!HEADERS_TO_STRIP.includes(key.toLowerCase())) {
      filtered[key] = value;
    }
  }
  return filtered as Record<string, string | string[]>;
}
