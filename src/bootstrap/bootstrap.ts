import { ModuleRef, NestFactory } from '@nestjs/core';
import { prepareLiveRuntime } from '../observability/runtime';

import { NestExpressApplication } from '@nestjs/platform-express';
import { AppLogger } from '../observability/logging/logger.service';
import { TraceLogger } from '../observability/logging/trace-logger';
import { AsyncLocalStorage } from 'node:async_hooks';
import { trace } from '@opentelemetry/api';
import { HttpException, HttpStatus, Logger, ValidationPipe } from '@nestjs/common';
import { GlobalExceptionFilter } from '../exception/global.filter';
import { register } from './auto-register';
import { IOptions } from './bootstrap.options';
import { setOptions } from '../config/application-options';
import { getConfig, initConfigCenter } from '../config/config.service';
import { ConfigKeys } from '../config/config-keys';
import { ContextService } from '../context/context.service';
import { RequestTraceUtil } from '../context/request-trace.util';
import { NextFunction, Request, Response } from 'express';
import { AfterAppBootstrapRunner } from './lifecycle/after-application-bootstrap.runner';
import { GlobalStore } from '../context/global.service';
import { readSessionOptions } from '../auth/session/session.config';
import { createRedisSession } from '../auth/session/redis-session';

const accessLogger = new TraceLogger('HttpAccess');

export async function bootstrap(options: IOptions) {
  try {
    setOptions(options);
    await initConfigCenter();

    const sessionOptions = options.http?.session === false ? undefined : readSessionOptions();
    const port = getConfig<number>(ConfigKeys.Port);
    const globalPrefix = getConfig<string>(ConfigKeys.GlobalPrefix, '', false);
    const pattern = getConfig<string>(ConfigKeys.Pattern, undefined, false) || undefined;
    const normalizedGlobalPrefix = globalPrefix ? `/${globalPrefix.replace(/^\/+|\/+$/g, '')}` : '';

    const dynamicModule = await register(options.AppModule, pattern);

    const app = await NestFactory.create<NestExpressApplication>(dynamicModule, {
      bufferLogs: true,
      bodyParser: options.http?.bodyParser,
    });
    const logger = app.get(AppLogger);
    app.useLogger(logger);
    app.flushLogs();

    if (globalPrefix) {
      app.setGlobalPrefix(globalPrefix);
    }
    app.use((req: Request, res: Response, next: NextFunction) => {
      ContextService.setStore({ req, res }, next);
    });
    if (options.http?.cors !== false) app.enableCors({ origin: true, credentials: true });
    if (sessionOptions) app.use(createRedisSession(sessionOptions));

    let publishLive: (() => void) | undefined;
    try {
      publishLive = prepareLiveRuntime(
        app,
        options.liveCallGraph,
        normalizedGlobalPrefix,
        port,
        options.proxyRoutes,
      );
    } catch {
      logger.warn('实时监听初始化失败，业务服务继续运行', 'LiveCallGraph');
    }

    if (options.configureApp) {
      await options.configureApp(app);
    }

    if (options.http?.accessLog !== false) {
      app.use((req: Request, res: Response, next: NextFunction) => {
        const startedAtMs = Date.now();
        res.once(
          'finish',
          AsyncLocalStorage.bind(() => {
            const requestPath = req.originalUrl.split('?')[0] || req.originalUrl;
            const routePath = req.route?.path;
            if (
              (normalizedGlobalPrefix && !requestPath.startsWith(normalizedGlobalPrefix)) ||
              typeof routePath !== 'string'
            )
              return;

            const parent = trace.getSpanContext(RequestTraceUtil.incomingContext(req.headers));
            accessLogger.log({
              method: req.method,
              routePath,
              status: res.statusCode,
              startedAtMs,
              durationMs: Date.now() - startedAtMs,
              parentSpanId: parent?.spanId,
            });
          }),
        );
        next();
      });
    }
    app.useGlobalFilters(new GlobalExceptionFilter(new TraceLogger(GlobalExceptionFilter.name)));
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true, // JS字面量对象转换为class
        transformOptions: {
          enableImplicitConversion: true, // 隐式转换
        },
        whitelist: true, // 剔除在验证类中没有任何装饰器的属性(可以继续走业务)
        forbidNonWhitelisted: false, // 存在非白名单属性时停止处理请求，并抛出错误
        validationError: {
          value: true,
          target: true,
        },
        // disableErrorMessages: true, // 为true时, 错误信息不回返回给前端 exception.response.message = 'Bad Request'
        // exceptionFactory: 自定义异常钩子,优先级高于disableErrorMessages
        exceptionFactory: (e) => {
          throw new HttpException(e, HttpStatus.BAD_REQUEST);
        },
      }),
    );
    GlobalStore.setModuleRef(app.get(ModuleRef));

    await app.init();
    await app.listen(port);
    try {
      publishLive?.();
    } catch {
      logger.warn('实时监听连接未建立，业务服务继续运行', 'LiveCallGraph');
    }
    const runner = app.get(AfterAppBootstrapRunner);
    await runner.run();
    logger.log(`服务启动成功: http://localhost:${port}`, 'Bootstrap');
    return app;
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    // 配置加载失败时尚无 AppLogger；接管后 Nest 会转发给同一个实例。
    Logger.error('服务启动失败', error.stack || error.message, 'Bootstrap');
    process.exit(1);
  }
}
