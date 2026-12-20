import { Controller, Get, HttpStatus, Inject, Res } from '@nestjs/common';
import type { HealthCheckResponse, ReadinessCheckResponse } from '@atlas/shared-types';
import { HealthService } from './health.service';

interface HttpResponseLike {
  status: (code: number) => unknown;
}

@Controller()
export class HealthController {
  constructor(@Inject(HealthService) private readonly healthService: HealthService) {}

  @Get('health')
  getHealth(): HealthCheckResponse {
    return this.healthService.getLiveness();
  }

  @Get('ready')
  async getReady(
    @Res({ passthrough: true }) res: HttpResponseLike,
  ): Promise<ReadinessCheckResponse> {
    const readiness = await this.healthService.getReadiness();
    res.status(readiness.status === 'ok' ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE);
    return readiness;
  }
}
