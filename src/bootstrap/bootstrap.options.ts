import type { LiveCallGraphOptions, LiveRouteHint } from '../observability/transport/types';
import { Type } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';

export type IOptions = {
  AppModule: Type<any>;
  /** 中间件代理的转发路由，普通 Controller 自动发现。 */
  proxyRoutes?: readonly LiveRouteHint[];
  /** 注册客户端自动接入，显式配置可用于进程内连接或非注册应用。 */
  liveCallGraph?: LiveCallGraphOptions;
  validateConfig?: new () => object;
  configureApp?: (app: NestExpressApplication) => void | Promise<void>;
  http?: { bodyParser?: boolean; session?: boolean; cors?: boolean; accessLog?: boolean };
  /** 跳过内置的 CurrentAccountMiddleware 注册（服务自行管理时使用） */
  skipCurrentAccountMiddleware?: boolean;
};
