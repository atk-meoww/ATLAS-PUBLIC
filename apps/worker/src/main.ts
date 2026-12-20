import { AiConfigurationError, createAiChatProvider, type AiChatProvider } from '@atlas/ai-sdk';
import { createPrismaClient, initializeSqliteDatabase, type PrismaClient } from '@atlas/database';
import { createLogger } from '@atlas/logger';
import {
  BugAnalysisRunner,
  PrismaWorkerBugAnalysisStore,
} from './bug-intelligence/bug-analysis-runner';
import { WorkerTokenEncryption } from './common/token-encryption';
import { loadWorkerEnv } from './config/env.schema';
import { WorkerDriveHttpClient } from './drive/drive-http-client';
import { DriveSyncRunner, PrismaWorkerDriveSyncStore } from './drive/drive-sync-runner';
import { createWorkerHealthServer } from './health';
import {
  NoopWorkerRealtimePublisher,
  RedisWorkerRealtimePublisher,
  type WorkerRealtimePublisherPort,
} from './realtime/realtime-publisher';
import { BullMqWorkerRunner, createOptionalEmbeddingProvider } from './workers/bullmq-runner';

async function bootstrap(): Promise<void> {
  const env = loadWorkerEnv();
  const logger = createLogger({ service: 'worker', level: env.logLevel });
  const healthServer = createWorkerHealthServer({ env, logger });

  const address = await healthServer.start();

  let prisma: PrismaClient | undefined;
  let workerRunner: BullMqWorkerRunner | undefined;

  if (env.databaseUrl) {
    prisma = createPrismaClient(env.databaseUrl);
    await initializeSqliteDatabase(prisma);
  }

  let aiChatProvider: AiChatProvider | undefined;
  if (env.aiSdk.chat.provider || env.aiSdk.chat.apiKey || env.aiSdk.chat.model) {
    try {
      aiChatProvider = createAiChatProvider(env.aiSdk);
    } catch (error) {
      if (error instanceof AiConfigurationError) {
        logger.warn(
          { provider: env.aiSdk.chat.provider ?? null, reason: error.message },
          'AI chat provider is not fully configured; worker starting for indexing without LLM chat provider',
        );
      } else {
        throw error;
      }
    }
  }

  const embeddingProvider = createOptionalEmbeddingProvider(env.aiSdk, logger);
  const realtimePublisher: WorkerRealtimePublisherPort = env.redisUrl
    ? new RedisWorkerRealtimePublisher({
        redisUrl: env.redisUrl,
        logger,
      })
    : new NoopWorkerRealtimePublisher();

  if (env.redisUrl && prisma) {
    const bugAnalysisRunner = new BugAnalysisRunner({
      store: new PrismaWorkerBugAnalysisStore(prisma, env.semanticSearchMaxCandidates),
      chatProvider: aiChatProvider,
      embeddingProvider,
      limits: env.queueLimits,
      multiAgent: env.multiAgent,
      logger,
      realtimePublisher,
    });

    const driveSyncRunner = new DriveSyncRunner({
      store: new PrismaWorkerDriveSyncStore(prisma),
      driveClient: new WorkerDriveHttpClient({
        clientId: env.googleDriveClientId,
        clientSecret: env.googleDriveClientSecret,
        tokenUrl: env.googleDriveTokenUrl,
        apiBaseUrl: env.googleDriveApiBaseUrl,
      }),
      tokenEncryption: new WorkerTokenEncryption({
        tokenEncryptionKey: env.tokenEncryptionKey,
        tokenEncryptionKeyVersion: env.tokenEncryptionKeyVersion,
        tokenEncryptionKeys: env.tokenEncryptionKeys,
      }),
      maxFileSizeBytes: env.driveMaxFileSizeBytes,
      maxExtractedChars: env.driveMaxExtractedChars,
      chunkMaxChars: env.driveChunkMaxChars,
      logger,
    });

    workerRunner = new BullMqWorkerRunner({
      env,
      prisma,
      logger,
      aiChatProvider,
      embeddingProvider,
      bugAnalysisRunner,
      driveSyncRunner,
      realtimePublisher,
    });
    workerRunner.startLeaseReaper();
    logger.info(
      {
        indexVersion: env.indexVersion,
        maxConcurrentRepoSyncs: env.queueLimits.maxConcurrentRepoSyncs,
        maxIndexingWorkers: env.queueLimits.maxIndexingWorkers,
        maxConcurrentAiJobs: env.queueLimits.maxConcurrentAiJobs,
        hasAiChatProvider: Boolean(aiChatProvider),
        hasEmbeddingProvider: Boolean(embeddingProvider),
        hasGoogleDriveConfig: Boolean(
          env.googleDriveClientId && env.googleDriveClientSecret && env.tokenEncryptionKey,
        ),
      },
      'BullMQ worker runner started',
    );
  } else {
    logger.info(
      {
        hasDatabaseUrl: Boolean(env.databaseUrl),
        hasRedisUrl: Boolean(env.redisUrl),
      },
      'BullMQ worker runner not started (requires both DATABASE_URL and REDIS_URL)',
    );
  }

  logger.info(
    {
      host: address.host,
      port: address.port,
      nodeEnv: env.nodeEnv,
      queueLimits: env.queueLimits,
    },
    'ATLAS worker service started',
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down ATLAS worker');

    try {
      if (workerRunner) {
        await workerRunner.close();
      }
      await realtimePublisher.close();
      if (prisma) {
        await prisma.$disconnect();
      }
      await healthServer.close();
      process.exit(0);
    } catch (error) {
      logger.error({ err: error }, 'Error during ATLAS worker shutdown');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

void bootstrap();
