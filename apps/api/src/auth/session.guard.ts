import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { AuthSessionInfo } from '@atlas/shared-types';
import { API_ENV_TOKEN } from '../common/tokens';
import type { ApiEnvConfig } from '../config/env.schema';
import { AuthService, type AuthenticatedContext } from './auth.service';
import { parseCookieHeader } from './cookie.util';

export interface AuthenticatedRequest {
  headers?: Record<string, string | string[] | undefined>;
  params?: Record<string, string | undefined>;
  ip?: string;
  auth?: AuthenticatedContext;
  authSession?: AuthSessionInfo;
}

/**
 * Validates the server-side session cookie and populates `req.auth`.
 */
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(
    @Inject(AuthService) private readonly authService: AuthService,
    @Inject(API_ENV_TOKEN) private readonly env: ApiEnvConfig,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const rawCookieHeader = request.headers?.cookie;
    const cookieHeader = Array.isArray(rawCookieHeader)
      ? rawCookieHeader.join('; ')
      : rawCookieHeader;

    const cookies = parseCookieHeader(cookieHeader);
    const rawToken = cookies[this.env.sessionCookieName];
    const validated = await this.authService.validateSession(rawToken);

    if (!validated) {
      throw new UnauthorizedException('Authentication required');
    }

    request.auth = validated.auth;
    request.authSession = validated.sessionInfo;
    return true;
  }
}
