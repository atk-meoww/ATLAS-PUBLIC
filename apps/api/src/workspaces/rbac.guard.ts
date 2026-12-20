import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { WorkspaceRole } from '@atlas/shared-types';
import type { AuthenticatedRequest } from '../auth/session.guard';
import { ROLES_METADATA_KEY } from './roles.decorator';
import {
  WORKSPACES_REPOSITORY,
  type WorkspaceMembershipRecord,
  type WorkspacesRepository,
} from './workspaces.repository';

export interface WorkspaceAuthorizedRequest extends AuthenticatedRequest {
  workspaceMembership?: WorkspaceMembershipRecord;
}

/**
 * Enforces server-side workspace membership and RBAC role checks for `:workspaceId` routes.
 * Never trusts client-supplied `userId` or `role`.
 */
@Injectable()
export class RbacGuard implements CanActivate {
  constructor(
    @Inject(WORKSPACES_REPOSITORY) private readonly repository: WorkspacesRepository,
    @Inject(Reflector) private readonly reflector?: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<WorkspaceAuthorizedRequest>();
    if (!request.auth) {
      throw new UnauthorizedException('Authentication required');
    }

    const workspaceId = request.params?.workspaceId;
    if (!workspaceId || workspaceId.trim().length === 0) {
      throw new ForbiddenException('Workspace context is required');
    }

    const membership = await this.repository.findMembership(workspaceId, request.auth.userId);
    if (!membership) {
      throw new ForbiddenException('You do not have access to this workspace');
    }

    const requiredRoles =
      this.reflector?.getAllAndOverride<WorkspaceRole[]>(ROLES_METADATA_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ??
      (Reflect.getMetadata(ROLES_METADATA_KEY, context.getHandler()) as
        WorkspaceRole[] | undefined);

    if (requiredRoles && requiredRoles.length > 0 && !requiredRoles.includes(membership.role)) {
      throw new ForbiddenException('Insufficient permissions for this workspace action');
    }

    request.workspaceMembership = membership;
    return true;
  }
}
