import { Injectable, Logger, Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import axios from 'axios';
import { validateSync } from 'class-validator';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EnableAutoRegister } from '@/registry/decorators/enable-auto-register.decorator';
import {
  DISCOVERY_CACHE_MAX_AGE_INTERVALS,
  HEARTBEAT_INTERVAL,
  MAX_REREGISTER_INTERVAL,
  REGISTER_RETRY_INTERVAL,
  SYNC_INTERVAL,
} from '@/registry/registry.constants';
import { RegistryClientService } from '@/registry/registry.service';
import type { ServiceInstance } from '@/registry/registry.options';
import { setOptions } from '@/config/application-options';
import { ConfigKeys } from '@/config/config-keys';
import { CommonConfig } from '@/config/common.config';
import { ContextService } from '@/context/context.service';
import { RemoteCall } from '@/http/decorators/remote-call.decorator';
import { RemoteClientBase } from '@/http/remote-client.base';
import { RemoteService } from '@/http/decorators/remote-service.decorator';

const config = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@/config/config.service', () => ({
  getConfig: (key: string, fallback?: unknown) => config.get(key) ?? fallback,
}));

@Injectable()
@RemoteService({ name: 'files', url: 'http://localhost:3300/dev-api' })
class FilesClient extends RemoteClientBase {
  @RemoteCall('/file/detail', 'GET')
  detail(query: { id: number }): Promise<unknown> {
    return this.self.detail(query);
  }
}

@EnableAutoRegister({ productionOnly: true })
@Module({ providers: [FilesClient] })
class HostModule {}

describe('服务注册与发现', () => {
  let app: INestApplication | undefined;
  let records: ServiceInstance[];

  beforeEach(() => {
    config.clear();
    config.set(ConfigKeys.NodeEnv, 'production');
    config.set(ConfigKeys.RegistryUrl, 'http://registry.internal:3100');
    config.set(ConfigKeys.ServiceName, 'files');
    config.set(ConfigKeys.ServiceHost, '10.0.0.7');
    config.set(ConfigKeys.Port, 3300);
    config.set(ConfigKeys.GlobalPrefix, '/api');
    setOptions({ AppModule: HostModule });
    records = [];
    vi.spyOn(axios, 'post').mockImplementation(async (url, data) => {
      if (url.endsWith('/register') && !records.length) {
        records.push({ ...(data as ServiceInstance), lastHeartbeat: Date.now() });
      }
      return { data: { success: true, leaseId: 'lease' } };
    });
    vi.spyOn(axios, 'get').mockImplementation(async () => ({ data: { data: { files: records } } }));
    vi.spyOn(axios, 'request').mockResolvedValue({ data: {} });
    vi.spyOn(ContextService, 'getReq').mockReturnValue({ headers: {} } as ReturnType<
      typeof ContextService.getReq
    >);
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function createApplication() {
    return NestFactory.create(HostModule, {
      logger: false,
      abortOnError: false,
    });
  }

  async function start(): Promise<FilesClient> {
    app = await createApplication();
    await app.init();
    await app.get(RegistryClientService).afterApplicationBootstrap();
    return app.get(FilesClient);
  }

  it.each([
    [
      'https://middleware.example.com:8443/gateway/api/',
      'https://middleware.example.com:8443/gateway/api',
    ],
    [undefined, 'http://10.0.0.7:3300/api'],
  ])('注册并通过生产发现调用服务，地址配置为 %s', async (configured, base) => {
    if (configured) config.set(ConfigKeys.ServiceBaseUrl, configured);
    const client = await start();
    expect(app!.get(RegistryClientService).observationTarget.host).toBe(records[0].host);
    expect(records[0]).toMatchObject({
      id: 'files-10.0.0.7-3300',
      host: '10.0.0.7',
      port: 3300,
      heartbeatInterval: 30_000,
      baseUrl: configured ?? base,
    });
    await client.detail({ id: 7 });
    expect(axios.request).toHaveBeenCalledWith(
      expect.objectContaining({ url: `${base}/file/detail?id=7` }),
    );
  });

  it.each([undefined, '  '])(
    '未配置有效 ServiceHost 时注册和监控复用启动时选定的 IP (%s)',
    async (value) => {
      config.set(ConfigKeys.ServiceHost, value);
      await start();
      const { host, id, baseUrl } = records[0];
      expect(host).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
      expect(id).toBe(`files-${host}-3300`);
      expect(baseUrl).toBe(`http://${host}:3300/api`);
      config.set(ConfigKeys.ServiceHost, 'later.example');
      expect(app!.get(RegistryClientService).observationTarget.host).toBe(host);
    },
  );

  it('兼容只有 host/port 的旧缓存记录', async () => {
    records.push({
      id: 'old',
      name: 'files',
      host: '10.1.2.3',
      port: 8000,
      lastHeartbeat: Date.now(),
    });
    const client = await start();
    await client.detail({ id: 7 });
    expect(axios.request).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'http://10.1.2.3:8000/file/detail?id=7' }),
    );
  });

  it('首次注册失败时仍完成初始化，注册中心恢复后结束后台重试', async () => {
    vi.useFakeTimers();
    vi.mocked(axios.post).mockRejectedValue(new Error('registry unavailable'));

    await start();
    await vi.advanceTimersByTimeAsync(5 * REGISTER_RETRY_INTERVAL);
    expect(axios.post).toHaveBeenCalledTimes(6);

    vi.mocked(axios.post).mockResolvedValue({ data: { success: true, leaseId: 'lease' } });
    await vi.advanceTimersByTimeAsync(2 * REGISTER_RETRY_INTERVAL);
    expect(axios.post).toHaveBeenCalledTimes(7);
    expect(axios.post).toHaveBeenLastCalledWith(
      'http://registry.internal:3100/api/registry/register',
      expect.any(Object),
      expect.any(Object),
    );
  });

  it('注册完成后才通知监控，租约失效先断开再重连，关闭时撤销连接', async () => {
    vi.useFakeTimers();
    const observer = vi.fn();
    app = await createApplication();
    await app.init();
    const registry = app.get(RegistryClientService);
    const target = registry.observationTarget;
    expect(target.service).toBe('files');
    expect(target.origins).toEqual(['http://registry.internal:3100']);
    target.onRegistration!(observer);
    vi.mocked(axios.post)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ data: { code: 200, data: { leaseId: 'first' } } })
      .mockResolvedValueOnce({ data: { code: 200, data: { success: false, reason: 'missing' } } })
      .mockResolvedValueOnce({ data: { code: 200, data: { leaseId: 'next' } } });
    await registry.afterApplicationBootstrap();
    expect(observer).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(REGISTER_RETRY_INTERVAL);
    const registryId = 'files-10.0.0.7-3300';
    expect(observer).toHaveBeenLastCalledWith({ registryId, leaseId: 'first' });
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL);
    expect(observer.mock.calls).toEqual([
      [{ registryId, leaseId: 'first' }],
      [undefined],
      [{ registryId, leaseId: 'next' }],
    ]);
    await app.close();
    app = undefined;
    expect(observer).toHaveBeenLastCalledWith(undefined);
  });

  it('观测通道初始化异常不影响服务注册和发现', async () => {
    app = await createApplication();
    await app.init();
    const registry = app.get(RegistryClientService);
    registry.observationTarget.onRegistration!(() => {
      throw new Error('monitor unavailable');
    });
    await registry.afterApplicationBootstrap();
    expect(registry.getInstance('files')?.name).toBe('files');
  });

  it('运行期丢失租约后持续退避重注册，直到恢复心跳', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    let canRegister = true;
    let leaseExists = false;
    let registrationAttempts = 0;
    let heartbeats = 0;
    vi.mocked(axios.post).mockImplementation(async (url) => {
      if (url.endsWith('/register')) {
        registrationAttempts += 1;
        if (!canRegister) throw new Error('registry unavailable');
        leaseExists = true;
      }
      if (url.includes('/heartbeat/')) {
        heartbeats += 1;
        return { data: { code: 200, data: { success: leaseExists, reason: 'missing' } } };
      }
      return { data: { leaseId: 'lease' } };
    });
    await start();
    leaseExists = false;
    canRegister = false;

    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL);
    expect(registrationAttempts).toBe(2);
    for (const interval of [3_000, 6_000, 12_000, 24_000, MAX_REREGISTER_INTERVAL]) {
      const previousAttempts = registrationAttempts;
      await vi.advanceTimersByTimeAsync(interval - 1);
      expect(registrationAttempts).toBe(previousAttempts);
      await vi.advanceTimersByTimeAsync(1);
      expect(registrationAttempts).toBe(previousAttempts + 1);
    }
    expect(heartbeats).toBe(1);

    canRegister = true;
    await vi.advanceTimersByTimeAsync(MAX_REREGISTER_INTERVAL);
    expect(registrationAttempts).toBe(8);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL * 2);
    expect(heartbeats).toBe(3);
    expect(registrationAttempts).toBe(8);
  });

  it.each(['register', 'heartbeat'])('收到 %s 接管结果后停止注册、续约及注销', async (stage) => {
    vi.useFakeTimers();
    const stale = { data: { success: false, reason: 'stale-lease' } };
    if (stage === 'heartbeat')
      vi.mocked(axios.post).mockResolvedValueOnce({ data: { leaseId: 'old' } });
    vi.mocked(axios.post).mockResolvedValue(stale);
    await start();
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL * 3);
    await app!.close();
    app = undefined;
    expect(axios.post).toHaveBeenCalledTimes(stage === 'heartbeat' ? 2 : 1);
  });

  it('缓存仍新鲜时过滤已超时实例', async () => {
    vi.useFakeTimers();
    records.push({
      id: 'old',
      name: 'files',
      host: 'localhost',
      port: 3300,
      lastHeartbeat: Date.now() - 180000,
    });
    await start();
    const registry = app!.get(RegistryClientService);
    expect(registry.getInstances('files')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(registry.getInstances('files')).toEqual([]);
    expect(registry.getInstance('files')).toBeNull();
  });

  it('中心拒绝旧租约注销时不记录注销成功', async () => {
    await start();
    const log = vi.spyOn(Logger.prototype, 'log');
    vi.mocked(axios.post).mockResolvedValueOnce({ data: { code: 200, data: false } });
    await app!.close();
    app = undefined;
    expect(log).not.toHaveBeenCalledWith(expect.stringMatching(/^Unregistered /));
  });

  it('心跳请求失败后继续续约', async () => {
    vi.useFakeTimers();
    await start();
    vi.mocked(axios.post).mockRejectedValueOnce(new Error('network unavailable'));

    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL * 2);

    const requests = vi.mocked(axios.post).mock.calls.map(([url]) => url);
    expect(requests.filter((url) => url.endsWith('/register'))).toHaveLength(1);
    expect(requests.filter((url) => url.includes('/heartbeat/'))).toHaveLength(2);
  });

  it('注册、续约、同步和注销保留控制面凭证及心跳间隔', async () => {
    vi.useFakeTimers();
    const heartbeatInterval = 1_000;
    config.set(ConfigKeys.HeartbeatInterval, heartbeatInterval);
    config.set(ConfigKeys.ControlPlaneToken, 'control-plane-test-token');
    const listingUrl = 'http://registry.internal:3100/api/registry';
    const instanceId = 'files-10.0.0.7-3300';
    const authenticated = expect.objectContaining({
      headers: { Authorization: 'Bearer control-plane-test-token' },
      maxRedirects: 0,
    });

    await start();
    expect(axios.post).toHaveBeenCalledWith(
      `${listingUrl}/register`,
      expect.objectContaining({ heartbeatInterval }),
      authenticated,
    );
    const { bootId } = vi.mocked(axios.post).mock.calls[0][1] as { bootId: string };
    expect(bootId).toMatch(/^\d{16}-[0-9a-f-]{36}$/);
    expect(axios.get).toHaveBeenCalledWith(`${listingUrl}/all`, authenticated);
    expect(axios.get).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(heartbeatInterval);
    expect(axios.post).toHaveBeenCalledWith(
      `${listingUrl}/heartbeat/${instanceId}`,
      { leaseId: 'lease', bootId },
      authenticated,
    );
    await app?.close();
    app = undefined;
    expect(axios.post).toHaveBeenCalledWith(
      `${listingUrl}/unregister/${instanceId}`,
      { leaseId: 'lease', bootId },
      authenticated,
    );
  });

  it('仅发现模式仍同步服务并记录成功时间', async () => {
    vi.useFakeTimers();
    const registry = new RegistryClientService({
      registryUrl: 'http://registry.internal:3100',
      serviceName: 'gateway',
      serviceHost: '10.0.0.8',
      servicePort: 3301,
      discoveryOnly: true,
    });

    try {
      expect(registry.getLastSyncAt()).toBeUndefined();
      await registry.afterApplicationBootstrap();
      expect(registry.getLastSyncAt()).toBe(Date.now());
      expect(registry.getInstances('files', { requireFresh: true })).toEqual([]);
    } finally {
      await registry.onModuleDestroy();
    }
    expect(axios.get).toHaveBeenCalledTimes(1);
    expect(axios.post).not.toHaveBeenCalled();
  });

  it.each([
    ['等待重试', false],
    ['重注册请求进行中', true],
  ])('关闭时停止恢复流程（%s）', async (_scenario, pendingRequest) => {
    vi.useFakeTimers();
    let registrationAttempts = 0;
    let finishRegistration: (() => void) | undefined;
    vi.mocked(axios.post).mockImplementation(async (url) => {
      if (url.includes('/heartbeat/')) return { data: { success: false, reason: 'missing' } };
      if (url.endsWith('/register') && ++registrationAttempts > 1) {
        if (!pendingRequest) throw new Error('registry unavailable');
        return new Promise((resolve) => {
          finishRegistration = () => resolve({ data: { leaseId: 'next' } });
        });
      }
      return { data: { leaseId: 'lease' } };
    });
    await start();
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL);
    expect(registrationAttempts).toBe(2);

    const closing = app!.close();
    const unregisterCalls = () =>
      vi.mocked(axios.post).mock.calls.filter(([url]) => url.includes('/unregister/'));
    await vi.advanceTimersByTimeAsync(0);
    const unregisterCountBeforeRegistrationSettled = unregisterCalls().length;
    finishRegistration?.();
    await closing;
    app = undefined;
    expect(unregisterCountBeforeRegistrationSettled).toBe(pendingRequest ? 0 : 1);
    expect(unregisterCalls()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(MAX_REREGISTER_INTERVAL * 2);
    expect(registrationAttempts).toBe(2);
  });

  it('同步故障期间只使用有效期内的快照，同步恢复后使用最新地址', async () => {
    vi.useFakeTimers();
    const client = await start();
    const registry = app!.get(RegistryClientService);
    const cacheMaxAge = SYNC_INTERVAL * DISCOVERY_CACHE_MAX_AGE_INTERVALS;
    vi.mocked(axios.get).mockRejectedValue(new Error('registry unavailable'));

    await vi.advanceTimersByTimeAsync(cacheMaxAge - 1);
    await client.detail({ id: 7 });
    expect(axios.request).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ url: 'http://10.0.0.7:3300/api/file/detail?id=7' }),
    );

    await vi.advanceTimersByTimeAsync(1);
    expect(registry.getInstance('files')).toBeNull();
    expect(registry.listServices()).toEqual([]);
    await expect(client.detail({ id: 7 })).rejects.toMatchObject({
      message: '服务发现暂不可用',
      status: 503,
    });
    expect(axios.request).toHaveBeenCalledTimes(1);

    vi.mocked(axios.get).mockResolvedValue({
      data: {
        files: [{ ...records[0], baseUrl: 'https://files.internal/new-api' }],
      },
    });
    await vi.advanceTimersByTimeAsync(SYNC_INTERVAL);
    await client.detail({ id: 7 });
    expect(axios.request).toHaveBeenLastCalledWith(
      expect.objectContaining({ url: 'https://files.internal/new-api/file/detail?id=7' }),
    );
  });

  it('无有效快照时报告发现暂不可用，成功同步空列表时清除旧实例', async () => {
    vi.useFakeTimers();
    let discoveryAttempts = 0;
    vi.mocked(axios.get).mockImplementation(async () => {
      const files = discoveryAttempts++ === 0 ? [{}] : records;
      return { data: { files } };
    });
    const client = await start();

    await expect(client.detail({ id: 7 })).rejects.toMatchObject({ status: 503 });
    await vi.advanceTimersByTimeAsync(SYNC_INTERVAL);
    await client.detail({ id: 7 });
    expect(axios.request).toHaveBeenCalledTimes(1);

    vi.mocked(axios.get).mockResolvedValue({ data: { code: 200, data: {} } });
    await vi.advanceTimersByTimeAsync(SYNC_INTERVAL);
    await expect(client.detail({ id: 7 })).rejects.toThrow('未发现可用的服务实例: files');
    expect(axios.request).toHaveBeenCalledTimes(1);
  });

  it('两个选址入口按发现权重分配，缓存刷新后使用新权重', async () => {
    vi.useFakeTimers();
    records.push(
      {
        id: 'a',
        name: 'files',
        host: '10.0.0.7',
        port: 3300,
        lastHeartbeat: Date.now(),
        weight: 80,
      },
      {
        id: 'b',
        name: 'files',
        host: '10.0.0.8',
        port: 3300,
        lastHeartbeat: Date.now(),
        weight: 20,
      },
      {
        id: 'c',
        name: 'files',
        host: '10.0.0.9',
        port: 3300,
        lastHeartbeat: Date.now(),
        weight: 0,
      },
    );
    const client = await start();
    const registry = app!.get(RegistryClientService);

    const random = vi.spyOn(Math, 'random').mockReturnValue(0.79);
    expect(registry.getInstance('files')?.id).toBe('a');
    random.mockReturnValue(0.8);
    await client.detail({ id: 7 });
    expect(axios.request).toHaveBeenLastCalledWith(
      expect.objectContaining({ url: expect.stringContaining('10.0.0.8') }),
    );

    records[0].weight = 20;
    records[1].weight = 80;
    await vi.advanceTimersByTimeAsync(SYNC_INTERVAL);
    random.mockReturnValue(0.25);
    expect(registry.getInstance('files')?.id).toBe('b');

    const tried = new Set(['http://10.0.0.7:3300', 'http://10.0.0.8:3300']);
    expect(registry.selectInstance('files', { tried })?.id).toBe('b');

    records[0].weight = records[1].weight = 0;
    await vi.advanceTimersByTimeAsync(SYNC_INTERVAL);
    expect(registry.getInstance('files')).toBeNull();
    await expect(client.detail({ id: 7 })).rejects.toThrow('未发现可用的服务实例: files');
    expect(axios.request).toHaveBeenCalledTimes(1);
  });

  it('旧注册中心缺少权重时按 100 选址，原始发现记录保持不变', async () => {
    records.push(
      {
        id: 'legacy',
        name: 'files',
        host: '10.0.0.7',
        port: 3300,
        lastHeartbeat: Date.now(),
        metadata: { weight: 0 },
      },
      {
        id: 'current',
        name: 'files',
        host: '10.0.0.8',
        port: 3300,
        lastHeartbeat: Date.now(),
        weight: 100,
      },
    );
    const client = await start();
    const registry = app!.get(RegistryClientService);
    expect(registry.getInstances('files')[0].weight).toBeUndefined();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.49);
    expect(registry.getInstance('files')?.id).toBe('legacy');

    random.mockReturnValue(0.5);
    await client.detail({ id: 7 });
    expect(axios.request).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ url: 'http://10.0.0.8:3300/file/detail?id=7' }),
    );
  });

  it('服务启动配置接受 HTTPS 前缀并拒绝将查询参数配置为基础路径', () => {
    const settings = Object.assign(new CommonConfig(), {
      ServiceName: 'files',
      Port: 3300,
      ServiceBaseUrl: 'https://gw.internal/api',
    });
    expect(validateSync(settings)).toEqual([]);
    settings.ServiceBaseUrl = 'https://gw.internal/api?stage=test';
    expect(validateSync(settings).map((error) => error.property)).toContain('ServiceBaseUrl');
  });

  it('本地开发仍使用固定地址，启动和关闭都不请求注册中心', async () => {
    config.set(ConfigKeys.NodeEnv, 'development');
    config.delete(ConfigKeys.RegistryUrl);
    const client = await start();
    await client.detail({ id: 7 });
    expect(axios.request).toHaveBeenCalledWith(
      expect.objectContaining({ url: 'http://localhost:3300/dev-api/file/detail?id=7' }),
    );
    await app?.close();
    app = undefined;
    expect(axios.post).not.toHaveBeenCalled();
    expect(axios.get).not.toHaveBeenCalled();
  });
});
