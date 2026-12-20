import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus } from '@nestjs/common';
import type { AtlasLogger } from '@atlas/logger';

interface RequestLike {
  method?: string;
  url?: string;
}

interface ResponseLike {
  status: (code: number) => { json: (body: unknown) => void };
}

/**
 * Centralized exception filter returning sanitized error payloads without internal leaks.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  constructor(private readonly logger: AtlasLogger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const request = ctx.getRequest<RequestLike>();
    const response = ctx.getResponse<ResponseLike>();

    const isHttpException = exception instanceof HttpException;
    const statusCode = isHttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;

    let message = 'Internal server error';
    let errorName = 'Internal Server Error';

    if (isHttpException) {
      const payload = exception.getResponse();
      errorName = exception.name;
      if (typeof payload === 'string') {
        message = payload;
      } else if (
        typeof payload === 'object' &&
        payload !== null &&
        'message' in payload &&
        typeof (payload as { message?: unknown }).message === 'string'
      ) {
        message = (payload as { message: string }).message;
      } else {
        message = exception.message;
      }
    }

    this.logger.error(
      {
        statusCode,
        method: request?.method ?? 'UNKNOWN',
        path: request?.url ?? 'UNKNOWN',
        err: exception instanceof Error ? exception : { message: String(exception) },
      },
      'Unhandled request exception',
    );

    response.status(statusCode).json({
      statusCode,
      error: errorName,
      message,
      timestamp: new Date().toISOString(),
      path: request?.url ?? '/',
    });
  }
}
