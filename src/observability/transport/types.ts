import type { ProcessMetricsReporter } from '../metrics/process-metrics-reporter';

/** 线上监听只传输结构和有界快照，不发送可执行内容。 */
export interface LiveIdentity {
  service: string;
  instanceId: string;
  name: string;
  /** instanceId 是本次运行的 UUID。注册实例另带稳定 ID 和当前租约，网关与本地实例可省略。 */
  registryId?: string;
  leaseId?: string;
  /** 代理入口不接受外部请求传入的跨服务监听标记。 */
  proxy?: boolean;
}

export interface LiveNode {
  id: string;
  name: string;
  file: string;
  line: number;
  service: string;
  anonymous?: boolean;
  computationOnly?: boolean;
  kind?: 'queue' | 'worker';
}

export interface LiveGraph {
  nodes: LiveNode[];
  roots: string[];
  edges: Array<{ from: string; to: string }>;
  warnings: string[];
}

export interface LiveRoute {
  id: string;
  method: string;
  path: string;
  file: string;
  line: number;
}

export interface LiveRouteHint {
  method: string;
  path: string;
  controller: string;
  handler: string;
}

export interface LiveCatalog {
  routes: LiveRoute[];
  graphs: Record<string, LiveGraph>;
  warnings: string[];
}

export type LiveInvoke = (node: LiveNode, args: unknown[], run: () => unknown) => unknown;

/** 缺省时只记录调用关系、状态和耗时。仅显式请求快照时才读取业务值。 */
export type LiveCaptureLevel = 'timing' | 'inputs' | 'full';

export interface LiveWatch {
  id: string;
  service: string;
  routeId: string;
  instanceId?: string;
  mode: 'next' | 'continuous';
  captureLevel?: LiveCaptureLevel;
  /** 连续监听的入口采样百分比和每实例每秒上限。0 上限表示不限速。 */
  sampleRate?: number;
  maxRequestsPerSecond?: number;
  expiresAt: number;
  traceId?: string;
  userId?: string;
  maxCallsPerRequest: number;
  maxSnapshotValuesPerCall: number;
}

export interface LiveParent {
  watchId: string;
  requestId: string;
  parentId: string;
}

export type LiveEvent = { type: string; [key: string]: unknown };

export interface LiveEndpoint {
  readonly identity: LiveIdentity;
  readonly catalog: LiveCatalog;
  monitor?: Pick<ProcessMetricsReporter, 'address' | 'start' | 'stop'>;
  watch(rule: LiveWatch, key: string): void;
  stop(id: string): void;
  dispose(): void;
}

export type LiveEventSink = (watchId: string, event: LiveEvent) => void;

export type LiveCallGraphOptions =
  | {
      mode: 'client';
      service: string;
      routes?: readonly LiveRouteHint[];
    }
  | {
      mode: 'local';
      service: string;
      /** 控制台将同一组 API 暴露在独立会话路径下。 */
      requestPrefix?: string;
      connect: (endpoint: LiveEndpoint) => LiveEventSink;
    };
