import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import {
  askCodeQuestionSchema,
  codeSearchQuerySchema,
  type ConversationDetailResponse,
  type ListConversationsResponse,
} from '@atlas/contracts';
import type { CodeAskResponse, CodeSearchResponse } from '@atlas/shared-types';
import { SessionGuard } from '../auth/session.guard';
import { parseWithZod } from '../common/validation/zod-validation';
import { RbacGuard, type WorkspaceAuthorizedRequest } from '../workspaces/rbac.guard';
import { Roles } from '../workspaces/roles.decorator';
import { CodeIntelligenceService } from './code-intelligence.service';

function requireActorUserId(req: WorkspaceAuthorizedRequest): string {
  if (!req.auth?.userId) {
    throw new UnauthorizedException('Authentication required');
  }
  return req.auth.userId;
}

@Controller('workspaces/:workspaceId/code-intelligence')
@UseGuards(SessionGuard, RbacGuard)
export class CodeIntelligenceController {
  constructor(
    @Inject(CodeIntelligenceService)
    private readonly codeIntelligenceService: CodeIntelligenceService,
  ) {}

  @Post('ask')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  @HttpCode(HttpStatus.OK)
  askQuestion(
    @Param('workspaceId') workspaceId: string,
    @Req() req: WorkspaceAuthorizedRequest,
    @Body() body: unknown,
  ): Promise<CodeAskResponse> {
    const actorUserId = requireActorUserId(req);
    const input = parseWithZod(askCodeQuestionSchema, body ?? {});
    return this.codeIntelligenceService.askQuestion(workspaceId, actorUserId, input);
  }

  @Get('search')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  searchCode(
    @Param('workspaceId') workspaceId: string,
    @Query() rawQuery: Record<string, unknown>,
  ): Promise<CodeSearchResponse> {
    const query = parseWithZod(codeSearchQuerySchema, rawQuery);
    return this.codeIntelligenceService.searchCode(workspaceId, query);
  }

  @Get('conversations')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  listConversations(@Param('workspaceId') workspaceId: string): Promise<ListConversationsResponse> {
    return this.codeIntelligenceService.listConversations(workspaceId);
  }

  @Get('conversations/:conversationId')
  @Roles('OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER')
  getConversation(
    @Param('workspaceId') workspaceId: string,
    @Param('conversationId') conversationId: string,
  ): Promise<ConversationDetailResponse> {
    return this.codeIntelligenceService.getConversation(workspaceId, conversationId);
  }
}
