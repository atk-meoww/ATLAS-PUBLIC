import { Controller, HttpStatus, Inject, Post, Req, Res } from '@nestjs/common';
import type { WebhookProcessResult } from '@atlas/shared-types';
import { GithubService } from './github.service';

interface RawBodyWebhookRequest {
  rawBody?: Buffer;
  headers?: Record<string, string | string[] | undefined>;
}

interface WebhookResponseLike {
  status: (code: number) => unknown;
}

function readHeader(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string,
): string | undefined {
  if (!headers) {
    return undefined;
  }
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

@Controller('webhooks/github')
export class GithubWebhookController {
  constructor(@Inject(GithubService) private readonly githubService: GithubService) {}

  @Post()
  async handleGithubWebhook(
    @Req() req: RawBodyWebhookRequest,
    @Res({ passthrough: true }) res: WebhookResponseLike,
  ): Promise<WebhookProcessResult> {
    const result = await this.githubService.handleWebhook({
      rawBody: req.rawBody,
      signature256: readHeader(req.headers, 'x-hub-signature-256'),
      deliveryId: readHeader(req.headers, 'x-github-delivery'),
      eventType: readHeader(req.headers, 'x-github-event'),
    });

    res.status(result.status === 'ignored' ? HttpStatus.ACCEPTED : HttpStatus.OK);
    return result;
  }
}
