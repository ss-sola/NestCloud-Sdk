import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LiveClient } from '@/observability/transport/client';
import { liveProof, LIVE_WIRE } from '@/observability/transport/protocol';
import type { LiveEndpoint, LiveWatch } from '@/observability/transport/types';

class Link {
  static opened: Link[] = [];
  readyState = 1;
  bufferedAmount = 0;
  onmessage?: (message: { data: string }) => void;
  onclose?: () => void;
  frames: Record<string, unknown>[] = [];
  constructor(readonly url: URL) {
    Link.opened.push(this);
  }
  receive(message: object) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  send(data: string) {
    this.frames.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
}
const secret = () => randomBytes(32).toString('hex');

function start() {
  const endpoint: LiveEndpoint = {
    identity: { service: 'system-service', instanceId: randomUUID(), name: 'one' },
    catalog: { routes: [], warnings: [], graphs: {} },
    watch: vi.fn(),
    stop: vi.fn(),
    dispose: vi.fn(),
  };
  const token = secret();
  const client = new LiveClient(endpoint, [
    { origin: 'https://registry.example', token },
    { origin: 'http://localhost:3001', token },
  ]);
  client.start();
  const socket = Link.opened[0];
  const challenge = secret();
  socket.receive({ type: 'challenge', challenge });
  const accept = (options: object = {}) =>
    socket.receive({
      type: 'ready',
      ...options,
      proof: liveProof(token, 'hub', challenge, String(socket.frames[0].nonce), endpoint.identity),
    });
  const rule: LiveWatch = {
    id: randomUUID(),
    service: endpoint.identity.service,
    routeId: 'GET /test',
    mode: 'next',
    expiresAt: Date.now() + 4000,
    maxCallsPerRequest: 30,
    maxSnapshotValuesPerCall: 60,
  };
  return { endpoint, client, token, socket, accept, rule };
}

beforeEach(() => {
  vi.useFakeTimers();
  Link.opened = [];
  vi.stubGlobal('WebSocket', Link);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it('仅通过双方认证后发布清单，错误凭据、断线和应用关闭时不遗留监听或重试', () => {
  const { client, socket, token } = start();
  expect(String(socket.url)).toBe('wss://registry.example/_internal/live-call-graph');
  expect(JSON.stringify(socket.frames)).not.toContain(token);
  socket.receive({ type: 'ready', proof: secret() });
  expect(socket.frames.map((f) => f.type)).toEqual(['hello']);
  expect(socket.readyState).toBe(3);
  vi.advanceTimersByTime(1500);
  expect(Link.opened).toHaveLength(2);
  expect(Link.opened[1].url.protocol).toBe('ws:');
  client.dispose();
  vi.advanceTimersByTime(120000);
  expect(Link.opened).toHaveLength(2);
});

it('不同意错误的快照级别和抽样限制', () => {
  const { client, endpoint, socket, accept, rule } = start();
  accept();
  for (const fields of [
    { captureLevel: 'all' },
    { sampleRate: 0 },
    { sampleRate: 1.5 },
    { sampleRate: 101 },
    { maxRequestsPerSecond: -1 },
    { maxRequestsPerSecond: 10001 },
  ]) {
    socket.receive({ type: 'watch', rule: { ...rule, ...fields }, key: secret() });
    expect(socket.frames.at(-1)).toEqual({ type: 'declined', id: rule.id });
  }
  expect(endpoint.watch).not.toHaveBeenCalled();
  client.dispose();
});

it('规则生效后才发事件；到期、停止与断线立即清理，不再上报', () => {
  const { client, endpoint, socket, accept, rule } = start();
  accept();
  expect(socket.frames.at(-1)?.type).toBe('catalog');
  const key = secret();
  client.emit(rule.id, { type: 'request' });
  expect(socket.frames.at(-1)?.type).toBe('catalog');
  socket.receive({ type: 'watch', rule, key });
  expect(endpoint.watch).toHaveBeenCalledWith(rule, key);
  expect(socket.frames.at(-1)).toEqual({ type: 'watching', id: rule.id });
  client.emit(rule.id, { type: 'request', requestId: 'a' });
  expect(socket.frames.at(-1)).toMatchObject({ type: 'event', id: rule.id });
  vi.advanceTimersByTime(4001);
  expect(endpoint.stop).toHaveBeenCalledWith(rule.id);
  client.emit(rule.id, { type: 'end' });
  expect(socket.frames.filter((x) => x.type === 'event')).toHaveLength(1);
  socket.receive({ type: 'watch', rule, key });
  expect(socket.frames.at(-1)?.type).toBe('declined');
  rule.expiresAt = Date.now() + 10000;
  socket.receive({ type: 'watch', rule, key });
  socket.receive({ type: 'stop', id: rule.id });
  expect(endpoint.stop).toHaveBeenCalledTimes(2);
  socket.receive({ type: 'watch', rule, key });
  socket.close();
  expect(endpoint.stop).toHaveBeenCalledTimes(3);
  client.dispose();
});

it('上报拥塞或中心停止发送心跳，释放规则且不对业务抛出异常', () => {
  const { client, endpoint, socket, accept, rule } = start();
  accept();
  socket.receive({ type: 'watch', rule, key: secret() });
  socket.bufferedAmount = LIVE_WIRE.maxBufferedBytes;
  expect(() => client.emit(rule.id, { type: 'leave' })).not.toThrow();
  expect(socket.readyState).toBe(3);
  expect(endpoint.stop).toHaveBeenCalledWith(rule.id);
  vi.advanceTimersByTime(1500);
  vi.advanceTimersByTime(LIVE_WIRE.handshakeMs);
  expect(Link.opened[1].readyState).toBe(3);
  client.dispose();
});
it('保活会延长连接期限，失去心跳后自动断开', () => {
  const { client, socket, accept } = start();
  accept();
  vi.advanceTimersByTime(LIVE_WIRE.heartbeatMs * 2);
  socket.receive({ type: 'ping' });
  expect(socket.frames.at(-1)).toEqual({ type: 'pong' });
  vi.advanceTimersByTime(LIVE_WIRE.heartbeatMs * 2);
  expect(socket.readyState).toBe(1);
  vi.advanceTimersByTime(LIVE_WIRE.heartbeatMs + 1);
  expect(socket.readyState).toBe(3);
  client.dispose();
});

it('同一认证连接承载指标和调用图，停止接口监听不停止上报，断开后不转投其他连接', () => {
  const { endpoint, socket, client, accept, rule } = start();
  const startMonitor = vi.fn(),
    stop = vi.fn();
  endpoint.monitor = { address: { host: 'worker', port: 3200 }, start: startMonitor, stop };
  expect(startMonitor).not.toHaveBeenCalled();
  accept({ monitorIntervalMs: 5000 });
  expect(socket.frames.at(-1)).toMatchObject({
    type: 'catalog',
    monitorAddress: endpoint.monitor.address,
  });
  expect(startMonitor).toHaveBeenCalledWith(5000, expect.any(Function));
  const emit = startMonitor.mock.calls[0][1];
  emit({ rssBytes: 21 });
  expect(socket.frames.at(-1)).toEqual({ type: 'metrics', metrics: { rssBytes: 21 } });
  socket.receive({ type: 'watch', rule, key: secret() });
  socket.receive({ type: 'stop', id: rule.id });
  expect(stop).not.toHaveBeenCalled();
  socket.bufferedAmount = LIVE_WIRE.maxBufferedBytes;
  emit({ rssBytes: 22 });
  expect(socket.readyState).toBe(1);
  socket.bufferedAmount = 0;
  emit({ rssBytes: 23 });
  expect(socket.frames.at(-1)).toMatchObject({ type: 'metrics', metrics: { rssBytes: 23 } });
  socket.close();
  expect(stop).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(1500);
  emit({ rssBytes: 24 });
  expect(socket.frames.filter((f) => f.type === 'metrics')).toHaveLength(2);
  expect(Link.opened[1].frames).toHaveLength(0);
  client.dispose();
});

it('旧中心没有声明监控周期时仅保持调用图连接', () => {
  const { endpoint, socket, client, accept } = start();
  const startMonitor = vi.fn();
  endpoint.monitor = {
    address: { host: 'worker', port: 3200 },
    start: startMonitor,
    stop: vi.fn(),
  };
  accept();
  expect(startMonitor).not.toHaveBeenCalled();
  expect(socket.frames.at(-1)).toEqual({ type: 'catalog', catalog: endpoint.catalog });
  client.dispose();
});
