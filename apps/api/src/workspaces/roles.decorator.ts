import { SetMetadata } from '@nestjs/common';
import type { WorkspaceRole } from '@atlas/shared-types';

export const ROLES_METADATA_KEY = 'atlas:workspace_roles';

/**
 * Declares which workspace RBAC roles are authorized to invoke a controller handler.
 */
export const Roles = (...roles: WorkspaceRole[]) => SetMetadata(ROLES_METADATA_KEY, roles);
