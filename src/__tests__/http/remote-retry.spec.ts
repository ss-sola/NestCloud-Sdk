import axios from 'axios';
import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigKeys } from '@/config/config-keys';
import { ContextService } from '@/context/context.service';
import { RemoteCall } from '@/http/decorators/remote-call.decorator';
import { RemoteClientBase } from '@/http/remote-client.base';
import { RemoteService } from '@/http/decorators/remote-service.decorator';
import { RemoteRetryPolicy } from '@/governance/retry/remote-retry.policy';
import { REMOTE_RETRY_BUDGET_MS } from '@/governance/retry/remote-retry.constants';

const config = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@/config/config.service', () => ({
  getConfig: (key: string, fallback?: unknown) => config.get(key) ?? fallback,
}));

@RemoteService('items')
class ItemsClient extends RemoteClientBase {
  @RemoteCall('/items', 'POST', { retry: 'idempotent-write' })
  create(input: { name: string }): Promise<unknown> {
    return this.self.create(input);
  }

  @RemoteCall('/items/find', 'POST', { retry: 'read' })
  find(query: { id: number }): Promise<unknown> {
    return this.self.find(query);
  }

  @RemoteCall('/items/send', 'POST')
  send(): Promise<unknown> {
    return this.self.send();
  }

  @RemoteCall('https://example.invalid:8443/foreign', 'POST', { retry: 'idempotent-write' })
  foreign(): Promise<unknown> {
    return this.self.foreign();
  }
}

@RemoteService({ name: 'items', url: 'https://fake-user:fake-pass@items.invalid:8443/api' })
class TraceAddressClient extends RemoteClientBase {
  @RemoteCall('/items/:id?token=mock-relative#relative-fragment', 'GET')
  relative(input: { id: number }): Promise<unknown> {
    return this.self.relative(input);
  }

  @RemoteCall(
    'https://fake-user:fake-pass@external.invalid/items/:id?token=mock-absolute#absolute-fragment',
    'GET',
  )
  absolute(input: { id: number }): Promise<unknown> {
    return this.self.absolute(input);
  }
}

const unavailable = { isAxiosError: true, response: { status: 503, headers: {} } };
const disconnected = { isAxiosError: true, code: 'ECONNRESET', request: {} };
const success = { data: { ok: true }, status: 200 };

describe('远程调用重试', () => {
  let client: ItemsClient;

  beforeEach(() => {
    config.clear();
    config.set(ConfigKeys.NodeEnv, 'production');
    config.set(ConfigKeys.RemoteWriteRetryEnabled, true);
    const targets = [
      { id: 'first', host: 'first.internal', port: 3100 },
      { id: 'second', host: 'second.internal', port: 3100 },
    ];
    client = Object.assign(new ItemsClient(), {
      registryClient: {
        selectInstance: (_serviceName: string, { tried }: { tried?: ReadonlySet<string> }) =>
          targets.find((target) => !tried?.has(`http://${target.host}:${target.port}`)) ??
          targets[0],
      },
    });
    vi.spyOn(ContextService, 'getOptionalReq').mockReturnValue({
      headers: {
        'idempotency-key': 'parent',
        'x-operation-id': 'parent-step',
        'x-request-id': 'edge-request',
      },
    } as unknown as ReturnType<typeof ContextService.getOptionalReq>);
  });

  afterEach(() => vi.restoreAllMocks());

  it('写请求超时后切换实例，保持子操作键和 traceId，每次使用独立 span', async () => {
    const request = vi
      .spyOn(axios, 'request')
      .mockRejectedValueOnce(disconnected)
      .mockResolvedValue(success);
    expect(await client.create({ name: 'test' })).toEqual(success.data);
    const [first, second] = request.mock.calls.map(([options]) => options);
    expect(first.url).toContain('first.internal');
    expect(second.url).toContain('second.internal');
    expect([first.maxRedirects, second.maxRedirects]).toEqual([0, 0]);
    const key = first.headers!['Idempotency-Key'];
    expect(key).toBeTruthy();
    expect(key).not.toBe('parent');
    expect(second.headers!['Idempotency-Key']).toBe(key);
    expect(second.headers).not.toHaveProperty('x-operation-id');
    expect(second.headers!['x-request-id']).toBe('edge-request');
    const parent = String(first.headers!.traceparent).split('-');
    const child = String(second.headers!.traceparent).split('-');
    expect(child[1]).toMatch(/^[0-9a-f]{32}$/);
    expect(child[1]).toBe(parent[1]);
    expect(child[2]).not.toBe(parent[2]);
    expect(first.data).toEqual(second.data);
    await client.create({ name: 'test' });
    expect(request.mock.calls[2][0].headers!['Idempotency-Key']).not.toBe(key);
  });

  it('关闭写重试时仍向接收端提供幂等键，但只发送一次', async () => {
    config.delete(ConfigKeys.RemoteWriteRetryEnabled);
    const request = vi.spyOn(axios, 'request').mockRejectedValue(unavailable);
    await expect(client.create({ name: 'test' })).rejects.toThrow('状态码: 503');
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0].headers!['Idempotency-Key']).toBeTruthy();
  });

  it('普通和标记方法的 RPC 成功或失败均使用 INFO 并保留父 span', async () => {
    const methodParent = vi.spyOn(ContextService, 'getMethodTraceParentId');
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const request = vi
      .spyOn(axios, 'request')
      .mockResolvedValueOnce(success)
      .mockResolvedValueOnce(success)
      .mockRejectedValueOnce(disconnected);

    await client.send();
    expect(log).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        parentSpanId: expect.stringMatching(/^[0-9a-f]{16}$/),
        outcome: 'succeeded',
      }),
    );

    const parentSpanId = await ContextService.withTrace(async () => {
      const spanId = ContextService.getTrace()?.spanId;
      methodParent.mockReturnValue(spanId);
      await client.send();
      await expect(client.send()).rejects.toThrow('远程调用无响应');
      return spanId;
    });
    const spanIds = request.mock.calls.map(([options]) =>
      String(options.headers?.traceparent).split('-').at(2),
    );
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        traceMethodRpc: true,
        parentSpanId,
        spanId: spanIds[1],
        startedAtMs: expect.any(Number),
        outcome: 'succeeded',
      }),
    );
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        traceMethodRpc: true,
        parentSpanId,
        spanId: spanIds[2],
        outcome: 'failed',
      }),
    );
    expect(warn).not.toHaveBeenCalled();

    log.mockImplementationOnce(() => {
      throw new Error('log transport unavailable');
    });
    request.mockResolvedValueOnce(success);
    await expect(client.send()).resolves.toEqual(success.data);
    expect(request).toHaveBeenCalledTimes(4);
  });

  it('RPC 日志保留路由模板并去除 URL 凭据、查询或片段', async () => {
    config.set(ConfigKeys.NodeEnv, 'development');
    const traceClient = new TraceAddressClient();
    const methodParent = vi
      .spyOn(ContextService, 'getMethodTraceParentId')
      .mockReturnValue('a49859ec623b429d');
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const debug = vi.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    const request = vi
      .spyOn(axios, 'request')
      .mockResolvedValueOnce(success)
      .mockRejectedValueOnce(disconnected)
      .mockResolvedValueOnce(success);

    await expect(traceClient.relative({ id: 37 })).resolves.toEqual(success.data);
    await expect(traceClient.absolute({ id: 41 })).rejects.toThrow('远程调用无响应');

    expect(request.mock.calls.map(([options]) => options.url)).toEqual([
      'https://fake-user:fake-pass@items.invalid:8443/api/items/37?token=mock-relative#relative-fragment',
      'https://fake-user:fake-pass@external.invalid/items/41?token=mock-absolute#absolute-fragment',
    ]);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        target: 'https://items.invalid:8443/api',
        route: '/items/:id',
        outcome: 'succeeded',
      }),
    );
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        target: 'https://external.invalid',
        route: 'https://external.invalid/items/:id',
        outcome: 'failed',
      }),
    );
    methodParent.mockReturnValue(undefined);
    await traceClient.relative({ id: 37 });
    expect(log).toHaveBeenLastCalledWith(
      expect.objectContaining({
        target: 'https://items.invalid:8443/api',
        route: '/items/:id',
      }),
    );
    expect(warn).not.toHaveBeenCalled();
    expect(debug).not.toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toMatch(
      /fake-user|fake-pass|mock-relative|mock-absolute|relative-fragment|absolute-fragment/,
    );
  });

  it('显式步骤键用于已保护的写和单次异步 RPC', async () => {
    const request = vi.spyOn(axios, 'request').mockResolvedValue(success);
    await ContextService.withOperationKey('step-key', () => client.create({ name: 'step' }));
    await ContextService.withOperationKey('other-step', () => client.send());
    expect(request.mock.calls[0][0].headers!['Idempotency-Key']).toBe('step-key');
    expect(request.mock.calls[1][0].headers!['x-operation-id']).toBe('other-step');
    expect(request.mock.calls[1][0].headers).not.toHaveProperty('Idempotency-Key');
  });

  it('外站和未声明的写单次发送且不透传父操作键', async () => {
    const request = vi.spyOn(axios, 'request').mockRejectedValue(disconnected);
    await expect(
      ContextService.withOperationKey('local-key', () => client.foreign()),
    ).rejects.toThrow('远程调用无响应');
    await expect(client.send()).rejects.toThrow('远程调用无响应');
    expect(request).toHaveBeenCalledTimes(2);
    for (const [options] of request.mock.calls) {
      const names = Object.keys(options.headers!).map((key) => key.toLowerCase());
      expect(names).not.toContain('idempotency-key');
      expect(names).not.toContain('x-operation-id');
    }
  });

  it.each([400, 401, 409, 422, 429, 500])('状态 %i 不触发普通读重试', async (status) => {
    const request = vi
      .spyOn(axios, 'request')
      .mockRejectedValue({ ...unavailable, response: { status, headers: {} } });
    await expect(client.find({ id: 3 })).rejects.toThrow(`状态码: ${status}`);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('读操作在 503 后重试，总尝试数有上限', async () => {
    const request = vi.spyOn(axios, 'request').mockRejectedValue(unavailable);
    await expect(client.find({ id: 3 })).rejects.toThrow('状态码: 503');
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('总预算包含退避与所有尝试，超出服务端 Retry-After 时结束', () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const policy = new RemoteRetryPolicy(true);
    clock.mockReturnValue(REMOTE_RETRY_BUDGET_MS - 20);
    expect(policy.requestLimits(1000)?.timeout).toBe(20);
    expect(
      policy.nextDelay(
        { isAxiosError: true, response: { status: 429, headers: { 'retry-after': '10' } } },
        1,
      ),
    ).toBeUndefined();
    clock.mockReturnValue(REMOTE_RETRY_BUDGET_MS);
    expect(policy.requestLimits(1000)).toBeUndefined();
  });
});
