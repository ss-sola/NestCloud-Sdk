import type { LiveCallGraphOptions } from '../observability/transport/types';
import { Type } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';

export type IOptions = {
  AppModule: Type<any>;
  /** 由服务显式接入，普通 SDK 客户端不创建监听连接。 */
  liveCallGraph?: LiveCallGraphOptions;
  validateConfig?: new () => object;
  configureApp?: (app: NestExpressApplication) => void | Promise<void>;
  http?: { bodyParser?: boolean; session?: boolean; cors?: boolean; accessLog?: boolean };
  /** 跳过内置的 CurrentAccountMiddleware 注册（服务自行管理时使用） */
  skipCurrentAccountMiddleware?: boolean;
};
