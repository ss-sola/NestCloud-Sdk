// client/registry-client.options.ts
export interface RegistryClient {
  registryUrl: string[] | string; // 注册中心地址，例如 http://localhost:3000
  controlPlaneToken?: string | string[];
  serviceName?: string; // 服务名，例如 system-service
  serviceBaseUrl?: string; // 对外提供的 HTTP(S) 服务基础地址，含可选路径前缀
  metadata?: Record<string, any>; // 附加信息，例如 { version: "1.0.0" }
  heartbeatInterval?: number; // 心跳间隔，默认 30 秒
  syncInterval?: number; // 本地缓存同步间隔，默认 15s
  discoveryOnly?: boolean; // 同步服务列表，无需注册本实例
}

export interface RegistryClientOption extends RegistryClient {
  serviceHost: string; // 服务主机，例如 127.0.0.1
  servicePort: number; // 服务端口，例如 4000
}

export interface ServiceInstance {
  id: string;
  name: string;
  host: string;
  port: number;
  /** 新实例广播的调用地址。旧注册记录只包含 host 和 port。 */
  baseUrl?: string;
  group?: string;
  /** 注册中心提供的管理员权重。旧发现响应可以缺少此字段。 */
  weight?: number;
  metadata?: Record<string, any>;
  lastHeartbeat: number;
}
