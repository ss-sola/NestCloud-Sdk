/** 监听通道与业务 API 分离，客户端只连接原先信任的 RegistryUrl。 */
export const LIVE_WIRE = {
  path: '/_internal/live-call-graph',
  // v3 使用无凭据的 hello/ready 协商，不能与旧版质询流程混用。
  version: 3,
  captureLevels: ['timing', 'inputs', 'full'] as const,
  maxSampleRate: 100,
  maxRequestsPerSecond: 10000,
  // 服务标识用于分组和路由选择，不接收文件路径或控制字符。
  serviceName: /^(?![.\s/])[^:\p{Cc}\\]{1,200}(?<!\s)(?![\s\S])/u,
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
