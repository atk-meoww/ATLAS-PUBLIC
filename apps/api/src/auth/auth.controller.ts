import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { loginRequestSchema, registerRequestSchema } from '@atlas/contracts';
import type { AuthSessionInfo } from '@atlas/shared-types';
import { API_ENV_TOKEN } from '../common/tokens';
import { parseWithZod } from '../common/validation/zod-validation';
import type { ApiEnvConfig } from '../config/env.schema';
import { AuthRateLimitException } from './auth-rate-limiter';
import { AuthService, type RequestClientContext } from './auth.service';
import { buildClearSessionCookie, buildSessionCookie, parseCookieHeader } from './cookie.util';
import { SessionGuard, type AuthenticatedRequest } from './session.guard';

interface CookieResponseLike {
  setHeader: (name: string, value: string | string[]) => unknown;
}

type AuthHttpRequest = AuthenticatedRequest & {
  socket?: { remoteAddress?: string | undefined };
};

function extractClientContext(req: AuthHttpRequest): RequestClientContext {
  const userAgentHeader = req.headers?.['user-agent'];
  const userAgent = Array.isArray(userAgentHeader) ? userAgentHeader[0] : userAgentHeader;
  const ipAddress = req.ip || req.socket?.remoteAddress || 'unknown';
  return {
    userAgent: userAgent ?? null,
    ipAddress,
  };
}

function extractCookieHeader(req: AuthenticatedRequest): string | undefined {
  const raw = req.headers?.cookie;
  return Array.isArray(raw) ? raw.join('; ') : raw;
}

@Controller('auth')
export class AuthController {
  constructor(
    @Inject(AuthService) private readonly authService: AuthService,
    @Inject(API_ENV_TOKEN) private readonly env: ApiEnvConfig,
  ) {}

  @Post('register')
  async register(
    @Body() body: unknown,
    @Req() req: AuthHttpRequest,
    @Res({ passthrough: true }) res: CookieResponseLike,
  ): Promise<AuthSessionInfo> {
    const input = parseWithZod(registerRequestSchema, body);
    let result: Awaited<ReturnType<AuthService['register']>>;
    try {
      result = await this.authService.register(input, extractClientContext(req));
    } catch (error) {
      if (error instanceof AuthRateLimitException) {
        res.setHeader('Retry-After', String(error.retryAfterSeconds));
      }
      throw error;
    }

    const { authSession, rawToken } = result;
    res.setHeader(
      'Set-Cookie',
      buildSessionCookie({
        name: this.env.sessionCookieName,
        value: rawToken,
        maxAgeSeconds: this.env.sessionTtlHours * 60 * 60,
        secure: this.env.sessionCookieSecure,
      }),
    );

    return authSession;
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(
    @Body() body: unknown,
    @Req() req: AuthHttpRequest,
    @Res({ passthrough: true }) res: CookieResponseLike,
  ): Promise<AuthSessionInfo> {
    const input = parseWithZod(loginRequestSchema, body);
    let result: Awaited<ReturnType<AuthService['login']>>;
    try {
      result = await this.authService.login(input, extractClientContext(req));
    } catch (error) {
      if (error instanceof AuthRateLimitException) {
        res.setHeader('Retry-After', String(error.retryAfterSeconds));
      }
      throw error;
    }

    const { authSession, rawToken } = result;
    res.setHeader(
      'Set-Cookie',
      buildSessionCookie({
        name: this.env.sessionCookieName,
        value: rawToken,
        maxAgeSeconds: this.env.sessionTtlHours * 60 * 60,
        secure: this.env.sessionCookieSecure,
      }),
    );

    return authSession;
  }

  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: CookieResponseLike,
  ): Promise<void> {
    const cookies = parseCookieHeader(extractCookieHeader(req));
    const rawToken = cookies[this.env.sessionCookieName];
    await this.authService.logout(rawToken);

    res.setHeader(
      'Set-Cookie',
      buildClearSessionCookie({
        name: this.env.sessionCookieName,
        secure: this.env.sessionCookieSecure,
      }),
    );
  }

  @Get('me')
  @UseGuards(SessionGuard)
  async getMe(@Req() req: AuthenticatedRequest): Promise<AuthSessionInfo> {
    if (req.authSession) {
      return req.authSession;
    }

    if (!req.auth) {
      throw new UnauthorizedException('Authentication required');
    }

    const sessionInfo = await this.authService.getSessionInfo(req.auth.sessionId);
    if (!sessionInfo) {
      throw new UnauthorizedException('Authentication required');
    }

    return sessionInfo;
  }
}
