import { EventEmitter } from 'node:events';
import { Logger } from '@nestjs/common';
import { SpanKind } from '@opentelemetry/api';
import type { Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBullMQTelemetry } from '@/observability/tracing/bullmq-telemetry';
import { ContextService } from '@/context/context.service';
import { TraceMethod } from '@/observability/tracing/trace-method.decorator';

const traceId = 'baecec72b6ee4035a744eebe1030b87a';
const parentId = 'a49859ec623b429d';
const sourceHeaders = { traceparent: `00-${traceId}-${parentId}-01`, tracestate: 'system=example' };
const legacyId = '70000000000000000000000000000000';
const legacyHeaders = { traceparent: `00-${legacyId}-${parentId}-01`, 'x-request-id': 'legacy' };
const jobAttributes = { 'bullmq.job.id': '17', 'bullmq.job.name': 'attachments' };

class Handler {
  @TraceMethod()
  privateTask(): string {
    return ContextService.getTrace()?.spanId ?? '';
  }
}

function captureLogger() {
  const events: {
    message: Record<string, unknown>;
    trace: ReturnType<typeof ContextService.getTrace>;
    level: string;
  }[] = [];
  function capture(level: string, message: Record<string, unknown>) {
    events.push({ message, trace: ContextService.getTrace(), level });
  }
  vi.spyOn(Logger.prototype, 'log').mockImplementation((message) => capture('info', message));
  vi.spyOn(Logger.prototype, 'error').mockImplementation((message) => capture('error', message));
  return events;
}

function runHttp<T>(fn: () => T): T {
  const res = Object.assign(new EventEmitter(), { setHeader: vi.fn() }) as unknown as Response;
  const req = { method: 'POST', headers: sourceHeaders } as unknown as Request;
  return ContextService.setStore({ req, res }, fn);
}

function enqueue() {
  const { tracer, contextManager } = createBullMQTelemetry();
  const scope = contextManager.active();
  const span = tracer.startSpan('add file.queue.attachments', { kind: SpanKind.PRODUCER });
  span.setAttributes({ 'bullmq.queue.operation': 'add', 'bullmq.queue.name': 'file.queue' });
  const producer = span.setSpanOnContext(scope);
  const identity = contextManager.with(producer, () => ContextService.getTrace()!);
  const metadata = contextManager.getMetadata(producer);
  span.setAttributes(jobAttributes);
  span.end();
  return { metadata, identity };
}

function process(metadata: string, headers: Request['headers'] = legacyHeaders) {
  const { tracer, contextManager } = createBullMQTelemetry();
  const nativeParent = contextManager.fromMetadata(contextManager.active(), metadata);
  const span = tracer.startSpan('process file.queue', { kind: SpanKind.CONSUMER }, nativeParent);
  span.setAttributes({
    'bullmq.queue.operation': 'process',
    'bullmq.queue.name': 'file.queue',
    ...jobAttributes,
  });
  const scope = span.setSpanOnContext(nativeParent);
  return {
    span,
    run: <T>(fn: () => T) =>
      contextManager.with(scope, () => ContextService.withQueueJob(headers, fn, Boolean(metadata))),
  };
}

describe('BullMQ native tracing', () => {
  afterEach(() => vi.restoreAllMocks());

  it('propagates HTTP to the native producer and isolates retries on the same persisted metadata', async () => {
    const events = captureLogger();
    const handler = new Handler();
    const {
      metadata,
      identity: producer,
      request,
    } = runHttp(() => {
      const request = ContextService.getTrace()!;
      const producer = enqueue();
      expect(ContextService.getTrace()).toEqual(request);
      return { ...producer, request };
    });
    expect(JSON.parse(metadata)).toEqual({
      traceparent: `00-${traceId}-${producer.spanId}-01`,
      tracestate: 'system=example',
    });
    expect(events[0]).toMatchObject({
      message: {
        kind: 'queue',
        phase: 'enqueue',
        name: 'attachments',
        queue: 'file.queue',
        jobId: '17',
        outcome: 'succeeded',
        parentSpanId: request.spanId,
        startedAtMs: expect.any(Number),
        durationMs: expect.any(Number),
      },
      trace: producer,
      level: 'info',
    });

    const failed = process(metadata);
    const successful = process(metadata);
    const sentinel = new Error('business-secret');
    const identities: NonNullable<ReturnType<typeof ContextService.getTrace>>[] = [];
    const first = failed.run(async () => {
      identities[0] = ContextService.getTrace()!;
      await Promise.resolve();
      expect(ContextService.getTrace()).toEqual(identities[0]);
      expect(ContextService.getOptionalReq()?.headers['x-request-id']).toBe('legacy');
      expect(ContextService.getTraceHeaders().traceparent).toContain(identities[0].spanId);
      expect(ContextService.getMethodTraceParentId()).toBe(identities[0].spanId);
      throw sentinel;
    });
    const second = successful.run(async () => {
      identities[1] = ContextService.getTrace()!;
      await Promise.resolve();
      expect(ContextService.getTrace()).toEqual(identities[1]);
      const method = handler.privateTask();
      expect(method).not.toBe(identities[1].spanId);
      return 'business-result';
    });
    await expect(first).rejects.toBe(sentinel);
    await expect(second).resolves.toBe('business-result');
    expect(ContextService.getTrace()).toBeUndefined();
    failed.span.recordException(sentinel);
    failed.span.addEvent('job failed', { 'bullmq.job.failed.reason': 'business-secret' });
    failed.span.setAttribute('bullmq.job.attempts.made', 1);
    successful.span.addEvent('job completed', { 'bullmq.job.result': 'business-result' });
    successful.span.setAttribute('bullmq.job.attempts.made', 2);
    failed.span.end();
    successful.span.end();
    expect(identities.map(({ traceId }) => traceId)).toEqual([traceId, traceId]);
    expect(new Set([producer.spanId, ...identities.map(({ spanId }) => spanId)]).size).toBe(3);
    expect(events[1].message).toMatchObject({ kind: 'method', parentSpanId: identities[1].spanId });
    expect(events.slice(2)).toMatchObject([
      {
        message: { phase: 'process', outcome: 'failed', parentSpanId: producer.spanId, attempt: 1 },
        trace: identities[0],
        level: 'info',
      },
      {
        message: {
          phase: 'process',
          outcome: 'succeeded',
          parentSpanId: producer.spanId,
          attempt: 2,
        },
        trace: identities[1],
        level: 'info',
      },
    ]);
    expect(JSON.stringify(events)).not.toMatch(/business-secret|business-result/);
  });

  it.each([
    '',
    'not-json',
    '{"traceparent":"00-00000000000000000000000000000000-a49859ec623b429d-01"}',
    'x'.repeat(641),
  ])('keeps legacy headers when native metadata is absent or untrusted (%s)', (metadata) => {
    const events = captureLogger();
    const { span, run } = process(metadata);
    const result = run(() => ContextService.getTrace());
    expect(result).toMatchObject({ traceId: legacyId });
    expect(result?.spanId).not.toBe(parentId);
    span.addEvent('job completed');
    span.end();
    expect(events).toEqual([]);
  });

  it('keeps the native consumer as an independent root without an incoming trace', () => {
    const events = captureLogger();
    const task = runHttp(() => process('', {}));
    const identity = task.run(() => {
      const consumer = ContextService.getTrace()!;
      new Handler().privateTask();
      return consumer;
    });
    expect(identity.traceId).not.toBe(traceId);
    task.span.addEvent('job completed');
    task.span.end();

    expect(events).toMatchObject([
      {
        trace: { traceId: identity.traceId },
        message: { kind: 'method', parentSpanId: identity.spanId },
      },
      {
        trace: identity,
        message: { kind: 'queue', phase: 'process', outcome: 'succeeded', parentSpanId: undefined },
      },
    ]);
  });

  it('records native enqueue failures without payload and ignores unrelated BullMQ operations', () => {
    const events = captureLogger();
    const { tracer } = createBullMQTelemetry();
    for (const operation of ['addBulk', 'add']) {
      const span = tracer.startSpan(`${operation} file.queue.attachments`, {
        kind: SpanKind.PRODUCER,
      });
      span.setAttributes({
        'bullmq.queue.operation': operation,
        'bullmq.queue.name': 'file.queue',
        'bullmq.job.result': 'secret',
      });
      span.recordException(new Error('hidden error'));
      span.end();
    }
    expect(events).toMatchObject([
      {
        message: {
          kind: 'queue',
          phase: 'enqueue',
          outcome: 'failed',
          queue: 'file.queue',
          name: 'attachments',
          jobId: '',
        },
        level: 'info',
      },
    ]);
    expect(JSON.stringify(events)).not.toMatch(/hidden error|secret/);
  });

  it('does not throw when the logger fails at span completion', () => {
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {
      throw new Error('sink unavailable');
    });
    const { tracer } = createBullMQTelemetry();
    const span = tracer.startSpan('add file.queue.attachments', { kind: SpanKind.PRODUCER });
    span.setAttributes({
      'bullmq.queue.operation': 'add',
      'bullmq.queue.name': 'file.queue',
      ...jobAttributes,
    });
    expect(() => span.end()).not.toThrow();
  });
});
