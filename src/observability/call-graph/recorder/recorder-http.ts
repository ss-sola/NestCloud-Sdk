import type { Request, Response } from 'express';
import { canObserveRoute } from '../catalog/catalog-policy';
import { dataField } from './recorder-snapshot';
import type { LiveRoute } from '@/observability/transport/types';

interface Match {
  route: LiveRoute;
  params?: Record<string, string>;
}

/** 中间件早于 Express 路由执行，仅识别目录中已公开的路径与单段参数模板。 */
export class RecorderRoutes {
  private readonly exact = new Map<string, LiveRoute>();
  private readonly dynamic: { route: LiveRoute; parts: string[] }[] = [];
  constructor(
    private readonly service: string,
    routes: LiveRoute[],
    private readonly prefix?: string,
  ) {
    for (const route of routes) {
      if (!canObserveRoute(service, route.method, route.path)) continue;
      const path = route.path.replace(/\/$/, '') || '/';
      if (path.includes('/:')) this.dynamic.push({ route, parts: path.split('/') });
      else this.exact.set(route.method + ' ' + path, route);
    }
  }

  match(req: Request): Match | undefined {
    let path = (req.originalUrl || req.url).split('?', 1)[0].replace(/\/$/, '') || '/';
    if (this.prefix && path.startsWith(this.prefix + '/')) path = path.slice(this.prefix.length);
    const method = req.method.toUpperCase();
    if (path.includes('%')) {
      try {
        path = decodeURI(path);
      } catch {
        return;
      }
    }
    if (!canObserveRoute(this.service, method, path)) return;
    const route = this.exact.get(method + ' ' + path) ?? this.exact.get('ALL ' + path);
    if (route) return { route };
    if (!this.dynamic.length) return;
    const actual = path.split('/');
    for (const candidate of this.dynamic) {
      const { route, parts } = candidate;
      if ((route.method !== method && route.method !== 'ALL') || parts.length !== actual.length)
        continue;
      const params: Record<string, string> = Object.create(null);
      if (
        parts.every((part, index) => {
          if (!part.startsWith(':')) return actual[index] === part;
          if (!actual[index]) return false;
          params[part.slice(1)] = actual[index];
          return true;
        })
      )
        return { route, params };
    }
  }
}

/** 不使用客户端自报的身份头，也不把 session.id 当作用户 ID。 */
export function requestUser(req: Request) {
  const session = req.session;
  for (const account of [dataField(session, 'account'), req.currentAccount, session]) {
    const id =
      dataField(account, 'accountId') ??
      dataField(account, 'userId') ??
      (account === session ? undefined : dataField(account, 'id'));
    if (typeof id === 'number' && Number.isSafeInteger(id)) return String(id);
    if (typeof id === 'string' && /^[\w.@-]{1,128}$/.test(id)) return id;
  }
}

/** 仅截取 Express 结构化响应，不读取请求流或拦截 write/end。 */
export function observeResponse(
  req: Request,
  res: Response,
  onBody: ((value: unknown) => void) | undefined,
  onDone: (aborted: boolean) => void,
) {
  let completed = false;
  let captured = false;
  const json = onBody && res.json;
  const send = onBody && res.send;
  const hadJson = onBody && Object.hasOwn(res, 'json');
  const hadSend = onBody && Object.hasOwn(res, 'send');

  function inspect(body: unknown) {
    if (captured || completed) return;
    captured = true;
    try {
      onBody?.(body);
    } catch {
      /* 快照失败不干扰原始响应。 */
    }
  }
  const wrappedJson: Response['json'] = function (this: Response, body?: unknown) {
    inspect(body);
    return Reflect.apply(json!, this, arguments);
  };
  const wrappedSend: Response['send'] = function (this: Response, body?: unknown) {
    if (
      body === null ||
      typeof body === 'object' ||
      typeof body === 'boolean' ||
      typeof body === 'number'
    )
      inspect(body);
    return Reflect.apply(send!, this, arguments);
  };

  function cleanup() {
    if (completed) return;
    completed = true;
    res.off('finish', finish);
    res.off('close', close);
    req.off?.('aborted', abort);
    if (json && res.json === wrappedJson) {
      if (hadJson) res.json = json;
      else Reflect.deleteProperty(res, 'json');
    }
    if (send && res.send === wrappedSend) {
      if (hadSend) res.send = send;
      else Reflect.deleteProperty(res, 'send');
    }
  }
  function complete(aborted: boolean) {
    if (completed) return;
    try {
      cleanup();
      onDone(aborted);
    } catch {
      /* 客户端断开或遥测异常时仍由原框架处理响应。 */
    }
  }
  function finish() {
    complete(false);
  }
  function close() {
    complete(!res.writableFinished);
  }
  function abort() {
    complete(true);
  }
  try {
    res.once('finish', finish);
    res.once('close', close);
    req.once?.('aborted', abort);
    if (typeof json === 'function') res.json = wrappedJson;
    if (typeof send === 'function') res.send = wrappedSend;
  } catch (error) {
    cleanup();
    throw error;
  }
  return cleanup;
}
