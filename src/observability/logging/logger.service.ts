import { encodeTraceEvent } from './trace-event';
import { Injectable, LoggerService, Optional } from '@nestjs/common';
import * as winston from 'winston';
import { createWinstonConfig } from './logger.config';
import { getConfig } from '@/config/config.service';
import { ConfigKeys } from '@/config/config-keys';
import { ContextService } from '@/context/context.service';
import { TRACE_LOG_ENTRY } from './trace-logger';

type AppLoggerOptions = {
  consoleLevel?: string;
  enableConsole?: boolean;
};

@Injectable()
export class AppLogger implements LoggerService {
  private logger: winston.Logger;

  constructor(@Optional() options: AppLoggerOptions = {}) {
    this.logger = winston.createLogger(
      createWinstonConfig(
        options.consoleLevel ?? this.resolveConsoleLevel(),
        options.enableConsole ?? this.resolveEnableConsole(),
      ),
    );

    // 处理未捕获的Promise异常
    process.on('unhandledRejection', (reason: unknown) => {
      this.error(
        `Unhandled Rejection: ${reason instanceof Error ? reason.message : String(reason)}`,
        reason instanceof Error ? reason.stack : undefined,
      );
    });

    // 处理未捕获的异常
    process.on('uncaughtException', (error: Error) => {
      this.error('Uncaught Exception:', error.message);
    });
  }

  log(message: any, context?: string) {
    if (message && typeof message === 'object' && message[TRACE_LOG_ENTRY] === true) {
      const trace = ContextService.getTrace();
      const { service: targetService, instance: targetInstance, ...fields } = message;
      const service = getConfig<string>(ConfigKeys.ServiceName, 'unknown') || 'unknown';
      const host = getConfig<string>(ConfigKeys.ServiceHost, 'localhost');
      const port = getConfig<number>(ConfigKeys.Port, process.pid);
      const kind = fields.kind ?? (context === 'RemoteClientBase' ? 'rpc' : 'http');
      const name = fields.name ?? fields.routePath ?? fields.path ?? fields.route ?? 'unmatched';
      const event = encodeTraceEvent({
        ...fields,
        context,
        targetService,
        targetInstance,
        service,
        instance: [service, host, port].join('-'),
        traceId: fields.traceId ?? trace?.traceId,
        spanId: fields.spanId ?? trace?.spanId,
        kind,
        name,
        startedAtMs: fields.startedAtMs ?? Date.now(),
        durationMs: fields.durationMs ?? 0,
        outcome: fields.outcome ?? (fields.status >= 400 ? 'failed' : 'succeeded'),
      });
      this.logger.log({
        level: 'info',
        traceLogEntry: true,
        message: event,
      });
      return;
    }
    this.logger.info(this.formatMessage(message, context));
  }

  error(message: any, trace?: string, context?: string) {
    this.logger.error(this.formatMessage(message, context));
    if (trace) {
      this.logger.error(trace);
    }
  }

  warn(message: any, context?: string) {
    this.logger.warn(this.formatMessage(message, context));
  }

  debug(message: any, context?: string) {
    this.logger.debug(this.formatMessage(message, context));
  }

  verbose(message: any, context?: string) {
    this.logger.verbose(this.formatMessage(message, context));
  }

  private resolveConsoleLevel(): string | undefined {
    try {
      return getConfig<string>(ConfigKeys.ConsoleLogLevel, 'info');
    } catch {
      return undefined;
    }
  }

  private resolveEnableConsole(): boolean {
    try {
      return getConfig<string>(ConfigKeys.NodeEnv, 'development', false) !== 'production';
    } catch {
      return true;
    }
  }

  private formatMessage(message: any, context?: string): string {
    const normalizedMessage = this.stringifyMessage(message);
    const trace = ContextService.getTrace();
    const prefix = trace ? `[traceId=${trace.traceId} spanId=${trace.spanId}] ` : '';
    return prefix + (context ? `[${context}] ${normalizedMessage}` : normalizedMessage);
  }

  private stringifyMessage(message: any): string {
    if (message instanceof Error) {
      return JSON.stringify(this.serializeError(message));
    }
    if (typeof message === 'object' && message !== null) {
      return JSON.stringify(message, this.jsonReplacer);
    }
    return String(message);
  }

  private serializeError(error: Error): Record<string, unknown> {
    const serialized: Record<string, unknown> = {
      name: error.name,
      message: error.message,
    };

    if (error.stack) {
      serialized.stack = error.stack;
    }

    const errorWithCause = error as Error & { cause?: unknown };
    if (errorWithCause.cause !== undefined) {
      serialized.cause =
        errorWithCause.cause instanceof Error
          ? this.serializeError(errorWithCause.cause)
          : errorWithCause.cause;
    }

    for (const [key, value] of Object.entries(error)) {
      if (!(key in serialized)) {
        serialized[key] = value;
      }
    }

    return serialized;
  }

  private readonly jsonReplacer = (_key: string, value: unknown) => {
    if (value instanceof Error) {
      return this.serializeError(value);
    }
    return value;
  };
}
