import { posix, relative, resolve } from 'node:path';
import { API } from 'typescript/unstable/sync';
import { expect, it } from 'vitest';
import * as sdk from '../../index';

type Graph = Map<string, Set<string>>;

function assertAcyclic(graph: Graph) {
  const done = new Set<string>();
  const path: string[] = [];
  function visit(current: string) {
    if (done.has(current)) return;
    const start = path.indexOf(current);
    if (start >= 0) throw new Error('循环依赖 ' + [...path.slice(start), current].join(' → '));
    path.push(current);
    for (const dependency of graph.get(current) ?? []) visit(dependency);
    path.pop();
    done.add(current);
  }
  for (const file of graph.keys()) visit(file);
}

function group(source: Graph, key: (name: string) => string): Graph {
  const modules: Graph = new Map();
  for (const [file, imports] of source) {
    const module = key(file);
    const edges = modules.get(module) ?? new Set<string>();
    for (const dependency of imports) {
      if (key(dependency) !== module) edges.add(key(dependency));
    }
    modules.set(module, edges);
  }
  return modules;
}

// tsconfig.build 收录的生产源码包含纯类型导入。直接读编译器结果，避免旧 dist 干扰检查。
function inspectSources() {
  const api = new API({ cwd: process.cwd() });
  try {
    const config = resolve('tsconfig.build.json');
    const snapshot = api.updateSnapshot({ openProjects: [config] });
    try {
      const project = snapshot.getProject(config)!;
      const files: Graph = new Map();
      const root = resolve('src');
      const localName = (file: string) => relative(root, file).replaceAll('\\', '/');
      for (const file of project.rootFiles) files.set(localName(file), new Set());
      for (const file of project.rootFiles) {
        const from = localName(file);
        const source = project.program.getSourceFile(file)!;
        for (const node of source.imports) {
          if (!('text' in node) || typeof node.text !== 'string') continue;
          const spec = node.text;
          if (spec === '@nest-cloud/sdk' || spec.startsWith('@nest-cloud/sdk/'))
            throw new Error(from + ' 不能通过包名引用自身');
          if (!spec.startsWith('.') && !spec.startsWith('@/')) continue;
          const base = (
            spec.startsWith('@/') ? spec.slice(2) : posix.join(posix.dirname(from), spec)
          ).replace(/\.js$/, '');
          const target = [base + '.ts', base + '/index.ts', base + '.d.ts'].find((id) =>
            files.has(id),
          );
          if (!target) throw new Error(from + ' 无法解析 ' + spec);
          if (target === 'index.ts' || target === 'testing.ts')
            throw new Error(from + ' 不应依赖包的外部入口 ' + target);
          files.get(from)!.add(target);
        }
      }
      const entry = project.program.getSourceFile(resolve(root, 'index.ts'))!;
      const symbol = project.checker.getSymbolAtLocation(entry)!;
      const exported = project.checker
        .getExportsOfModule(symbol)
        .map((item) => item.name)
        .sort();
      return { files, exported };
    } finally {
      snapshot.dispose();
    }
  } finally {
    api.close();
  }
}

it('SDK 文件、一级模块和可观测性子模块均保持单向依赖', () => {
  const { files, exported } = inspectSources();
  expect(files.get('index.ts')?.size).toBeGreaterThan(0);
  assertAcyclic(files);
  assertAcyclic(group(files, (file) => file.split('/')[0]));
  assertAcyclic(group(files, (file) => file.split('/').slice(0, 2).join('/')));
  expect(exported).toEqual([...runtimeNames, ...typeNames].sort());
}, 30000);

it('根入口保持现有运行时契约，测试辅助函数不进入业务 API', () => {
  expect(Object.keys(sdk).sort()).toEqual([...runtimeNames].sort());
});

// 修改公开契约时同时复核两个消费项目。
const runtimeNames = [
  'AppLogger',
  'AuthDenied',
  'BaseController',
  'BaseEntity',
  'BaseRepository',
  'BaseService',
  'CircuitBreakerDecorator',
  'CommonConfig',
  'ConfigKey',
  'ConfigKeys',
  'ConflictException',
  'ContextExpectation',
  'ContextService',
  'DBExpectation',
  'DEFAULT_INSTANCE_WEIGHT',
  'DEFAULT_REMOTE_TIMEOUT',
  'DatabaseConfig',
  'DatabaseIdempotencyService',
  'EnableAutoRegister',
  'EnableConfigCenter',
  'EnableTypeOrm',
  'ExistException',
  'GlobalStore',
  'HEARTBEAT_INTERVAL',
  'LIVE_WIRE',
  'LogMethod',
  'LoginException',
  'LogoutException',
  'NOExistException',
  'PROCESS_METRICS_LIMITS',
  'PageCommon',
  'ParamsErrorException',
  'ParamsMissedException',
  'PermissionGuard',
  'ProcessMetricsSampler',
  'ProjectException',
  'REGISTRY_LEASE_TIMEOUT_MS',
  'REQUIRED_PERMISSION_CODES_KEY',
  'REQUIRED_PERMISSION_MATCH_MODE_KEY',
  'RedisExpectation',
  'RedisSessionStore',
  'RegistryClientModule',
  'RegistryClientService',
  'RemoteCall',
  'RemoteClientBase',
  'RemoteException',
  'RemoteService',
  'RequestExpectation',
  'RequireAnyPermissions',
  'RequirePermissions',
  'ResponseUtil',
  'SERVICE_BASE_URL_OPTIONS',
  'SHARED_AUTH_SESSION_COOKIE_NAME',
  'SHARED_AUTH_SESSION_KEY_PREFIX',
  'SHARED_AUTH_SESSION_SAME_SITE',
  'SHARED_AUTH_SESSION_SECURE',
  'SHARED_AUTH_SESSION_TTL_MS',
  'ServiceAddressUtil',
  'SessionAuthGuard',
  'SignatureErrorException',
  'TXExpectation',
  'TokenException',
  'TokenMissed',
  'TraceLogger',
  'TraceMethod',
  'UserExistException',
  'ValueUtil',
  'asyncLocalStorage',
  'bootstrap',
  'createBullMQTelemetry',
  'createRedisSession',
  'enableAutoRegister',
  'enableConfigCenter',
  'enableTypeOrm',
  'encodeTraceEvent',
  'flatten',
  'flattenList',
  'formatPathWithParams',
  'getConfig',
  'getConfigKeyMetadata',
  'getRemoteCallMetadata',
  'getRemoteServiceMeta',
  'handleAxiosError',
  'liveProof',
  'overwritePageList',
  'shutdownCircuitBreakers',
  'validateConfig',
];
const typeNames = [
  'AccountSessionRequest',
  'AfterApplicationBootstrap',
  'ConfigKeyMetadata',
  'ConfigKeyName',
  'CurrentAccountRecord',
  'HttpMethod',
  'IOptions',
  'IdempotentHttpOperation',
  'IdempotentOperation',
  'LiveCallGraphOptions',
  'LiveCaptureLevel',
  'LiveCatalog',
  'LiveEndpoint',
  'LiveEvent',
  'LiveEventSink',
  'LiveGraph',
  'LiveIdentity',
  'LiveInvoke',
  'LiveNode',
  'LiveParent',
  'LiveRoute',
  'LiveRouteHint',
  'LiveWatch',
  'PaginatedResult',
  'ProcessMetricsAddress',
  'ProcessMetricsSnapshot',
  'RedisSessionOptions',
  'RegistryClient',
  'RegistryClientAsyncOptions',
  'RegistryClientOption',
  'RemoteCallOptions',
  'RemoteRetryMode',
  'RemoteServiceOptions',
  'RequiredPermissionMatchMode',
  'ServiceInstance',
  'SharedAccountSessionPayload',
  'SharedAccountSessionState',
  'SystemPermissionCheckResult',
  'SystemRuntimeAccount',
  'SystemRuntimeMenuRoute',
  'SystemRuntimePermissionCurrentResult',
  'TraceEventV1',
  'TraceMethodOptions',
];
