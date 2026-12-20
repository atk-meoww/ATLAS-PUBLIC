import { Body, Controller, HttpCode, HttpStatus, Inject, Post } from '@nestjs/common';
import { exchangePairingCodeSchema } from '@atlas/contracts';
import type { ExchangePairingCodeResponse } from '@atlas/shared-types';
import { parseWithZod } from '../common/validation/zod-validation';
import { LocalAgentService } from './local-agent.service';

/**
 * Public pairing exchange controller (explicitly has NO LocalDeviceGuard).
 * Authenticated solely by a single-use, short-lived, SHA-256-hashed pairing code.
 */
@Controller('local-agent/pairings')
export class LocalAgentPairingController {
  constructor(@Inject(LocalAgentService) private readonly localAgentService: LocalAgentService) {}

  @Post('exchange')
  @HttpCode(HttpStatus.OK)
  exchange(@Body() body: unknown): Promise<ExchangePairingCodeResponse> {
    const input = parseWithZod(exchangePairingCodeSchema, body ?? {});
    return this.localAgentService.exchangePairingCode(input);
  }
}
