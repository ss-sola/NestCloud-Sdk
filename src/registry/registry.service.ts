import { randomUUID } from 'node:crypto';
import { HttpStatus, Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import axios from 'axios';
import { z } from 'zod';
import { RegistryClientOption, ServiceInstance } from './registry.options';
import {
  DISCOVERY_CACHE_MAX_AGE_INTERVALS,
  HEARTBEAT_INTERVAL,
  REGISTRY_LEASE_TIMEOUT_MS,
  MAX_REREGISTER_INTERVAL,
  MAX_SYNC_INTERVAL,
  REGISTER_RETRY_INTERVAL,
  REGISTRY_CLIENT_OPTIONS,
  REREGISTER_JITTER_RATIO,
  SYNC_INTERVAL,
} from './registry.constants';
import { AfterApplicationBootstrap } from '@/common/types/after-application-bootstrap.interface';

import { isSameService } from '@/common/utils/network.util';
import { ServiceAddressUtil } from '@/common/utils/service-address.util';
import { enableAutoRegister } from './auto-register.metadata';
import { getOptions } from '@/config/application-options';
import { ProjectException } from '@/exception/global.exception';
import { WeightedStrategy } from '@/governance/load-balancer/weighted.strategy';
import {
  parseControlPlaneToken,
  parseRegistryUrls,
  RegistryEndpoints,
} from '../config/control-plane-request.util';

const serviceMapSchema = z.record(
  z.string(),
  z.array(
    z.looseObject({
      id: z.string().min(1),
      name: z.string().min(1),
      host: z.string().min(1),
      port: z.int().min(1).max(65_535),
      lastHeartbeat: z.number(),
      weight: z.int().min(0).max(1_000).optional(),
      baseUrl: z
        .string()
        .nullish()
        .transform((value) => value ?? undefined),
      group: z
        .string()
        .nullish()
        .transform((value) => value ?? undefined),
      metadata: z
        .record(z.string(), z.unknown())
        .nullish()
        .transform((value) => value ?? undefined),
    }),
  ),
);
const discoveryResponseSchema = z.union([
  z
    .object({ code: z.literal(200).optional(), data: serviceMapSchema })
    .transform(({ data }) => data),
  serviceMapSchema,
]);

interface ObservationLease {
  registryId: string;
  leaseId?: string;
}
type RegistrationObserver = (lease: ObservationLease | undefined) => void;

@Injectable()
export class RegistryClientService implements AfterApplicationBootstrap, OnModuleDestroy {
  private readonly endpoints: RegistryEndpoints;
  private readonly logger = new Logger(RegistryClientService.name);
  private readonly token?: string | string[];
  private readonly heartbeatInterval: number;
  private readonly syncInterval: number;
  private readonly shutdown = new AbortController();
  private readonly strategy = new WeightedStrategy();
  // 启动顺序独立于注册请求到达顺序，重试始终复用同一个标识。
  private readonly bootId =
    Math.floor(performance.timeOrigin * 1000)
      .toString()
      .padStart(16, '0') +
    '-' +
    randomUUID();
  private leaseId?: string;
  private readonly instanceId: string;
  private registrationObserver?: RegistrationObserver;
  private heartbeatTimer?: NodeJS.Timeout;
  private syncTimer?: NodeJS.Timeout;
  private syncing = false;
  private syncTask?: Promise<void>;
  private lastSyncAt?: number;
  private registrationAttempt?: Promise<void>;
  private registrationRetryTimer?: NodeJS.Timeout;
  private isHeartbeating = false;
  private registrationStarted = false;
  private cache?: { services: Map<string, ServiceInstance[]>; expiresAt: number };

  constructor(
    @Inject(REGISTRY_CLIENT_OPTIONS)
    private readonly options: RegistryClientOption,
  ) {
    this.endpoints = new RegistryEndpoints(
      options.registryUrl ? parseRegistryUrls(options.registryUrl) : [],
    );
    this.instanceId = `${options.serviceName}-${options.serviceHost}-${options.servicePort}`;
    this.heartbeatInterval = Number(options.heartbeatInterval ?? HEARTBEAT_INTERVAL);
    const syncInterval = Number(options.syncInterval ?? SYNC_INTERVAL);
    this.syncInterval =
      Number.isInteger(syncInterval) && syncInterval >= 1 && syncInterval <= MAX_SYNC_INTERVAL
        ? syncInterval
        : SYNC_INTERVAL;
    this.token =
      options.controlPlaneToken === undefined
        ? undefined
        : parseControlPlaneToken(options.controlPlaneToken);
  }

  /** 观测与注册共用服务身份及地址。回调在注册成功后触发，失败不会打断续租。 */
  get observationTarget() {
    const bound = !this.options.discoveryOnly && enableAutoRegister(getOptions().AppModule);
    return {
      service: this.options.serviceName,
      host: this.options.serviceHost,
      origins: [...this.endpoints.urls],
      onRegistration: bound
        ? (observer?: RegistrationObserver) => {
            this.registrationObserver = observer;
          }
        : undefined,
    };
  }

  private notifyRegistration(lease?: ObservationLease) {
    try {
      this.registrationObserver?.(lease);
    } catch {
      this.logger.warn('更新监控连接失败，服务注册不受影响');
    }
  }

  async afterApplicationBootstrap() {
    if (this.options.discoveryOnly) {
      await this.startServiceSync();
      return;
    }
    if (!enableAutoRegister(getOptions().AppModule)) return;
    // 如果注册中心地址是自己，则不注册
    const currentUrl = ServiceAddressUtil.httpOrigin(
      this.options.serviceHost,
      this.options.servicePort,
    );
    if (this.endpoints.urls.some((url) => isSameService(currentUrl, url))) return;

    this.registrationStarted = true;
    // 注册自己
    await this.registerWithRetry();
    if (this.registrationStarted) await this.startServiceSync();
  }

  async onModuleDestroy() {
    if (this.shutdown.signal.aborted) return;
    this.shutdown.abort();
    this.syncing = false;
    if (this.syncTimer) clearInterval(this.syncTimer);
    if (!this.registrationStarted) return;
    this.registrationStarted = false;
    this.notifyRegistration();
    if (this.registrationRetryTimer) clearTimeout(this.registrationRetryTimer);
    this.stopHeartbeat();
    // 请求可能已到达注册中心，等待完成后下线，避免退出时留下活动实例。
    await this.registrationAttempt;
    await this.unregister();
  }

  // === 注册中心交互 ===
  private registerWithRetry(backoffInterval?: number): Promise<void> | undefined {
    if (!this.registrationStarted || this.registrationAttempt || this.registrationRetryTimer) {
      return this.registrationAttempt;
    }

    this.registrationAttempt = this.register()
      .catch((error: unknown) => {
        if (!this.registrationStarted) return;
        const message = error instanceof Error ? error.message : String(error);
        const delay = backoffInterval ?? REGISTER_RETRY_INTERVAL;
        const jitter =
          backoffInterval === undefined
            ? 0
            : Math.floor(delay * REREGISTER_JITTER_RATIO * Math.random());
        const retryDelay = delay - jitter;
        const nextBackoff =
          backoffInterval === undefined ? undefined : Math.min(delay * 2, MAX_REREGISTER_INTERVAL);
        this.logger.warn(
          `Register failed for ${this.instanceId}, retrying in ${retryDelay} ms: ${message}`,
        );
        this.registrationRetryTimer = setTimeout(() => {
          this.registrationRetryTimer = undefined;
          void this.registerWithRetry(nextBackoff);
        }, retryDelay);
      })
      .finally(() => {
        this.registrationAttempt = undefined;
      });
    return this.registrationAttempt;
  }

  private async register() {
    const response = await this.endpoints.request(
      (url, requestOptions) =>
        axios.post(
          `${url}/api/registry/register`,
          {
            id: this.instanceId,
            bootId: this.bootId,
            name: this.options.serviceName,
            host: this.options.serviceHost,
            port: this.options.servicePort,
            baseUrl: this.options.serviceBaseUrl,
            heartbeatInterval: this.heartbeatInterval,
            metadata: this.options.metadata,
          },
          requestOptions,
        ),
      this.token,
    );
    const result = unwrapResponsePayload<{ leaseId?: string; reason?: string } | undefined>(
      response?.data,
    );
    if (result?.reason === 'stale-lease') {
      this.retire();
      return;
    }
    if (!result?.leaseId || typeof result.leaseId !== 'string')
      throw new Error('Invalid registry lease');
    this.leaseId = result.leaseId;
    this.logger.log('Registered as ' + this.instanceId);
    if (this.registrationStarted) {
      this.startHeartbeat();
      this.notifyRegistration({ registryId: this.instanceId, leaseId: this.leaseId });
    }
  }

  private retire() {
    this.registrationStarted = false;
    this.stopHeartbeat();
    this.leaseId = undefined;
    this.notifyRegistration();
    this.logger.warn('实例已由新进程接管，停止续约和重注册');
  }

  private async unregister() {
    if (!this.leaseId) return;
    try {
      const response = await this.endpoints.request(
        (url, requestOptions) =>
          axios.post(
            `${url}/api/registry/unregister/${this.instanceId}`,
            { leaseId: this.leaseId, bootId: this.bootId },
            requestOptions,
          ),
        this.token,
      );
      if (unwrapResponsePayload(response.data) !== true) {
        this.logger.debug('当前租约未被注销，实例可能已下线或已由其他进程接管');
        return;
      }
      this.logger.log(`Unregistered ${this.instanceId}`);
    } catch (err: any) {
      this.logger.error(
        `Unregister failed: ${err instanceof Error ? err.message : String(err)}`,
        err instanceof Error ? err.stack : undefined,
      );
    }
  }

  private async heartbeat() {
    if (!this.registrationStarted || this.isHeartbeating) return;
    this.isHeartbeating = true;
    try {
      const res = await this.endpoints.request(
        (url, requestOptions) =>
          axios.post<{ success: boolean }>(
            `${url}/api/registry/heartbeat/${this.instanceId}`,
            { leaseId: this.leaseId, bootId: this.bootId },
            { ...requestOptions, signal: this.shutdown.signal },
          ),
        this.token,
      );
      const heartbeatResult = unwrapResponsePayload<{ success: boolean; reason?: string }>(
        res.data,
      );

      if (this.shutdown.signal.aborted) return;
      if (typeof heartbeatResult?.success !== 'boolean') {
        throw new Error('Invalid registry heartbeat response');
      }
      if (heartbeatResult.success === false) {
        if (heartbeatResult.reason === 'stale-lease') {
          this.retire();
          return;
        }
        if (heartbeatResult.reason !== 'expired' && heartbeatResult.reason !== 'missing')
          throw new Error('Invalid lease failure');
        this.stopHeartbeat();
        this.notifyRegistration();
        await this.registerWithRetry(REGISTER_RETRY_INTERVAL);
      }
      this.logger.debug(`Heartbeat ${this.instanceId} ${heartbeatResult.success}`);
    } catch (err: unknown) {
      if (this.shutdown.signal.aborted) return;
      this.logger.error(
        `Heartbeat failed: ${err instanceof Error ? err.message : String(err)}`,
        err instanceof Error ? err.stack : undefined,
      );
    } finally {
      this.isHeartbeating = false;
    }
  }

  private startHeartbeat() {
    if (this.heartbeatTimer) {
      return;
    }

    this.heartbeatTimer = setInterval(() => this.heartbeat(), this.heartbeatInterval);
  }

  private stopHeartbeat() {
    if (!this.heartbeatTimer) {
      return;
    }

    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
  }

  private async startServiceSync() {
    if (this.syncing || this.shutdown.signal.aborted) return;
    this.syncing = true;
    await this.refreshServices();
    if (!this.syncing) return;
    this.syncTimer = setInterval(() => void this.refreshServices(), this.syncInterval);
  }

  private refreshServices() {
    this.syncTask ??= this.syncServices().finally(() => {
      this.syncTask = undefined;
    });
    return this.syncTask;
  }

  private async syncServices() {
    try {
      const res = await this.endpoints.request(
        (url, requestOptions) =>
          axios.get<unknown>(`${url}/api/registry/all`, {
            ...requestOptions,
            signal: this.shutdown.signal,
          }),
        this.token,
      );
      if (!this.syncing) return;
      const snapshot = discoveryResponseSchema.safeParse(res.data);
      if (!snapshot.success) {
        throw new Error('Invalid registry service list');
      }

      const services = new Map(Object.entries(snapshot.data));
      this.cache = {
        services,
        expiresAt: performance.now() + this.syncInterval * DISCOVERY_CACHE_MAX_AGE_INTERVALS,
      };
      this.lastSyncAt = Date.now();
      this.logger.debug(`服务实例已同步到本地缓存: ${JSON.stringify(snapshot.data)}`);
    } catch (err: unknown) {
      if (this.shutdown.signal.aborted) return;
      this.logger.error(
        `Sync services failed: ${err instanceof Error ? err.message : String(err)}`,
        err instanceof Error ? err.stack : undefined,
      );
    }
  }

  // === 本地服务发现 ===
  getInstances(serviceName: string, { requireFresh = false } = {}): ServiceInstance[] {
    const services = this.getFreshServices();
    if (!services && requireFresh) {
      throw new ProjectException('服务发现暂不可用', HttpStatus.SERVICE_UNAVAILABLE);
    }
    const cutoff = Date.now() - REGISTRY_LEASE_TIMEOUT_MS;
    return services?.get(serviceName)?.filter((instance) => instance.lastHeartbeat >= cutoff) ?? [];
  }

  private getFreshServices() {
    if (this.cache && performance.now() >= this.cache.expiresAt) {
      this.cache = undefined;
    }
    return this.cache?.services;
  }

  getLastSyncAt(): number | undefined {
    return this.lastSyncAt;
  }

  listServices(): Array<{
    serviceName: string;
    instances: ServiceInstance[];
  }> {
    return [...(this.getFreshServices()?.entries() ?? [])].map(([serviceName, instances]) => ({
      serviceName,
      instances: instances.filter(
        (instance) => Date.now() - instance.lastHeartbeat <= REGISTRY_LEASE_TIMEOUT_MS,
      ),
    }));
  }

  getInstance(serviceName: string): ServiceInstance | null {
    return this.selectInstance(serviceName);
  }

  /** 重试优先选择未尝试的实例。权重为零的实例始终排除。 */
  selectInstance(
    serviceName: string,
    { requireFresh = false, tried }: { requireFresh?: boolean; tried?: ReadonlySet<string> } = {},
  ): ServiceInstance | null {
    const eligible = this.getInstances(serviceName, { requireFresh }).filter(
      (instance) => instance.weight !== 0,
    );
    const untried = tried?.size
      ? eligible.filter((instance) => !tried.has(ServiceAddressUtil.instanceUrl(instance)))
      : eligible;
    return this.strategy.select(untried.length ? untried : eligible);
  }
}

function unwrapResponsePayload<T>(payload: any): T {
  if (payload && typeof payload === 'object' && 'data' in payload) {
    return payload.data as T;
  }

  return payload as T;
}
