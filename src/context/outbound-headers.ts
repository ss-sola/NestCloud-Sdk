import { AsyncLocalStorage } from 'node:async_hooks';

export const LIVE_CONTEXT_HEADER = 'x-nest-live-context';

export interface LiveRpcTarget {
  service: string;
  fixedUrl?: string;
}

type OutboundHeaderWriter = (headers: Record<string, string>, rpc?: LiveRpcTarget) => void;

/** 调用方只提供当前异步作用域的出站写入函数，业务上下文不依赖采集器或签名协议。 */
export const outboundHeaders = new AsyncLocalStorage<OutboundHeaderWriter>();
