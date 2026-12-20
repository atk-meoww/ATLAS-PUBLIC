'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  addWorkspaceMemberSchema,
  createProjectSchema,
  createWorkspaceSchema,
  workspaceRoleSchema,
} from '@atlas/contracts';
import type {
  AuthSessionInfo,
  ProjectSummary,
  WorkspaceMemberSummary,
  WorkspaceRole,
  WorkspaceSummary,
} from '@atlas/shared-types';
import {
  AppShell,
  Badge,
  Button,
  DataList,
  DataListItem,
  FormField,
  PageHeader,
  SectionCard,
  StateNotice,
  buttonClassName,
  inputClassName,
  selectClassName,
  uiStyles,
} from '../../components';
import { createWorkspaceClient, getApiErrorInfo } from '../../lib/workspace-client';

const WORKSPACE_ROLES: WorkspaceRole[] = ['OWNER', 'ADMIN', 'DEVELOPER', 'VIEWER'];

function canManageWorkspace(role: WorkspaceRole): boolean {
  return role === 'OWNER' || role === 'ADMIN';
}

function canCreateProjects(role: WorkspaceRole): boolean {
  return role === 'OWNER' || role === 'ADMIN' || role === 'DEVELOPER';
}

export default function WorkspacesPage() {
  const router = useRouter();
  const client = useMemo(() => createWorkspaceClient(), []);

  const [session, setSession] = useState<AuthSessionInfo | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(null);

  const [isInitialLoading, setIsInitialLoading] = useState(true);
  const [isUnauthenticated, setIsUnauthenticated] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);
  const [isSigningOut, setIsSigningOut] = useState(false);

  const [workspaceName, setWorkspaceName] = useState('');
  const [workspaceSlug, setWorkspaceSlug] = useState('');
  const [isCreatingWorkspace, setIsCreatingWorkspace] = useState(false);
  const [workspaceFormError, setWorkspaceFormError] = useState<string | null>(null);

  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [members, setMembers] = useState<WorkspaceMemberSummary[]>([]);
  const [isDetailsLoading, setIsDetailsLoading] = useState(false);
  const [detailsError, setDetailsError] = useState<string | null>(null);
  const detailsRequestRef = useRef(0);

  const [projectName, setProjectName] = useState('');
  const [projectSlug, setProjectSlug] = useState('');
  const [projectDescription, setProjectDescription] = useState('');
  const [isCreatingProject, setIsCreatingProject] = useState(false);
  const [deletingProjectId, setDeletingProjectId] = useState<string | null>(null);
  const [projectError, setProjectError] = useState<string | null>(null);

  const [memberEmail, setMemberEmail] = useState('');
  const [memberRole, setMemberRole] = useState<WorkspaceRole>('DEVELOPER');
  const [isAddingMember, setIsAddingMember] = useState(false);
  const [updatingMemberId, setUpdatingMemberId] = useState<string | null>(null);
  const [removingMemberId, setRemovingMemberId] = useState<string | null>(null);
  const [memberError, setMemberError] = useState<string | null>(null);

  const selectedWorkspace = useMemo(
    () => workspaces.find((ws) => ws.id === selectedWorkspaceId) ?? null,
    [workspaces, selectedWorkspaceId],
  );

  const handleUnauthenticated = useCallback(() => {
    setSession(null);
    setWorkspaces([]);
    setSelectedWorkspaceId(null);
    setIsUnauthenticated(true);
    router.replace('/login');
  }, [router]);

  const loadWorkspaceDetails = useCallback(
    async (workspaceId: string) => {
      const requestId = ++detailsRequestRef.current;
      setIsDetailsLoading(true);
      setDetailsError(null);
      setProjectError(null);
      setMemberError(null);

      try {
        const [loadedProjects, loadedMembers] = await Promise.all([
          client.listProjects(workspaceId),
          client.listMembers(workspaceId),
        ]);

        if (detailsRequestRef.current !== requestId) return;
        setProjects(loadedProjects);
        setMembers(loadedMembers);
      } catch (error) {
        if (detailsRequestRef.current !== requestId) return;
        const info = getApiErrorInfo(error, 'Failed to load workspace projects and members.');
        if (info.isUnauthenticated) {
          handleUnauthenticated();
          return;
        }
        setDetailsError(info.message);
        setProjects([]);
        setMembers([]);
      } finally {
        if (detailsRequestRef.current === requestId) {
          setIsDetailsLoading(false);
        }
      }
    },
    [client, handleUnauthenticated],
  );

  const loadSessionAndWorkspaces = useCallback(async () => {
    setIsInitialLoading(true);
    setPageError(null);
    setIsUnauthenticated(false);

    try {
      const [me, list] = await Promise.all([client.me(), client.listWorkspaces()]);
      setSession(me);
      setWorkspaces(list);
      setSelectedWorkspaceId((current) => {
        if (current && list.some((ws) => ws.id === current)) {
          return current;
        }
        return list[0]?.id ?? null;
      });
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to load workspace session.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setPageError(info.message);
    } finally {
      setIsInitialLoading(false);
    }
  }, [client, handleUnauthenticated]);

  useEffect(() => {
    void loadSessionAndWorkspaces();
  }, [loadSessionAndWorkspaces]);

  useEffect(() => {
    if (!selectedWorkspaceId || !session) {
      setProjects([]);
      setMembers([]);
      return;
    }
    void loadWorkspaceDetails(selectedWorkspaceId);
  }, [selectedWorkspaceId, session, loadWorkspaceDetails]);

  async function handleSignOut() {
    setIsSigningOut(true);
    setPageError(null);
    try {
      await client.logout();
      router.push('/login');
    } catch (error) {
      setPageError(getApiErrorInfo(error, 'Failed to sign out.').message);
    } finally {
      setIsSigningOut(false);
    }
  }

  async function handleCreateWorkspace(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setWorkspaceFormError(null);

    const payload = {
      name: workspaceName,
      slug: workspaceSlug.trim() ? workspaceSlug.trim() : undefined,
    };

    const validation = createWorkspaceSchema.safeParse(payload);
    if (!validation.success) {
      setWorkspaceFormError(validation.error.issues[0]?.message ?? 'Invalid workspace input.');
      return;
    }

    setIsCreatingWorkspace(true);
    try {
      const created = await client.createWorkspace(validation.data);
      setWorkspaceName('');
      setWorkspaceSlug('');
      setWorkspaces((prev) => [...prev, created]);
      setSelectedWorkspaceId(created.id);
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to create workspace.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setWorkspaceFormError(info.message);
    } finally {
      setIsCreatingWorkspace(false);
    }
  }

  async function handleCreateProject(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedWorkspaceId) return;
    setProjectError(null);

    const payload = {
      name: projectName,
      slug: projectSlug.trim() ? projectSlug.trim() : undefined,
      description: projectDescription.trim() ? projectDescription.trim() : undefined,
    };

    const validation = createProjectSchema.safeParse(payload);
    if (!validation.success) {
      setProjectError(validation.error.issues[0]?.message ?? 'Invalid project input.');
      return;
    }

    setIsCreatingProject(true);
    try {
      const created = await client.createProject(selectedWorkspaceId, validation.data);
      setProjectName('');
      setProjectSlug('');
      setProjectDescription('');
      setProjects((prev) => [...prev, created]);
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to create project.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setProjectError(info.message);
    } finally {
      setIsCreatingProject(false);
    }
  }

  async function handleDeleteProject(projectId: string) {
    if (!selectedWorkspaceId) return;
    setProjectError(null);
    setDeletingProjectId(projectId);

    try {
      await client.deleteProject(selectedWorkspaceId, projectId);
      setProjects((prev) => prev.filter((item) => item.id !== projectId));
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to delete project.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setProjectError(info.message);
    } finally {
      setDeletingProjectId(null);
    }
  }

  async function handleAddMember(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedWorkspaceId) return;
    setMemberError(null);

    const validation = addWorkspaceMemberSchema.safeParse({
      email: memberEmail,
      role: memberRole,
    });
    if (!validation.success) {
      setMemberError(validation.error.issues[0]?.message ?? 'Invalid member invitation input.');
      return;
    }

    setIsAddingMember(true);
    try {
      const added = await client.addMember(selectedWorkspaceId, validation.data);
      setMemberEmail('');
      setMemberRole('DEVELOPER');
      setMembers((prev) => [...prev, added]);
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to add workspace member.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setMemberError(info.message);
    } finally {
      setIsAddingMember(false);
    }
  }

  async function handleRoleChange(memberId: string, nextRoleRaw: string) {
    if (!selectedWorkspaceId) return;
    setMemberError(null);

    const parsedRole = workspaceRoleSchema.safeParse(nextRoleRaw);
    if (!parsedRole.success) {
      setMemberError('Invalid role selected.');
      return;
    }

    setUpdatingMemberId(memberId);
    try {
      const updated = await client.updateMemberRole(selectedWorkspaceId, memberId, {
        role: parsedRole.data,
      });
      setMembers((prev) => prev.map((member) => (member.id === memberId ? updated : member)));
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to update member role.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setMemberError(info.message);
    } finally {
      setUpdatingMemberId(null);
    }
  }

  async function handleRemoveMember(memberId: string) {
    if (!selectedWorkspaceId) return;
    setMemberError(null);
    setRemovingMemberId(memberId);

    try {
      await client.removeMember(selectedWorkspaceId, memberId);
      setMembers((prev) => prev.filter((member) => member.id !== memberId));
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to remove workspace member.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setMemberError(info.message);
    } finally {
      setRemovingMemberId(null);
    }
  }

  if (isInitialLoading) {
    return (
      <AppShell activeTopNav="workspaces">
        <PageHeader title="ATLAS Workspaces" />
        <StateNotice variant="loading" title="Loading session">
          Loading your session and workspaces...
        </StateNotice>
      </AppShell>
    );
  }

  if (isUnauthenticated) {
    return (
      <AppShell activeTopNav="workspaces">
        <PageHeader title="Authentication Required" />
        <StateNotice
          variant="warn"
          title="Session missing or expired"
          actions={
            <Link className={buttonClassName({ variant: 'primary' })} href="/login">
              Go to Sign In
            </Link>
          }
        >
          Your session is missing or expired. Redirecting to the sign-in page...
        </StateNotice>
      </AppShell>
    );
  }

  const encodedWorkspaceId = selectedWorkspace ? encodeURIComponent(selectedWorkspace.id) : '';

  return (
    <AppShell
      activeTopNav="workspaces"
      session={session}
      workspace={
        selectedWorkspace
          ? { id: selectedWorkspace.id, name: selectedWorkspace.name, role: selectedWorkspace.role }
          : null
      }
      activeSection="overview"
      headerActions={
        <Button
          variant="danger"
          size="sm"
          onClick={() => void handleSignOut()}
          disabled={isSigningOut}
        >
          {isSigningOut ? 'Signing out...' : 'Sign Out'}
        </Button>
      }
    >
      <PageHeader
        title="ATLAS Workspaces"
        description={
          session ? (
            <>
              Signed in as <strong>{session.user.displayName}</strong> ({session.user.email})
            </>
          ) : undefined
        }
        actions={
          <Button
            variant="secondary"
            onClick={() => void loadSessionAndWorkspaces()}
            disabled={isInitialLoading}
          >
            Refresh
          </Button>
        }
      />

      {pageError && (
        <StateNotice
          variant="error"
          actions={
            <Button variant="secondary" size="sm" onClick={() => void loadSessionAndWorkspaces()}>
              Retry
            </Button>
          }
        >
          {pageError}
        </StateNotice>
      )}

      <div className={uiStyles.gridTwo}>
        <SectionCard
          title="Workspace Switcher"
          actions={<span className={uiStyles.metaText}>{workspaces.length} total</span>}
        >
          {workspaces.length === 0 ? (
            <StateNotice variant="empty">
              No workspaces yet. Create your first workspace to manage projects and members.
            </StateNotice>
          ) : (
            <div className={uiStyles.stack}>
              <FormField id="workspace-switcher" label="Active Workspace">
                <select
                  id="workspace-switcher"
                  className={selectClassName()}
                  value={selectedWorkspaceId ?? ''}
                  onChange={(event) => setSelectedWorkspaceId(event.target.value)}
                >
                  {workspaces.map((ws) => (
                    <option key={ws.id} value={ws.id}>
                      {ws.name} ({ws.role})
                    </option>
                  ))}
                </select>
              </FormField>

              <DataList ariaLabel="Workspace list">
                {workspaces.map((ws) => {
                  const isActive = ws.id === selectedWorkspaceId;
                  return (
                    <DataListItem key={ws.id} active={isActive}>
                      <div className={uiStyles.rowBetween}>
                        <span>
                          <strong>{ws.name}</strong>{' '}
                          <span className={uiStyles.mutedText}>
                            <code>{ws.slug}</code>
                          </span>
                        </span>
                        <div className={uiStyles.row}>
                          <Badge variant={isActive ? 'accent' : 'neutral'}>{ws.role}</Badge>
                          <Button
                            size="sm"
                            variant={isActive ? 'primary' : 'secondary'}
                            onClick={() => setSelectedWorkspaceId(ws.id)}
                            aria-pressed={isActive}
                          >
                            {isActive ? 'Selected' : 'Select'}
                          </Button>
                        </div>
                      </div>
                    </DataListItem>
                  );
                })}
              </DataList>
            </div>
          )}
        </SectionCard>

        <SectionCard title="Create Workspace">
          {workspaceFormError && <StateNotice variant="error">{workspaceFormError}</StateNotice>}

          <form className={uiStyles.stack} onSubmit={handleCreateWorkspace}>
            <FormField id="create-workspace-name" label="Workspace Name" required>
              <input
                id="create-workspace-name"
                type="text"
                className={inputClassName()}
                value={workspaceName}
                onChange={(event) => setWorkspaceName(event.target.value)}
                placeholder="Core Engineering"
                maxLength={80}
                disabled={isCreatingWorkspace}
                required
              />
            </FormField>

            <FormField id="create-workspace-slug" label="Slug (optional)">
              <input
                id="create-workspace-slug"
                type="text"
                className={inputClassName()}
                value={workspaceSlug}
                onChange={(event) => setWorkspaceSlug(event.target.value)}
                placeholder="core-engineering"
                maxLength={64}
                disabled={isCreatingWorkspace}
              />
            </FormField>

            <Button type="submit" variant="primary" disabled={isCreatingWorkspace}>
              {isCreatingWorkspace ? 'Creating...' : 'Create Workspace'}
            </Button>
          </form>
        </SectionCard>
      </div>

      {selectedWorkspace && (
        <>
          <SectionCard
            title={selectedWorkspace.name}
            description={
              <>
                Slug: <code>{selectedWorkspace.slug}</code>
              </>
            }
            actions={<Badge variant="accent">Your Role: {selectedWorkspace.role}</Badge>}
          >
            <nav className={uiStyles.row} aria-label="Selected workspace quick links">
              <Link
                className={buttonClassName({ variant: 'primary', size: 'sm' })}
                href={`/workspaces/${encodedWorkspaceId}/github`}
              >
                GitHub Integration
              </Link>
              <Link
                className={buttonClassName({ variant: 'secondary', size: 'sm' })}
                href={`/workspaces/${encodedWorkspaceId}/jobs`}
              >
                Sync Jobs &amp; Queue
              </Link>
              <Link
                className={buttonClassName({ variant: 'secondary', size: 'sm' })}
                href={`/workspaces/${encodedWorkspaceId}/intelligence`}
              >
                Code Intelligence
              </Link>
              <Link
                className={buttonClassName({ variant: 'secondary', size: 'sm' })}
                href={`/workspaces/${encodedWorkspaceId}/bugs`}
              >
                Bug Intelligence
              </Link>
              <Link
                className={buttonClassName({ variant: 'secondary', size: 'sm' })}
                href={`/workspaces/${encodedWorkspaceId}/drive`}
              >
                Google Drive Docs
              </Link>
              <Link
                className={buttonClassName({ variant: 'secondary', size: 'sm' })}
                href={`/workspaces/${encodedWorkspaceId}/handoff`}
              >
                Antigravity Handoff
              </Link>
              <Link
                className={buttonClassName({ variant: 'secondary', size: 'sm' })}
                href={`/workspaces/${encodedWorkspaceId}/local-agent`}
              >
                Local Agent
              </Link>
              <Link
                className={buttonClassName({ variant: 'secondary', size: 'sm' })}
                href={`/workspaces/${encodedWorkspaceId}/virtual-lab`}
              >
                Virtual Lab
              </Link>
            </nav>

            {detailsError && (
              <StateNotice
                variant="error"
                actions={
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void loadWorkspaceDetails(selectedWorkspace.id)}
                  >
                    Retry
                  </Button>
                }
              >
                {detailsError}
              </StateNotice>
            )}
          </SectionCard>

          <div className={uiStyles.gridTwo}>
            <SectionCard
              title="Projects"
              headingLevel="h3"
              busy={isDetailsLoading}
              actions={<Badge variant="neutral">{projects.length}</Badge>}
            >
              {projectError && <StateNotice variant="error">{projectError}</StateNotice>}

              {isDetailsLoading ? (
                <StateNotice variant="loading">Loading projects...</StateNotice>
              ) : projects.length === 0 ? (
                <StateNotice variant="empty">No projects in this workspace yet.</StateNotice>
              ) : (
                <DataList ariaLabel="Projects">
                  {projects.map((project) => (
                    <DataListItem key={project.id}>
                      <div className={uiStyles.rowBetween}>
                        <div>
                          <strong>{project.name}</strong>{' '}
                          <span className={uiStyles.mutedText}>
                            <code>{project.slug}</code>
                          </span>
                        </div>
                        {canManageWorkspace(selectedWorkspace.role) && (
                          <Button
                            variant="danger"
                            size="sm"
                            onClick={() => void handleDeleteProject(project.id)}
                            disabled={deletingProjectId === project.id}
                          >
                            {deletingProjectId === project.id ? 'Deleting...' : 'Delete'}
                          </Button>
                        )}
                      </div>
                      {project.description && (
                        <p className={uiStyles.mutedText}>{project.description}</p>
                      )}
                    </DataListItem>
                  ))}
                </DataList>
              )}

              {canCreateProjects(selectedWorkspace.role) ? (
                <form
                  className={`${uiStyles.stack} ${uiStyles.dividerTop}`}
                  onSubmit={handleCreateProject}
                >
                  <h4>Create Project</h4>
                  <FormField id="create-project-name" label="Project Name" required>
                    <input
                      id="create-project-name"
                      type="text"
                      className={inputClassName()}
                      value={projectName}
                      onChange={(event) => setProjectName(event.target.value)}
                      placeholder="Atlas API"
                      maxLength={80}
                      disabled={isCreatingProject}
                      required
                    />
                  </FormField>
                  <FormField id="create-project-slug" label="Slug (optional)">
                    <input
                      id="create-project-slug"
                      type="text"
                      className={inputClassName()}
                      value={projectSlug}
                      onChange={(event) => setProjectSlug(event.target.value)}
                      placeholder="atlas-api"
                      maxLength={64}
                      disabled={isCreatingProject}
                    />
                  </FormField>
                  <FormField id="create-project-description" label="Description (optional)">
                    <input
                      id="create-project-description"
                      type="text"
                      className={inputClassName()}
                      value={projectDescription}
                      onChange={(event) => setProjectDescription(event.target.value)}
                      placeholder="Core NestJS backend service"
                      maxLength={500}
                      disabled={isCreatingProject}
                    />
                  </FormField>
                  <Button type="submit" variant="primary" disabled={isCreatingProject}>
                    {isCreatingProject ? 'Creating project...' : 'Create Project'}
                  </Button>
                </form>
              ) : (
                <p className={`${uiStyles.mutedText} ${uiStyles.dividerTop}`}>
                  Viewers have read-only access and cannot create or delete projects.
                </p>
              )}
            </SectionCard>

            <SectionCard
              title="Members"
              headingLevel="h3"
              busy={isDetailsLoading}
              actions={<Badge variant="neutral">{members.length}</Badge>}
            >
              {memberError && <StateNotice variant="error">{memberError}</StateNotice>}

              {isDetailsLoading ? (
                <StateNotice variant="loading">Loading members...</StateNotice>
              ) : members.length === 0 ? (
                <StateNotice variant="empty">No members found in this workspace.</StateNotice>
              ) : (
                <DataList ariaLabel="Workspace members">
                  {members.map((member) => {
                    const isSelf = session?.user.id === member.userId;
                    const isUpdating = updatingMemberId === member.id;
                    const isRemoving = removingMemberId === member.id;
                    const canAdminister = canManageWorkspace(selectedWorkspace.role);

                    return (
                      <DataListItem key={member.id}>
                        <div className={uiStyles.rowBetween}>
                          <div>
                            <strong>{member.displayName}</strong>{' '}
                            {isSelf && <span className={uiStyles.mutedText}>(you)</span>}
                            <div className={uiStyles.metaText}>{member.email}</div>
                          </div>
                          <Badge variant="neutral">{member.role}</Badge>
                        </div>

                        {canAdminister && (
                          <div className={uiStyles.rowBetween}>
                            <FormField id={`member-role-${member.id}`} label="Role">
                              <select
                                id={`member-role-${member.id}`}
                                className={selectClassName()}
                                value={member.role}
                                onChange={(event) =>
                                  void handleRoleChange(member.id, event.target.value)
                                }
                                disabled={isUpdating || isRemoving}
                              >
                                {WORKSPACE_ROLES.map((roleOption) => (
                                  <option key={roleOption} value={roleOption}>
                                    {roleOption}
                                  </option>
                                ))}
                              </select>
                            </FormField>

                            <Button
                              variant="danger"
                              size="sm"
                              onClick={() => void handleRemoveMember(member.id)}
                              disabled={isUpdating || isRemoving}
                            >
                              {isRemoving ? 'Removing...' : 'Remove'}
                            </Button>
                          </div>
                        )}
                      </DataListItem>
                    );
                  })}
                </DataList>
              )}

              {canManageWorkspace(selectedWorkspace.role) ? (
                <form
                  className={`${uiStyles.stack} ${uiStyles.dividerTop}`}
                  onSubmit={handleAddMember}
                >
                  <h4>Add Member</h4>
                  <FormField id="add-member-email" label="User Email" required>
                    <input
                      id="add-member-email"
                      type="email"
                      className={inputClassName()}
                      value={memberEmail}
                      onChange={(event) => setMemberEmail(event.target.value)}
                      placeholder="teammate@example.com"
                      maxLength={254}
                      disabled={isAddingMember}
                      required
                    />
                  </FormField>
                  <FormField id="add-member-role" label="Role">
                    <select
                      id="add-member-role"
                      className={selectClassName()}
                      value={memberRole}
                      onChange={(event) => {
                        const parsed = workspaceRoleSchema.safeParse(event.target.value);
                        if (parsed.success) {
                          setMemberRole(parsed.data);
                        }
                      }}
                      disabled={isAddingMember}
                    >
                      {WORKSPACE_ROLES.map((roleOption) => (
                        <option key={roleOption} value={roleOption}>
                          {roleOption}
                        </option>
                      ))}
                    </select>
                  </FormField>
                  <Button type="submit" variant="primary" disabled={isAddingMember}>
                    {isAddingMember ? 'Adding member...' : 'Add Member'}
                  </Button>
                </form>
              ) : (
                <p className={`${uiStyles.mutedText} ${uiStyles.dividerTop}`}>
                  Only workspace Owners and Admins can add, update, or remove members.
                </p>
              )}
            </SectionCard>
          </div>
        </>
      )}
    </AppShell>
  );
}
