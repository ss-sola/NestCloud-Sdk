import { IsString } from 'class-validator';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import type { Request, Response } from 'express';
import { afterEach, expect, it, vi } from 'vitest';
import { ContextService } from '@/context/context.service';
import { ResponseUtil } from '@/common/response/response.util';
import {
  LIVE_CONTEXT_HEADER,
  livePropagation,
} from '@/observability/call-graph/propagation/live-propagation';
import { rememberCredentialPositions } from '@/observability/call-graph/credentials';
import { LiveRecorder } from '@/observability/call-graph/recorder/recorder';
import {
  RecorderSnapshot,
  SnapshotExclusions,
} from '@/observability/call-graph/recorder/recorder-snapshot';
import type { LiveEvent, LiveNode, LiveRoute, LiveWatch } from '@/observability/transport/types';

const traceId = 'a'.repeat(32);
const traceparent = '00-' + traceId + '-' + 'b'.repeat(16) + '-01';
const path = '/api/knowledge/document/:id';
const url = '/api/knowledge/document/42';
const route = (path: string, method = 'GET'): LiveRoute => ({
  method,
  path,
  id: method + ' ' + path,
  file: 'controller.ts',
  line: 5,
});
const node: LiveNode = {
  id: 'rag-service:Document.load',
  name: 'Document.load',
  service: 'rag-service',
  file: 'document.ts',
  line: 12,
};
const recorders: LiveRecorder[] = [];
afterEach(() => {
  for (const recorder of recorders) recorder.dispose();
  recorders.length = 0;
  livePropagation.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup(service = 'rag-service', routes: LiveRoute[] = [route(path)]) {
  const identity = {
    service,
    instanceId: randomUUID(),
    name: service,
    proxy: service === 'gateway-service',
  };
  const events: LiveEvent[] = [];
  const sink = vi.fn((watchId: string, event: LiveEvent) => {
    events.push({ ...event, watchId });
  });
  const recorder = new LiveRecorder(
    identity,
    { routes, warnings: [], graphs: {} },
    sink,
    service === 'NestCloud' ? { local: true, requestPrefix: '/public' } : undefined,
  );
  recorders.push(recorder);
  function watch(fields: Partial<LiveWatch> = {}) {
    const rule: LiveWatch = {
      service,
      id: randomUUID(),
      routeId: routes[0].id,
      mode: 'continuous',
      captureLevel: 'full',
      expiresAt: Date.now() + 60000,
      maxCallsPerRequest: 100,
      maxSnapshotValuesPerCall: 100,
      ...fields,
    };
    recorder.watch(rule);
    return rule;
  }
  return { recorder, identity, events, watch, sink };
}

function exchange(target = url, fields: Record<string, unknown> = {}) {
  const req = Object.assign(new EventEmitter(), {
    method: 'GET',
    originalUrl: target,
    url: target,
    headers: { traceparent },
    query: {},
    ...fields,
  }) as unknown as Request;
  const res = Object.assign(new EventEmitter(), {
    statusCode: 200,
    setHeader: vi.fn(),
    getHeaders: () => ({ 'content-type': 'application/json', 'set-cookie': 'private-marker' }),
    json: vi.fn(function (this: Response) {
      return this;
    }),
    send: vi.fn(function (this: Response) {
      return this;
    }),
  }) as unknown as Response;
  function run<T>(recorder: LiveRecorder, next: () => T): T {
    let value!: T;
    ContextService.setStore({ req, res }, () =>
      recorder.middleware(req, res, () => {
        value = next();
      }),
    );
    return value;
  }
  return { req, res, run };
}

it('未指定采集内容时不会读取业务值、替换响应或生成参数事件，异常仍有耗时与状态', () => {
  const { recorder, events, watch } = setup();
  watch({ captureLevel: undefined });
  const { req, res, run } = exchange();
  const query = vi.fn(() => ({ field: 'private' }));
  Object.defineProperty(req, 'query', { get: query });
  const readHeaders = vi.spyOn(res, 'getHeaders');
  const capture = vi.spyOn(RecorderSnapshot.prototype, 'capture');
  const protect = vi.spyOn(SnapshotExclusions.prototype, 'protect');
  const headerFields = vi.spyOn(SnapshotExclusions.prototype, 'headerFields');
  const { send, json } = res;
  run(recorder, () => {
    expect(res.send).toBe(send);
    expect(res.json).toBe(json);
    expect(() =>
      recorder.invoke(node, ['private'], () => {
        throw Error('private');
      }),
    ).toThrow('private');
    res.json({ value: 'private' });
    res.emit('finish');
  });
  for (const spy of [query, readHeaders, capture, protect, headerFields])
    expect(spy).not.toHaveBeenCalled();
  expect(events.map((e) => e.type)).toEqual(['request', 'enter', 'leave', 'end']);
  expect(events[2]).toMatchObject({
    state: 'error',
    durationMs: expect.any(Number),
    callId: events[1].callId,
  });
  for (const item of events)
    for (const key of [
      'args',
      'result',
      'parameters',
      'requestHeaders',
      'responseHeaders',
      'responseBody',
    ])
      expect(item).not.toHaveProperty(key);
  expect(JSON.stringify(events)).not.toContain('private');
});

it('同一请求的三档订阅互相隔离，入参模式不采集方法结果或 HTTP 响应', () => {
  const { recorder, events, watch } = setup();
  const timing = watch({ captureLevel: 'timing' }),
    inputs = watch({ captureLevel: 'inputs' }),
    full = watch();
  const { req, res, run } = exchange();
  run(recorder, () => {
    req.body = { title: 'business-input', token: 'redact-me' };
    recorder.invoke(node, [req.body], () => 'business-output');
    res.json({ message: 'response-output' });
    res.emit('finish');
  });
  for (const rule of [timing, inputs, full]) {
    const own = events.filter((e) => e.watchId === rule.id);
    const data = JSON.stringify(own);
    expect(own.filter((e) => e.type === 'enter')).toHaveLength(1);
    expect(own.find((e) => e.type === 'leave')).toMatchObject({
      durationMs: expect.any(Number),
      state: 'ok',
    });
    expect(data).not.toContain('redact-me');
    expect(data.includes('business-input')).toBe(rule !== timing);
    expect(data.includes('business-output')).toBe(rule === full);
    expect(data.includes('response-output')).toBe(rule === full);
    expect(
      Object.hasOwn(
        own.find((e) => e.type === 'leave')!,
        'result',
      ),
    ).toBe(rule === full);
    expect(Object.hasOwn(own.at(-1)!, 'responseHeaders')).toBe(rule === full);
  }
});

it('入参模式不读取或包装响应，单独记录请求及方法参数', () => {
  const { recorder, watch, events } = setup();
  watch({ captureLevel: 'inputs' });
  const { res, run } = exchange();
  const { json, send } = res;
  const headers = vi.spyOn(res, 'getHeaders');
  run(recorder, () => {
    expect(res.json).toBe(json);
    expect(res.send).toBe(send);
    recorder.invoke(node, ['input'], () => 123);
    res.emit('finish');
  });
  expect(events.find((e) => e.type === 'enter')?.args).toEqual(['input']);
  expect(headers).not.toHaveBeenCalled();
});

it('同实例连续监听先匹配再抽样，按监听分别限速，next 只消费第一个匹配项', () => {
  vi.useFakeTimers();
  const { recorder, watch, events } = setup();
  const rate = watch({ sampleRate: 50, userId: '8' }),
    capped = watch({ maxRequestsPerSecond: 2 });
  const next = watch({ mode: 'next', sampleRate: 1 });
  function hit(id = 8) {
    const { res, run } = exchange(url, { currentAccount: { id } });
    run(recorder, () => res.emit('finish'));
  }
  const count = (r: LiveWatch) =>
    events.filter((e) => e.watchId === r.id && e.type === 'request').length;
  hit(7);
  hit();
  expect(count(rate)).toBe(0);
  hit();
  hit();
  hit();
  expect(count(rate)).toBe(2);
  expect(count(capped)).toBe(2);
  expect(count(next)).toBe(1);
  vi.advanceTimersByTime(1000);
  hit();
  expect(count(capped)).toBe(3);
});

it('数组展示总长度，长字符串在哈希查找之前截断，重复宽对象读取修改后的字段', () => {
  const exclusions = new SnapshotExclusions();
  const capture = (value: unknown) => new RecorderSnapshot(1000, exclusions).capture(value);
  const match = vi.spyOn(exclusions, 'matches');
  expect(capture('a'.repeat(100000))).toBe('[TRUNCATED]');
  expect(match).not.toHaveBeenCalled();
  expect(capture(Array(100000).fill(1))).toEqual([
    ...Array(10).fill(1),
    { truncated: true, total: 100000 },
  ]);
  const obj = Object.fromEntries(Array.from({ length: 100 }, (_, i) => ['k' + i, i]));
  const first = capture(obj);
  obj.k0 = 42;
  expect(capture(obj)).toMatchObject({ k0: 42 });
  expect(first).toMatchObject({ k0: 0 });
  delete obj.k0;
  expect(capture(obj)).not.toHaveProperty('k0');
  expect(capture(obj)).toHaveProperty('k48');
});

it('无监听仍剥离内部标记，直接执行同步操作，不触发参数投影、替换响应、附加回调或发送事件', () => {
  const { recorder, sink } = setup();
  const { req, res, run } = exchange(url, { headers: { [LIVE_CONTEXT_HEADER]: 'untrusted' } });
  const json = res.json;
  const submit = vi.fn(() => 123);
  const trap = vi.fn();
  expect(
    run(recorder, () => recorder.invoke(node, [new Proxy({}, { ownKeys: trap })], submit)),
  ).toBe(123);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(trap).not.toHaveBeenCalled();
  expect(sink).not.toHaveBeenCalled();
  expect(req.headers).not.toHaveProperty(LIVE_CONTEXT_HEADER);
  expect(res.json).toBe(json);
  expect(req.listenerCount('aborted')).toBe(0);
  expect(res.listenerCount('finish')).toBe(1); // 仅 SDK 原有的 HTTP trace。
  res.emit('finish');
});

it('仅命中真实实例、模板、traceId 和登录账户，next 同步占用且重发规则不重复领取', () => {
  const { watch, identity, events, recorder } = setup();
  const rule = watch({ mode: 'next', instanceId: identity.instanceId, traceId, userId: '17' });
  watch({ instanceId: randomUUID() });
  watch({ traceId: 'c'.repeat(32) });
  watch({ service: 'gateway-service' });
  watch({ routeId: 'GET /unexpected' });
  const session = { account: { accountId: 17 }, id: 'private-marker' };
  const inputs = [
    exchange(url, { headers: { 'x-user-id': '17', traceparent }, session: { id: '17' } }),
    exchange(url, { session, method: 'POST' }),
    exchange(url + '/more', { session }),
    exchange(url, { session, headers: { 'x-trace-id': traceId } }),
  ];
  for (const input of inputs) input.run(recorder, () => input.res.emit('finish'));
  expect(events).toEqual([]);
  const first = exchange(url + '?token=private-marker', { session });
  first.run(recorder, () => undefined);
  recorder.watch({ ...rule });
  const second = exchange(url, { currentAccount: { id: 17 } });
  second.run(recorder, () => second.res.emit('finish'));
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    type: 'request',
    watchId: rule.id,
    userId: '17',
    instanceId: identity.instanceId,
    service: identity.service,
    traceId,
    routeId: rule.routeId,
    path,
    parameters: { path: { id: '42' } },
  });
  first.res.emit('finish');
  expect(events.map((e) => e.type)).toEqual(['request', 'requestParams', 'end']);
  expect(JSON.stringify(events)).not.toContain('private-marker');
});

it('并发请求、递归和并行方法各自保留父子关系，enter 在业务执行前到达，原 Promise 身份及返回值不变', async () => {
  const { watch, events, recorder } = setup();
  watch();
  let resume!: () => void;
  const waiting = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const tasks = ['first', 'second'].map((name, index) => {
    const { res, run } = exchange();
    return run(recorder, async () => {
      let original!: Promise<string>;
      const observed = recorder.invoke(node, [name], () => {
        expect(events.at(-1)).toMatchObject({ type: 'enter', parentId: null, args: [name] });
        original = Promise.all(
          [0, 1].map((child) =>
            recorder.invoke(node, [name, child], async () => {
              if (index === 0) await waiting;
              await Promise.resolve();
              return recorder.invoke(node, [name, child, 'nested'], () => child);
            }),
          ),
        ).then(() => name);
        return original;
      });
      expect(observed).toBe(original);
      expect(await observed).toBe(name);
      res.emit('finish');
    });
  });
  await tasks[1];
  expect(events.filter((e) => e.type === 'end')).toHaveLength(1);
  resume();
  await Promise.all(tasks);
  const roots = events.filter((e) => e.type === 'request');
  expect(roots).toHaveLength(2);
  expect(new Set(roots.map((e) => e.requestId)).size).toBe(2);
  expect(new Set(events.filter((e) => e.type === 'enter').map((e) => e.callId)).size).toBe(10);
  roots.forEach((root, index) => {
    const name = index === 0 ? 'first' : 'second';
    const current = events.filter((e) => e.requestId === root.requestId);
    const enter = current.filter((e) => e.type === 'enter');
    expect(enter).toHaveLength(5);
    expect(enter[0]).toMatchObject({
      node,
      startedAt: expect.any(Number),
      parentId: null,
      args: [name],
    });
    for (const i of [1, 2]) {
      expect(enter[i].parentId).toBe(enter[0].callId);
      expect(enter[i + 2]).toMatchObject({
        args: [name, i - 1, 'nested'],
        parentId: enter[i].callId,
      });
    }
    for (const call of enter) {
      const leave = current.filter((e) => e.type === 'leave' && e.callId === call.callId);
      expect(leave).toHaveLength(1);
      expect(leave[0]).toMatchObject({ durationMs: expect.any(Number), state: 'ok' });
    }
    expect(current.at(-1)).toMatchObject({ type: 'end', status: 200, aborted: false, dropped: 0 });
  });
});

it('多个同时命中的规则各有调用预算、快照预算和停止时间，0 解除对应数量限制', () => {
  const { recorder, watch, events } = setup();
  const small = watch({ maxCallsPerRequest: 1, maxSnapshotValuesPerCall: 2 });
  const large = watch({ maxCallsPerRequest: 0, maxSnapshotValuesPerCall: 0 });
  const { run, res } = exchange(url, { currentAccount: { userId: 'account-7' } });
  run(recorder, () => {
    for (let i = 0; i < 5; i++) recorder.invoke(node, [i, 2, 3], () => i);
    res.emit('finish');
  });
  const limited = events.filter((e) => e.watchId === small.id);
  const full = events.filter((e) => e.watchId === large.id);
  expect(limited.find((e) => e.type === 'enter')?.args).toEqual([0, '[TRUNCATED]']);
  expect(limited.at(-1)).toMatchObject({ type: 'end', dropped: 4 });
  expect(full[0].userId).toBe('account-7');
  expect(full.filter((e) => e.type === 'enter')).toHaveLength(5);
  expect(full.at(-1)).toMatchObject({ type: 'end', dropped: 0 });
});

it('同步异常和拒绝对象原样透传，方法不重试，错误文本及快照故障不进入业务', async () => {
  const { watch, events, recorder, sink } = setup();
  watch();
  const { res, run } = exchange();
  const error = new Error('private-marker');
  const fail = vi.fn(() => {
    throw error;
  });
  await run(recorder, async () => {
    expect(() => recorder.invoke(node, [], fail)).toThrow(error);
    const rejected = Promise.reject(error);
    expect(recorder.invoke(node, [], () => rejected)).toBe(rejected);
    await expect(rejected).rejects.toBe(error);
    sink.mockImplementationOnce(() => {
      throw error;
    });
    const value = Object.create(null);
    Object.defineProperty(value, 'unsafeGetter', { get: fail, enumerable: true });
    expect(recorder.invoke(node, [], () => value)).toBe(value);
    res.emit('finish');
  });
  expect(fail).toHaveBeenCalledTimes(1);
  expect(events.filter((e) => e.type === 'leave' && e.state === 'error')).toHaveLength(2);
  expect(JSON.stringify(events)).not.toContain('private-marker');
});

it('首次方法前补充已解析的请求参数，按字段脱敏，响应及其副本保持独立', () => {
  const { watch, events, recorder } = setup();
  watch();
  const marker = 'private-marker';
  const session = { account: { accountId: 9, extra: marker } };
  const { req, res, run } = exchange(url + '?q=hello&apiKey=' + marker, {
    headers: {
      traceparent,
      authorization: 'Bearer ' + marker,
      cookie: marker,
      'x-untrusted': marker,
      'content-type': 'application/json',
    },
    query: { q: 'hello', apiKey: marker },
    session,
  });
  const originalJson = res.json;
  run(recorder, () => {
    req.body = { active: false, password: marker, nested: { session: marker } };
    const payload = ResponseUtil.success({ name: 'captured', access_token: marker });
    recorder.invoke(
      node,
      [req, res, req.headers, session, session.account, req.body],
      () => payload,
    );
    expect(res.json(payload)).toBe(res);
    payload.data.name = 'changed';
    res.emit('finish');
    res.emit('close');
  });
  expect(res.json).toBe(originalJson);
  expect(events[0].requestHeaders).toEqual({
    traceparent,
    authorization: '[REDACTED]',
    cookie: '[REDACTED]',
    'x-untrusted': '[REDACTED]',
    'content-type': 'application/json',
  });
  expect(events[1]).toMatchObject({
    type: 'requestParams',
    parameters: { query: { q: 'hello' }, body: { active: false, password: '[REDACTED]' } },
  });
  expect(events[2].args).toEqual([
    '[OMITTED]',
    '[OMITTED]',
    events[0].requestHeaders,
    '[OMITTED]',
    '[OMITTED]',
    expect.objectContaining({ active: false }),
  ]);
  expect(events[3].result).toMatchObject({ data: { name: 'captured' } });
  expect(events.at(-1)).toMatchObject({
    type: 'end',
    responseBody: { data: { name: 'captured', access_token: '[REDACTED]' } },
    responseHeaders: { 'content-type': 'application/json', 'set-cookie': '[REDACTED]' },
  });
  expect(events.filter((e) => e.type === 'end')).toHaveLength(1);
  expect(JSON.stringify(events)).not.toContain(marker);
  expect(req.body.password).toBe(marker);
});

it('事务、流、数据库对象、Proxy、getter、循环、过长值和嵌套凭据不会绕过安全快照', () => {
  const marker = 'private-marker';
  const trap = vi.fn(() => {
    throw new Error(marker);
  });
  const nested: Record<string, unknown> = {
    safe: 123,
    authorization: marker,
    cookie: marker,
    password: marker,
    accessKey: marker,
    secret_key: marker,
    session: marker,
  };
  Object.defineProperty(nested, 'computed', { get: trap, enumerable: true });
  nested.self = nested;
  const value = new RecorderSnapshot(0, new SnapshotExclusions()).capture([
    { query: trap, host: marker },
    { isTransaction: true, details: marker },
    { pipe: trap, cache: marker },
    new Proxy({}, { ownKeys: trap }),
    new Readable(),
    Buffer.from(marker),
    nested,
    'Bearer ' + marker,
    'postgres://user:' + marker + '@db/database',
    'x'.repeat(500),
    Array.from({ length: 1_000_000 }, () => 0),
  ]);
  expect(JSON.stringify(value)).not.toContain(marker);
  expect(JSON.stringify(value)).toContain('[TRUNCATED]');
  expect(value?.[6]).toMatchObject({ safe: 123, self: '[TRUNCATED]', authorization: '[REDACTED]' });
  expect(trap).not.toHaveBeenCalled();
});

it('客户端中断、停止监听和到期后均不再上报迟到结果，响应钩子被恢复', async () => {
  const { watch, events, recorder } = setup();
  vi.useFakeTimers();
  const rule = watch();
  const first = exchange();
  const json = first.res.json;
  await first.run(recorder, async () => {
    const delayed = recorder.invoke(node, [], () => Promise.resolve('too late'));
    first.req.emit('aborted');
    first.res.emit('close');
    first.res.emit('finish');
    await delayed;
  });
  expect(first.res.json).toBe(json);
  expect(events.at(-1)).toMatchObject({ type: 'end', aborted: true });
  expect(events.filter((e) => e.type === 'end')).toHaveLength(1);
  expect(events.some((e) => e.type === 'leave')).toBe(false);
  const second = exchange();
  const send = second.res.send;
  second.run(recorder, () => {
    recorder.stop(rule.id);
    recorder.invoke(node, [], () => true);
    second.res.emit('finish');
  });
  expect(second.res.send).toBe(send);
  expect(events.at(-1)?.type).toBe('request');
  watch({ expiresAt: Date.now() + 50 });
  const count = events.length;
  vi.advanceTimersByTime(51);
  const last = exchange();
  last.run(recorder, () => last.res.emit('finish'));
  expect(events).toHaveLength(count);
});

it('仅接续本机已监听的有效上游，复用其 requestId，HTTP 和业务方法形成两层调用', () => {
  const { recorder, events, watch } = setup();
  const rule = watch({
    service: 'gateway-service',
    instanceId: randomUUID(),
    routeId: 'GET /api/entry',
  });
  const remoteOnly = { ...rule, id: randomUUID() };
  for (const option of [rule, remoteOnly])
    livePropagation.watch(option, randomBytes(32).toString('hex'));
  const requestId = randomUUID();
  const parentId = randomUUID();
  const parents = [rule, remoteOnly].map((item) => ({ watchId: item.id, requestId, parentId }));
  const upstream = livePropagation.run(parents, () =>
    ContextService.createOutboundTrace('gateway.proxy'),
  );
  const { req, res, run } = exchange(url, { headers: { ...upstream.headers } });
  upstream.end();
  run(recorder, () => {
    recorder.invoke(node, [42], () => {
      const outbound = ContextService.createOutboundTrace('gateway.proxy');
      const received = livePropagation.consume({ headers: outbound.headers } as Request);
      outbound.end();
      expect(received).toEqual([{ watchId: rule.id, requestId, parentId: events[1].callId }]);
    });
    res.statusCode = 502;
    res.emit('finish');
  });
  expect(req.headers).not.toHaveProperty(LIVE_CONTEXT_HEADER);
  expect(events.map((e) => e.type)).toEqual(['enter', 'enter', 'leave', 'leave']);
  expect(events[0]).toMatchObject({
    requestId,
    parentId,
    node: { service: 'rag-service', name: 'GET ' + path },
  });
  expect(events[1]).toMatchObject({ requestId, parentId: events[0].callId, node });
  expect(events[3]).toMatchObject({
    requestId,
    callId: events[0].callId,
    state: 'error',
    result: { status: 502 },
  });
});

it('下游沿用已采样的根请求，在一次业务执行中分别限制三档的 HTTP 和方法事件', () => {
  const { recorder, watch, events } = setup();
  const rules = (['timing', 'inputs', 'full'] as const).map((captureLevel) =>
    watch({
      service: 'gateway-service',
      routeId: 'GET /api/entry',
      captureLevel,
      sampleRate: 1,
      maxRequestsPerSecond: 1,
    }),
  );
  for (const rule of rules) livePropagation.watch(rule, randomBytes(32).toString('hex'));
  const parents = rules.map(({ id }) => ({
    watchId: id,
    requestId: randomUUID(),
    parentId: randomUUID(),
  }));
  for (let i = 0; i < 2; i++) {
    const outgoing = livePropagation.run(parents, () =>
      ContextService.createOutboundTrace('gateway.proxy'),
    );
    const { req, res, run } = exchange(url, { headers: { ...outgoing.headers } });
    outgoing.end();
    run(recorder, () => {
      req.body = { order: i };
      recorder.invoke(node, [req.body], () => ({ message: 'method-result' }));
      res.json({ message: 'http-result' });
      res.emit('finish');
    });
  }
  const [timing, inputs, full] = rules.map((rule) => events.filter((e) => e.watchId === rule.id));
  for (const group of [timing, inputs, full]) {
    expect(group.map((e) => e.type)).toEqual([
      'enter',
      'enter',
      'leave',
      'leave',
      'enter',
      'enter',
      'leave',
      'leave',
    ]);
    expect(group[1].parentId).toBe(group[0].callId);
    expect(group[3].durationMs).toEqual(expect.any(Number));
  }
  expect(JSON.stringify(timing)).not.toMatch(/"args"|"parameters"|"result"|"responseBody"/);
  expect(inputs[1].args).toEqual([{ order: 0 }]);
  expect(inputs[3].parameters).toMatchObject({ body: { order: 0 } });
  expect(JSON.stringify(inputs)).not.toMatch(/"result"|method-result|http-result/);
  expect(full[2].result).toEqual({ message: 'method-result' });
  expect(full[3].result).toMatchObject({ responseBody: { message: 'http-result' } });
});

it('公共入口忽略有效内部标记，NestCloud 归一化 /public/api 并保留普通快照', () => {
  for (const service of ['gateway-service', 'NestCloud']) {
    const registry = '/api/registry/overview';
    const { recorder, events, watch } = setup(service, [route(registry)]);
    const rule = watch();
    livePropagation.watch(rule, randomBytes(32).toString('hex'));
    const requestId = randomUUID();
    const upstream = livePropagation.run([{ watchId: rule.id, requestId, parentId: '' }], () =>
      ContextService.createOutboundTrace('gateway.proxy'),
    );
    const { req, res, run } = exchange((service === 'NestCloud' ? '/public' : '') + registry, {
      headers: upstream.headers,
    });
    upstream.end();
    expect(req.headers).toHaveProperty(LIVE_CONTEXT_HEADER);
    run(recorder, () => {
      recorder.invoke(node, ['safe'], () => 42);
      res.json({ value: 42 });
      res.emit('finish');
    });
    expect(req.headers).not.toHaveProperty(LIVE_CONTEXT_HEADER);
    expect(events[0]).toMatchObject({ type: 'request', path: registry });
    expect(events[0].requestId).not.toBe(requestId);
    expect(events[0].requestHeaders).not.toHaveProperty(LIVE_CONTEXT_HEADER);
    expect(events[2].args).toEqual(['safe']);
    expect(events[3].result).toBe(42);
    expect(events.at(-1)?.responseBody).toEqual({ value: 42 });
  }
});

it('会话和凭据即使单独传给下游方法也不暴露，网关路由方法不保留原始查询串', () => {
  const { recorder, watch, events } = setup('gateway-service');
  watch();
  const { run, res } = exchange(url, {
    headers: {
      authorization: 'Bearer opaque-value',
      cookie: 'sid=cookie-value; seen=1',
      'x-api-key': 'key-value',
    },
    sessionID: 'sid-value',
    body: { password: 'password-value' },
  });
  run(recorder, () => {
    recorder.invoke(
      node,
      ['opaque-value', 'cookie-value', 'sid-value', 'key-value', 'password-value'],
      () => 'opaque-value',
    );
    recorder.invoke(
      { ...node, name: 'AnyProxy.find' },
      ['/items?secret=raw-query'],
      () => 'raw-query',
    );
    res.emit('finish');
  });
  expect(events[2].args).toEqual(Array(5).fill('[REDACTED]'));
  expect(events[3].result).toBe('[REDACTED]');
  expect(events[4].args).toEqual(['/items?secret=[REDACTED]']);
  expect(events[5].result).toBe('[REDACTED]');
  expect(JSON.stringify(events)).not.toMatch(
    /raw-query|opaque-value|cookie-value|sid-value|key-value|password-value/,
  );
});

it('监听期间停止回收响应钩子和待发参数，之后仍能原样执行方法', () => {
  const { recorder, watch, events } = setup();
  watch();
  const { req, res, run } = exchange();
  const send = res.send;
  run(recorder, () => {
    recorder.dispose();
    expect(req.listenerCount('aborted')).toBe(0);
    expect(res.send).toBe(send);
    expect(recorder.invoke(node, [], () => 17)).toBe(17);
    res.emit('finish');
  });
  expect(events.map((event) => event.type)).toEqual(['request']);
});

it('同步分发的未命中请求不复用上一个请求的方法上下文', () => {
  const { recorder, events, watch } = setup();
  watch();
  const outer = exchange();
  const inner = exchange('/api/unmatched');
  outer.run(recorder, () => {
    recorder.invoke(node, [], () => {
      inner.run(recorder, () => {
        expect(recorder.invoke(node, ['unmatched'], () => 2)).toBe(2);
        inner.res.emit('finish');
      });
      recorder.invoke(node, ['matched'], () => 1);
    });
    outer.res.emit('finish');
  });
  const calls = events.filter((event) => event.type === 'enter');
  expect(calls).toHaveLength(2);
  expect(calls[1]).toMatchObject({ args: ['matched'], parentId: calls[0].callId });
});

it.each([
  '/api/control-plane/session',
  '/api/call-graph/events',
  '/api/observability/probe-session',
  '/api/trace-logs',
  '/api/auth/login',
  '/api/config-files/page',
  '/api/account/reset-password',
])('允许监听 %s，完整快照也不向客户端泄漏敏感值', (path) => {
  const { events, recorder, watch } = setup('new-service', [route(path)]);
  watch();
  const marker = 'private-input';
  const request = exchange(path, { body: { password: marker }, query: { raw: marker } });
  request.run(recorder, () => {
    recorder.invoke(node, [marker], () => marker);
    request.res.json({ content: marker });
    request.res.emit('finish');
  });
  expect(events.map((e) => e.type)).toEqual(['request', 'requestParams', 'enter', 'leave', 'end']);
  expect(events.at(-1)?.durationMs).toEqual(expect.any(Number));
  expect(JSON.stringify(events)).not.toContain(marker);
});

it('本地上报调用同一个已包装的管理服务时不递归采集', () => {
  const { recorder, sink, events, watch } = setup('NestCloud');
  watch();
  const record = sink.getMockImplementation()!;
  sink.mockImplementation((id, event) => {
    recorder.invoke(node, [], () => record(id, event));
  });
  const request = exchange();
  request.run(recorder, () => {
    recorder.invoke(node, [], () => true);
    request.res.emit('finish');
  });
  expect(events.map((e) => e.type)).toEqual(['request', 'requestParams', 'enter', 'leave', 'end']);
});

it('可显示查询 Form 及继承的已校验字段，仍拒绝未声明字段、私有访问器和令牌', () => {
  class PageForm {
    @IsString() cursor = 'previous';
  }
  class QueryForm extends PageForm {
    @IsString() module = 'flow-1';
    @IsString() accessToken = 'private-login';
    privateValue = 'not-declared';
    @IsString() get hidden() {
      throw Error('getter executed');
    }
  }
  const snap = new RecorderSnapshot(100, new SnapshotExclusions());
  const values = snap.capture([new QueryForm()]);
  expect(values).toEqual([{ cursor: 'previous', module: 'flow-1', accessToken: '[REDACTED]' }]);
  expect(JSON.stringify(values)).not.toContain('private-login');
  class UnsafeForm {
    name = 'untagged';
  }
  expect(snap.capture(new UnsafeForm())).toBe('[OMITTED]');
});

it('NestCloud 自身保留注册概览、实例元数据和普通消息，仅隐藏凭据', () => {
  const path = '/api/registry/overview';
  const { recorder, events, watch } = setup('NestCloud', [route(path)]);
  watch();
  const { res, run } = exchange('/public' + path);
  const snapshot = {
    serviceCount: 3,
    instanceCount: 4,
    auditCount: 12,
    groupCount: 5,
    metadata: { host: 'api.example', secret: 'private' },
  };
  run(recorder, () => {
    recorder.invoke(
      { ...node, service: 'NestCloud', name: 'RegistryService.getOverview' },
      [],
      () => snapshot,
    );
    res.json({ code: 200, message: 'ok', data: snapshot });
    res.emit('finish');
  });
  const data = { ...snapshot, metadata: { host: 'api.example', secret: '[REDACTED]' } };
  expect(events.find((e) => e.type === 'leave')?.result).toEqual(data);
  expect(events.find((e) => e.type === 'end')?.responseBody).toEqual({
    code: 200,
    message: 'ok',
    data,
  });
  expect(JSON.stringify(events)).not.toContain('private');
});

it('登录请求在采集端逐字段脱敏，保留自定义头、多值头、长 ID 和普通配置', () => {
  const path = '/api/auth/login';
  const { recorder, events, watch } = setup('NestCloud', [route(path)]);
  watch();
  const agent = 'browser/'.repeat(25);
  const { res, run } = exchange('/public' + path, {
    headers: {
      Authorization: 'Bearer private-a',
      Cookie: 'sid=private-b',
      'X-Api-KEY': 'private-c',
      'user-agent': agent,
      'x-request-id': traceId,
      referer: '/home?page=2&access%5Ftoken=private-d',
    },
    body: { username: 'admin', password: 'private-e' },
  });
  res.getHeaders = () => ({
    'set-cookie': ['a=private-f', 'b=private-g'],
    'x-tag': ['one', 'two'],
    'x-rate': 3,
  });
  const args = [
    { key: 'business', author: 'owner', items: [{ name: 'dbPassword', value: 'private-h' }] },
    'private-e',
  ];
  const result = {
    name: 'admin',
    accessToken: 'private-i',
    metadata: { signing_key: 'private-j' },
  };
  run(recorder, () => {
    recorder.invoke({ ...node, name: 'AuthService.login' }, args, () => result);
    recorder.invoke({ ...node, name: 'AuthService.issueToken' }, [17], () => 'private-k');
    res.json(result);
    res.emit('finish');
  });
  expect(events[0].requestHeaders).toEqual({
    Authorization: '[REDACTED]',
    Cookie: '[REDACTED]',
    'X-Api-KEY': '[REDACTED]',
    'user-agent': agent,
    'x-request-id': traceId,
    referer: '/home?page=2&access%5Ftoken=[REDACTED]',
  });
  expect(events[2].args).toEqual([
    { key: 'business', author: 'owner', items: [{ name: 'dbPassword', value: '[REDACTED]' }] },
    '[REDACTED]',
  ]);
  expect(events[3].result).toEqual({
    name: 'admin',
    accessToken: '[REDACTED]',
    metadata: { signing_key: '[REDACTED]' },
  });
  expect(events[5].result).toBe('[REDACTED]');
  expect(events.at(-1)?.responseHeaders).toEqual({
    'set-cookie': '[REDACTED]',
    'x-tag': ['one', 'two'],
    'x-rate': 3,
  });
  expect(JSON.stringify(events)).not.toContain('private-');
});

it('具名位置凭据和重复值脱敏，不修改原始参数或隐藏相邻业务字段', () => {
  const sample = { ...node, name: 'Session.login' };
  rememberCredentialPositions(sample, 'async login(username, password, api_key, tenant) {}');
  const snap = new RecorderSnapshot(100, new SnapshotExclusions());
  const args = ['operator', 'private-pw', 'private-key', 'tenant-01'];
  expect(snap.argumentsFor(sample, args)).toEqual([
    'operator',
    '[REDACTED]',
    '[REDACTED]',
    'tenant-01',
  ]);
  expect(snap.capture(['private-key', 123456, { pin: 123456, enabled: true }])).toEqual([
    '[REDACTED]',
    '[REDACTED]',
    { pin: '[REDACTED]', enabled: true },
  ]);
  expect(args[1]).toBe('private-pw');
  expect(JSON.stringify(sample)).not.toContain('api_key');
});

it('重复查询凭据拆成单值后仍然脱敏，嵌套 JSON 内的凭据不影响普通字段', () => {
  const snap = new RecorderSnapshot(100, new SnapshotExclusions());
  expect(snap.capture({ password: ['first-pw', 'second-pw'], page: 2 })).toEqual({
    password: '[REDACTED]',
    page: 2,
  });
  expect(snap.capture(['first-pw', 'second-pw', 'ordinary'])).toEqual([
    '[REDACTED]',
    '[REDACTED]',
    'ordinary',
  ]);
  expect(snap.capture('{"name":"demo","token":"eyJabc.def.ghi"}')).toBe(
    '{"name":"demo","token":"[REDACTED]"}',
  );
});

it('头部使用独立预算，配置 JSON 和查询串只隐藏凭据', () => {
  const snap = new RecorderSnapshot(3, new SnapshotExclusions());
  expect(snap.headers({ one: 1, two: 2 })).toEqual({ one: 1, two: 2 });
  expect(snap.capture({ name: 'item' })).toEqual({ name: 'item' });
  expect(snap.headers({ count: 1 })).toEqual({ count: 1 });
  const config = new RecorderSnapshot(0, new SnapshotExclusions());
  expect(config.capture('{"name":"demo","dbPassword":"hidden"}')).toBe(
    '{"name":"demo","dbPassword":"[REDACTED]"}',
  );
  expect(config.capture('/orders?access_token=hidden&page=2')).toBe(
    '/orders?access_token=[REDACTED]&page=2',
  );
  expect(config.capture('DB_PASSWORD=hidden')).toBe('[REDACTED]');
});
