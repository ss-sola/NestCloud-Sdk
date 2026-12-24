import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { join } from 'node:path';
import {
  Controller,
  Get,
  Inject,
  Injectable,
  Module,
  Param,
  Post,
  Put,
  Scope,
  SetMetadata,
  type INestApplication,
} from '@nestjs/common';
import { MODULE_PATH } from '@nestjs/common/constants';
import { NestFactory } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TraceMethod } from '@/observability/tracing/trace-method.decorator';
import { getRemoteCallMetadata, RemoteCall } from '@/http/decorators/remote-call.decorator';
import { buildLiveCatalog } from '@/observability/call-graph/catalog/catalog';
import { canObserveRoute } from '@/observability/call-graph/catalog/catalog-policy';
import { recordLiveType } from '@/observability/call-graph/catalog/catalog-source';
import type { LiveInvoke, LiveRouteHint } from '@/observability/transport/types';
import { scanAutoRegister } from '@/bootstrap/auto-register';

const apps: INestApplication[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function makeApp(types: Function[], root: new () => unknown) {
  for (const type of types) {
    recordLiveType(type, join(process.cwd(), 'dist', 'modules', type.name + '.js'));
  }
  const app = await NestFactory.create(root, { logger: false, abortOnError: false });
  apps.push(app);
  app.setGlobalPrefix('api');
  return app;
}

function record() {
  const calls: Array<{ id: string; args: unknown[] }> = [];
  const invoke: LiveInvoke = (node, args, run) => {
    calls.push({ id: node.id, args });
    return run();
  };
  return { invoke, calls };
}

const secretGetter = vi.fn(() => {
  throw new Error('不应在扫描时执行 getter');
});

@Injectable()
class TestService {
  #count = 0;
  readonly promise = Promise.resolve('ok');
  readonly failure = new Error('failed');
  get count() {
    return this.#count;
  }
  get dynamic() {
    return secretGetter();
  }
  onModuleInit() {
    this.#count = 0;
  }

  @TraceMethod()
  read(value: string) {
    this.#count++;
    return this.format(value);
  }

  format(value: string) {
    return 'item-' + value;
  }
  promised() {
    return this.promise;
  }
  fail(): never {
    throw this.failure;
  }
  reject() {
    return Promise.reject(this.failure);
  }
  @RemoteCall('/file/detail', 'GET')
  client() {
    return this.promised();
  }
  recurse(n: number): number {
    return n > 0 ? this.recurse(n - 1) : n;
  }
}

@Injectable()
class UnscannedService {
  helper() {
    return 'third-party';
  }
}

@Injectable({ scope: Scope.REQUEST })
class RequestService {
  helper() {
    return 'request';
  }
}

class FrameworkBase {
  @Get('base')
  inherited() {
    return 'base';
  }
}

@Controller(['items', 'catalog'])
class ItemController extends FrameworkBase {
  constructor(@Inject(TestService) private readonly items: TestService) {
    super();
  }

  @SetMetadata('permission', 'items.view')
  @Get(['find/:id', '/by/:id'])
  find(@Param('id') id: string) {
    const text = 'this.items.fail()';
    return text ? this.items.read(id) : this.items.read('none');
  }

  @Get('dynamic')
  runDynamic() {
    const action = 'format';
    return this.items[action]('runtime');
  }

  @Get('cycle')
  cycle() {
    return this.items.recurse(2);
  }

  @Post('password')
  sensitive() {
    return 'hidden';
  }
}

@Module({
  controllers: [ItemController],
  providers: [TestService, UnscannedService, RequestService],
})
class BusinessModule {}
Reflect.defineMetadata(MODULE_PATH, 'v2/', BusinessModule);

function makeBusinessApp() {
  return makeApp([ItemController, TestService, RequestService], BusinessModule);
}

describe('原实例目录', () => {
  it('自动注册会将扫描到的业务类关联到相对文件，目录无需另传类清单', async () => {
    @Injectable()
    class ScannedService {
      list() {
        return [];
      }
    }
    @Controller('scanned')
    class ScannedController {
      constructor(@Inject(ScannedService) private readonly service: ScannedService) {}
      @Get()
      items() {
        return this.service.list();
      }
    }
    // 用当前包内文件承载本次测试的模块导出，保持真正的 glob 和动态导入流程。
    vi.doMock('@/observability/call-graph/catalog/catalog-graph', () => ({
      ScannedController,
      ScannedService,
    }));
    try {
      const { controllers, providers } = await scanAutoRegister(
        'src/observability/call-graph/catalog/catalog-graph.ts',
      );
      @Module({ controllers, providers })
      class ScannedModule {}
      const app = await makeApp([], ScannedModule);
      const catalog = buildLiveCatalog(app, 'system-service', 'api', [], record().invoke);
      expect(catalog.routes).toMatchObject([
        { id: 'GET /api/scanned', file: 'src/observability/call-graph/catalog/catalog-graph.ts' },
      ]);
      expect(catalog.graphs['GET /api/scanned'].nodes.map(({ name }) => name)).toEqual([
        'ScannedController.items',
        'ScannedService.list',
      ]);
    } finally {
      vi.doUnmock('@/observability/call-graph/catalog/catalog-graph');
    }
  });

  it('从真实 Nest 模块拼接路径模板，保留方法权限和实际 HTTP 回调，只执行一次', async () => {
    const app = await makeBusinessApp();
    const { invoke, calls } = record();
    const catalog = buildLiveCatalog(app, 'system-service', 'api', [], invoke);
    const root = 'GET /api/v2/items/find/:id';
    expect(catalog.routes.map((route) => route.id)).toEqual(
      expect.arrayContaining([
        root,
        'GET /api/v2/items/by/:id',
        'GET /api/v2/catalog/find/:id',
        'GET /api/v2/catalog/by/:id',
      ]),
    );
    expect(catalog.routes.map(({ id }) => id)).toEqual(
      expect.arrayContaining(['GET /api/v2/items/base', 'POST /api/v2/items/password']),
    );
    const graph = catalog.graphs[root];
    expect(graph.roots).toEqual(['system-service:ItemController.find']);
    expect(graph.nodes.map((node) => node.name)).toEqual([
      'ItemController.find',
      'TestService.read',
      'TestService.format',
    ]);
    expect(graph.edges).toEqual([
      { from: 'system-service:ItemController.find', to: 'system-service:TestService.read' },
      { from: 'system-service:TestService.read', to: 'system-service:TestService.format' },
    ]);
    expect(graph.nodes.every(({ file }) => file.startsWith('dist/modules/'))).toBe(true);
    expect(JSON.stringify(catalog)).not.toContain(process.cwd());
    expect(buildLiveCatalog(app, 'system-service', 'api', [], invoke)).toBe(catalog);
    const controller = app.get(ItemController);
    expect(Reflect.getMetadata('permission', controller.find)).toBe('items.view');
    expect(controller.find.name).toBe('find');
    expect(controller.find.length).toBe(1);
    expect(controller.sensitive).not.toBe(ItemController.prototype.sensitive);
    expect(controller.inherited).not.toBe(FrameworkBase.prototype.inherited);
    expect(app.get(UnscannedService).helper).toBe(UnscannedService.prototype.helper);
    expect(app.get(TestService).onModuleInit).toBe(TestService.prototype.onModuleInit);
    expect(getRemoteCallMetadata(app.get(TestService), 'client')).toMatchObject({
      path: '/file/detail',
      method: 'GET',
    });
    expect(secretGetter).not.toHaveBeenCalled();

    // 只在内存中调度到 Nest 绑定后的 Express handler，不监听端口。
    await app.init();
    expect(calls).toHaveLength(0);
    const request = new IncomingMessage(new Socket());
    request.method = 'GET';
    request.url = '/api/v2/items/find/42';
    const response = new ServerResponse(request);
    const payload = new Promise<string>((resolve, reject) => {
      Object.defineProperty(response, 'end', { value: (body: string) => resolve(String(body)) });
      app.getHttpAdapter().getInstance()(request, response, reject);
    });
    expect(await payload).toBe('item-42');
    expect(app.get(TestService).count).toBe(1);
    expect(calls.map(({ id }) => id)).toEqual(graph.nodes.map((node) => node.id));
    expect(calls[0].args).toEqual(['42']);
  });

  it('只保留可确认的静态调用，真实动态分派交给监听器，循环边不重复展开', async () => {
    const app = await makeBusinessApp();
    const { invoke, calls } = record();
    const { graphs } = buildLiveCatalog(app, 'system-service', 'api', [], invoke);
    expect(graphs['GET /api/v2/items/dynamic'].nodes).toHaveLength(1);
    expect(app.get(ItemController).runDynamic()).toBe('item-runtime');
    expect(calls.map(({ id }) => id)).toEqual([
      'system-service:ItemController.runDynamic',
      'system-service:TestService.format',
    ]);
    expect(graphs['GET /api/v2/items/cycle'].nodes).toHaveLength(2);
    expect(graphs['GET /api/v2/items/cycle'].edges).toContainEqual({
      from: 'system-service:TestService.recurse',
      to: 'system-service:TestService.recurse',
    });
  });

  it('保留 this、Promise 身份、同步抛错和异步拒绝，并隔离不同应用实例', async () => {
    const first = await makeBusinessApp();
    const second = await makeBusinessApp();
    const { invoke, calls } = record();
    buildLiveCatalog(first, 'system-service', 'api', [], invoke);
    const service = first.get(TestService);
    const other = second.get(TestService);
    expect(other.read).toBe(TestService.prototype.read);
    expect(other.read('a')).toBe('item-a');
    expect(calls).toHaveLength(0);
    expect(service.promised()).toBe(service.promise);
    expect(() => service.fail()).toThrow(service.failure);
    await expect(service.reject()).rejects.toBe(service.failure);
    expect(calls).toHaveLength(3);
    expect(service.read.call(other, 'b')).toBe('item-b');
    expect(other.count).toBe(2);
    expect(service.count).toBe(0);
  });
});

@Injectable()
class GatewayRouteService {
  find(path: string) {
    return path;
  }
}

@Injectable()
class GatewayProxyService {
  constructor(@Inject(GatewayRouteService) private readonly routes: GatewayRouteService) {}
  forward(path: string) {
    return this.routes?.find(path);
  }
}

@Module({ providers: [GatewayProxyService, GatewayRouteService] })
class GatewayModule {}

function hint(path: string, method = 'GET'): LiveRouteHint {
  return { controller: 'GatewayProxyService', handler: 'forward', path, method };
}

describe('业务范围和手工网关入口', () => {
  it('网关提示直接定位真实 provider，复用同一方法的图，保留敏感路由并过滤无效提示', async () => {
    const app = await makeApp([GatewayProxyService, GatewayRouteService], GatewayModule);
    const { invoke, calls } = record();
    const hints = [
      hint('/api/system/accounts/list', 'get'),
      hint('/api/knowledge/document/:id'),
      hint('/api/system/accounts/list'),
      hint('/api/system/auth/login', 'POST'),
      hint('/api/system/accounts/item', 'POST'),
      hint('/api/system/accounts/password', 'PUT'),
      hint('/_internal/live-call-graph'),
      hint('/api/system/accounts?expose=true'),
      { ...hint('/api/no-method'), handler: 'doesNotExist' },
    ];
    const catalog = buildLiveCatalog(app, 'gateway-service', 'different', hints, invoke);
    expect(catalog.routes.map((route) => route.id)).toEqual([
      'GET /api/system/accounts/list',
      'GET /api/knowledge/document/:id',
      'POST /api/system/auth/login',
      'POST /api/system/accounts/item',
      'PUT /api/system/accounts/password',
      'GET /_internal/live-call-graph',
    ]);
    expect(catalog.warnings).toHaveLength(1);
    const graph = catalog.graphs['GET /api/system/accounts/list'];
    expect(graph).toBe(catalog.graphs['GET /api/knowledge/document/:id']);
    expect(graph.roots).toEqual(['gateway-service:GatewayProxyService.forward']);
    expect(graph.nodes.map(({ name }) => name)).toEqual([
      'GatewayProxyService.forward',
      'GatewayRouteService.find',
    ]);
    expect(app.get(GatewayProxyService).forward('/api/system/accounts/list')).toBe(
      '/api/system/accounts/list',
    );
    expect(calls.map(({ id }) => id)).toEqual(graph.nodes.map(({ id }) => id));
  });

  it('拒绝来自项目外和 node_modules 的记录以及未经自动注册的类', async () => {
    @Injectable()
    class ExternalService {
      ping() {
        return true;
      }
    }
    @Injectable()
    class ThirdPartyService {
      ping() {
        return true;
      }
    }
    recordLiveType(ExternalService, join(process.cwd(), '..', 'fake.js'));
    recordLiveType(ThirdPartyService, join(process.cwd(), 'node_modules', 'fake.js'));
    @Module({ providers: [ExternalService, ThirdPartyService] })
    class ExternalModule {}
    const app = await makeApp([], ExternalModule);
    const { invoke } = record();
    const catalog = buildLiveCatalog(
      app,
      'system-service',
      'api',
      [
        { ...hint('/api/external'), controller: 'ExternalService', handler: 'ping' },
        { ...hint('/api/third-party'), controller: 'ThirdPartyService', handler: 'ping' },
      ],
      invoke,
    );
    expect(catalog.routes).toEqual([]);
    expect(app.get(ExternalService).ping).toBe(ExternalService.prototype.ping);
    expect(app.get(ThirdPartyService).ping).toBe(ThirdPartyService.prototype.ping);
  });

  it('监控中心开放自身调用图、配置以及注册读写接口', async () => {
    @Controller('registry')
    class RegistryController {
      @Get('overview') overview() {
        return true;
      }
      @Post('heartbeat/:id') heartbeat() {
        return true;
      }
      @Get('discover/:name') discover() {
        return true;
      }
      @Put('instance-weight') setWeight() {
        return true;
      }
    }
    @Controller('config-files')
    class ConfigFileController {
      @Get('page') page() {
        return true;
      }
    }
    @Controller('call-graph')
    class CallGraphController {
      @Get('graph') graph() {
        return true;
      }
    }
    const controllers = [RegistryController, ConfigFileController, CallGraphController];
    @Module({ controllers })
    class ConfigModule {}
    const app = await makeApp(controllers, ConfigModule);
    const { invoke } = record();
    const catalog = buildLiveCatalog(app, 'NestCloud', 'api', [], invoke);
    expect(catalog.routes.map(({ id }) => id)).toEqual([
      'GET /api/registry/overview',
      'POST /api/registry/heartbeat/:id',
      'GET /api/registry/discover/:name',
      'PUT /api/registry/instance-weight',
      'GET /api/config-files/page',
      'GET /api/call-graph/graph',
    ]);
    expect(app.get(RegistryController).heartbeat).not.toBe(RegistryController.prototype.heartbeat);
    expect(app.get(ConfigFileController).page).not.toBe(ConfigFileController.prototype.page);
    expect(app.get(CallGraphController).graph).not.toBe(CallGraphController.prototype.graph);
  });

  it.each([
    ['POST', '/api/system/auth/login'],
    ['GET', '/api/control-plane/session'],
    ['GET', '/api/observability/session'],
    ['GET', '/api/call-graph/projects'],
    ['GET', '/api/trace-logs/query'],
    ['GET', '/api/config-files/page'],
    ['POST', '/api/system/accounts'],
    ['PUT', '/api/system/accounts/item'],
    ['PUT', '/api/system/accounts/password'],
    ['GET', '/api/credentials/list'],
    ['POST', '/api/admin/rotate-secret'],
    ['GET', '/api/SECRET'],
    ['POST', '/api/internal/service'],
    ['GET', '/api/private/metrics'],

    ['GET', '/api/system/accounts/item'],
    ['PUT', '/api/system/accounts/roles'],
    ['POST', '/api/chat/session'],
    ['GET', '/api/chat/session/list'],
    ['POST', '/api/file/batch-detail'],
    ['GET', '/api/knowledge/document/:id'],
  ])('任何服务都可以监听 %s %s', (method, path) => {
    expect(canObserveRoute('new-service', method, path)).toBe(true);
    expect(canObserveRoute('gateway-service', method, path)).toBe(true);
  });
  it.each(['/api/%61uth/login', '/api/foo/../login', '/api//a', '/api?a=1'])(
    '拒绝无效的路由模板 %s',
    (path) => {
      expect(canObserveRoute('new-service', 'GET', path)).toBe(false);
    },
  );
});
