import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { types } from 'node:util';
import type { Request, RequestHandler, Response } from 'express';
import { ContextService } from '@/context/context.service';
import { livePropagation } from '../propagation/live-propagation';
import { LIVE_WIRE } from '@/observability/transport/protocol';
import { observeResponse, RecorderRoutes, requestUser } from './recorder-http';
import {
  dataField,
  RecorderSnapshot,
  sensitiveMethod,
  sensitiveRoute,
  SnapshotExclusions,
} from './recorder-snapshot';
import type {
  LiveCatalog,
  LiveEvent,
  LiveEventSink,
  LiveIdentity,
  LiveInvoke,
  LiveParent,
  LiveWatch,
} from '@/observability/transport/types';

const RATE_WINDOW_MS = 1000;

/** 只在根请求通过全部条件后计数。签名下游沿用上游决定，不再次抽样。 */
class Registration {
  claimed = false;
  private credit = 0;
  private windowEnd = 0;
  private accepted = 0;

  constructor(public rule: LiveWatch) {}

  accepts(now: number) {
    const { mode, sampleRate, maxRequestsPerSecond } = this.rule;
    if (mode === 'next') return !this.claimed;
    if (sampleRate && sampleRate < LIVE_WIRE.maxSampleRate) {
      this.credit += sampleRate;
      if (this.credit < LIVE_WIRE.maxSampleRate) return false;
      this.credit -= LIVE_WIRE.maxSampleRate;
    }
    if (!maxRequestsPerSecond) return true;
    if (now >= this.windowEnd) {
      this.windowEnd = now + RATE_WINDOW_MS;
      this.accepted = 0;
    }
    if (this.accepted >= maxRequestsPerSecond) return false;
    this.accepted++;
    return true;
  }
}

interface RequestTrace {
  registration: Registration;
  requestId: string;
  /** 已验签上游在本服务的 HTTP 节点，入口请求没有该节点。 */
  httpCallId?: string;
  snapshot?: RecorderSnapshot;
  outputs: boolean;
  parameters?: Record<string, unknown>;
  responseBody?: unknown;
  calls: number;
  dropped: number;
}

interface HttpScope {
  hide: boolean;
  traces: RequestTrace[];
  excluded?: SnapshotExclusions;
  sendParameters?: () => void;
  cleanup?: () => void;
  closed: boolean;
}

interface CallScope {
  http: HttpScope;
  /** HTTP 入口各有自己的上游，进入方法后共用本次实际调用的编号。 */
  callId?: string;
}

function elapsed(start: number) {
  return Math.round((performance.now() - start) * 1000) / 1000;
}

function link(trace: RequestTrace, parentId?: string): LiveParent {
  return {
    watchId: trace.registration.rule.id,
    requestId: trace.requestId,
    parentId: parentId ?? trace.httpCallId ?? '',
  };
}

/** 实时监听只负责生成事件。传输、签名及监听租期由运行时管理。 */
export class LiveRecorder {
  private readonly watches = new Map<string, Registration>();
  private readonly requests = new Set<HttpScope>();
  private readonly local = new AsyncLocalStorage<CallScope>();
  private readonly routes: RecorderRoutes;
  private readonly external: boolean;
  private readonly isLocal: boolean;

  constructor(
    private readonly identity: LiveIdentity,
    catalog: LiveCatalog,
    private readonly emit: LiveEventSink,
    options?: { local: boolean; requestPrefix?: string },
  ) {
    this.routes = new RecorderRoutes(identity.service, catalog.routes, options?.requestPrefix);
    this.isLocal = options?.local === true;
    this.external = this.isLocal || identity.proxy === true;
  }

  watch(rule: LiveWatch) {
    if (rule.expiresAt <= Date.now()) return;
    // 同一监听重发时不重新领取 next，也不打断尚未完成的调用。
    const previous = this.watches.get(rule.id);
    if (previous) previous.rule = rule;
    else this.watches.set(rule.id, new Registration(rule));
  }

  stop(id: string) {
    if (!this.watches.delete(id)) return;
    for (const http of this.requests) {
      if (!http.traces.some((trace) => this.active(trace))) this.close(http);
    }
  }

  dispose() {
    this.watches.clear();
    for (const http of this.requests) this.close(http);
    this.local.disable();
  }

  private close(http: HttpScope) {
    http.closed = true;
    this.requests.delete(http);
    http.excluded?.values.clear();
    http.traces = [];
    http.sendParameters = undefined;
    const cleanup = http.cleanup;
    http.cleanup = undefined;
    cleanup?.();
  }

  private active(trace: RequestTrace) {
    const { rule } = trace.registration;
    return this.watches.get(rule.id) === trace.registration && rule.expiresAt > Date.now();
  }

  private send(trace: RequestTrace, event: LiveEvent) {
    if (!this.active(trace)) return;
    try {
      const report = () =>
        this.emit(trace.registration.rule.id, { ...event, requestId: trace.requestId });
      // 本地 Hub 及其会话也可能被监听。上报时退出当前采集上下文，避免递归记录自身。
      if (this.isLocal) this.local.exit(report);
      else report();
    } catch {
      /* 上报失败不重试业务操作。 */
    }
  }

  readonly middleware: RequestHandler = (req, res, next) => {
    let scope: HttpScope | undefined;
    try {
      // 即使当前无监听也清除内部头，外部入口永远不接续客户端提供的标记。
      const parents = livePropagation.consume(req);
      if (this.watches.size) scope = this.start(req, res, this.external ? [] : parents);
    } catch {
      /* 采集初始化失败时跳过本次监听。 */
    }
    if (!scope) {
      // 同步分发的另一个 HTTP 请求也不能继承外层已命中的方法栈。
      if (this.watches.size && this.local.getStore())
        return this.local.exit(() => livePropagation.run([], next));
      return next();
    }
    const parents = scope.traces.map((trace) => link(trace));
    return this.local.run({ http: scope }, () => livePropagation.run(parents, next));
  };

  private start(req: Request, res: Response, parents: LiveParent[]): HttpScope | undefined {
    const match = this.routes.match(req);
    if (!match) return;
    const { route, params } = match;
    const hide = this.isLocal || sensitiveRoute(route.path);
    const { service, instanceId } = this.identity;
    const traceId = ContextService.getTrace()?.traceId;
    const userId = requestUser(req);
    const startedAt = Date.now();
    const started = performance.now();
    let excluded: SnapshotExclusions | undefined;
    let observeBody = false;
    const traces: RequestTrace[] = [];
    const parentsByWatch = new Map(parents.map((parent) => [parent.watchId, parent]));
    for (const registration of this.watches.values()) {
      const { rule } = registration;
      if (rule.expiresAt <= startedAt) continue;
      const parent = parentsByWatch.get(rule.id);
      if (
        !parent &&
        (rule.service !== service ||
          rule.routeId !== route.id ||
          (rule.instanceId && rule.instanceId !== instanceId) ||
          (rule.traceId && rule.traceId !== traceId) ||
          (rule.userId && rule.userId !== userId) ||
          !registration.accepts(startedAt))
      )
        continue;
      const outputs = rule.captureLevel === 'full';
      const snapshot =
        outputs || rule.captureLevel === 'inputs'
          ? new RecorderSnapshot(
              rule.maxSnapshotValuesPerCall,
              (excluded ??= new SnapshotExclusions()),
              hide,
            )
          : undefined;
      observeBody ||= outputs;
      traces.push({
        registration,
        requestId: parent?.requestId ?? randomUUID(),
        httpCallId: parent ? randomUUID() : undefined,
        snapshot,
        outputs,
        calls: parent ? 1 : 0,
        dropped: 0,
      });
    }
    if (!traces.length) return;
    if (excluded) {
      excluded.protectHeaders(req.headers);
      for (const item of [
        req,
        res,
        req.session,
        dataField(req.session, 'account'),
        req.currentAccount,
        dataField(req, 'sessionID'),
        dataField(req.session, 'id'),
      ])
        excluded.add(item);
    }

    const http: HttpScope = { traces, excluded, closed: false, hide };
    const finish = (aborted: boolean) => {
      if (http.closed) return;
      const durationMs = elapsed(started);
      const status = res.statusCode;
      http.sendParameters?.();
      let headers: unknown;
      try {
        if (observeBody) headers = res.getHeaders?.();
      } catch {
        /* 丢失响应头时仍发布结束状态。 */
      }
      try {
        for (const trace of traces) {
          if (!this.active(trace)) continue;
          const { parameters, responseBody, httpCallId, dropped } = trace;
          const responseHeaders = trace.outputs ? trace.snapshot?.headers(headers) : undefined;
          if (httpCallId) {
            this.send(trace, {
              type: 'leave',
              callId: httpCallId,
              durationMs,
              state: aborted || status >= 400 ? 'error' : 'ok',
              ...(trace.outputs
                ? {
                    result: { status, aborted, parameters, responseHeaders, responseBody, dropped },
                  }
                : parameters
                  ? { parameters }
                  : {}),
            });
          } else {
            this.send(trace, {
              type: 'end',
              status,
              durationMs,
              dropped,
              ...(parameters && { parameters }),
              ...(trace.outputs && { responseHeaders, responseBody }),
              aborted,
            });
          }
        }
      } finally {
        this.close(http);
      }
    };
    http.cleanup = observeResponse(
      req,
      res,
      observeBody
        ? (body) => {
            for (const trace of traces) {
              if (trace.outputs && trace.snapshot && this.active(trace)) {
                trace.responseBody =
                  this.isLocal && route.path.endsWith('/registry/overview')
                    ? trace.snapshot.overview(body)
                    : trace.snapshot.capture(body);
              }
            }
          }
        : undefined,
      finish,
    );
    this.requests.add(http);
    // Nest 的 body parser 和路径提取晚于中间件。首次业务方法执行前补发参数。
    if (excluded)
      http.sendParameters = () => {
        http.sendParameters = undefined;
        for (const trace of traces) {
          const { snapshot, parameters } = trace;
          if (!snapshot || !parameters || !this.active(trace)) continue;
          const path = dataField(req, 'params');
          const body = dataField(req, 'body');
          trace.parameters = {
            ...parameters,
            ...(path !== undefined && parameters.path === undefined
              ? { path: snapshot.capture(path) }
              : {}),
            ...(body !== undefined && parameters.body === undefined
              ? { body: snapshot.capture(body) }
              : {}),
          };
          if (!trace.httpCallId)
            this.send(trace, { type: 'requestParams', parameters: trace.parameters });
        }
      };
    let query: unknown;
    try {
      if (excluded && !hide) query = req.query;
    } catch {
      /* 查询参数异常由应用处理。 */
    }
    for (const trace of traces) {
      const { snapshot, httpCallId, registration } = trace;
      const requestHeaders = snapshot?.headers(req.headers);
      if (snapshot)
        trace.parameters = {
          query: snapshot.capture(query),
          path: snapshot.capture(params),
          body: snapshot.capture(dataField(req, 'body')),
        };
      if (httpCallId) {
        this.send(trace, {
          type: 'enter',
          callId: httpCallId,
          parentId: parentsByWatch.get(registration.rule.id)!.parentId || null,
          startedAt,
          node: {
            id: service + ':http:' + route.id,
            name: route.method + ' ' + route.path,
            file: route.file,
            line: route.line,
            service,
          },
          ...(snapshot && { args: { requestHeaders, parameters: trace.parameters } }),
        });
      } else {
        registration.claimed = true;
        this.send(trace, {
          type: 'request',
          service,
          instanceId,
          traceId,
          userId,
          routeId: route.id,
          method: req.method,
          path: route.path,
          startedAt,
          ...(snapshot && { requestHeaders, parameters: trace.parameters }),
        });
      }
    }
    return http;
  }

  readonly invoke: LiveInvoke = (node, args, run) => {
    if (!this.watches.size) return run();
    const scope = this.local.getStore();
    if (!scope || scope.http.closed) return run();
    const { http } = scope;
    http.sendParameters?.();
    const calls: { trace: RequestTrace; snapshot?: RecorderSnapshot }[] = [];
    const parents: LiveParent[] = [];
    let callId: string | undefined;
    const startedAt = Date.now();
    for (const trace of http.traces) {
      if (!this.active(trace)) continue;
      const rule = trace.registration.rule;
      if (rule.maxCallsPerRequest > 0 && trace.calls >= rule.maxCallsPerRequest) {
        trace.dropped++;
        continue;
      }
      callId ??= randomUUID();
      trace.calls++;
      const snapshot =
        trace.snapshot &&
        http.excluded &&
        new RecorderSnapshot(
          rule.maxSnapshotValuesPerCall,
          http.excluded,
          http.hide ||
            sensitiveMethod(node.name) ||
            (this.identity.proxy === true &&
              args.some((arg) => typeof arg === 'string' && arg.includes('?'))),
        );
      this.send(trace, {
        type: 'enter',
        startedAt,
        callId,
        parentId: scope.callId ?? trace.httpCallId ?? null,
        node,
        ...(snapshot && { args: snapshot.capture(args) }),
      });
      calls.push({ trace, snapshot: trace.outputs ? snapshot : undefined });
      parents.push(link(trace, callId));
    }
    if (!callId) return livePropagation.run([], run);
    const start = performance.now();
    const finish = (state: 'ok' | 'error', value?: unknown) => {
      if (http.closed) return;
      const durationMs = elapsed(start);
      for (const { trace, snapshot } of calls) {
        if (!this.active(trace)) continue;
        // 业务异常可能含完整 SQL、连接串、headers 或栈，只记录失败状态。
        const result = !snapshot
          ? undefined
          : state === 'error'
            ? '[Error]'
            : this.isLocal && /^Registry(?:Controller|Service)\.getOverview$/.test(node.name)
              ? snapshot.overview(value)
              : snapshot.capture(value);
        this.send(trace, { type: 'leave', callId, durationMs, state, ...(snapshot && { result }) });
      }
    };
    let result: unknown;
    try {
      result = this.local.run({ http, callId }, () => livePropagation.run(parents, run));
    } catch (error) {
      finish('error');
      throw error;
    }
    if (types.isPromise(result)) {
      // 旁路观察原生 Promise，不替换返回对象，也不触发任意 thenable 的 getter。
      try {
        Promise.prototype.then.call(
          result,
          (value: unknown) => finish('ok', value),
          () => finish('error'),
        );
      } catch {
        /* 特殊 Promise 子类无法附加观察者，仍原样返回。 */
      }
    } else finish('ok', result);
    return result;
  };
}
