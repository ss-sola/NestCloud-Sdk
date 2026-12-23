import { createHmac } from 'node:crypto';
import type { LiveIdentity } from './types';

/** 监听通道与业务 API 分离，客户端只连接原先信任的 RegistryUrl。 */
export const LIVE_WIRE = {
  path: '/_internal/live-call-graph',
  // v1 实例无条件发送快照，不能接受新的按需采集指令。
  version: 2,
  captureLevels: ['timing', 'inputs', 'full'] as const,
  maxSampleRate: 100,
  maxRequestsPerSecond: 10000,
  services: ['gateway-service', 'system-service', 'middleware-service', 'rag-service'] as const,
  maxPayloadBytes: 4 * 1024 * 1024,
  maxFrameBytes: 192 * 1024,
  maxBufferedBytes: 4 * 1024 * 1024,
  maxWatches: 16,
  handshakeMs: 10000,
  heartbeatMs: 15000,
  ackMs: 5000,
  retryMs: 1000,
  retryLimitMs: 30000,
  maxLeaseMs: 86400000,
  nonce: /^[a-f0-9]{64}$/,
} as const;

/** 双方各自生成一次性随机数，证明绑定角色、版本和实例，令牌不进入 URL 和事件。 */
export function liveProof(
  token: string,
  role: 'service' | 'hub',
  challenge: string,
  nonce: string,
  identity: LiveIdentity,
) {
  return createHmac('sha256', token)
    .update(
      JSON.stringify([
        LIVE_WIRE.path,
        LIVE_WIRE.version,
        role,
        challenge,
        nonce,
        identity.service,
        identity.instanceId,
        identity.name,
      ]),
    )
    .digest('hex');
}
