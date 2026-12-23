/** 目录发现、网关提示与请求命中共用的边界，不能由手工路由放宽。 */
const HIDDEN_ROUTES =
  /\/(?:_?internal|private|call-graph|trace-logs?|observability|control-plane|config(?:s|-files|-center)?|auth(?:entication)?|login(?:-logs)?|logout|sign-?in|sign-?out)(?:\/|$)/i;
const CREDENTIAL_ROUTES =
  /(?:password|credential|secret|token|(?:api|access|private|signing)[-_]?key|(?:rotate|reset|update|change)[-_]?key)/i;
const REGISTRY_READ = /\/registry\/(?:all|overview|services|audits|monitor)\/?$/i;
const ACCOUNT_WRITE = /\/accounts?(?:\/(?!roles\/?$)[^/]*)?\/?$/i;

export function canObserveRoute(service: string, method: string, path: string): boolean {
  if (
    !path.startsWith('/') ||
    /[?#%\\\s]|\/\/|\/\.{1,2}(?:\/|$)/.test(path) ||
    HIDDEN_ROUTES.test(path) ||
    CREDENTIAL_ROUTES.test(path)
  ) {
    return false;
  }
  const verb = method.toUpperCase();
  if (service === 'config-service') return verb === 'GET' && REGISTRY_READ.test(path);
  // 新建、编辑账号表单也可能携带密码。角色授权使用单独的表单。
  return !(['POST', 'PUT', 'PATCH', 'ALL'].includes(verb) && ACCOUNT_WRITE.test(path));
}

const EXCLUDED_TYPES =
  /(?:Guard|Pipe|Interceptor|Filter|Middleware|Module|Strategy)$|^(?:CallGraph|LiveSession|Observability|ControlPlane|TraceLog|ConfigFile|ConfigVersion|RagConfig|Auth|LoginLog|ServiceMonitorFetch)/;
const LIFECYCLE = new Set([
  'constructor',
  'onModuleInit',
  'onModuleDestroy',
  'onApplicationBootstrap',
  'afterApplicationBootstrap',
  'beforeApplicationShutdown',
  'onApplicationShutdown',
  'canActivate',
  'intercept',
  'configure',
  'then',
  'toJSON',
  'toString',
  'valueOf',
]);

export function canObserveType(name: string): boolean {
  return name.length > 0 && !EXCLUDED_TYPES.test(name);
}

export function canObserveMethod(type: string, name: string): boolean {
  if (
    LIFECYCLE.has(name) ||
    /password|credentials?|secret|apiKey|privateKey|rotateKey|accessToken|refreshToken|login|logout/i.test(
      name,
    )
  )
    return false;
  return (
    type !== 'AccountService' ||
    !['createItem', 'updateItem', 'refreshSession', 'validateSession'].includes(name)
  );
}
