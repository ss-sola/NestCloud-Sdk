import { AsyncLocalStorage } from 'async_hooks';
import { createHash } from 'node:crypto';
import {
  context,
  INVALID_SPAN_CONTEXT,
  isSpanContextValid,
  ROOT_CONTEXT,
  SpanKind,
  trace,
  type Span,
} from '@opentelemetry/api';
import { Request, Response } from 'express';
import { ContextExpectation } from '@/exception/global.exception';
import { AccountSessionRequest, CurrentAccountRecord } from '@/common/types/account-session.types';
import { RequestTraceUtil } from './request-trace.util';
import { IDEMPOTENCY_KEY_PATTERN } from '@/common/constants/operation-key';
import { outboundHeaders, type LiveRpcTarget } from './outbound-headers';

export const asyncLocalStorage = new AsyncLocalStorage<{
  req?: AccountSessionRequest;
  res?: Response;
  span: Span;
  execution?: 'http' | 'queue';
  queueConsumer?: { propagated: boolean; legacy: boolean };
  methodTrace?: boolean;
  operation?: { key: string; claimed: boolean };
}>();

export class ContextService {
  static setStore<T>({ req, res }: { req: Request; res: Response }, fn: () => T): T {
    const http = typeof res.once === 'function';
    const span = RequestTraceUtil.receive(
      req.headers ?? {},
      http ? `HTTP ${req.method}` : 'queue.consume',
      http ? SpanKind.SERVER : SpanKind.CONSUMER,
    );
    const run = () =>
      asyncLocalStorage.run({ req, res, span, execution: http ? 'http' : undefined }, fn);
    if (!http) return this.runUntilSettled(span, run);

    res.setHeader('x-trace-id', span.spanContext().traceId);
    const finish = () => {
      res.off('finish', finish);
      res.off('close', finish);
      if (req.route?.path) span.updateName(`${req.method} ${req.baseUrl ?? ''}${req.route.path}`);
      span.setAttribute('http.response.status_code', res.statusCode);
      RequestTraceUtil.end(
        span,
        res.statusCode >= 500 || !res.writableFinished ? res.statusCode : undefined,
      );
    };
    res.once('finish', finish);
    res.once('close', finish);
    return context.with(RequestTraceUtil.contextOf(span), run);
  }

  /** 为 BullMQ 处理器恢复应用请求头，优先使用经原生遥测传递的消费者 span。 */
  static withQueueJob<T>(
    headers: Request['headers'] | undefined,
    fn: () => T,
    useActiveTelemetry = false,
  ): T {
    const req = { headers: headers ?? {} } as AccountSessionRequest;
    const res = {} as Response;
    const active = asyncLocalStorage.getStore();
    const consumer = active?.queueConsumer;
    let parent = ROOT_CONTEXT;
    try {
      parent = RequestTraceUtil.incomingContext(req.headers);
    } catch {
      // 无效的旧传播头不影响正常消费。
    }
    if (
      active &&
      consumer &&
      ((useActiveTelemetry && consumer.propagated) ||
        (!consumer.propagated &&
          !trace.getSpanContext(parent) &&
          isSpanContextValid(active.span.spanContext())))
    ) {
      return asyncLocalStorage.run({ ...active, req, res, execution: 'queue' }, fn);
    }

    if (consumer) consumer.legacy = true;
    let span: Span;
    try {
      span = RequestTraceUtil.start('queue.consume', SpanKind.CONSUMER, parent);
    } catch {
      span = trace.wrapSpanContext(INVALID_SPAN_CONTEXT);
    }
    return this.runUntilSettled(span, () =>
      asyncLocalStorage.run({ req, res, span, execution: 'queue' }, fn),
    );
  }

  /** 定时任务或无入站请求的调用也为全部尝试保留同一个根链路。 */
  static withTrace<T>(fn: () => T): T {
    if (asyncLocalStorage.getStore()) return fn();
    const span = RequestTraceUtil.start('remote.call', SpanKind.INTERNAL, context.active());
    return this.runUntilSettled(span, () => asyncLocalStorage.run({ span }, fn));
  }

  private static runUntilSettled<T>(span: Span, fn: () => T): T {
    try {
      const result = context.with(RequestTraceUtil.contextOf(span), fn);
      if (result instanceof Promise) {
        return result.then(
          (value) => {
            this.endContextSpan(span);
            return value;
          },
          (error) => {
            this.endContextSpan(span, error);
            throw error;
          },
        ) as T;
      }
      this.endContextSpan(span);
      return result;
    } catch (error) {
      this.endContextSpan(span, error);
      throw error;
    }
  }

  private static endContextSpan(span: Span, error?: unknown): void {
    try {
      RequestTraceUtil.end(span, error);
    } catch {
      // 遥测故障不改变应用结果。
    }
  }

  static getTrace() {
    const identity = asyncLocalStorage.getStore()?.span.spanContext();
    return identity && { traceId: identity.traceId, spanId: identity.spanId };
  }

  static getTraceHeaders(): Record<string, string> {
    const span = asyncLocalStorage.getStore()?.span;
    return span ? RequestTraceUtil.headers(span) : {};
  }

  static getMethodTraceParentId(): string | undefined {
    const store = asyncLocalStorage.getStore();
    if (!store?.methodTrace && store?.execution !== 'queue') return;
    const identity = store.span.spanContext();
    return isSpanContextValid(identity) ? identity.spanId : undefined;
  }

  static createOutboundTrace(name = 'remote.attempt', rpc?: LiveRpcTarget) {
    const parent = asyncLocalStorage.getStore()?.span;
    const span = RequestTraceUtil.start(
      name,
      SpanKind.CLIENT,
      parent ? RequestTraceUtil.contextOf(parent) : context.active(),
    );
    const { traceId, spanId } = span.spanContext();
    const headers = RequestTraceUtil.headers(span);
    if (name === 'gateway.proxy' || rpc) outboundHeaders.getStore()?.(headers, rpc);
    return {
      traceId,
      spanId,
      headers,
      end: (error?: unknown) => RequestTraceUtil.end(span, error),
    };
  }

  /** 显式指定一次子调用的业务身份。多个并发步骤使用独立的作用域。 */
  static withOperationKey<T>(key: string, fn: () => T): T {
    if (!IDEMPOTENCY_KEY_PATTERN.test(key)) throw new ContextExpectation('操作键格式错误');
    return this.withTrace(() =>
      asyncLocalStorage.run(
        { ...asyncLocalStorage.getStore()!, operation: { key, claimed: false } },
        fn,
      ),
    );
  }

  static takeOperationKey(): string | undefined {
    const operation = asyncLocalStorage.getStore()?.operation;
    if (!operation) return undefined;
    if (operation.claimed) throw new ContextExpectation('一个操作键只可绑定一次出站调用');
    operation.claimed = true;
    return operation.key;
  }

  /** 只有上游显式声明了操作身份时才生成子步骤键。该头没有授权含义。 */
  static deriveOperationKey(step: string): string | undefined {
    const parent = this.getOptionalReq()?.headers['x-operation-id'];
    if (typeof parent !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(parent)) return undefined;
    return createHash('sha256')
      .update(JSON.stringify([parent, step]))
      .digest('hex');
  }

  static getOptionalReq(): AccountSessionRequest | undefined {
    return asyncLocalStorage.getStore()?.req;
  }

  static getReq(): AccountSessionRequest {
    const store = asyncLocalStorage.getStore();
    if (!store) throw new ContextExpectation();
    const req = store.req;
    if (!req) throw new ContextExpectation('请求上下文不存在');
    return req;
  }
  static getRes(): Response {
    const store = asyncLocalStorage.getStore();
    if (!store) throw new ContextExpectation();
    const res = store.res;
    if (!res) throw new ContextExpectation('请求上下文不存在');
    return res;
  }
  static getCurrentAccount() {
    return ContextService.getReq().session.account as CurrentAccountRecord;
  }
}
