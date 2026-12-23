import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContextService } from '@/context/context.service';
import {
  LIVE_CONTEXT_HEADER,
  livePropagation,
} from '@/observability/call-graph/propagation/live-propagation';
import type { LiveParent, LiveWatch } from '@/observability/transport/types';

function setup(options: Partial<LiveWatch> = {}) {
  const rule: LiveWatch = {
    id: randomUUID(),
    routeId: 'GET /items',
    service: 'system-service',
    mode: 'continuous',
    expiresAt: Date.now() + 60_000,
    maxCallsPerRequest: 100,
    maxSnapshotValuesPerCall: 10,
    ...options,
  };
  const parent: LiveParent = { watchId: rule.id, requestId: randomUUID(), parentId: randomUUID() };
  const key = randomBytes(32).toString('hex');
  livePropagation.watch(rule, key);
  return { rule, parent, key };
}

function outgoing(name = 'gateway.proxy') {
  const trace = ContextService.createOutboundTrace(name);
  try {
    expect(trace.headers.traceparent.split('-').slice(1, 3)).toEqual([trace.traceId, trace.spanId]);
    return trace.headers;
  } finally {
    trace.end();
  }
}

function receive(headers: Request['headers']) {
  const request = { headers: { ...headers } } as Request;
  const result = livePropagation.consume(request);
  expect(request.headers).not.toHaveProperty(LIVE_CONTEXT_HEADER);
  return result;
}

afterEach(() => {
  livePropagation.dispose();
  vi.useRealTimers();
});

describe('实时监听的单跳 HTTP 关联', () => {
  it('普通请求不注入标记，业务头、原始头、重复或无效的标记始终被清除', () => {
    expect(outgoing()).not.toHaveProperty(LIVE_CONTEXT_HEADER);
    const req = {
      headers: {
        'x-user': 'one',
        [LIVE_CONTEXT_HEADER]: 'untrusted',
        'X-Nest-Live-Context': 'other',
      },
      rawHeaders: [
        'X-Nest-Live-Context',
        'untrusted',
        'X-User',
        'one',
        LIVE_CONTEXT_HEADER,
        'other',
      ],
      headersDistinct: { [LIVE_CONTEXT_HEADER]: ['untrusted', 'other'] },
    } as unknown as Request;
    expect(livePropagation.consume(req)).toEqual([]);
    expect(req.headers).toEqual({ 'x-user': 'one' });
    expect(req.rawHeaders).toEqual(['X-User', 'one']);
    expect(req.headersDistinct).toEqual({});
    const { parent } = setup();
    expect(outgoing()).not.toHaveProperty(LIVE_CONTEXT_HEADER);
    livePropagation.run([parent], () => {
      expect(outgoing('remote.attempt')).not.toHaveProperty(LIVE_CONTEXT_HEADER);
      expect(outgoing('GET system-service')).not.toHaveProperty(LIVE_CONTEXT_HEADER);
      expect(ContextService.getTraceHeaders()).not.toHaveProperty(LIVE_CONTEXT_HEADER);
    });
  });

  it('绑定本次出站 traceId 和 span，多次尝试独立，HTTP 根保留空 parentId，不输出签名密钥', () => {
    ContextService.withTrace(() => {
      const { traceId } = ContextService.getTrace()!;
      const { parent, key } = setup({ traceId });
      const root = { ...parent, parentId: '' };
      const wrong = setup({ traceId: 'f'.repeat(32) });
      const [first, second] = livePropagation.run([root, wrong.parent], () => [
        outgoing(),
        outgoing(),
      ]);
      expect(first.traceparent.split('-')[1]).toBe(traceId);
      expect(first.traceparent).not.toBe(second.traceparent);
      expect(first[LIVE_CONTEXT_HEADER]).not.toBe(second[LIVE_CONTEXT_HEADER]);
      expect(first[LIVE_CONTEXT_HEADER]).not.toContain(key);
      expect(receive(first)).toEqual([root]);
      expect(receive(first)).toEqual([]);
      expect(receive(second)).toEqual([root]);
    });
  });

  it('拒绝篡改、错误签名、跨链路粘贴、重复字段与超长标记，并且无效输入不影响后续合法读取', () => {
    const { parent } = setup();
    const headers = livePropagation.run([parent], () => outgoing());
    const value = headers[LIVE_CONTEXT_HEADER];
    const other = outgoing();
    for (const traceparent of [
      undefined,
      'invalid',
      other.traceparent,
      headers.traceparent.replace(/-[a-f0-9]{16}-/, '-' + other.traceparent.split('-')[2] + '-'),
      headers.traceparent.slice(0, -2) + (headers.traceparent.endsWith('00') ? '01' : '00'),
    ]) {
      expect(receive({ ...headers, traceparent })).toEqual([]);
    }
    for (const invalid of [
      value.replace(parent.watchId, randomUUID()),
      value.replace(parent.requestId, randomUUID()),
      value.replace(parent.parentId, ''),
      value.slice(0, -1) + (value.endsWith('A') ? 'B' : 'A'),
      value.replace(/^1\./, '2.'),
      value + ', ' + value,
      value + ';' + 'x'.repeat(4096),
      [value, value],
    ])
      expect(receive({ ...headers, [LIVE_CONTEXT_HEADER]: invalid })).toEqual([]);
    expect(receive(headers)).toEqual([parent]);
  });

  it('网关 HTTP → 服务 → RPC 的关联沿用请求标识，下一跳使用当前任务的调用节点', () => {
    const { parent } = setup();
    const root = { ...parent, parentId: '' };
    const incoming = livePropagation.run([root], () => outgoing());
    const req = {
      method: 'GET',
      headers: { ...incoming, tracestate: 'vendor=sample' },
    } as unknown as Request;
    const res = Object.assign(new EventEmitter(), {
      setHeader: vi.fn(),
      writableFinished: true,
      statusCode: 200,
    }) as unknown as Response;
    ContextService.setStore({ req, res }, () => {
      const [received] = livePropagation.consume(req);
      expect(received).toEqual(root);
      expect(ContextService.getReq().headers).not.toHaveProperty(LIVE_CONTEXT_HEADER);
      expect(ContextService.getTraceHeaders().tracestate).toBe('vendor=sample');
      const next = { ...received, parentId: randomUUID() };
      livePropagation.run([next], () => {
        const rpc = ContextService.createOutboundTrace('GET rag-service', {
          service: 'rag-service',
        });
        expect(rpc.traceId).toBe(incoming.traceparent.split('-')[1]);
        expect(rpc.spanId).not.toBe(incoming.traceparent.split('-')[2]);
        expect(receive(rpc.headers)).toEqual([next]);
        expect(rpc.headers.tracestate).toBe('vendor=sample');
        expect(ContextService.getTraceHeaders()).not.toHaveProperty(LIVE_CONTEXT_HEADER);
        rpc.end();
      });
    });
    res.emit('finish');
    expect(res.setHeader).toHaveBeenCalledExactlyOnceWith(
      'x-trace-id',
      incoming.traceparent.split('-')[1],
    );
  });

  it('限制传播时效并在规则过期或停止时立即撤销旧关联', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = Date.now();
    const { parent } = setup();
    const short = setup({ expiresAt: now + 100 });
    const headers = livePropagation.run([parent, short.parent], () => outgoing());
    vi.setSystemTime(now - 6000);
    expect(receive(headers)).toEqual([]);
    vi.setSystemTime(now + 16_000);
    expect(receive(headers)).toEqual([]);
    livePropagation.run([parent, short.parent], () => {
      const next = outgoing();
      expect(receive(next)).toEqual([parent]);
      const cancelled = outgoing();
      livePropagation.stop(parent.watchId);
      expect(outgoing()).not.toHaveProperty(LIVE_CONTEXT_HEADER);
      expect(receive(cancelled)).toEqual([]);
    });
  });

  it('并发请求、嵌套父调用和清空作用域互相隔离，重置后旧异步任务不能使用新密钥', async () => {
    const { parent, rule } = setup();
    const one = { ...parent, requestId: randomUUID() };
    const two = { ...parent, requestId: randomUUID() };
    const visits = [one, two].map((current) =>
      livePropagation.run([current], async () => {
        await Promise.resolve();
        const nested = { ...current, parentId: randomUUID() };
        await livePropagation.run([nested], async () => {
          await Promise.resolve();
          expect(receive(outgoing())).toEqual([nested]);
          livePropagation.run([], () => expect(outgoing()).not.toHaveProperty(LIVE_CONTEXT_HEADER));
        });
        expect(receive(outgoing())).toEqual([current]);
      }),
    );
    expect(outgoing()).not.toHaveProperty(LIVE_CONTEXT_HEADER);
    await Promise.all(visits);
    livePropagation.run([parent], () => {
      const previous = outgoing();
      livePropagation.watch(rule, randomBytes(32).toString('hex'));
      expect(receive(previous)).toEqual([]);
      expect(outgoing()).not.toHaveProperty(LIVE_CONTEXT_HEADER);
      expect(receive(livePropagation.run([parent], () => outgoing()))).toEqual([parent]);
    });
  });

  it('最多并行 16 个独立监听，去重、停止和轮换只影响对应监听，重复下发规则不清空已消费记录', () => {
    const watches = Array.from({ length: 17 }, () => setup());
    const parents = watches.map(({ parent }) => parent);
    const [first, second] = livePropagation.run([parents[0], ...parents], () => [
      outgoing(),
      outgoing(),
    ]);
    expect(first[LIVE_CONTEXT_HEADER].length).toBeLessThanOrEqual(4096);
    expect(receive(first)).toEqual(parents.slice(0, 16));
    const { rule, key } = watches[0];
    livePropagation.watch(rule, key);
    expect(receive(first)).toEqual([]);
    livePropagation.stop(rule.id);
    livePropagation.watch(watches[1].rule, randomBytes(32).toString('hex'));
    expect(receive(second)).toEqual(parents.slice(2, 16));
    livePropagation.dispose();
    expect(livePropagation.run(parents, () => outgoing())).not.toHaveProperty(LIVE_CONTEXT_HEADER);
  });
});
