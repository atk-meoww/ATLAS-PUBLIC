import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import {
  reportLocalActionExecutionSchema,
  syncLocalAuditSchema,
  verifyDeviceAccessSchema,
  verifyLocalConsentSchema,
} from '@atlas/contracts';
import type {
  LocalAgentActionRequestSummary,
  LocalCapability,
  LocalDeviceSessionResponse,
  LocalDeviceSummary,
  LocalDirectoryAllowlistSummary,
  VerifyLocalConsentResponse,
} from '@atlas/shared-types';
import { parseWithZod } from '../common/validation/zod-validation';
import { LocalAgentService } from './local-agent.service';
import { LocalDeviceGuard, type LocalDeviceAuthorizedRequest } from './local-device.guard';

function requireAuthenticatedDevice(req: LocalDeviceAuthorizedRequest): LocalDeviceSummary {
  if (!req.localDevice) {
    throw new UnauthorizedException('Device authentication required');
  }
  return req.localDevice;
}

/**
 * Device-authenticated Local Agent controller guarded by `LocalDeviceGuard`.
 * Every workspace boundary is derived strictly from the authenticated `LocalDevice`.
 */
@Controller('local-agent/device')
@UseGuards(LocalDeviceGuard)
export class LocalAgentDeviceController {
  constructor(@Inject(LocalAgentService) private readonly localAgentService: LocalAgentService) {}

  @Get('session')
  getSession(@Req() req: LocalDeviceAuthorizedRequest): Promise<LocalDeviceSessionResponse> {
    const device = requireAuthenticatedDevice(req);
    return this.localAgentService.getDeviceSession(device);
  }

  @Post('verify-access')
  @HttpCode(HttpStatus.OK)
  verifyAccess(
    @Req() req: LocalDeviceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<{
    allowed: true;
    allowlists: LocalDirectoryAllowlistSummary[];
    capabilities: LocalCapability[];
  }> {
    const device = requireAuthenticatedDevice(req);
    const input = parseWithZod(verifyDeviceAccessSchema, body ?? {});
    return this.localAgentService.verifyDeviceAccess(device, input);
  }

  @Post('actions/:actionId/verify-consent')
  @HttpCode(HttpStatus.OK)
  verifyConsent(
    @Param('actionId') actionId: string,
    @Req() req: LocalDeviceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<VerifyLocalConsentResponse> {
    const device = requireAuthenticatedDevice(req);
    const input = parseWithZod(verifyLocalConsentSchema, body ?? {});
    return this.localAgentService.verifyConsent(device, actionId, input);
  }

  @Post('actions/:actionId/complete')
  @HttpCode(HttpStatus.OK)
  completeAction(
    @Param('actionId') actionId: string,
    @Req() req: LocalDeviceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<LocalAgentActionRequestSummary> {
    const device = requireAuthenticatedDevice(req);
    const input = parseWithZod(reportLocalActionExecutionSchema, body ?? {});
    return this.localAgentService.completeAction(device, actionId, input);
  }

  @Post('audit')
  @HttpCode(HttpStatus.OK)
  syncAudit(
    @Req() req: LocalDeviceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<{ accepted: number }> {
    const device = requireAuthenticatedDevice(req);
    const input = parseWithZod(syncLocalAuditSchema, body ?? {});
    return this.localAgentService.syncAuditEvents(device, input);
  }
}
