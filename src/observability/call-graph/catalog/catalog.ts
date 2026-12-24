import { readFileSync } from 'node:fs';
import { RequestMethod, Scope, type INestApplication } from '@nestjs/common';
import { METHOD_METADATA, MODULE_PATH, PATH_METADATA } from '@nestjs/common/constants';
import { ModulesContainer } from '@nestjs/core';
import type { InstanceWrapper } from '@nestjs/core/injector/instance-wrapper';
import {
  graphFrom,
  linkCatalogMethods,
  type CatalogMethod,
  type CatalogOwner,
} from './catalog-graph';
import { canObserveMethod, canObserveRoute, canObserveType } from './catalog-policy';
import { rememberCredentialPositions } from '../credentials';
import { liveTypeFile } from './catalog-source';
import { methodSource } from '@/observability/tracing/method-source';
import type {
  LiveCatalog,
  LiveGraph,
  LiveInvoke,
  LiveNode,
  LiveRouteHint,
} from '@/observability/transport/types';

const catalogs = new WeakMap<INestApplication, LiveCatalog>();

function paths(value: string | string[] | undefined): string[] {
  return Array.isArray(value) ? value : [value ?? ''];
}

function joinPath(...parts: string[]): string {
  return (
    '/' +
    parts
      .flatMap((part) => part.split('/'))
      .filter(Boolean)
      .join('/')
  );
}

// 只读 SDK 已加载的业务文件，不重新扫描或执行项目。产物不可读时仍能发现方法和调用边。
function readArtifact(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function wrap(
  instance: object,
  name: string,
  descriptor: PropertyDescriptor,
  node: LiveNode,
  invoke: LiveInvoke,
): boolean {
  const original = descriptor.value;
  const wrapped = new Proxy(original, {
    apply(target, receiver, args) {
      return invoke(node, args, () => Reflect.apply(target, receiver, args));
    },
  });
  // Nest 路由枚举取原型上的装饰器，权限守卫、拦截器与 RemoteCall 则会读实例函数。
  for (const key of Reflect.getOwnMetadataKeys(original)) {
    Reflect.defineMetadata(key, Reflect.getOwnMetadata(key, original), wrapped);
  }
  return Reflect.defineProperty(instance, name, { ...descriptor, value: wrapped });
}

/** Nest 也会绑定从父控制器继承的路由。优先子类定义，不包装父类原型。 */
function methods(prototype: object, controller: boolean) {
  const found = new Map<string, PropertyDescriptor>();
  for (
    let current = prototype;
    current && current !== Object.prototype;
    current = Object.getPrototypeOf(current)
  ) {
    for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(current))) {
      if (found.has(name)) continue;
      if (
        current !== prototype &&
        (typeof descriptor.value !== 'function' ||
          !Reflect.hasMetadata(METHOD_METADATA, descriptor.value))
      )
        continue;
      found.set(name, descriptor);
    }
    if (!controller) break;
  }
  return found;
}

class CatalogBuilder {
  readonly catalog: LiveCatalog = { routes: [], warnings: [], graphs: {} };
  private readonly owners = new Map<object, CatalogOwner>();
  private readonly classes = new Map<string, number>();
  private readonly handlers = new Map<string, CatalogMethod | null>();
  private readonly roots = new Map<string, CatalogMethod>();

  constructor(
    private readonly service: string,
    private readonly prefix: string,
    private readonly invoke: LiveInvoke,
  ) {}

  scan(modules: ModulesContainer, hints: readonly LiveRouteHint[]): LiveCatalog {
    for (const module of modules.values()) {
      const modulePath =
        Reflect.getMetadata(MODULE_PATH + modules.applicationId, module.metatype) ??
        Reflect.getMetadata(MODULE_PATH, module.metatype);
      for (const wrapper of module.controllers.values()) {
        this.discover(wrapper, paths(modulePath));
      }
      for (const wrapper of module.providers.values()) this.discover(wrapper);
    }
    for (const hint of hints) {
      const method = hint.method.toUpperCase();
      if (!canObserveRoute(this.service, method, hint.path)) continue;
      const handler = this.handlers.get(hint.controller + '.' + hint.handler);
      if (!handler || typeof RequestMethod[method] !== 'number') {
        this.catalog.warnings.push('未找到唯一业务方法，已跳过 ' + method + ' ' + hint.path);
        continue;
      }
      this.addRoute(method, hint.path, handler);
    }

    linkCatalogMethods(this.owners);
    const graphs = new Map<CatalogMethod, LiveGraph>();
    for (const [id, root] of this.roots) {
      const graph = graphs.get(root) ?? graphFrom(root);
      graphs.set(root, graph);
      this.catalog.graphs[id] = graph;
    }
    return this.catalog;
  }

  private discover(wrapper: InstanceWrapper, modulePaths?: string[]): void {
    const type = wrapper.metatype;
    if (
      !type ||
      wrapper.isAlias ||
      wrapper.isFactory ||
      (!modulePaths && !canObserveType(type.name))
    )
      return;
    const file = liveTypeFile(type) ?? '';
    const scoped = wrapper.scope === Scope.TRANSIENT || !wrapper.isDependencyTreeStatic();
    if (!modulePaths && (!file || scoped)) return;
    // 请求作用域没有可安全包装的单例，仍提供完整的入口目录和 HTTP 计时。
    const instance: object = scoped ? {} : wrapper.instance;
    if (!instance || this.owners.has(instance)) return;

    const count = (this.classes.get(type.name) ?? 0) + 1;
    this.classes.set(type.name, count);
    const className = count === 1 ? type.name : type.name + '#' + count;
    const owner: CatalogOwner = { instance, methods: new Map() };
    this.owners.set(instance, owner);
    const artifact = readArtifact(file);
    for (const [name, descriptor] of methods(type.prototype, !!modulePaths)) {
      if (typeof descriptor.value !== 'function') continue;
      const routeMethod: RequestMethod | undefined = modulePaths
        ? Reflect.getMetadata(METHOD_METADATA, descriptor.value)
        : undefined;
      const method = routeMethod === undefined ? undefined : RequestMethod[routeMethod];
      if (!method && (scoped || !canObserveMethod(type.name, name))) continue;
      const routePaths: string[] = [];
      if (method && modulePaths) {
        for (const base of modulePaths) {
          for (const controller of paths(Reflect.getMetadata(PATH_METADATA, type))) {
            for (const segment of paths(Reflect.getMetadata(PATH_METADATA, descriptor.value))) {
              const path = joinPath(this.prefix, base, controller, segment);
              if (canObserveRoute(this.service, method, path)) routePaths.push(path);
            }
          }
        }
        if (routePaths.length === 0) continue;
      }

      const source = methodSource(descriptor.value);
      const offset = artifact ? artifact.indexOf(source) : -1;
      const qualified = className + '.' + name;
      const node: LiveNode = {
        id: this.service + ':' + qualified,
        name: qualified,
        service: this.service,
        file,
        line: offset < 0 ? 0 : artifact.slice(0, offset).split('\n').length,
      };
      const wrapped =
        !scoped &&
        !Object.hasOwn(instance, name) &&
        Object.isExtensible(instance) &&
        wrap(instance, name, descriptor, node, this.invoke);
      if (wrapped) rememberCredentialPositions(node, source);
      if (!wrapped && !method) continue;
      const entry: CatalogMethod = { node, source, targets: new Set() };
      owner.methods.set(name, entry);
      const key = type.name + '.' + name;
      this.handlers.set(key, this.handlers.has(key) ? null : entry);
      if (method) for (const path of routePaths) this.addRoute(method, path, entry);
    }
  }

  private addRoute(method: string, path: string, root: CatalogMethod): void {
    const id = method + ' ' + path;
    if (this.roots.has(id)) {
      if (this.roots.get(id) !== root) this.catalog.warnings.push('发现重复入口，保留首个 ' + id);
      return;
    }
    this.roots.set(id, root);
    const { file, line } = root.node;
    this.catalog.routes.push({ id, method, path, file, line });
  }
}

/** 在 Nest 绑定请求回调前安装。每个 app 独立构建一次，不修改共享类的原型。 */
export function buildLiveCatalog(
  app: INestApplication,
  service: string,
  prefix: string,
  routes: readonly LiveRouteHint[],
  invoke: LiveInvoke,
): LiveCatalog {
  const existing = catalogs.get(app);
  if (existing) return existing;
  const catalog = new CatalogBuilder(service, prefix, invoke).scan(
    app.get(ModulesContainer),
    routes,
  );
  catalogs.set(app, catalog);
  return catalog;
}
