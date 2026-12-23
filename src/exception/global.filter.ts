import { ResponseUtil } from '../util/response.util';
import {
  ArgumentsHost,
  BadRequestException,
  Catch,
  ExceptionFilter,
  HttpException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { redactSensitive } from '../util/common.util';
import { TraceLogger } from '../logger/trace-logger';

/**
 * @Description: 全局异常处理器
 */
@Catch()
export class GlobalExceptionFilter implements ExceptionFilter<HttpException> {
  private readonly logger: Logger = new Logger(GlobalExceptionFilter.name);
  private readonly traceLogger = new TraceLogger(GlobalExceptionFilter.name);

  catch(exception: HttpException, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const request = ctx.getRequest<Request>();
    const response = ctx.getResponse<Response>();

    // request.pass = false;
    let status = 500;

    try {
      if (exception.getStatus) {
        status = exception.getStatus();
      }
      // 正常业务代码抛出的异常
      if (exception instanceof NotFoundException) {
        this.logger.warn(exception.message);

        response.status(status).json(ResponseUtil.error('接口未找到', status));
      } else if (exception instanceof BadRequestException) {
        response.status(status).json(ResponseUtil.error('请求格式错误', status));
      } else {
        const status = exception.getStatus();
        response.status(status).json(ResponseUtil.error(exception.message, status));
      }
    } catch (e: unknown) {
      response.status(500).json(ResponseUtil.error(exception?.message, 500));
    } finally {
      this.traceLogger.log({
        method: request.method,
        routePath: typeof request.route?.path === 'string' ? request.route.path : undefined,
        status: response.statusCode ?? status,
        outcome: 'failed',
      });
      const obj = {
        url: request.originalUrl,
        method: request.method,
        params: redactSensitive(request.params),
        query: redactSensitive(request.query),
        body: redactSensitive(request.body || {}),
        ip: request.ip,
        status: status,
      };
      this.logger.error(`${JSON.stringify(obj)}\n ${exception?.stack}`);
    }
  }
}
