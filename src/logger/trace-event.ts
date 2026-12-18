/** Framework-independent wire format shared with the Koa writer. */
export interface TraceEventV1 {
  schemaVersion: 1;
  traceId: string;
  spanId: string;
  parentSpanId?: string | null;
  service: string;
  instance: string;
  kind: 'http' | 'rpc' | 'method' | 'queue';
  name: string;
  startedAtMs: number;
  durationMs: number;
  outcome: 'succeeded' | 'failed' | 'aborted';
  phase?: 'enqueue' | 'process';
  status?: number;
  httpDetails?: object;
  methodDetails?: object;
}

const spanPattern = /^(?!0{16}$)[a-f0-9]{16}$/;

export function encodeTraceEvent(event: Omit<TraceEventV1, 'schemaVersion'>): string {
  const {
    traceId,
    spanId,
    parentSpanId,
    service,
    instance,
    kind,
    outcome,
    startedAtMs,
    durationMs,
    httpDetails,
    methodDetails,
    ...fields
  } = event;
  if (
    !/^(?!0{32}$)[a-f0-9]{32}$/.test(traceId) ||
    !spanPattern.test(spanId) ||
    (parentSpanId !== null && parentSpanId !== undefined && !spanPattern.test(parentSpanId)) ||
    typeof service !== 'string' ||
    !service ||
    typeof instance !== 'string' ||
    !instance ||
    typeof event.name !== 'string' ||
    !event.name ||
    !Number.isSafeInteger(startedAtMs) ||
    !Number.isFinite(durationMs) ||
    durationMs < 0 ||
    !['http', 'rpc', 'method', 'queue'].includes(kind) ||
    !['succeeded', 'failed', 'aborted'].includes(outcome) ||
    (kind === 'queue' && event.phase !== 'enqueue' && event.phase !== 'process')
  ) {
    throw new TypeError('Invalid trace event');
  }
  // Keep large sections last so a bounded projection can omit them.
  return JSON.stringify({
    traceId,
    spanId,
    parentSpanId: parentSpanId ?? null,
    service,
    instance,
    kind,
    outcome,
    startedAtMs,
    durationMs,
    ...fields,
    schemaVersion: 1,
    httpDetails,
    methodDetails,
  });
}
