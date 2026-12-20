import Link from 'next/link';
import type { ReactNode } from 'react';
import type { AuthSessionInfo, WorkspaceRole } from '@atlas/shared-types';
import { Badge } from './primitives';
import styles from './ui.module.css';

export type WorkspaceSection =
  | 'overview'
  | 'github'
  | 'jobs'
  | 'intelligence'
  | 'bugs'
  | 'drive'
  | 'handoff'
  | 'local-agent'
  | 'virtual-lab';

export interface WorkspaceSectionDefinition {
  key: Exclude<WorkspaceSection, 'overview'>;
  label: string;
  href: (workspaceId: string) => string;
}

export const WORKSPACE_SECTIONS: WorkspaceSectionDefinition[] = [
  {
    key: 'github',
    label: 'GitHub',
    href: (workspaceId) => `/workspaces/${encodeURIComponent(workspaceId)}/github`,
  },
  {
    key: 'jobs',
    label: 'Sync Jobs',
    href: (workspaceId) => `/workspaces/${encodeURIComponent(workspaceId)}/jobs`,
  },
  {
    key: 'intelligence',
    label: 'Code Intelligence',
    href: (workspaceId) => `/workspaces/${encodeURIComponent(workspaceId)}/intelligence`,
  },
  {
    key: 'bugs',
    label: 'Bug Intelligence',
    href: (workspaceId) => `/workspaces/${encodeURIComponent(workspaceId)}/bugs`,
  },
  {
    key: 'drive',
    label: 'Drive Docs',
    href: (workspaceId) => `/workspaces/${encodeURIComponent(workspaceId)}/drive`,
  },
  {
    key: 'handoff',
    label: 'Handoff',
    href: (workspaceId) => `/workspaces/${encodeURIComponent(workspaceId)}/handoff`,
  },
  {
    key: 'local-agent',
    label: 'Local Agent',
    href: (workspaceId) => `/workspaces/${encodeURIComponent(workspaceId)}/local-agent`,
  },
  {
    key: 'virtual-lab',
    label: 'Virtual Lab',
    href: (workspaceId) => `/workspaces/${encodeURIComponent(workspaceId)}/virtual-lab`,
  },
];

export interface WorkspaceNavProps {
  workspaceId: string;
  activeSection?: WorkspaceSection;
  className?: string;
}

export function WorkspaceNav({ workspaceId, activeSection, className }: WorkspaceNavProps) {
  return (
    <nav
      aria-label="Workspace sections"
      className={className ? `${styles.workspaceNav} ${className}` : styles.workspaceNav}
    >
      {WORKSPACE_SECTIONS.map((item) => (
        <Link
          key={item.key}
          href={item.href(workspaceId)}
          className={styles.workspaceNavLink}
          aria-current={activeSection === item.key ? 'page' : undefined}
        >
          {item.label}
        </Link>
      ))}
    </nav>
  );
}

export interface AppShellWorkspaceInfo {
  id: string;
  name: string;
  role?: WorkspaceRole;
}

export interface AppShellProps {
  activeTopNav?: 'home' | 'login' | 'workspaces';
  session?: AuthSessionInfo | null;
  workspace?: AppShellWorkspaceInfo | null;
  activeSection?: WorkspaceSection;
  headerActions?: ReactNode;
  children: ReactNode;
}

export function AppShell({
  activeTopNav,
  session,
  workspace,
  activeSection,
  headerActions,
  children,
}: AppShellProps) {
  return (
    <div className={styles.shell}>
      <a href="#main-content" className="skip-link">
        Skip to main content
      </a>

      <header className={styles.topBar}>
        <div className={styles.topBarInner}>
          <div className={styles.topBarLeft}>
            <Link href="/" className={styles.brandLink}>
              <span>ATLAS</span>
              <span className={styles.brandTag}>Workspace</span>
            </Link>

            <nav className={styles.topNav} aria-label="Primary navigation">
              <Link
                href="/"
                className={styles.topNavLink}
                aria-current={activeTopNav === 'home' ? 'page' : undefined}
              >
                Home
              </Link>
              <Link
                href="/workspaces"
                className={styles.topNavLink}
                aria-current={activeTopNav === 'workspaces' ? 'page' : undefined}
              >
                Workspaces
              </Link>
              {!session ? (
                <Link
                  href="/login"
                  className={styles.topNavLink}
                  aria-current={activeTopNav === 'login' ? 'page' : undefined}
                >
                  Sign In
                </Link>
              ) : null}
            </nav>
          </div>

          {session || headerActions ? (
            <div className={styles.topBarRight}>
              {session ? (
                <span className={styles.sessionIdentity}>
                  {session.user.displayName}{' '}
                  <span className={styles.metaText}>({session.user.email})</span>
                </span>
              ) : null}
              {headerActions}
            </div>
          ) : null}
        </div>
      </header>

      {workspace ? (
        <div className={styles.workspaceBar}>
          <div className={styles.workspaceBarInner}>
            <div className={styles.workspaceMeta}>
              <span className={styles.workspaceName}>{workspace.name}</span>
              {workspace.role ? <Badge variant="neutral">{workspace.role}</Badge> : null}
            </div>
            <WorkspaceNav workspaceId={workspace.id} activeSection={activeSection} />
          </div>
        </div>
      ) : null}

      <main id="main-content" tabIndex={-1} className={styles.main}>
        {children}
      </main>
    </div>
  );
}
