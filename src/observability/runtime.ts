import type { INestApplication } from '@nestjs/common';
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { RequestHandler } from 'express';
import { ConfigKeys } from '../config/config-keys';
import { getConfig } from '../config/config.service';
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
} from './transport/types';

function peers() {
  const token = getConfig<string | string[] | undefined>(
    ConfigKeys.ControlPlaneToken,
    undefined,
    false,
  );
  const urls = getConfig<string[] | undefined>(ConfigKeys.RegistryUrl, undefined, false);
  if (!token || !urls) return [];
  return urls.flatMap((origin, i) => {
    const credential = Array.isArray(token) ? token[i] : token;
    return credential ? [{ origin, token: credential }] : [];
  });
}

/** 在 Nest 绑定控制器回调之前安装，监听地址就绪后才对外发布。 */
export function prepareLiveRuntime(
  app: INestApplication,
  options: LiveCallGraphOptions,
  prefix: string,
  port: number,
): (() => void) | undefined {
  const addresses = options.mode === 'client' ? peers() : [];
  if (options.mode === 'client' && addresses.length === 0) {
    const strip: RequestHandler = (req, _res, next) => {
      livePropagation.consume(req);
      next();
    };
    app.use(strip);
    return;
  }
  const host = hostname();
  const identity: LiveIdentity = {
    service: options.service,
    instanceId: randomUUID(),
    name: host + ':' + port + ' · ' + process.pid,
  };
  let recorder: LiveRecorder | undefined;
  let sink: LiveEventSink | undefined;
  let catalog: LiveCatalog;
  try {
    catalog = buildLiveCatalog(
      app,
      identity.service,
      prefix.replace(/^\/+|\/+$/g, ''),
      options.mode === 'client' ? (options.routes ?? []) : [],
      (node, args, run) => (recorder ? recorder.invoke(node, args, run) : run()),
    );
  } catch {
    // 目录发现失败时，仍然允许该进程上报资源指标。
    catalog = { routes: [], graphs: {}, warnings: ['本实例暂时无法提供接口目录。'] };
  }
  const instance = new LiveRecorder(identity, catalog, (id, event) => sink?.(id, event));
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
    client?.dispose();
    endpoint.dispose();
  });
  return () => {
    const address = server.address();
    const listeningPort = address && typeof address !== 'string' ? address.port : port;
    identity.name = host + ':' + listeningPort + ' · ' + process.pid;
    endpoint.monitor = new ProcessMetricsReporter({ host, port: listeningPort });
    if (options.mode === 'local') sink = options.connect(endpoint);
    else {
      const connection = new LiveClient(endpoint, addresses);
      client = connection;
      sink = (id, event) => connection.emit(id, event);
      connection.start();
    }
  };
}
