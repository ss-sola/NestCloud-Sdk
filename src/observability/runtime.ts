import type { INestApplication } from '@nestjs/common';
import { RegistryClientService } from '../registry/registry.service';
import { parseRegistryUrls } from '../config/control-plane-request.util';
import { LIVE_WIRE } from './transport/protocol';
import { isIPv6 } from 'node:net';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { RequestHandler } from 'express';
import { ConfigKeys } from '../config/config-keys';
import { getConfig } from '../config/config.service';
import { resolveServiceHost } from '../config/service-host';
import { ProcessMetricsReporter } from './metrics/process-metrics-reporter';
import { buildLiveCatalog } from './call-graph/catalog/catalog';
import { LiveClient } from './transport/client';
import { livePropagation } from './call-graph/propagation/live-propagation';
import { LiveRecorder } from './call-graph/recorder/recorder';
import type {
  LiveCallGraphOptions,
  LiveCatalog,
  LiveEndpoint,
  LiveEventSink,
  LiveIdentity,
  LiveRouteHint,
} from './transport/types';

function registryTarget(app: INestApplication) {
  try {
    return app.get(RegistryClientService, { strict: false }).observationTarget;
  } catch {
    // 未引入注册客户端的应用仍可通过显式选项使用本地或远程通道。
    return undefined;
  }
}

/** 在 Nest 绑定控制器回调之前安装，监听地址就绪后才对外发布。 */
export function prepareLiveRuntime(
  app: INestApplication,
  options: LiveCallGraphOptions | undefined,
  prefix: string,
  port: number,
  proxyRoutes?: readonly LiveRouteHint[],
): (() => void) | undefined {
  const local = options?.mode === 'local';
  const target = local ? undefined : registryTarget(app);
  if (!options && !target && !proxyRoutes) return;
  const service =
    target?.service || options?.service || getConfig<string>(ConfigKeys.ServiceName, '', false);
  const routes = proxyRoutes ?? (options?.mode === 'client' ? options.routes : undefined);
  const configured =
    !local && !target?.origins.length
      ? getConfig<string[] | undefined>(ConfigKeys.RegistryUrl, undefined, false)
      : undefined;
  const addresses = target?.origins.length
    ? target.origins
    : configured
      ? parseRegistryUrls(configured)
      : [];
  if (
    typeof service !== 'string' ||
    !LIVE_WIRE.serviceName.test(service) ||
    (!local && addresses.length === 0)
  ) {
    const strip: RequestHandler = (req, _res, next) => {
      livePropagation.consume(req);
      next();
    };
    app.use(strip);
    return;
  }
  const host = target?.host ?? resolveServiceHost();
  const displayHost = isIPv6(host) ? '[' + host + ']' : host;
  const identity: LiveIdentity = {
    service,
    ...(routes?.length ? { proxy: true } : {}),
    instanceId: randomUUID(),
    name: displayHost + ':' + port + ' · ' + process.pid,
  };
  let recorder: LiveRecorder | undefined;
  let sink: LiveEventSink | undefined;
  let catalog: LiveCatalog;
  try {
    catalog = buildLiveCatalog(
      app,
      identity.service,
      prefix.replace(/^\/+|\/+$/g, ''),
      routes ?? [],
      (node, args, run) => (recorder ? recorder.invoke(node, args, run) : run()),
    );
  } catch {
    // 目录发现失败时，仍然允许该进程上报资源指标。
    catalog = { routes: [], graphs: {}, warnings: ['本实例暂时无法提供接口目录。'] };
  }
  const instance = new LiveRecorder(
    identity,
    catalog,
    (id, event) => sink?.(id, event),
    local ? { local: true, requestPrefix: options.requestPrefix } : undefined,
  );
  recorder = instance;
  const endpoint: LiveEndpoint = {
    identity,
    catalog,
    watch(rule, key) {
      livePropagation.watch(rule, key);
      try {
        instance.watch(rule);
      } catch (error) {
        livePropagation.stop(rule.id);
        throw error;
      }
    },
    stop(id) {
      livePropagation.stop(id);
      instance.stop(id);
    },
    dispose() {
      endpoint.monitor?.stop();
      sink = undefined;
      recorder = undefined;
      instance.dispose();
      livePropagation.dispose();
    },
  };
  app.use(instance.middleware);
  const server = app.getHttpServer() as Server;
  let client: LiveClient | undefined;
  server.once('close', () => {
    target?.onRegistration?.(undefined);
    client?.dispose();
    endpoint.dispose();
  });
  return () => {
    const address = server.address();
    const listeningPort = address && typeof address !== 'string' ? address.port : port;
    identity.name = displayHost + ':' + listeningPort + ' · ' + process.pid;
    endpoint.monitor = new ProcessMetricsReporter({ host, port: listeningPort });
    if (local) {
      sink = options.connect(endpoint);
      return;
    }
    const connect = (lease?: Pick<LiveIdentity, 'registryId' | 'leaseId'>) => {
      client?.dispose();
      client = undefined;
      sink = undefined;
      if (target?.onRegistration && !lease) return;
      if (lease) Object.assign(identity, lease);
      const connection = new LiveClient(endpoint, addresses);
      client = connection;
      sink = (id, event) => connection.emit(id, event);
      connection.start();
    };
    if (target?.onRegistration) target.onRegistration(connect);
    else connect();
  };
}
