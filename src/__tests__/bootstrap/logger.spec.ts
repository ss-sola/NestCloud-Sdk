import { ConsoleLogger, Logger, Module } from '@nestjs/common';
import axios from 'axios';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EnableConfigCenter } from '@/config/decorators/enable-config-center.decorator';
import { bootstrap } from '@/bootstrap/bootstrap';
import { AfterAppBootstrapRunner } from '@/bootstrap/lifecycle/after-application-bootstrap.runner';
import { ConfigInjectorService } from '@/config/config-injector.service';
import { AppLogger } from '@/observability/logging/logger.service';
import { RegistryClientService } from '@/registry/registry.service';

const { readEnv, configureLogger } = vi.hoisted(() => ({
  readEnv: vi.fn(),
  configureLogger: vi.fn(() => ({ silent: true })),
}));
vi.mock('fs', () => ({ existsSync: () => true, readFileSync: readEnv }));
vi.mock('fast-glob', () => ({ default: async () => [] }));
vi.mock('@/observability/logging/logger.config', () => ({ createWinstonConfig: configureLogger }));

const providers = [{ provide: RegistryClientService, useValue: {} }];

@Module({ providers })
class AppModule {}

@EnableConfigCenter()
@Module({ providers })
class RemoteAppModule {}

beforeEach(() => {
  configureLogger.mockClear();
  const rejections = process.listeners('unhandledRejection');
  const exceptions = process.listeners('uncaughtException');
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`exit ${code}`);
  });
  vi.spyOn(ConfigInjectorService.prototype, 'onModuleInit').mockImplementation(() => undefined);
  vi.spyOn(AfterAppBootstrapRunner.prototype, 'run').mockResolvedValue(undefined);
  return () => {
    for (const listener of process.listeners('unhandledRejection')) {
      if (!rejections.includes(listener)) process.off('unhandledRejection', listener);
    }
    for (const listener of process.listeners('uncaughtException')) {
      if (!exceptions.includes(listener)) process.off('uncaughtException', listener);
    }
  };
});

afterEach(() => {
  Logger.overrideLogger(new ConsoleLogger());
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each([
  ['development', true],
  ['production', false],
] as const)('启动时按 %s 的本地配置创建共享日志器并输出缓存日志', async (env, enabled) => {
  readEnv.mockReturnValue(`Port=0\nNodeEnv=${env}\nConsoleLogLevel=warn`);
  const log = vi.spyOn(AppLogger.prototype, 'log');
  const app = await bootstrap({ AppModule, http: { session: false } });
  try {
    expect(process.exit).not.toHaveBeenCalled();
    expect(configureLogger).toHaveBeenCalledExactlyOnceWith('warn', enabled);
    const logger = app.get(AppLogger);
    expect(log.mock.contexts).toContain(logger);
    expect(log).toHaveBeenCalledWith(expect.any(String), 'NestFactory');
  } finally {
    await app.close();
  }
});

it('首次远程同步完成后使用合并配置，本地环境优先', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  readEnv.mockReturnValue(
    'Port=0\nServiceName=demo\nNodeEnv=development\nRegistryUrl=http://localhost:3100',
  );
  vi.spyOn(axios, 'get').mockResolvedValue({
    data: { mergedConfig: { ConsoleLogLevel: 'error', NodeEnv: 'production' } },
  });
  const app = await bootstrap({ AppModule: RemoteAppModule, http: { session: false } });
  try {
    expect(process.exit).not.toHaveBeenCalled();
    expect(configureLogger).toHaveBeenCalledExactlyOnceWith('error', true);
  } finally {
    await app.close();
  }
});

it('配置加载失败时通过 Nest 输出启动错误，不初始化 Winston', async () => {
  readEnv.mockImplementationOnce(() => {
    throw new Error('无法读取启动配置');
  });
  const error = vi.spyOn(Logger, 'error').mockImplementation(() => undefined);
  await expect(bootstrap({ AppModule })).rejects.toThrow('exit 1');
  expect(error).toHaveBeenCalledWith(
    '服务启动失败',
    expect.stringContaining('无法读取启动配置'),
    'Bootstrap',
  );
  expect(configureLogger).not.toHaveBeenCalled();
});
