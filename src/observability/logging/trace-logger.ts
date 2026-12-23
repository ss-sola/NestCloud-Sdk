import { Logger } from '@nestjs/common';

export const TRACE_LOG_ENTRY = Symbol('traceLogEntry');

/** 仅用于自动采集的结构化链路事件。采集失败不改变业务执行结果。 */
export class TraceLogger {
  private readonly logger: Logger;

  constructor(context: string) {
    this.logger = new Logger(context);
  }

  log(fields: Readonly<Record<string, unknown>>): void {
    try {
      const event = Object.defineProperty({ ...fields }, TRACE_LOG_ENTRY, { value: true });
      this.logger.log(event);
    } catch {
      // 日志输出是尽力而为的操作。
    }
  }
}
