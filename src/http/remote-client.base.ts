// axios-client.base.ts
import axios from 'axios';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { getRemoteCallMetadata } from './remote-call.decorator';
import { getRemoteServiceMeta, type RemoteServiceOptions } from './remote-service.decorator';
import { RemoteRetryPolicy } from './remote-retry.policy';
import { ContextService } from '../context/context.service';
import { ProjectException, RemoteException } from '@/exception/global.exception';
import { DEFAULT_REMOTE_TIMEOUT } from '@/constants/http.constants';
import { RegistryClientService } from '@/client/registry-client.service';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { z } from 'zod';
import { getConfig } from '@/config-center';
import { ConfigKeys } from '@/config/keys';
import { AxiosError, Method } from 'axios';
import { ResponseUtil } from '@/util/response.util';
import { ServiceAddressUtil } from '@/util/service-address.util';
import { PRODUCTION_NODE_ENV } from '@/constants/registry.constants';
import { TraceLogger } from '../logger/trace-logger';
import { LIVE_CONTEXT_HEADER } from '../live/propagation';

const logger = new Logger('RemoteClientBase');
const traceLogger = new TraceLogger('RemoteClientBase');

@Injectable()
export class RemoteClientBase {
  self: this;

  @Optional()
  @Inject(RegistryClientService)
  private readonly registryClient?: RegistryClientService;

  constructor() {
    this.self = this._initProxy(this);
  }
  _initProxy<T extends object>(instance: T): T {
    const service = getRemoteServiceMeta(instance);
    const { name, url: fixedUrl } = service;
    if (!name && !fixedUrl) throw new ProjectException(`@RemoteService 必须指定 name 或 url`);

    return new Proxy(instance, {
      get: (target, prop: string) => {
        const metadata = getRemoteCallMetadata<T>(target, prop);
        if (!metadata) throw new ProjectException('装饰器异常');

        return (...args: any[]) =>
          ContextService.withTrace(() => this.invoke(service, metadata, args));
      },
    });
  }
  private async invoke(
    service: RemoteServiceOptions,
    call: ReturnType<typeof getRemoteCallMetadata>,
    args: any[],
  ) {
    const { finalPath, queryString, remainingData } = formatPathWithParams(
      call.path,
      args,
      call.method,
    );
    const absolute = /^https?:\/\//i.test(finalPath);
    const internal = !!service.name && !absolute;
    const protectedWrite = internal && call.retry === 'idempotent-write';
    const canRetry =
      internal &&
      (call.retry === 'read' ||
        (protectedWrite && getConfig<boolean>(ConfigKeys.RemoteWriteRetryEnabled, false, false)));
    const policy = new RemoteRetryPolicy(canRetry);
    const headers = filterForwardHeaders(ContextService.getOptionalReq()?.headers ?? {});
    const operationKey = internal ? ContextService.takeOperationKey() : undefined;
    if (protectedWrite) headers['Idempotency-Key'] = operationKey ?? randomUUID();
    else if (operationKey && !call.retry) headers['x-operation-id'] = operationKey;
    const fixedBase =
      getConfig<string>(ConfigKeys.NodeEnv, '', false) !== PRODUCTION_NODE_ENV && service.url;
    const rpc = internal ? { service: service.name!, fixedUrl: fixedBase || undefined } : undefined;
    const getBase = absolute
      ? () => ''
      : fixedBase
        ? () => fixedBase
        : this.createServiceUrlSelector(service.name!);
    const tried = new Set<string>();
    const timeout =
      call.timeout === 0
        ? undefined
        : call.timeout && call.timeout > 0
          ? call.timeout * 1000
          : DEFAULT_REMOTE_TIMEOUT;
    let url = '';
    let lastError: unknown;
    let limits = policy.requestLimits(timeout);
    for (let attempt = 1; limits; attempt += 1) {
      const base = getBase(tried);
      tried.add(base);
      url = (absolute ? finalPath : ServiceAddressUtil.join(base, finalPath)) + (queryString ?? '');
      const trace = ContextService.createOutboundTrace(
        `${call.method} ${service.name ?? 'remote'}`,
        rpc,
      );
      const parentSpanId = ContextService.getTrace()?.spanId;
      const methodTraceParent = ContextService.getMethodTraceParentId();
      const absoluteOrigin = absolute ? new URL(url).origin : undefined;
      const logContext = {
        service: service.name,
        target: absoluteOrigin ?? traceRpcTarget(base),
        method: call.method,
        route: traceRpcRoute(call.path, absoluteOrigin),
        attempt,
        traceId: trace.traceId,
        spanId: trace.spanId,
        parentSpanId,
        startedAtMs: Date.now(),
        ...(methodTraceParent ? { traceMethodRpc: true } : {}),
      };
      const startedAt = performance.now();
      try {
        const response = await axios.request({
          url,
          method: call.method,
          data: remainingData,
          headers: { ...headers, ...trace.headers },
          // 一跳一签。保留原有跳转策略，重定向目标不得继承内部关联。
          ...(trace.headers[LIVE_CONTEXT_HEADER] ? { beforeRedirect: stripLiveHeader } : {}),
          // 避免重定向把幂等键或显式操作身份带到其他目标。
          ...(call.retry === 'idempotent-write' || operationKey ? { maxRedirects: 0 } : {}),
          ...limits,
        });
        trace.end();
        traceLogger.log({
          ...logContext,
          message: '远程调用完成',
          status: response.status,
          durationMs: Math.round(performance.now() - startedAt),
          outcome: 'succeeded',
        });
        return service.res ? response : response.data;
      } catch (error: unknown) {
        trace.end(error);
        lastError = error;
        const waitMs = policy.nextDelay(error, attempt);
        traceLogger.log({
          ...logContext,
          outcome: 'failed',
          message: '远程调用失败',
          durationMs: Math.round(performance.now() - startedAt),
          retryDelayMs: waitMs,
          status: axios.isAxiosError(error) ? error.response?.status : undefined,
        });
        if (waitMs === undefined) break;
        await delay(waitMs);
        limits = policy.requestLimits(timeout);
      }
    }
    if (axios.isAxiosError(lastError)) handleAxiosError(lastError, call.method, url);
    throw new RemoteException(
      `远程调用异常 [${call.method} ${url}] - ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
  }

  getServiceUrl(serviceName: string, tried?: ReadonlySet<string>): string {
    return this.createServiceUrlSelector(serviceName)(tried);
  }

  private createServiceUrlSelector(serviceName: string) {
    const registryClient = this.registryClient;
    if (!registryClient) throw new ProjectException(`未配置服务注册客户端，无法使用服务发现功能`);
    return (tried?: ReadonlySet<string>): string => {
      const instance = registryClient.selectInstance(serviceName, { requireFresh: true, tried });
      if (!instance) throw new RemoteException(`未发现可用的服务实例: ${serviceName}`);
      return ServiceAddressUtil.instanceUrl(instance);
    };
  }
  async safeCall<T>(
    remoteCall: Promise<ResponseUtil<T>>,
    schema: z.ZodType<T>,
  ): Promise<ResponseUtil<T>> {
    const res = await remoteCall;
    res.data = validateResponse(res.data, schema);
    return res;
  }
}

function traceRpcTarget(base: string): string | undefined {
  try {
    const { origin, pathname, protocol } = new URL(base);
    if (protocol === 'http:' || protocol === 'https:') {
      return pathname === '/' ? origin : origin + pathname;
    }
  } catch {
    // 不输出无法安全解析的配置地址，也不影响实际请求。
  }
}

function traceRpcRoute(template: string, origin?: string): string {
  const path = template.replace(/^https?:\/\/[^/?#]+/i, '').split(/[?#]/, 1)[0];
  // 用声明的路由保留占位符，避免记录实际业务参数。
  return (origin ?? '') + (path || '/');
}

function validateResponse<T>(data: unknown, schema: z.ZodType<T>): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    logger.error(`响应结构不符合预期: ${JSON.stringify(result.error.format())}`);
    throw new RemoteException('响应结构校验失败');
  }
  return result.data;
}
export function formatPathWithParams(
  path: string,
  args: any[],
  method: string,
): {
  finalPath: string;
  queryString?: string;
  remainingData?: any;
} {
  // 绝对地址的端口与 IPv6 主机都可能包含冒号，只有路由部分使用占位符。
  const route = path.replace(/^https?:\/\/[^/?#]+/i, '');
  const paramMatches = Array.from(route.matchAll(/:([a-zA-Z0-9_]+)/g));
  const paramKeys = paramMatches.map((m) => m[1]);

  let finalPath = path;
  let queryString = '';
  let remainingData: any = undefined;

  const isSingleObjectArg = args.length === 1 && typeof args[0] === 'object' && args[0] !== null;

  if (isSingleObjectArg) {
    const rawArg = args[0] as Record<string, string>;
    const usedKeys = new Set<string>();
    const query: Record<string, string> = {};
    const body: Record<string, any> = {};

    // 替换路径参数
    for (const key of paramKeys) {
      if (!(key in rawArg)) {
        throw new Error(`Missing value for path parameter ':${key}'`);
      }
      finalPath = finalPath.replace(`:${key}`, encodeURIComponent(rawArg[key]));
      usedKeys.add(key);
    }

    // 处理剩余字段
    for (const [k, v] of Object.entries(rawArg)) {
      if (!usedKeys.has(k)) {
        if (method.toUpperCase() === 'GET') {
          query[k] = String(v);
        } else {
          body[k] = v;
        }
      }
    }

    if (Object.keys(query).length > 0) {
      queryString = '?' + new URLSearchParams(query).toString();
    }
    if (Object.keys(body).length > 0) {
      remainingData = body;
    }
  } else {
    // 非对象参数，按顺序替换
    if (args.length < paramKeys.length) {
      throw new Error(`Expected at least ${paramKeys.length} arguments`);
    }

    paramKeys.forEach((key, index) => {
      finalPath = finalPath.replace(`:${key}`, encodeURIComponent(args[index] as string));
    });
  }

  return {
    finalPath,
    queryString,
    remainingData,
  };
}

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

function stripLiveHeader({ headers }: { headers?: Record<string, unknown> }) {
  if (!headers) return;
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase() === LIVE_CONTEXT_HEADER) delete headers[name];
  }
}

function filterForwardHeaders(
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

export function handleAxiosError(error: AxiosError, method: Method, url: string): never {
  if (error.response) {
    // 服务端返回错误响应 (4xx/5xx)
    throw new RemoteException(
      `远程调用失败 [${method.toUpperCase()} ${url}] - ` +
        `状态码: ${error.response.status}, ` +
        `响应: ${JSON.stringify(error.response.data)}`,
    );
  } else if (error.code === 'ECONNABORTED') {
    // 请求超时
    throw new RemoteException(
      `远程调用超时 [${method.toUpperCase()} ${url}] - ` +
        `请求超过 ${error.config?.timeout ?? '未知'}ms 未收到响应`,
    );
  } else if (error.request) {
    // 请求已发出但没有收到响应
    throw new RemoteException(
      `远程调用无响应 [${method.toUpperCase()} ${url}] - ` +
        `请求已发送但未收到响应，可能是网络问题或服务不可达`,
    );
  } else {
    // 其它错误（配置错误、序列化错误等）
    throw new RemoteException(`远程调用异常 [${method.toUpperCase()} ${url}] - ${error.message}`);
  }
}
