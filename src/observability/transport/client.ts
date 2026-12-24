import { LIVE_WIRE } from './protocol';
import { PROCESS_METRICS_LIMITS } from '../metrics/process-metrics';
import type { LiveEndpoint, LiveEvent, LiveWatch } from './types';

type Command = {
  type: string;
  version?: number;
  rule?: LiveWatch;
  key?: string;
  id?: string;
  monitorIntervalMs?: number;
  callGraphEnabled?: boolean;
};

/** 一个业务实例只保留一条主动连接，断线清除本地规则并在原有部署地址之间轮换。 */
export class LiveClient {
  private active?: WebSocket;
  private retry?: NodeJS.Timeout;
  private next = 0;
  private failures = 0;
  private stopped = false;
  private readonly watches = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly endpoint: LiveEndpoint,
    private readonly peers: readonly string[],
  ) {}

  start() {
    if (this.stopped || this.active || this.retry || !this.peers.length) return;
    const peer = this.peers[this.next++ % this.peers.length];
    const url = new URL(LIVE_WIRE.path, peer);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch {
      this.schedule();
      return;
    }
    this.active = socket;
    socket.onopen = () => {
      if (socket === this.active)
        this.send({ type: 'hello', version: LIVE_WIRE.version, identity: this.endpoint.identity });
    };
    let ready = false;
    const expire = () => this.disconnect(socket);
    let timeout = setTimeout(expire, LIVE_WIRE.handshakeMs);
    timeout.unref();
    const alive = () => {
      clearTimeout(timeout);
      timeout = setTimeout(expire, LIVE_WIRE.heartbeatMs * 3);
      timeout.unref();
    };
    socket.onclose = () => {
      clearTimeout(timeout);
      this.disconnect(socket);
    };
    socket.onerror = expire;
    socket.onmessage = (message) => {
      if (socket !== this.active) return;
      try {
        if (typeof message.data !== 'string' || message.data.length > LIVE_WIRE.maxFrameBytes)
          return expire();
        const frame: Command = JSON.parse(message.data);
        if (!ready) {
          if (frame.type !== 'ready' || frame.version !== LIVE_WIRE.version) return expire();
          ready = true;
          this.failures = 0;
          alive();
          const { monitor } = this.endpoint;
          const interval = frame.monitorIntervalMs;
          const catalog =
            frame.callGraphEnabled === false
              ? { routes: [], graphs: {}, warnings: [] }
              : this.endpoint.catalog;
          // 中心未请求指标时只发布接口目录。
          if (
            monitor &&
            typeof interval === 'number' &&
            Number.isInteger(interval) &&
            interval >= PROCESS_METRICS_LIMITS.minIntervalMs &&
            interval <= PROCESS_METRICS_LIMITS.maxIntervalMs
          ) {
            this.send({ type: 'catalog', catalog, monitorAddress: monitor.address });
            if (socket === this.active)
              monitor.start(interval, (metrics) => {
                if (
                  socket !== this.active ||
                  socket.bufferedAmount >
                    LIVE_WIRE.maxBufferedBytes - PROCESS_METRICS_LIMITS.maxFrameBytes
                )
                  return;
                this.send({ type: 'metrics', metrics });
              });
          } else this.send({ type: 'catalog', catalog });
          return;
        }
        if (frame.type === 'ping') {
          alive();
          this.send({ type: 'pong' });
        } else if (frame.type === 'watch') this.listen(frame);
        else if (frame.type === 'stop' && frame.id) this.unwatch(frame.id);
        else expire();
      } catch {
        expire();
      }
    };
  }

  private schedule() {
    if (this.stopped || this.retry) return;
    const delay = Math.min(
      LIVE_WIRE.retryLimitMs,
      LIVE_WIRE.retryMs * 2 ** Math.min(5, this.failures++),
    );
    this.retry = setTimeout(
      () => {
        this.retry = undefined;
        this.start();
      },
      delay + Math.floor(Math.random() * 250),
    );
    this.retry.unref();
  }

  private listen({ rule, key }: Command) {
    if (
      !rule ||
      typeof rule.id !== 'string' ||
      typeof key !== 'string' ||
      !LIVE_WIRE.nonce.test(key)
    )
      throw new Error('无效的监听请求');
    const ttl = rule.expiresAt - Date.now();
    if (
      !Number.isSafeInteger(ttl) ||
      ttl <= 0 ||
      ttl > LIVE_WIRE.maxLeaseMs + 5000 ||
      typeof rule.routeId !== 'string' ||
      !rule.routeId ||
      typeof rule.service !== 'string' ||
      !LIVE_WIRE.serviceName.test(rule.service) ||
      (rule.mode !== 'next' && rule.mode !== 'continuous') ||
      (rule.captureLevel !== undefined && !LIVE_WIRE.captureLevels.includes(rule.captureLevel)) ||
      (rule.sampleRate !== undefined &&
        (!Number.isInteger(rule.sampleRate) ||
          rule.sampleRate < 1 ||
          rule.sampleRate > LIVE_WIRE.maxSampleRate)) ||
      (rule.maxRequestsPerSecond !== undefined &&
        (!Number.isInteger(rule.maxRequestsPerSecond) ||
          rule.maxRequestsPerSecond < 0 ||
          rule.maxRequestsPerSecond > LIVE_WIRE.maxRequestsPerSecond)) ||
      ![rule.maxCallsPerRequest, rule.maxSnapshotValuesPerCall].every(
        (v) => Number.isSafeInteger(v) && v >= 0 && v <= 100000,
      ) ||
      this.watches.size >= LIVE_WIRE.maxWatches
    ) {
      this.send({ type: 'declined', id: rule.id });
      return;
    }
    this.unwatch(rule.id);
    this.endpoint.watch(rule, key);
    const timer = setTimeout(() => this.unwatch(rule.id), ttl);
    timer.unref();
    this.watches.set(rule.id, timer);
    this.send({ type: 'watching', id: rule.id });
  }

  private unwatch(id: string) {
    if (!this.watches.has(id)) return;
    clearTimeout(this.watches.get(id));
    this.watches.delete(id);
    this.endpoint.stop(id);
  }

  private disconnect(socket: WebSocket) {
    if (this.active !== socket) return;
    this.active = undefined;
    this.endpoint.monitor?.stop();
    for (const id of this.watches.keys()) this.unwatch(id);
    if (socket.readyState < 2) socket.close();
    this.schedule();
  }

  private send(frame: object) {
    const socket = this.active;
    if (socket?.readyState !== 1) return;
    try {
      const body = JSON.stringify(frame);
      const size = Buffer.byteLength(body);
      if (
        size > LIVE_WIRE.maxPayloadBytes ||
        socket.bufferedAmount + size > LIVE_WIRE.maxBufferedBytes
      ) {
        this.disconnect(socket);
        return;
      }
      socket.send(body);
    } catch {
      this.disconnect(socket);
    }
  }

  emit(id: string, event: LiveEvent) {
    if (this.watches.has(id)) this.send({ type: 'event', id, event });
  }

  dispose() {
    this.stopped = true;
    clearTimeout(this.retry);
    if (this.active) this.disconnect(this.active);
  }
}
