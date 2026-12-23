import { randomBytes, randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { Logger } from '@nestjs/common';
import axios, { type AxiosRequestConfig } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigKeys } from '@/config/config-keys';
import { ContextService } from '@/context/context.service';
import { RemoteCall } from '@/http/decorators/remote-call.decorator';
import { RemoteClientBase } from '@/http/remote-client.base';
import {
  RemoteService,
  type RemoteServiceOptions,
} from '@/http/decorators/remote-service.decorator';
import {
  livePropagation,
  LIVE_CONTEXT_HEADER,
} from '@/observability/call-graph/propagation/live-propagation';

const config = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@/config/config.service', () => ({
  getConfig: (key: string, fallback?: unknown) => config.get(key) ?? fallback,
}));

function client(service: RemoteServiceOptions, route = '/items', retry?: 'read') {
  @RemoteService(service)
  class TestClient extends RemoteClientBase {
    @RemoteCall(route, 'GET', { retry })
    read() {
      return this.self.read();
    }
  }
  const instance = new TestClient();
  Object.assign(instance, {
    registryClient: {
      selectInstance: () => ({ id: 'registered', host: 'service.internal', port: 3200 }),
    },
  });
  return instance;
}

const live = () => {
  const id = randomUUID();
  livePropagation.watch(
    {
      id,
      service: 'gateway-service',
      mode: 'continuous',
      routeId: 'route',
      expiresAt: Date.now() + 60_000,
      maxCallsPerRequest: 20,
      maxSnapshotValuesPerCall: 10,
    },
    randomBytes(32).toString('hex'),
  );
  return { watchId: id, requestId: randomUUID(), parentId: randomUUID() };
};

function received(request: AxiosRequestConfig) {
  const req = { headers: { ...request.headers } } as Request;
  return livePropagation.consume(req);
}

describe('实时监听的 RPC 传播边界', () => {
  beforeEach(() => {
    config.clear();
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    vi.spyOn(ContextService, 'getOptionalReq').mockReturnValue({
      headers: {
        'X-Nest-Live-Context': 'external',
        [LIVE_CONTEXT_HEADER]: 'unverified',
        'x-request-id': 'existing-id',
        authorization: 'test-identity',
      },
    } as unknown as ReturnType<typeof ContextService.getOptionalReq>);
  });

  afterEach(() => {
    livePropagation.dispose();
    vi.restoreAllMocks();
  });

  it('未监听与未命中时只发送原有一次请求，保留业务头、OTel 和默认跳转策略', async () => {
    const request = vi.spyOn(axios, 'request').mockResolvedValue({ status: 200, data: 'ok' });
    const items = client({ name: 'system-service' });
    expect(await items.read()).toBe('ok');
    expect(request).toHaveBeenCalledOnce();
    live();
    expect(await items.read()).toBe('ok');
    expect(request).toHaveBeenCalledTimes(2);
    for (const [call] of request.mock.calls) {
      expect(call.headers).toEqual({
        'x-request-id': 'existing-id',
        authorization: 'test-identity',
        traceparent: expect.stringMatching(/^00-[a-f0-9]{32}-[a-f0-9]{16}-[a-f0-9]{2}$/),
      });
      expect(call.beforeRedirect).toBeUndefined();
      expect(call.maxRedirects).toBeUndefined();
    }
  });

  it('内部 RPC 重试继续同一链路，各次尝试使用独立 span 和标记', async () => {
    const request = vi
      .spyOn(axios, 'request')
      .mockRejectedValueOnce({ isAxiosError: true, code: 'ECONNRESET', request: {} })
      .mockResolvedValue({ status: 200, data: 'ok' });
    const parent = live();
    const service = client({ name: 'rag-service' }, '/items', 'read');
    expect(await livePropagation.run([parent], () => service.read())).toBe('ok');
    expect(request).toHaveBeenCalledTimes(2);
    const [first, second] = request.mock.calls.map(([options]) => options);
    const trace = (call: AxiosRequestConfig) => String(call.headers?.traceparent).split('-');
    expect(trace(first)[1]).toBe(trace(second)[1]);
    expect(trace(first)[2]).not.toBe(trace(second)[2]);
    expect(first.headers?.[LIVE_CONTEXT_HEADER]).not.toBe(second.headers?.[LIVE_CONTEXT_HEADER]);
    expect(received(first)).toEqual([parent]);
    expect(received(second)).toEqual([parent]);
  });

  it('只向注册发现或本机开发的命名内部服务传播，跳转时去除标记且不变更业务头', async () => {
    const request = vi.spyOn(axios, 'request').mockResolvedValue({ status: 200, data: 'ok' });
    const parent = live();
    const development = client({ name: 'system-service', url: 'http://localhost:3200/api' });
    const registered = client({ name: 'middleware-service' });
    await livePropagation.run([parent], async () => {
      await development.read();
      config.set(ConfigKeys.NodeEnv, 'production');
      await registered.read();
    });
    expect(request).toHaveBeenCalledTimes(2);
    const [first, second] = request.mock.calls.map(([call]) => call);
    expect(first.url).toBe('http://localhost:3200/api/items');
    expect(second.url).toBe('http://service.internal:3200/items');
    for (const call of [first, second]) {
      expect(received(call)).toEqual([parent]);
      expect(call.maxRedirects).toBeUndefined();
      const redirect = { headers: { ...call.headers, 'X-NEST-LIVE-CONTEXT': 'duplicate' } };
      call.beforeRedirect!(
        redirect,
        { headers: {}, statusCode: 302 },
        { headers: {}, url: call.url!, method: 'GET' },
      );
      expect(redirect.headers).not.toHaveProperty(LIVE_CONTEXT_HEADER);
      expect(redirect.headers).not.toHaveProperty('X-NEST-LIVE-CONTEXT');
      expect(redirect.headers).toMatchObject({
        'x-request-id': 'existing-id',
        authorization: 'test-identity',
      });
    }
  });

  it('绝对地址、仅 URL 的客户端、外部固定地址和其他服务都不会收到入站或生成的监听标记', async () => {
    const request = vi.spyOn(axios, 'request').mockResolvedValue({ status: 200, data: 'ok' });
    const clients = [
      client({ name: 'system-service' }, 'https://external.invalid/items'),
      client({ url: 'http://localhost:3200/api' }),
      client({ name: 'middleware-service', url: 'https://external.invalid/api' }),
      client({ name: 'unknown-service' }),
    ];
    await livePropagation.run([live()], async () => {
      for (const item of clients) await item.read();
    });
    expect(request).toHaveBeenCalledTimes(clients.length);
    for (const [call] of request.mock.calls) {
      expect(Object.keys(call.headers!).map((name) => name.toLowerCase())).not.toContain(
        LIVE_CONTEXT_HEADER,
      );
      expect(call.headers?.traceparent).toBeDefined();
      expect(call.beforeRedirect).toBeUndefined();
    }
  });
});
