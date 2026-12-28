import { describe, it, expect, vi, beforeEach } from 'vitest';
const {
  consoleTransportMock,
  dailyRotateFileMock,
  formatFactoryMock,
  combineMock,
  timestampMock,
  printfMock,
  loggerErrorMock,
  loggerInfoMock,
  loggerWriteMock,
  createLoggerMock,
} = vi.hoisted(() => {
  const consoleTransportMock = vi.fn(function (this: any, options: unknown) {
    this.type = 'console';
    this.options = options;
  });
  const dailyRotateFileMock = vi.fn(function (this: any, options: unknown) {
    this.type = 'daily-rotate';
    this.options = options;
  });
  const formatFactoryMock = vi.fn((transformer: unknown) => () => ({
    type: 'format-transform',
    transformer,
  }));
  const combineMock = vi.fn((...args: unknown[]) => ({
    type: 'combine',
    args,
  }));
  const timestampMock = vi.fn((options?: unknown) => ({
    type: 'timestamp',
    options,
  }));
  const printfMock = vi.fn((formatter: unknown) => ({
    type: 'printf',
    formatter,
  }));
  const loggerErrorMock = vi.fn();
  const loggerInfoMock = vi.fn();
  const loggerWriteMock = vi.fn();
  const createLoggerMock = vi.fn(() => ({
    info: loggerInfoMock,
    log: loggerWriteMock,
    error: loggerErrorMock,
    warn: vi.fn(),
    debug: vi.fn(),
    verbose: vi.fn(),
  }));
  return {
    consoleTransportMock,
    dailyRotateFileMock,
    formatFactoryMock,
    combineMock,
    timestampMock,
    printfMock,
    loggerErrorMock,
    loggerInfoMock,
    loggerWriteMock,
    createLoggerMock,
  };
});

vi.mock('winston', () => ({
  createLogger: createLoggerMock,
  transports: {
    Console: consoleTransportMock,
  },
  format: Object.assign(formatFactoryMock, {
    combine: combineMock,
    timestamp: timestampMock,
    printf: printfMock,
  }),
}));

vi.mock('winston-daily-rotate-file', () => ({
  default: dailyRotateFileMock,
}));

import {
  createWinstonConfig,
  normalizeConsoleLogLevel,
} from '@/observability/logging/logger.config';
import { AppLogger } from '@/observability/logging/logger.service';
import { TRACE_LOG_ENTRY } from '@/observability/logging/trace-logger';

const filesOpenedOnImport = dailyRotateFileMock.mock.calls.length;

describe('logger.config', () => {
  it('导入日志模块不打开日志文件', () => {
    expect(filesOpenedOnImport).toBe(0);
  });

  beforeEach(() => {
    consoleTransportMock.mockClear();
  });

  it('should normalize console log level with fallback', () => {
    expect(normalizeConsoleLogLevel(' INFO ')).toBe('info');
    expect(normalizeConsoleLogLevel('verbose')).toBe('verbose');
    expect(normalizeConsoleLogLevel('bad-level')).toBe('debug');
    expect(normalizeConsoleLogLevel()).toBe('debug');
  });

  it('should build winston config with or without console transport', () => {
    const withConsole = createWinstonConfig('INFO', true);
    const withoutConsole = createWinstonConfig(undefined, false);

    expect(consoleTransportMock).toHaveBeenCalledWith(expect.objectContaining({ level: 'info' }));
    expect(withConsole.transports).toHaveLength(6);
    expect(withoutConsole.transports).toHaveLength(5);
  });

  it('routes only branded INFO events to the trace file transport', () => {
    loggerInfoMock.mockClear();
    loggerWriteMock.mockClear();
    const logger = new AppLogger({ enableConsole: false });
    logger.log({ traceLogEntry: true, message: 'normal application log' }, 'Business');
    logger.log(
      { [TRACE_LOG_ENTRY]: true, traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), status: 500 },
      'ServiceRequestLog',
    );

    expect(loggerInfoMock).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Business'));
    expect(loggerWriteMock).toHaveBeenCalledExactlyOnceWith({
      level: 'info',
      traceLogEntry: true,
      message: expect.stringContaining('"schemaVersion":1'),
    });
    expect(JSON.parse(loggerWriteMock.mock.calls[0][0].message)).toMatchObject({
      schemaVersion: 1,
      traceId: 'a'.repeat(32),
      spanId: 'b'.repeat(16),
      parentSpanId: null,
      kind: 'http',
      status: 500,
      outcome: 'failed',
    });
    type TransportOptions = {
      filename: string;
      format: { args: { transformer: (entry: object) => unknown }[] };
    };
    const transports = createWinstonConfig('info', false).transports as unknown as {
      options: TransportOptions;
    }[];
    const configs = transports.map(({ options }) => options);
    const traceFilter = configs.find(({ filename }) => filename.endsWith('-trace.log'))!.format
      .args[0].transformer;
    const infoFilter = configs.find(({ filename }) => filename.endsWith('-info.log'))!.format
      .args[0].transformer;
    const traceEntry = { level: 'info', traceLogEntry: true };
    const ordinaryEntry = { level: 'info' };
    expect(traceFilter(traceEntry)).toBe(traceEntry);
    expect(traceFilter(ordinaryEntry)).toBe(false);
    expect(traceFilter({ ...traceEntry, level: 'error' })).toBe(false);
    expect(infoFilter(ordinaryEntry)).toBe(ordinaryEntry);
    expect(infoFilter(traceEntry)).toBe(false);
  });

  it('should serialize Error objects with stack and cause', () => {
    loggerErrorMock.mockClear();
    const logger = new AppLogger({ enableConsole: false });
    const rootCause = new Error('root-cause');
    const error = new Error('boot failed', { cause: rootCause });

    logger.error(error, undefined, 'Bootstrap');

    expect(loggerErrorMock).toHaveBeenCalledTimes(1);
    expect(loggerErrorMock).toHaveBeenCalledWith(
      expect.stringContaining('"message":"boot failed"'),
    );
    expect(loggerErrorMock).toHaveBeenCalledWith(expect.stringContaining('"name":"Error"'));
    expect(loggerErrorMock).toHaveBeenCalledWith(
      expect.stringContaining('"cause":{"name":"Error","message":"root-cause"'),
    );
    expect(loggerErrorMock).toHaveBeenCalledWith(
      expect.stringContaining('"stack":"Error: boot failed'),
    );
  });
});
