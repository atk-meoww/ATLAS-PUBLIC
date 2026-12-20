import { Inject, Module, Optional, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { AiChatProvider, EmbeddingProvider } from '@atlas/ai-sdk';
import { createPrismaClient, initializeSqliteDatabase, type PrismaClient } from '@atlas/database';
import { createLogger, type AtlasLogger } from '@atlas/logger';
import {
  AUDIT_LOG_REPOSITORY,
  AuditService,
  PrismaAuditLogRepository,
  type AuditLogRepository,
} from './audit/audit.service';
import { AuthController } from './auth/auth.controller';
import { AuthRateLimiterService } from './auth/auth-rate-limiter';
import { AUTH_REPOSITORY, PrismaAuthRepository, type AuthRepository } from './auth/auth.repository';
import { AuthService } from './auth/auth.service';
import { PasswordService } from './auth/password.service';
import { SessionGuard } from './auth/session.guard';
import { BugIntelligenceController } from './bug-intelligence/bug-intelligence.controller';
import {
  BUG_INTELLIGENCE_REPOSITORY_PORT,
  PrismaBugIntelligenceRepository,
  type BugIntelligenceRepositoryPort,
} from './bug-intelligence/bug-intelligence.repository';
import { BugIntelligenceService } from './bug-intelligence/bug-intelligence.service';
import { CodeIntelligenceController } from './code-intelligence/code-intelligence.controller';
import {
  CODE_INTELLIGENCE_REPOSITORY_PORT,
  PrismaCodeIntelligenceRepository,
  type CodeIntelligenceRepositoryPort,
} from './code-intelligence/code-intelligence.repository';
import { CodeIntelligenceService } from './code-intelligence/code-intelligence.service';
import { CollaborationController } from './collaboration/collaboration.controller';
import { CollaborationGateway } from './collaboration/collaboration.gateway';
import {
  COLLABORATION_REPOSITORY_PORT,
  PrismaCollaborationRepository,
  type CollaborationRepositoryPort,
} from './collaboration/collaboration.repository';
import { CollaborationService } from './collaboration/collaboration.service';
import {
  InMemoryPresenceStore,
  PRESENCE_STORE_PORT,
  RedisPresenceStore,
  type PresenceStorePort,
} from './collaboration/presence.store';
import { CollaborationRateLimiter } from './collaboration/rate-limiter';
import { RealtimeEventsService } from './collaboration/realtime-events.service';
import {
  AI_CHAT_PROVIDER_PORT,
  EMBEDDING_PROVIDER_PORT,
  RetrievalService,
  createEnvAiChatProvider,
  createOptionalEnvEmbeddingProvider,
} from './code-intelligence/retrieval.service';
import { TokenEncryptionService } from './common/crypto/token-encryption.service';
import { API_ENV_TOKEN, API_LOGGER_TOKEN, PRISMA_CLIENT_TOKEN } from './common/tokens';
import { loadApiEnv, type ApiEnvConfig } from './config/env.schema';
import { DRIVE_CLIENT_PORT, HttpDriveClient } from './drive/drive-client.service';
import { DriveController } from './drive/drive.controller';
import {
  DRIVE_REPOSITORY_PORT,
  PrismaDriveRepository,
  type DriveRepositoryPort,
} from './drive/drive.repository';
import { DriveService } from './drive/drive.service';
import { GITHUB_CLIENT_PORT, HttpGithubClient } from './github/github-client.service';
import { GithubWebhookController } from './github/github-webhook.controller';
import { GithubController } from './github/github.controller';
import {
  GITHUB_REPOSITORY_PORT,
  PrismaGithubRepository,
  type GithubRepositoryPort,
} from './github/github.repository';
import { GITHUB_SYNC_LIFECYCLE_HOOK, GithubService } from './github/github.service';
import { HealthController } from './health/health.controller';
import { HealthService } from './health/health.service';
import { HandoffController } from './handoff/handoff.controller';
import {
  HANDOFF_REPOSITORY_PORT,
  PrismaHandoffRepository,
  type HandoffRepositoryPort,
} from './handoff/handoff.repository';
import { HandoffService } from './handoff/handoff.service';
import { JobsController } from './jobs/jobs.controller';
import {
  DRIVE_JOBS_PORT,
  JOBS_REPOSITORY_PORT,
  PrismaJobsRepository,
  type JobsRepositoryPort,
} from './jobs/jobs.repository';
import { JobsService } from './jobs/jobs.service';
import { BullMqQueueDispatcher, QUEUE_DISPATCHER_PORT } from './jobs/queue-dispatcher';
import { LocalAgentDeviceController } from './local-agent/local-agent-device.controller';
import { LocalAgentPairingController } from './local-agent/local-agent-pairing.controller';
import { LocalAgentController } from './local-agent/local-agent.controller';
import {
  LOCAL_AGENT_REPOSITORY_PORT,
  PrismaLocalAgentRepository,
  type LocalAgentRepositoryPort,
} from './local-agent/local-agent.repository';
import { LocalAgentService } from './local-agent/local-agent.service';
import { LocalDeviceGuard } from './local-agent/local-device.guard';
import { VirtualLabDeviceController } from './virtual-lab/virtual-lab-device.controller';
import { VirtualLabController } from './virtual-lab/virtual-lab.controller';
import {
  PrismaVirtualLabRepository,
  VIRTUAL_LAB_REPOSITORY_PORT,
  type VirtualLabRepositoryPort,
} from './virtual-lab/virtual-lab.repository';
import { VirtualLabService } from './virtual-lab/virtual-lab.service';
import { RbacGuard } from './workspaces/rbac.guard';
import { WorkspacesController } from './workspaces/workspaces.controller';
import {
  PrismaWorkspacesRepository,
  WORKSPACES_REPOSITORY,
  type WorkspacesRepository,
} from './workspaces/workspaces.repository';
import { WorkspacesService } from './workspaces/workspaces.service';

export { API_ENV_TOKEN, API_LOGGER_TOKEN, PRISMA_CLIENT_TOKEN } from './common/tokens';

@Module({
  controllers: [
    HealthController,
    AuthController,
    WorkspacesController,
    GithubController,
    GithubWebhookController,
    DriveController,
    JobsController,
    CodeIntelligenceController,
    BugIntelligenceController,
    HandoffController,
    LocalAgentController,
    LocalAgentPairingController,
    LocalAgentDeviceController,
    VirtualLabController,
    VirtualLabDeviceController,
    CollaborationController,
  ],
  providers: [
    {
      provide: API_ENV_TOKEN,
      useFactory: (): ApiEnvConfig => loadApiEnv(),
    },
    {
      provide: API_LOGGER_TOKEN,
      inject: [API_ENV_TOKEN],
      useFactory: (env: ApiEnvConfig): AtlasLogger =>
        createLogger({ service: 'api', level: env.logLevel }),
    },
    {
      provide: PRISMA_CLIENT_TOKEN,
      inject: [API_ENV_TOKEN],
      useFactory: (env: ApiEnvConfig): PrismaClient | undefined =>
        env.databaseUrl ? createPrismaClient(env.databaseUrl) : undefined,
    },
    {
      provide: HealthService,
      inject: [API_ENV_TOKEN, API_LOGGER_TOKEN],
      useFactory: (env: ApiEnvConfig, logger: AtlasLogger): HealthService =>
        new HealthService(env, logger),
    },
    {
      provide: AUDIT_LOG_REPOSITORY,
      inject: [PRISMA_CLIENT_TOKEN],
      useFactory: (prisma?: PrismaClient): AuditLogRepository =>
        new PrismaAuditLogRepository(prisma),
    },
    {
      provide: AuditService,
      inject: [AUDIT_LOG_REPOSITORY, API_LOGGER_TOKEN],
      useFactory: (repository: AuditLogRepository, logger: AtlasLogger): AuditService =>
        new AuditService(repository, logger),
    },
    PasswordService,
    AuthRateLimiterService,
    {
      provide: AUTH_REPOSITORY,
      inject: [PRISMA_CLIENT_TOKEN],
      useFactory: (prisma?: PrismaClient): AuthRepository => new PrismaAuthRepository(prisma),
    },
    AuthService,
    SessionGuard,
    {
      provide: WORKSPACES_REPOSITORY,
      inject: [PRISMA_CLIENT_TOKEN],
      useFactory: (prisma?: PrismaClient): WorkspacesRepository =>
        new PrismaWorkspacesRepository(prisma),
    },
    RbacGuard,
    WorkspacesService,
    TokenEncryptionService,
    {
      provide: GITHUB_REPOSITORY_PORT,
      inject: [PRISMA_CLIENT_TOKEN],
      useFactory: (prisma?: PrismaClient): GithubRepositoryPort =>
        new PrismaGithubRepository(prisma),
    },
    {
      provide: GITHUB_CLIENT_PORT,
      useClass: HttpGithubClient,
    },
    {
      provide: JOBS_REPOSITORY_PORT,
      inject: [PRISMA_CLIENT_TOKEN],
      useFactory: (prisma?: PrismaClient): JobsRepositoryPort => new PrismaJobsRepository(prisma),
    },
    {
      provide: DRIVE_JOBS_PORT,
      useExisting: JOBS_REPOSITORY_PORT,
    },
    {
      provide: QUEUE_DISPATCHER_PORT,
      useClass: BullMqQueueDispatcher,
    },
    JobsService,
    {
      provide: GITHUB_SYNC_LIFECYCLE_HOOK,
      useExisting: JobsService,
    },
    GithubService,
    {
      provide: DRIVE_REPOSITORY_PORT,
      inject: [PRISMA_CLIENT_TOKEN],
      useFactory: (prisma?: PrismaClient): DriveRepositoryPort => new PrismaDriveRepository(prisma),
    },
    {
      provide: DRIVE_CLIENT_PORT,
      useClass: HttpDriveClient,
    },
    DriveService,
    {
      provide: CODE_INTELLIGENCE_REPOSITORY_PORT,
      inject: [PRISMA_CLIENT_TOKEN, API_ENV_TOKEN],
      useFactory: (prisma?: PrismaClient, env?: ApiEnvConfig): CodeIntelligenceRepositoryPort =>
        new PrismaCodeIntelligenceRepository(prisma, env?.semanticSearchMaxCandidates),
    },
    {
      provide: AI_CHAT_PROVIDER_PORT,
      inject: [API_ENV_TOKEN],
      useFactory: (env: ApiEnvConfig): AiChatProvider => createEnvAiChatProvider(env),
    },
    {
      provide: EMBEDDING_PROVIDER_PORT,
      inject: [API_ENV_TOKEN],
      useFactory: (env: ApiEnvConfig): EmbeddingProvider | undefined =>
        createOptionalEnvEmbeddingProvider(env),
    },
    RetrievalService,
    CodeIntelligenceService,
    {
      provide: BUG_INTELLIGENCE_REPOSITORY_PORT,
      inject: [PRISMA_CLIENT_TOKEN],
      useFactory: (prisma?: PrismaClient): BugIntelligenceRepositoryPort =>
        new PrismaBugIntelligenceRepository(prisma),
    },
    BugIntelligenceService,
    {
      provide: HANDOFF_REPOSITORY_PORT,
      inject: [PRISMA_CLIENT_TOKEN],
      useFactory: (prisma?: PrismaClient): HandoffRepositoryPort =>
        new PrismaHandoffRepository(prisma),
    },
    HandoffService,
    {
      provide: LOCAL_AGENT_REPOSITORY_PORT,
      inject: [PRISMA_CLIENT_TOKEN],
      useFactory: (prisma?: PrismaClient): LocalAgentRepositoryPort =>
        new PrismaLocalAgentRepository(prisma),
    },
    LocalDeviceGuard,
    LocalAgentService,
    {
      provide: VIRTUAL_LAB_REPOSITORY_PORT,
      inject: [PRISMA_CLIENT_TOKEN],
      useFactory: (prisma?: PrismaClient): VirtualLabRepositoryPort =>
        new PrismaVirtualLabRepository(prisma),
    },
    VirtualLabService,
    {
      provide: PRESENCE_STORE_PORT,
      inject: [API_ENV_TOKEN, API_LOGGER_TOKEN],
      useFactory: (env: ApiEnvConfig, logger: AtlasLogger): PresenceStorePort =>
        env.redisUrl
          ? new RedisPresenceStore(env.redisUrl, env.collaboration.presenceTtlSeconds, logger)
          : new InMemoryPresenceStore(env.collaboration.presenceTtlSeconds),
    },
    CollaborationRateLimiter,
    RealtimeEventsService,
    {
      provide: COLLABORATION_REPOSITORY_PORT,
      inject: [PRISMA_CLIENT_TOKEN],
      useFactory: (prisma?: PrismaClient): CollaborationRepositoryPort =>
        new PrismaCollaborationRepository(prisma),
    },
    CollaborationService,
    CollaborationGateway,
  ],
})
export class AppModule implements OnModuleInit, OnModuleDestroy {
  constructor(
    @Inject(PRISMA_CLIENT_TOKEN) private readonly prisma?: PrismaClient,
    @Optional() @Inject(PRESENCE_STORE_PORT) private readonly presenceStore?: PresenceStorePort,
  ) {}

  async onModuleInit(): Promise<void> {
    if (this.prisma) {
      await initializeSqliteDatabase(this.prisma);
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.presenceStore?.close) {
      await this.presenceStore.close();
    }
    if (this.prisma) {
      await this.prisma.$disconnect();
    }
  }
}
