import 'reflect-metadata';
import { types } from 'node:util';
import {
  context,
  isSpanContextValid,
  SpanKind,
  SpanStatusCode,
  type Span,
} from '@opentelemetry/api';
import { asyncLocalStorage } from '@/context/context.service';
import { RequestTraceUtil } from '@/context/request-trace.util';
import { TraceMethodDetailsUtil } from './trace-method-details.util';
import { TraceLogger } from '../logging/trace-logger';
import { recordTracedMethod } from './method-source';

export interface TraceMethodOptions<Args extends unknown[] = unknown[], Result = unknown> {
  name?: string;
  input?: (...args: Args) => unknown;
  output?: (result: Result) => unknown;
}

const LOGGER = new TraceLogger('TraceMethod');
const MAX_NAME_LENGTH = 100;

type Method<Args extends unknown[]> = (this: unknown, ...args: Args) => unknown;

/** 记录 HTTP 请求或显式任务作用域中的业务方法。入参及出参须由调用方选择可记录字段。 */
export function TraceMethod<Args extends unknown[] = unknown[], Result = unknown>(
  options: TraceMethodOptions<Args, Result> = {},
): MethodDecorator {
  return (target, propertyKey, descriptor) => {
    const original = descriptor.value as Method<Args>;
    const ownerName = typeof target === 'function' ? target.name : target.constructor.name;
    const defaultName = `${ownerName}.${String(propertyKey)}`;
    const name = (options.name?.trim() || defaultName)
      .replace(/\s+/g, ' ')
      .slice(0, MAX_NAME_LENGTH);
    const { input, output } = options;

    const traced = function (this: unknown, ...args: Args): unknown {
      const store = asyncLocalStorage.getStore();
      if (!store?.execution || !isSpanContextValid(store.span.spanContext())) {
        return original.apply(this, args);
      }

      const parentSpanId = store.span.spanContext().spanId;
      let span: Span;
      try {
        span = RequestTraceUtil.start(
          name,
          SpanKind.INTERNAL,
          RequestTraceUtil.contextOf(store.span),
        );
      } catch {
        return original.apply(this, args);
      }

      return asyncLocalStorage.run({ ...store, span, methodTrace: true }, () =>
        context.with(RequestTraceUtil.contextOf(span), () => {
          const inputSection = TraceMethodDetailsUtil.capture(input && (() => input(...args)));
          const startedAtMs = Date.now();
          const startedAt = performance.now();

          const finish = (outcome: 'succeeded' | 'failed', result?: unknown): void => {
            const durationMs = Math.round((performance.now() - startedAt) * 1000) / 1000;
            try {
              if (outcome === 'failed') span.setStatus({ code: SpanStatusCode.ERROR });
              span.end();
            } catch {
              // 采集端异常不能影响业务方法的返回值或异常。
            }
            const outputSection = TraceMethodDetailsUtil.capture(
              outcome === 'succeeded' && output ? () => output(result as Result) : undefined,
            );
            try {
              LOGGER.log({
                kind: 'method',
                name,
                parentSpanId,
                startedAtMs,
                durationMs,
                outcome,
                methodDetails: { input: inputSection, output: outputSection },
              });
            } catch {
              // 日志输出故障不改变业务处理结果。
            }
          };

          try {
            const result = original.apply(this, args);
            if (types.isPromise(result)) {
              return result.then(
                (value) => {
                  finish('succeeded', value);
                  return value;
                },
                (error: unknown) => {
                  finish('failed');
                  throw error;
                },
              );
            }
            finish('succeeded', result);
            return result;
          } catch (error) {
            finish('failed');
            throw error;
          }
        }),
      );
    };

    for (const key of Reflect.getOwnMetadataKeys(original)) {
      Reflect.defineMetadata(key, Reflect.getOwnMetadata(key, original), traced);
    }
    recordTracedMethod(traced, original);
    const tracedDescriptor: PropertyDescriptor = { ...descriptor, value: traced };
    return tracedDescriptor as typeof descriptor;
  };
}
