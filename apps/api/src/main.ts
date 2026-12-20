import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { AtlasLogger } from '@atlas/logger';
import { API_ENV_TOKEN, API_LOGGER_TOKEN, AppModule } from './app.module';
import { AtlasSocketIoAdapter } from './collaboration/socket-io.adapter';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { parseAllowedCorsOrigins, type ApiEnvConfig } from './config/env.schema';
import { configureHttpBodyParsers } from './http-body-parser';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: true,
    bodyParser: false,
    rawBody: true,
  });
  const env = app.get<ApiEnvConfig>(API_ENV_TOKEN);
  const logger = app.get<AtlasLogger>(API_LOGGER_TOKEN);
  const allowedOrigins = new Set(parseAllowedCorsOrigins(env.corsOrigin));

  configureHttpBodyParsers(app, env);

  app.enableCors({
    origin: (
      requestOrigin: string | undefined,
      callback: (error: Error | null, allow?: boolean) => void,
    ) => {
      if (!requestOrigin) {
        callback(null, true);
        return;
      }
      const normalized = requestOrigin.trim().replace(/\/+$/, '');
      callback(null, allowedOrigins.has(normalized));
    },
    credentials: true,
  });
  app.useWebSocketAdapter(new AtlasSocketIoAdapter(app, env, logger));
  app.useGlobalFilters(new AllExceptionsFilter(logger));
  app.enableShutdownHooks();

  await app.listen(env.apiPort, env.apiHost);
  logger.info(
    {
      host: env.apiHost,
      port: env.apiPort,
      nodeEnv: env.nodeEnv,
      queueLimits: env.queueLimits,
    },
    'ATLAS API server listening',
  );
}

void bootstrap();
