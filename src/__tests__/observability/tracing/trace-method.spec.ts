import { EventEmitter } from 'node:events';
import { Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ContextService } from '@/context/context.service';
import { TraceMethod } from '@/observability/tracing/trace-method.decorator';

const parentTraceId = 'baecec72b6ee4035a744eebe1030b87a';
const parentSpanId = 'a49859ec623b429d';

function inHttp<T>(run: () => T): T {
  const req = {
    method: 'GET',
    headers: { traceparent: `00-${parentTraceId}-${parentSpanId}-01` },
  } as unknown as Request;
  const res = Object.assign(new EventEmitter(), {
    setHeader: vi.fn(),
    statusCode: 200,
    writableFinished: true,
  }) as unknown as Response;
  return ContextService.setStore({ req, res }, run);
}

describe('TraceMethod', () => {
  let events: {
    payload: Record<string, unknown>;
    trace: ReturnType<typeof ContextService.getTrace>;
  }[];

  beforeEach(() => {
    events = [];
    vi.spyOn(Logger.prototype, 'log').mockImplementation((payload: Record<string, unknown>) => {
      events.push({ payload, trace: ContextService.getTrace() });
    });
  });

  afterEach(() => vi.restoreAllMocks());

  it('记录同步方法的投影、元数据与返回值，并恢复父作用域', () => {
    const metadata = (target: object, _property: string, descriptor: PropertyDescriptor) => {
      Reflect.defineMetadata('example', target, descriptor.value);
    };

    class Example {
      private readonly multiplier = 2;

      @TraceMethod({
        input: (value: number) => ({ value }),
        output: (value: number) => ({ doubled: value }),
      })
      @metadata
      twice(value: number): number {
        return value * this.multiplier;
      }
    }

    expect(Reflect.getMetadata('example', Example.prototype.twice)).toBe(Example.prototype);
    inHttp(() => {
      const root = ContextService.getTrace()!;
      expect(new Example().twice(6)).toBe(12);
      expect(ContextService.getTrace()).toEqual(root);
      expect(events).toEqual([
        {
          trace: { traceId: root.traceId, spanId: expect.stringMatching(/^[a-f0-9]{16}$/) },
          payload: {
            kind: 'method',
            name: 'Example.twice',
            parentSpanId: root.spanId,
            startedAtMs: expect.any(Number),
            durationMs: expect.any(Number),
            outcome: 'succeeded',
            methodDetails: {
              input: { state: 'captured', value: { value: 6 } },
              output: { state: 'captured', value: { doubled: 12 } },
            },
          },
        },
      ]);
      expect(events[0].trace?.spanId).not.toBe(root.spanId);
    });
    expect(ContextService.getTrace()).toBeUndefined();
  });

  it('并行方法各自关联共同父节点，跨 await 保持其作用域', async () => {
    class Example {
      @TraceMethod()
      async parent() {
        const parent = ContextService.getTrace();
        const children = await Promise.all(Array.from({ length: 40 }, () => this.child()));
        expect(ContextService.getTrace()).toEqual(parent);
        return { parent, children };
      }

      @TraceMethod()
      async child() {
        const trace = ContextService.getTrace();
        await Promise.resolve();
        expect(ContextService.getTrace()).toEqual(trace);
        return trace;
      }
    }

    const result = await inHttp(() => new Example().parent());
    const siblingSpans = new Set(result.children.map((child) => child?.spanId));
    expect(siblingSpans.size).toBe(40);
    const children = events.filter((event) => event.payload.name === 'Example.child');
    expect(children).toHaveLength(40);
    expect(children.every((child) => child.payload.parentSpanId === result.parent?.spanId)).toBe(
      true,
    );
    expect(children.every((child) => siblingSpans.has(child.trace?.spanId))).toBe(true);
    expect(events.at(-1)?.trace).toEqual(result.parent);
  });

  it('保持同步抛出和 Promise 拒绝，失败事件不调用输出投影', async () => {
    const failure = new Error('private failure');
    const output = vi.fn();
    class Example {
      @TraceMethod({ output })
      syncFailure(): never {
        throw undefined;
      }

      @TraceMethod({ output })
      async asyncFailure() {
        throw failure;
      }
    }

    const example = new Example();
    let thrown: unknown = Symbol('did not throw');
    try {
      inHttp(() => example.syncFailure());
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeUndefined();
    await expect(inHttp(() => example.asyncFailure())).rejects.toBe(failure);
    expect(output).not.toHaveBeenCalled();
    expect(events.map(({ payload }) => payload.outcome)).toEqual(['failed', 'failed']);
    expect(JSON.stringify(events)).not.toContain('private failure');
  });

  it('屏蔽敏感字段、跳过 getter，并限制入出参日志大小', () => {
    const getter = vi.fn(() => 'unsafe getter');
    const toJSON = vi.fn(() => 'unsafe serializer');
    class Example {
      @TraceMethod({
        input: () => ({
          id: 8,
          api_key: 'private key value',
          auth: 'Bearer private token',
          get getter() {
            return getter();
          },
          toJSON,
        }),
        output: () => Array.from({ length: 200 }, (_, i) => String(i).padEnd(140, 'a')),
      })
      run() {
        return true;
      }
    }

    expect(inHttp(() => new Example().run())).toBe(true);
    expect(getter).not.toHaveBeenCalled();
    expect(toJSON).not.toHaveBeenCalled();
    expect(events[0].payload.methodDetails).toEqual({
      input: { state: 'truncated', value: { id: 8, api_key: '[REDACTED]', auth: '[REDACTED]' } },
      output: { state: 'truncated' },
    });
  });

  it('无 HTTP 上下文时不求值，无业务数据时不采集', () => {
    const input = vi.fn(() => {
      throw new Error('projection failure');
    });
    class Example {
      @TraceMethod({ input })
      run() {
        return 1;
      }
    }

    const example = new Example();
    expect(example.run()).toBe(1);
    expect(input).not.toHaveBeenCalled();
    expect(inHttp(() => example.run())).toBe(1);
    expect(events[0].payload.methodDetails).toEqual({
      input: { state: 'omitted' },
      output: { state: 'omitted' },
    });
  });
});
