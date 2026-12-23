import {
  context,
  INVALID_SPAN_CONTEXT,
  isSpanContextValid,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Context,
  type Span,
} from '@opentelemetry/api';
import { asyncLocalStorage } from '@/context/context.service';
import { RequestTraceUtil } from '@/context/request-trace.util';
import { TraceLogger } from '../logging/trace-logger';

const logger = new TraceLogger('BullMQTrace');
const METADATA_LIMIT = 640;
const TRACESTATE_LIMIT = 512;
const TRACEPARENT = /^00-[a-f0-9]{32}-[a-f0-9]{16}-[a-f0-9]{2}$/;
const METADATA_VALUE_LIMIT = 160;
const ATTRIBUTE = {
  queue: 'bullmq.queue.name',
  operation: 'bullmq.queue.operation',
  name: 'bullmq.job.name',
  id: 'bullmq.job.id',
  attempt: 'bullmq.job.attempts.made',
} as const;
const registeredAttributes: ReadonlySet<string> = new Set(Object.values(ATTRIBUTE));

type BullMQContext = { scope: Context; propagated?: boolean; activeSpan?: BullMQTraceSpan };
type Outcome = 'succeeded' | 'failed';

function queueMetadata(value: unknown): string | undefined {
  if (
    typeof value === 'string' &&
    value.length <= METADATA_VALUE_LIMIT &&
    !/[\r\n\0]/.test(value)
  ) {
    return value;
  }
}

/** Span interface implemented structurally for BullMQ 6 telemetry. */
class BullMQTraceSpan {
  private readonly time = Date.now();
  private readonly clock = performance.now();
  private readonly attributes = new Map<string, string | number>();
  private readonly consumer?: { propagated: boolean; legacy: boolean };
  private exception = false;
  private outcome?: Outcome;
  private ended = false;

  constructor(
    private readonly span: Span,
    private readonly name: string,
    private readonly kind: SpanKind,
    private readonly parentSpanId?: string,
    propagated = false,
  ) {
    if (kind === SpanKind.CONSUMER) {
      this.consumer = {
        propagated: propagated && isSpanContextValid(span.spanContext()),
        legacy: false,
      };
    }
  }

  setSpanOnContext(ctx: BullMQContext): BullMQContext {
    return { scope: trace.setSpan(ctx.scope, this.span), activeSpan: this };
  }

  withScope<T>(scope: Context, fn: () => T): T {
    const active = this.consumer ? undefined : asyncLocalStorage.getStore();
    return asyncLocalStorage.run({ ...active, span: this.span, queueConsumer: this.consumer }, () =>
      context.with(scope, fn),
    );
  }

  setAttribute(key: string, value: unknown): void {
    if (!registeredAttributes.has(key)) return;
    if (key === ATTRIBUTE.attempt) {
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
        this.attributes.set(key, value);
      }
    } else {
      const valueText = queueMetadata(value);
      if (valueText !== undefined) this.attributes.set(key, valueText);
    }
  }

  setAttributes(attributes: Record<string, unknown>): void {
    for (const key of registeredAttributes) this.setAttribute(key, attributes[key]);
  }

  addEvent(name: string, _attributes?: unknown): void {
    if (name === 'job completed') this.outcome = 'succeeded';
    if (name === 'job failed') this.outcome = 'failed';
  }

  recordException(_error?: unknown): void {
    this.exception = true;
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    const operation = this.attributes.get(ATTRIBUTE.operation);
    const enqueue = operation === 'add' && this.kind === SpanKind.PRODUCER;
    const process = operation === 'process' && this.kind === SpanKind.CONSUMER;
    const outcome = this.outcome ?? (this.exception ? 'failed' : enqueue ? 'succeeded' : undefined);
    try {
      this.span.setAttributes(Object.fromEntries(this.attributes));
      if (outcome === 'failed') this.span.setStatus({ code: SpanStatusCode.ERROR });
    } catch {
      // 遥测属性或输出处理器不可影响队列操作。
    }
    try {
      this.span.end();
    } catch {
      // 队列操作可能已经成功，遥测结束时的异常不能触发重试。
    }

    const queue = queueMetadata(this.attributes.get(ATTRIBUTE.queue));
    if ((!enqueue && !process) || !queue || !outcome || this.consumer?.legacy) return;
    const addPrefix = `add ${queue}.`;
    const declaredName =
      enqueue && this.name.startsWith(addPrefix) ? this.name.slice(addPrefix.length) : undefined;
    const name = queueMetadata(this.attributes.get(ATTRIBUTE.name) ?? declaredName);
    const jobId = queueMetadata(this.attributes.get(ATTRIBUTE.id)) ?? '';
    const attempt = this.attributes.get(ATTRIBUTE.attempt);
    const marker = {
      kind: 'queue',
      phase: enqueue ? 'enqueue' : 'process',
      name,
      queue,
      jobId,
      ...(attempt === undefined ? {} : { attempt }),
      parentSpanId: this.parentSpanId,
      startedAtMs: this.time,
      durationMs: Math.round((performance.now() - this.clock) * 1000) / 1000,
      outcome,
    };
    try {
      if (!name || !isSpanContextValid(this.span.spanContext())) return;
      asyncLocalStorage.run({ span: this.span }, () => logger.log(marker));
    } catch {
      // 流程图日志不可改变任务结果或异常。
    }
  }
}

function activeContext(): BullMQContext {
  const span = asyncLocalStorage.getStore()?.span;
  return { scope: span ? RequestTraceUtil.contextOf(span) : context.active() };
}

function contextFromMetadata(_active: BullMQContext, metadata: string): BullMQContext {
  if (typeof metadata === 'string' && metadata.length <= METADATA_LIMIT) {
    try {
      const { traceparent, tracestate } = JSON.parse(metadata) as Record<string, unknown>;
      if (typeof traceparent === 'string' && TRACEPARENT.test(traceparent)) {
        const scope = RequestTraceUtil.incomingContext({
          traceparent,
          tracestate:
            typeof tracestate === 'string' && tracestate.length <= TRACESTATE_LIMIT
              ? tracestate
              : undefined,
        });
        const remote = trace.getSpanContext(scope);
        if (remote && isSpanContextValid(remote)) return { scope, propagated: true };
      }
    } catch {
      // 无效持久化元数据按无上游链路处理。
    }
  }
  return { scope: ROOT_CONTEXT };
}

/** 可直接作为 BullMQ Queue 和 Worker 的 telemetry 选项使用。 */
export function createBullMQTelemetry() {
  return {
    tracer: {
      startSpan(
        name: string,
        options?: { kind: SpanKind },
        parent?: BullMQContext,
      ): BullMQTraceSpan {
        const kind = options?.kind ?? SpanKind.INTERNAL;
        const scope =
          parent?.scope ?? (kind === SpanKind.CONSUMER ? ROOT_CONTEXT : activeContext().scope);
        const spanName = name.slice(0, METADATA_VALUE_LIMIT * 2).replace(/[\r\n\0]/g, ' ');
        try {
          const span = RequestTraceUtil.start(spanName, kind, scope);
          return new BullMQTraceSpan(
            span,
            spanName,
            kind,
            trace.getSpanContext(scope)?.spanId,
            parent?.propagated,
          );
        } catch {
          return new BullMQTraceSpan(trace.wrapSpanContext(INVALID_SPAN_CONTEXT), spanName, kind);
        }
      },
    },
    contextManager: {
      active: activeContext,
      root: (): BullMQContext => ({ scope: ROOT_CONTEXT }),
      with<A extends (...args: never[]) => unknown>(ctx: BullMQContext, fn: A): ReturnType<A> {
        const run = () => fn() as ReturnType<A>;
        return ctx.activeSpan
          ? ctx.activeSpan.withScope(ctx.scope, run)
          : asyncLocalStorage.exit(() => context.with(ctx.scope, run));
      },
      getMetadata(ctx: BullMQContext): string {
        const span = trace.getSpan(ctx.scope);
        if (!span) return '';
        try {
          const { traceparent, tracestate } = RequestTraceUtil.headers(span);
          return traceparent ? JSON.stringify({ traceparent, tracestate }) : '';
        } catch {
          return '';
        }
      },
      fromMetadata: contextFromMetadata,
    },
  };
}
