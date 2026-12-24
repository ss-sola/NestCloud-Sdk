/** 仅校验模板语法。是否展示快照由采集层另行处理。 */
export function canObserveRoute(_service: string, _method: string, path: string): boolean {
  return path.startsWith('/') && !/[?#%\\\s]|\/\/|\/\.{1,2}(?:\/|$)/.test(path);
}

const EXCLUDED_TYPES = /(?:Guard|Pipe|Interceptor|Filter|Middleware|Module|Strategy)$/;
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

export function canObserveMethod(_type: string, name: string): boolean {
  return !LIFECYCLE.has(name);
}
