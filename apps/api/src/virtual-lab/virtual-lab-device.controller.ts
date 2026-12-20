import {
  Body,
  Controller,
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
  virtualLabDeviceCompleteActionSchema,
  virtualLabDeviceVerifyConsentSchema,
} from '@atlas/contracts';
import type {
  LocalDeviceSummary,
  VerifyVirtualLabConsentResponse,
  VirtualLabActionRequestSummary,
} from '@atlas/shared-types';
import { parseWithZod } from '../common/validation/zod-validation';
import {
  LocalDeviceGuard,
  type LocalDeviceAuthorizedRequest,
} from '../local-agent/local-device.guard';
import { VirtualLabService } from './virtual-lab.service';

function requireAuthenticatedDevice(req: LocalDeviceAuthorizedRequest): LocalDeviceSummary {
  if (!req.localDevice) {
    throw new UnauthorizedException('Device authentication required');
  }
  return req.localDevice;
}

/**
 * Device-authenticated Virtual Lab controller guarded by `LocalDeviceGuard`.
 * Every workspace boundary is derived strictly from the authenticated `LocalDevice`.
 */
@Controller('local-agent/device/virtual-lab')
@UseGuards(LocalDeviceGuard)
export class VirtualLabDeviceController {
  constructor(@Inject(VirtualLabService) private readonly virtualLabService: VirtualLabService) {}

  @Post('actions/:actionId/verify-consent')
  @HttpCode(HttpStatus.OK)
  verifyConsent(
    @Param('actionId') actionId: string,
    @Req() req: LocalDeviceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<VerifyVirtualLabConsentResponse> {
    const device = requireAuthenticatedDevice(req);
    const input = parseWithZod(virtualLabDeviceVerifyConsentSchema, body ?? {});
    return this.virtualLabService.verifyConsent(device, actionId, input);
  }

  @Post('actions/:actionId/complete')
  @HttpCode(HttpStatus.OK)
  completeAction(
    @Param('actionId') actionId: string,
    @Req() req: LocalDeviceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<VirtualLabActionRequestSummary> {
    const device = requireAuthenticatedDevice(req);
    const input = parseWithZod(virtualLabDeviceCompleteActionSchema, body ?? {});
    return this.virtualLabService.completeAction(device, actionId, input);
  }
}
