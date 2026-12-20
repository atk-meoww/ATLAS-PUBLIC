import { redactSensitiveContent } from '@atlas/ai-sdk';
import { redactString, type AtlasLogger } from '@atlas/logger';
import type { RealtimeBugStatusEvent, RealtimeJobStatusEvent } from '@atlas/shared-types';
import Redis from 'ioredis';

/**
 * Shared Redis Pub/Sub channel bridging ATLAS worker status updates to API Socket.IO instances.
 */
export const ATLAS_REALTIME_CHANNEL = 'atlas:realtime:events';

export type WorkerRealtimeEvent =
  | {
      type: 'job:status';
      payload: RealtimeJobStatusEvent;
    }
  | {
      type: 'bug:status';
      payload: RealtimeBugStatusEvent;
    };

export interface WorkerRealtimePublisherPort {
  publishJobStatus(event: RealtimeJobStatusEvent): Promise<void>;
  publishBugStatus(event: RealtimeBugStatusEvent): Promise<void>;
  close(): Promise<void>;
}

export interface RedisPublishClient {
  publish(channel: string, message: string): Promise<number>;
  quit?(): Promise<unknown>;
  disconnect?(): void;
  on?(event: 'error', listener: (err: Error) => void): unknown;
}

export interface RedisWorkerRealtimePublisherOptions {
  redisUrl?: string;
  redisClient?: RedisPublishClient;
  logger?: AtlasLogger;
}

function redactErrorMessage(errorMessage: string | null): string | null {
  if (errorMessage === null) {
    return null;
  }
  const redacted = redactString(redactSensitiveContent(errorMessage)).trim();
  return redacted.slice(0, 1000);
}

/**
 * No-op publisher used when Redis is not configured or realtime publishing is disabled.
 */
export class NoopWorkerRealtimePublisher implements WorkerRealtimePublisherPort {
  async publishJobStatus(_event: RealtimeJobStatusEvent): Promise<void> {}

  async publishBugStatus(_event: RealtimeBugStatusEvent): Promise<void> {}

  async close(): Promise<void> {}
}

/**
 * Redis Pub/Sub publisher for redacted worker job and bug status events.
 * Best-effort only: Redis publish failures are logged (redacted) and never fail background jobs.
 */
export class RedisWorkerRealtimePublisher implements WorkerRealtimePublisherPort {
  private readonly client: RedisPublishClient;
  private readonly ownsClient: boolean;
  private readonly logger?: AtlasLogger;
  private closed = false;

  constructor(options: RedisWorkerRealtimePublisherOptions) {
    this.logger = options.logger;

    if (options.redisClient) {
      this.client = options.redisClient;
      this.ownsClient = false;
    } else {
      const redisUrl = options.redisUrl?.trim();
      if (!redisUrl) {
        throw new Error('REDIS_URL or redisClient is required for RedisWorkerRealtimePublisher');
      }
      const redis = new Redis(redisUrl, {
        maxRetriesPerRequest: null,
        enableReadyCheck: false,
      });
      redis.on('error', (error: Error) => {
        this.logger?.warn(
          {
            channel: ATLAS_REALTIME_CHANNEL,
            error: redactString(redactSensitiveContent(error.message)),
          },
          'Redis realtime publisher connection error',
        );
      });
      this.client = redis;
      this.ownsClient = true;
    }
  }

  async publishJobStatus(event: RealtimeJobStatusEvent): Promise<void> {
    if (this.closed) {
      return;
    }

    const sanitizedPayload: RealtimeJobStatusEvent = {
      workspaceId: event.workspaceId,
      jobId: event.jobId,
      jobType: event.jobType,
      status: event.status,
      repositoryId: event.repositoryId ?? null,
      bugReportId: event.bugReportId ?? null,
      attempts: Math.max(0, Math.floor(event.attempts)),
      maxAttempts: Math.max(1, Math.floor(event.maxAttempts)),
      errorCode: event.errorCode ?? null,
      errorMessage: redactErrorMessage(event.errorMessage ?? null),
      updatedAt: event.updatedAt,
    };

    await this.publishEnvelope({
      type: 'job:status',
      payload: sanitizedPayload,
    });
  }

  async publishBugStatus(event: RealtimeBugStatusEvent): Promise<void> {
    if (this.closed) {
      return;
    }

    const sanitizedPayload: RealtimeBugStatusEvent = {
      workspaceId: event.workspaceId,
      bugReportId: event.bugReportId,
      status: event.status,
      severity: event.severity,
      insufficientContext: Boolean(event.insufficientContext),
      updatedAt: event.updatedAt,
    };

    await this.publishEnvelope({
      type: 'bug:status',
      payload: sanitizedPayload,
    });
  }

  private async publishEnvelope(envelope: WorkerRealtimeEvent): Promise<void> {
    try {
      await this.client.publish(ATLAS_REALTIME_CHANNEL, JSON.stringify(envelope));
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      this.logger?.warn(
        {
          channel: ATLAS_REALTIME_CHANNEL,
          eventType: envelope.type,
          workspaceId: envelope.payload.workspaceId,
          error: redactString(redactSensitiveContent(rawMessage)),
        },
        'Failed to publish worker realtime event to Redis; continuing job execution',
      );
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;

    if (!this.ownsClient) {
      return;
    }

    try {
      if (this.client.quit) {
        await this.client.quit();
      } else {
        this.client.disconnect?.();
      }
    } catch {
      this.client.disconnect?.();
    }
  }
}
