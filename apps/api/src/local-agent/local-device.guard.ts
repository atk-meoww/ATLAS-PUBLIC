import { createHash } from 'node:crypto';
import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { LocalDeviceSummary } from '@atlas/shared-types';
import {
  LOCAL_AGENT_REPOSITORY_PORT,
  type LocalAgentRepositoryPort,
} from './local-agent.repository';

export interface LocalDeviceAuthorizedRequest {
  headers?: Record<string, string | string[] | undefined>;
  params?: Record<string, string | undefined>;
  localDevice?: LocalDeviceSummary;
}

function extractBearerToken(authorizationHeader: string | string[] | undefined): string | null {
  const raw = Array.isArray(authorizationHeader) ? authorizationHeader[0] : authorizationHeader;
  if (!raw || typeof raw !== 'string') {
    return null;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(raw.trim());
  if (!match) {
    return null;
  }
  const token = match[1]?.trim();
  return token && token.length > 0 ? token : null;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Authenticates device-to-backend requests using a scoped Bearer token (`atlas_dev_...`).
 * Rejects missing, unknown, revoked, or expired tokens immediately with `401 Unauthorized`.
 */
@Injectable()
export class LocalDeviceGuard implements CanActivate {
  constructor(
    @Inject(LOCAL_AGENT_REPOSITORY_PORT)
    private readonly repository: LocalAgentRepositoryPort,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<LocalDeviceAuthorizedRequest>();
    const rawToken = extractBearerToken(request.headers?.authorization);
    if (!rawToken) {
      throw new UnauthorizedException('Device bearer token is required');
    }

    const tokenHash = sha256Hex(rawToken);
    const authRecord = await this.repository.findDeviceByTokenHash(tokenHash);
    if (!authRecord) {
      throw new UnauthorizedException('Invalid or revoked device token');
    }

    const now = new Date();
    if (
      authRecord.status !== 'ACTIVE' ||
      authRecord.revokedAt !== null ||
      authRecord.tokenExpiresAt === null ||
      authRecord.tokenExpiresAt <= now
    ) {
      throw new UnauthorizedException('Device token is revoked or expired');
    }

    await this.repository.touchDeviceLastSeen(
      authRecord.device.workspaceId,
      authRecord.device.id,
      now,
    );

    request.localDevice = authRecord.device;
    return true;
  }
}
