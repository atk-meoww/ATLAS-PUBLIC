import Link from 'next/link';
import {
  AppShell,
  Badge,
  type BadgeVariant,
  DataList,
  DataListItem,
  PageHeader,
  SectionCard,
  StateNotice,
  type StateNoticeVariant,
  buttonClassName,
  uiStyles,
} from '../components';
import { fetchApiStatus, type ApiConnectionState } from '../lib/api-health';

export const dynamic = 'force-dynamic';

const STATUS_BADGE_VARIANT: Record<ApiConnectionState, BadgeVariant> = {
  online: 'ok',
  degraded: 'warn',
  offline: 'error',
};

const STATUS_NOTICE_VARIANT: Record<ApiConnectionState, StateNoticeVariant> = {
  online: 'ok',
  degraded: 'warn',
  offline: 'error',
};

const STATUS_LABEL: Record<ApiConnectionState, string> = {
  online: 'All dependencies healthy',
  degraded: 'Degraded readiness',
  offline: 'API unreachable',
};

function getDependencyBadgeVariant(status: string | undefined): BadgeVariant {
  if (status === 'ok') return 'ok';
  if (status === 'down' || status === 'error') return 'error';
  if (status === 'degraded' || status === 'unconfigured') return 'warn';
  return 'neutral';
}

export default async function HomePage() {
  const apiBaseUrl =
    process.env.ATLAS_INTERNAL_API_URL ??
    process.env.NEXT_PUBLIC_API_URL ??
    'http://127.0.0.1:4000';
  const status = await fetchApiStatus(apiBaseUrl);
  const databaseStatus = status.readiness?.dependencies.database.status ?? 'unknown';
  const redisStatus = status.readiness?.dependencies.redis.status ?? 'unknown';

  return (
    <AppShell activeTopNav="home">
      <PageHeader
        title="ATLAS — AI Developer Workspace"
        description="AI developer workspace — GitHub code intelligence, bug analysis, and Antigravity handoff"
        actions={
          <Link className={buttonClassName({ variant: 'primary' })} href="/workspaces">
            Open Workspaces
          </Link>
        }
      />

      <SectionCard
        title="Backend API Status"
        actions={<Badge variant={STATUS_BADGE_VARIANT[status.state]}>{status.state}</Badge>}
      >
        <StateNotice
          variant={STATUS_NOTICE_VARIANT[status.state]}
          title={STATUS_LABEL[status.state]}
        >
          <p>{status.message}</p>
        </StateNotice>
        <p className={uiStyles.mutedText}>
          Target endpoint: <code>{apiBaseUrl}</code>
        </p>
      </SectionCard>

      <div className={uiStyles.gridTwo}>
        <SectionCard
          title="SQLite Database"
          actions={
            <Badge variant={getDependencyBadgeVariant(databaseStatus)}>{databaseStatus}</Badge>
          }
        >
          <p className={uiStyles.mutedText}>
            Status: <code>{databaseStatus}</code>
          </p>
          {status.readiness?.dependencies.database.message && (
            <p className={uiStyles.mutedText}>{status.readiness.dependencies.database.message}</p>
          )}
        </SectionCard>

        <SectionCard
          title="Redis (Queue & Cache)"
          actions={<Badge variant={getDependencyBadgeVariant(redisStatus)}>{redisStatus}</Badge>}
        >
          <p className={uiStyles.mutedText}>
            Status: <code>{redisStatus}</code>
          </p>
          {status.readiness?.dependencies.redis.message && (
            <p className={uiStyles.mutedText}>{status.readiness.dependencies.redis.message}</p>
          )}
        </SectionCard>
      </div>

      <SectionCard title="Security & Source Policies">
        <DataList ariaLabel="Security and source policy rules">
          <DataListItem>
            GitHub-only code source policy: explicit repository selection required.
          </DataListItem>
          <DataListItem>
            Google Drive is strictly scoped to documents, logs, and attachments.
          </DataListItem>
          <DataListItem>
            Structured logs automatically redact tokens, credentials, and source contents.
          </DataListItem>
        </DataList>
      </SectionCard>
    </AppShell>
  );
}
