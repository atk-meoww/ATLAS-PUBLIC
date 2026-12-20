'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { askCodeQuestionSchema, codeSearchQuerySchema } from '@atlas/contracts';
import type {
  AuthSessionInfo,
  CodeAskResponse,
  CodeCitation,
  CodeSearchHit,
  CodeSearchResponse,
  ConversationSummary,
  GithubRepositorySummary,
  MessageSummary,
  WorkspaceSummary,
} from '@atlas/shared-types';
import {
  AppShell,
  Badge,
  Button,
  CodeBlock,
  DataList,
  DataListItem,
  FormField,
  PageHeader,
  SectionCard,
  StateNotice,
  TabBar,
  buttonClassName,
  inputClassName,
  selectClassName,
  textareaClassName,
  uiStyles,
  type BadgeVariant,
} from '../../../../components';
import { createWorkspaceClient, getApiErrorInfo } from '../../../../lib/workspace-client';

type ActiveTab = 'qa' | 'search';

const ASK_LIMIT_OPTIONS = [5, 10, 15, 20] as const;
const SEARCH_LIMIT_OPTIONS = [10, 20, 30, 50] as const;

const INTELLIGENCE_TABS = [
  { id: 'qa', label: 'Grounded Q&A', controlsId: 'panel-qa' },
  { id: 'search', label: 'Code Search', controlsId: 'panel-search' },
];

function shortSha(sha: string | null | undefined): string {
  if (!sha) return '—';
  return sha.slice(0, 7);
}

function formatDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString();
}

function formatCitationLabel(citation: CodeCitation): string {
  return `${citation.repository}@${citation.branch} (${shortSha(citation.commitSha)}) ${citation.filePath}:${citation.startLine}-${citation.endLine}`;
}

function getMatchSourceBadgeVariant(source: 'lexical' | 'semantic' | 'structural'): BadgeVariant {
  if (source === 'semantic') return 'ok';
  if (source === 'structural') return 'warn';
  return 'neutral';
}

function StaleIndexBanner({ warning, workspaceId }: { warning: string; workspaceId: string }) {
  return (
    <StateNotice
      variant="warn"
      title="Stale Index Warning"
      ariaLabel="Stale repository index warning"
      actions={
        <Link
          className={buttonClassName({ size: 'sm' })}
          href={`/workspaces/${encodeURIComponent(workspaceId)}/jobs`}
        >
          Sync &amp; Re-index
        </Link>
      }
    >
      {warning}
    </StateNotice>
  );
}

function InsufficientContextBanner({
  workspaceId,
  hasSelectedRepos,
}: {
  workspaceId: string;
  hasSelectedRepos: boolean;
}) {
  return (
    <StateNotice
      variant="info"
      title="Not Enough Indexed Context"
      ariaLabel="Insufficient code context"
      actions={
        <Link
          className={buttonClassName({ size: 'sm' })}
          href={`/workspaces/${encodeURIComponent(workspaceId)}/${hasSelectedRepos ? 'jobs' : 'github'}`}
        >
          {hasSelectedRepos ? 'Check Sync Jobs' : 'Select Repositories'}
        </Link>
      }
    >
      ATLAS did not find enough grounded code context to verify a complete answer without guessing.{' '}
      {hasSelectedRepos
        ? 'Try scoping to a specific repository, running a sync job, or refining your question.'
        : 'Select and index at least one GitHub repository first.'}
    </StateNotice>
  );
}

function MessageCitations({
  messageId,
  citations,
}: {
  messageId: string;
  citations: CodeCitation[];
}) {
  const firstExcerptIndex = citations.findIndex(
    (citation) => typeof citation.excerpt === 'string' && citation.excerpt.trim().length > 0,
  );
  const [selectedIndex, setSelectedIndex] = useState<number | null>(
    firstExcerptIndex >= 0 ? firstExcerptIndex : null,
  );

  if (citations.length === 0) {
    return null;
  }

  const activeCitation =
    selectedIndex !== null && selectedIndex >= 0 && selectedIndex < citations.length
      ? citations[selectedIndex]
      : undefined;

  return (
    <div className={`${uiStyles.stack} ${uiStyles.dividerTop}`}>
      <div className={uiStyles.metaText}>
        Citations ({citations.length}) — click a citation chip to preview its retrieved excerpt
      </div>
      <div className={uiStyles.row}>
        {citations.map((citation, idx) => {
          const isSelected = selectedIndex === idx;
          const label = formatCitationLabel(citation);
          return (
            <Button
              key={`${messageId}-cit-${idx}`}
              variant={isSelected ? 'primary' : 'secondary'}
              size="sm"
              aria-pressed={isSelected}
              title={`Commit ${citation.commitSha}`}
              onClick={() => setSelectedIndex((current) => (current === idx ? null : idx))}
              style={{
                whiteSpace: 'normal',
                textAlign: 'left',
                fontFamily: 'var(--font-mono)',
              }}
            >
              {label}
            </Button>
          );
        })}
      </div>

      {activeCitation ? (
        <div role="region" aria-label="Citation excerpt preview">
          <DataListItem>
            <div className={uiStyles.rowBetween}>
              <code className={uiStyles.metaText}>{formatCitationLabel(activeCitation)}</code>
              <span className={uiStyles.metaText}>
                Commit <code>{activeCitation.commitSha}</code>
              </span>
            </div>
            {activeCitation.excerpt ? (
              <CodeBlock ariaLabel="Cited code excerpt">{activeCitation.excerpt}</CodeBlock>
            ) : (
              <p className={uiStyles.metaText}>
                No inline excerpt text was included for this citation.
              </p>
            )}
          </DataListItem>
        </div>
      ) : null}
    </div>
  );
}

function WorkspaceIntelligenceContent({ workspaceId }: { workspaceId: string }) {
  const router = useRouter();
  const client = useMemo(() => createWorkspaceClient(), []);

  const [session, setSession] = useState<AuthSessionInfo | null>(null);
  const [workspace, setWorkspace] = useState<WorkspaceSummary | null>(null);

  const [isInitialLoading, setIsInitialLoading] = useState(true);
  const [isUnauthenticated, setIsUnauthenticated] = useState(false);
  const [isSigningOut, setIsSigningOut] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);

  const [selectedRepos, setSelectedRepos] = useState<GithubRepositorySummary[]>([]);
  const [isReposLoading, setIsReposLoading] = useState(false);
  const [reposError, setReposError] = useState<string | null>(null);
  const [selectedRepositoryId, setSelectedRepositoryId] = useState('');

  const [activeTab, setActiveTab] = useState<ActiveTab>('qa');

  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [isConversationsLoading, setIsConversationsLoading] = useState(false);
  const [conversationsError, setConversationsError] = useState<string | null>(null);
  const [activeConversation, setActiveConversation] = useState<ConversationSummary | null>(null);
  const [activeMessages, setActiveMessages] = useState<MessageSummary[]>([]);
  const [isConversationLoading, setIsConversationLoading] = useState(false);
  const [conversationDetailError, setConversationDetailError] = useState<string | null>(null);
  const conversationRequestRef = useRef(0);

  const [questionInput, setQuestionInput] = useState('');
  const [askLimit, setAskLimit] = useState<number>(10);
  const [isAsking, setIsAsking] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);
  const [lastAskResponse, setLastAskResponse] = useState<CodeAskResponse | null>(null);

  const [searchQueryInput, setSearchQueryInput] = useState('');
  const [searchLimit, setSearchLimit] = useState<number>(10);
  const [isSearching, setIsSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchResult, setSearchResult] = useState<CodeSearchResponse | null>(null);

  const repoById = useMemo(
    () => new Map(selectedRepos.map((repo) => [repo.id, repo])),
    [selectedRepos],
  );

  const activeScopeRepo = useMemo(
    () => (selectedRepositoryId ? (repoById.get(selectedRepositoryId) ?? null) : null),
    [repoById, selectedRepositoryId],
  );

  const latestAssistantMessage = useMemo(() => {
    for (let idx = activeMessages.length - 1; idx >= 0; idx -= 1) {
      const msg = activeMessages[idx];
      if (msg && msg.role === 'assistant') {
        return msg;
      }
    }
    return null;
  }, [activeMessages]);

  const activeStaleWarning =
    lastAskResponse?.staleContextWarning ?? latestAssistantMessage?.staleContextWarning ?? null;
  const activeInsufficientContext =
    lastAskResponse?.insufficientContext ?? latestAssistantMessage?.insufficientContext ?? false;

  const handleUnauthenticated = useCallback(() => {
    setSession(null);
    setWorkspace(null);
    setIsUnauthenticated(true);
    router.replace('/login');
  }, [router]);

  const loadSelectedRepositories = useCallback(async () => {
    if (!workspaceId) return;
    setIsReposLoading(true);
    setReposError(null);

    try {
      const collected: GithubRepositorySummary[] = [];
      let currentPage = 1;
      let totalPages = 1;

      do {
        const pageResult = await client.listGithubRepositories(workspaceId, {
          page: currentPage,
          perPage: 100,
          selectedOnly: true,
        });
        for (const repo of pageResult.items) {
          if (repo.selected) {
            collected.push(repo);
          }
        }
        totalPages = pageResult.totalPages;
        currentPage += 1;
      } while (currentPage <= totalPages && currentPage <= 10);

      setSelectedRepos(collected);
      setSelectedRepositoryId((current) => {
        if (current && !collected.some((repo) => repo.id === current)) {
          return '';
        }
        return current;
      });
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to load selected repositories.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setReposError(info.message);
    } finally {
      setIsReposLoading(false);
    }
  }, [client, handleUnauthenticated, workspaceId]);

  const loadConversations = useCallback(async () => {
    if (!workspaceId) return;
    setIsConversationsLoading(true);
    setConversationsError(null);

    try {
      const result = await client.listConversations(workspaceId);
      setConversations(result.items);
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to load conversation history.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setConversationsError(info.message);
    } finally {
      setIsConversationsLoading(false);
    }
  }, [client, handleUnauthenticated, workspaceId]);

  const loadOverview = useCallback(async () => {
    if (!workspaceId) {
      setPageError('Missing workspace identifier.');
      setIsInitialLoading(false);
      return;
    }

    setIsInitialLoading(true);
    setPageError(null);
    setIsUnauthenticated(false);

    try {
      const [me, workspaces] = await Promise.all([client.me(), client.listWorkspaces()]);
      setSession(me);

      const matched = workspaces.find((ws) => ws.id === workspaceId) ?? null;
      if (!matched) {
        setPageError('Workspace not found or you no longer have access to it.');
        setWorkspace(null);
        return;
      }

      setWorkspace(matched);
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
  }, [client, handleUnauthenticated, workspaceId]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  useEffect(() => {
    if (!workspace || isInitialLoading) return;
    void Promise.all([loadSelectedRepositories(), loadConversations()]);
  }, [workspace, isInitialLoading, loadSelectedRepositories, loadConversations]);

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

  async function handleSelectConversation(conversation: ConversationSummary) {
    const requestId = ++conversationRequestRef.current;
    setActiveConversation(conversation);
    setLastAskResponse(null);
    setConversationDetailError(null);
    setAskError(null);
    setIsConversationLoading(true);

    if (conversation.repositoryId && repoById.has(conversation.repositoryId)) {
      setSelectedRepositoryId(conversation.repositoryId);
    } else if (!conversation.repositoryId) {
      setSelectedRepositoryId('');
    }

    try {
      const detail = await client.getConversation(workspaceId, conversation.id);
      if (conversationRequestRef.current !== requestId) return;
      setActiveConversation(detail.conversation);
      setActiveMessages(detail.messages);
    } catch (error) {
      if (conversationRequestRef.current !== requestId) return;
      const info = getApiErrorInfo(error, 'Failed to load conversation messages.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setConversationDetailError(info.message);
    } finally {
      if (conversationRequestRef.current === requestId) {
        setIsConversationLoading(false);
      }
    }
  }

  function handleStartNewConversation() {
    conversationRequestRef.current += 1;
    setActiveConversation(null);
    setActiveMessages([]);
    setLastAskResponse(null);
    setConversationDetailError(null);
    setAskError(null);
  }

  async function handleRefreshAll() {
    await Promise.all([loadSelectedRepositories(), loadConversations()]);
    if (activeConversation) {
      await handleSelectConversation(activeConversation);
    }
  }

  async function handleAskSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAskError(null);

    const payload = {
      question: questionInput,
      conversationId: activeConversation?.id,
      repositoryId: selectedRepositoryId || undefined,
      limit: askLimit,
    };

    const parsed = askCodeQuestionSchema.safeParse(payload);
    if (!parsed.success) {
      setAskError(parsed.error.issues[0]?.message ?? 'Enter a valid code question.');
      return;
    }

    setIsAsking(true);
    const trimmedQuestion = parsed.data.question;
    try {
      const response = await client.askCodeQuestion(workspaceId, parsed.data);
      setQuestionInput('');
      setLastAskResponse(response);
      setActiveConversation(response.conversation);

      setConversations((prev) => {
        const remaining = prev.filter((item) => item.id !== response.conversation.id);
        return [response.conversation, ...remaining];
      });

      try {
        const detail = await client.getConversation(workspaceId, response.conversation.id);
        setActiveConversation(detail.conversation);
        setActiveMessages(detail.messages);
      } catch {
        const optimisticUserMessage: MessageSummary = {
          id: `local-user-${Date.now()}`,
          conversationId: response.conversation.id,
          workspaceId,
          role: 'user',
          content: trimmedQuestion,
          citations: [],
          insufficientContext: false,
          staleContextWarning: null,
          model: null,
          indexVersion: null,
          createdAt: response.message.createdAt,
        };
        setActiveMessages((prev) => [...prev, optimisticUserMessage, response.message]);
      }
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to ask Code Intelligence question.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setAskError(info.message);
    } finally {
      setIsAsking(false);
    }
  }

  async function handleSearchSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSearchError(null);

    const parsed = codeSearchQuerySchema.safeParse({
      q: searchQueryInput,
      repositoryId: selectedRepositoryId || undefined,
      limit: searchLimit,
    });
    if (!parsed.success) {
      setSearchError(parsed.error.issues[0]?.message ?? 'Enter a valid search query.');
      return;
    }

    setIsSearching(true);
    try {
      const result = await client.searchCode(workspaceId, parsed.data);
      setSearchResult(result);
    } catch (error) {
      const info = getApiErrorInfo(error, 'Failed to search workspace code.');
      if (info.isUnauthenticated) {
        handleUnauthenticated();
        return;
      }
      setSearchError(info.message);
    } finally {
      setIsSearching(false);
    }
  }

  function handleAskAboutHit(hit: CodeSearchHit) {
    if (repoById.has(hit.repositoryId)) {
      setSelectedRepositoryId(hit.repositoryId);
    }
    handleStartNewConversation();
    setQuestionInput(
      `Explain how ${hit.filePath}:${hit.startLine}-${hit.endLine} in ${hit.repository} works.`,
    );
    setActiveTab('qa');
  }

  if (isInitialLoading) {
    return (
      <AppShell activeTopNav="workspaces" session={session} workspace={workspace}>
        <PageHeader title="Code Intelligence Q&A" />
        <StateNotice variant="loading" title="Loading Code Intelligence">
          Loading workspace session, selected repositories, and conversations...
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
          title="Session expired"
          actions={
            <Link className={buttonClassName({ variant: 'primary', size: 'sm' })} href="/login">
              Go to Sign In
            </Link>
          }
        >
          Your session is missing or expired. Redirecting to the sign-in page...
        </StateNotice>
      </AppShell>
    );
  }

  if (pageError || !workspace) {
    return (
      <AppShell
        activeTopNav="workspaces"
        session={session}
        headerActions={
          <Link className={buttonClassName({ size: 'sm' })} href="/workspaces">
            Back to Workspaces
          </Link>
        }
      >
        <PageHeader title="Code Intelligence Q&A" />
        <StateNotice
          variant="error"
          title="Unable to load Code Intelligence"
          actions={
            <Button size="sm" onClick={() => void loadOverview()}>
              Retry
            </Button>
          }
        >
          {pageError ?? 'Unable to load workspace Code Intelligence.'}
        </StateNotice>
      </AppShell>
    );
  }

  return (
    <AppShell
      activeTopNav="workspaces"
      session={session}
      workspace={workspace}
      activeSection="intelligence"
      headerActions={
        <>
          <Link className={buttonClassName({ size: 'sm' })} href="/workspaces">
            Back to Workspaces
          </Link>
          <Button
            size="sm"
            onClick={() => void handleRefreshAll()}
            disabled={isReposLoading || isConversationsLoading}
          >
            Refresh
          </Button>
          <Button
            variant="danger"
            size="sm"
            onClick={() => void handleSignOut()}
            disabled={isSigningOut}
          >
            {isSigningOut ? 'Signing out...' : 'Sign Out'}
          </Button>
        </>
      }
    >
      <PageHeader
        title={`Code Intelligence — ${workspace.name}`}
        meta={
          session ? (
            <>
              Signed in as <strong>{session.user.displayName}</strong> · Role:{' '}
              <code>{workspace.role}</code>
            </>
          ) : (
            <>
              Workspace role: <code>{workspace.role}</code>
            </>
          )
        }
        description="Ask grounded questions and search code symbols across explicitly selected GitHub repositories."
      />

      <StateNotice variant="info" title="Grounded GitHub Code Intelligence">
        <p>
          Answers and code search are scoped strictly to explicitly <code>selected</code> GitHub
          repositories in this workspace. Every code claim carries structured provenance citations
          (repository, branch, commit SHA, file path, and line range).
        </p>
      </StateNotice>

      <SectionCard
        title="Repository Scope"
        description="Restrict Q&A and hybrid code search to a specific selected repository or query all selected repositories."
        actions={
          activeScopeRepo ? (
            <Badge variant="neutral">
              Indexed SHA: {shortSha(activeScopeRepo.lastIndexedCommitSha)}
            </Badge>
          ) : undefined
        }
      >
        {reposError ? (
          <StateNotice
            variant="error"
            actions={
              <Button size="sm" onClick={() => void loadSelectedRepositories()}>
                Retry
              </Button>
            }
          >
            {reposError}
          </StateNotice>
        ) : null}

        {isReposLoading && selectedRepos.length === 0 ? (
          <StateNotice variant="loading">Loading selected repositories...</StateNotice>
        ) : selectedRepos.length === 0 ? (
          <StateNotice
            variant="empty"
            actions={
              <Link
                className={buttonClassName({ variant: 'primary', size: 'sm' })}
                href={`/workspaces/${encodeURIComponent(workspaceId)}/github`}
              >
                Select Repositories
              </Link>
            }
          >
            No GitHub repositories are currently selected for this workspace. Select and index a
            repository before asking code questions.
          </StateNotice>
        ) : (
          <FormField id="intelligence-repo-scope" label="Selected Repository Scope">
            <select
              id="intelligence-repo-scope"
              className={selectClassName()}
              value={selectedRepositoryId}
              onChange={(event) => setSelectedRepositoryId(event.target.value)}
            >
              <option value="">All selected repositories ({selectedRepos.length})</option>
              {selectedRepos.map((repo) => (
                <option key={repo.id} value={repo.id}>
                  {repo.fullName} ({repo.defaultBranch}
                  {repo.lastIndexedCommitSha
                    ? ` @ ${shortSha(repo.lastIndexedCommitSha)}`
                    : ' — not indexed yet'}
                  )
                </option>
              ))}
            </select>
          </FormField>
        )}
      </SectionCard>

      <SectionCard>
        <TabBar
          ariaLabel="Code Intelligence modes"
          tabs={INTELLIGENCE_TABS}
          activeTabId={activeTab}
          onSelect={(id) => {
            if (id === 'qa' || id === 'search') {
              setActiveTab(id);
            }
          }}
        />

        {activeTab === 'qa' ? (
          <div
            role="tabpanel"
            id="panel-qa"
            aria-labelledby="tab-qa"
            className={uiStyles.splitPane}
          >
            <aside aria-label="Conversation history" className={uiStyles.stack}>
              <div className={uiStyles.rowBetween}>
                <h3>Conversations ({conversations.length})</h3>
                <Button variant="primary" size="sm" onClick={handleStartNewConversation}>
                  + New Thread
                </Button>
              </div>

              {conversationsError ? (
                <StateNotice
                  variant="error"
                  actions={
                    <Button size="sm" onClick={() => void loadConversations()}>
                      Retry
                    </Button>
                  }
                >
                  {conversationsError}
                </StateNotice>
              ) : null}

              {isConversationsLoading && conversations.length === 0 ? (
                <StateNotice variant="loading">Loading conversation history...</StateNotice>
              ) : conversations.length === 0 ? (
                <StateNotice variant="empty">
                  No conversations yet. Ask a question to start a grounded Q&amp;A thread.
                </StateNotice>
              ) : (
                <DataList ariaLabel="Conversation threads" scrollable maxHeight={540}>
                  {conversations.map((conv) => {
                    const isActive = activeConversation?.id === conv.id;
                    const scopedRepo = conv.repositoryId ? repoById.get(conv.repositoryId) : null;
                    return (
                      <DataListItem key={conv.id} active={isActive}>
                        <button
                          type="button"
                          onClick={() => void handleSelectConversation(conv)}
                          aria-pressed={isActive}
                          style={{
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '0.25rem',
                            width: '100%',
                            textAlign: 'left',
                            background: 'transparent',
                            border: 0,
                            padding: 0,
                            color: 'inherit',
                            font: 'inherit',
                            cursor: 'pointer',
                          }}
                        >
                          <strong style={{ fontSize: 'var(--text-sm)', wordBreak: 'break-word' }}>
                            {conv.title}
                          </strong>
                          <span className={uiStyles.metaText}>
                            {scopedRepo ? scopedRepo.fullName : 'All selected repos'}
                          </span>
                          <span className={uiStyles.metaText}>
                            {formatDateTime(conv.updatedAt)}
                          </span>
                        </button>
                      </DataListItem>
                    );
                  })}
                </DataList>
              )}
            </aside>

            <section
              aria-label="Active Q&A thread"
              className={uiStyles.stack}
              style={{ minWidth: 0 }}
            >
              <div className={uiStyles.rowBetween}>
                <div>
                  <h3>
                    {activeConversation ? activeConversation.title : 'New Grounded Q&A Thread'}
                  </h3>
                  <p className={uiStyles.metaText}>
                    {activeConversation
                      ? `Thread ${activeConversation.id} · Updated ${formatDateTime(activeConversation.updatedAt)}`
                      : 'Ask a question about architecture, symbols, auth, or data flows in your indexed repos.'}
                  </p>
                </div>
                {activeConversation ? (
                  <Button size="sm" onClick={handleStartNewConversation}>
                    Start New Thread
                  </Button>
                ) : null}
              </div>

              {activeStaleWarning ? (
                <StaleIndexBanner warning={activeStaleWarning} workspaceId={workspaceId} />
              ) : null}

              {activeInsufficientContext ? (
                <InsufficientContextBanner
                  workspaceId={workspaceId}
                  hasSelectedRepos={selectedRepos.length > 0}
                />
              ) : null}

              {conversationDetailError ? (
                <StateNotice
                  variant="error"
                  actions={
                    activeConversation ? (
                      <Button
                        size="sm"
                        onClick={() => void handleSelectConversation(activeConversation)}
                      >
                        Retry
                      </Button>
                    ) : undefined
                  }
                >
                  {conversationDetailError}
                </StateNotice>
              ) : null}

              {isConversationLoading ? (
                <StateNotice variant="loading">
                  Loading conversation messages and citations...
                </StateNotice>
              ) : activeMessages.length === 0 ? (
                <StateNotice variant="empty">
                  No messages in this thread yet. Submit a question below to retrieve code chunks
                  and generate a cited answer.
                </StateNotice>
              ) : (
                <DataList ariaLabel="Q&A messages">
                  {activeMessages.map((msg) => (
                    <DataListItem key={msg.id} as="article" active={msg.role === 'user'}>
                      <div className={uiStyles.rowBetween}>
                        <div className={uiStyles.row}>
                          <Badge
                            variant={
                              msg.role === 'user'
                                ? 'accent'
                                : msg.insufficientContext
                                  ? 'warn'
                                  : msg.role === 'assistant'
                                    ? 'ok'
                                    : 'neutral'
                            }
                          >
                            {msg.role === 'user'
                              ? 'Question'
                              : msg.role === 'assistant'
                                ? 'ATLAS Answer'
                                : 'System'}
                          </Badge>
                          {msg.model ? (
                            <span className={uiStyles.metaText}>
                              Model: <code>{msg.model}</code>
                            </span>
                          ) : null}
                          {msg.indexVersion ? (
                            <span className={uiStyles.metaText}>
                              Index: <code>{msg.indexVersion}</code>
                            </span>
                          ) : null}
                        </div>
                        <span className={uiStyles.metaText}>{formatDateTime(msg.createdAt)}</span>
                      </div>

                      {msg.staleContextWarning && msg.staleContextWarning !== activeStaleWarning ? (
                        <StaleIndexBanner
                          warning={msg.staleContextWarning}
                          workspaceId={workspaceId}
                        />
                      ) : null}

                      {msg.insufficientContext && !activeInsufficientContext ? (
                        <InsufficientContextBanner
                          workspaceId={workspaceId}
                          hasSelectedRepos={selectedRepos.length > 0}
                        />
                      ) : null}

                      <div
                        style={{
                          whiteSpace: 'pre-wrap',
                          wordBreak: 'break-word',
                        }}
                      >
                        {msg.content}
                      </div>

                      <MessageCitations messageId={msg.id} citations={msg.citations} />
                    </DataListItem>
                  ))}
                </DataList>
              )}

              <form
                className={`${uiStyles.stack} ${uiStyles.dividerTop}`}
                onSubmit={handleAskSubmit}
                noValidate
              >
                {askError ? <StateNotice variant="error">{askError}</StateNotice> : null}

                <FormField id="intelligence-question-input" label="Ask a Code Question">
                  <textarea
                    id="intelligence-question-input"
                    className={textareaClassName()}
                    rows={3}
                    value={questionInput}
                    onChange={(event) => setQuestionInput(event.target.value)}
                    placeholder="e.g. How are GitHub webhook signatures verified and deduplicated?"
                    maxLength={4000}
                    disabled={isAsking}
                  />
                </FormField>

                <div className={uiStyles.rowBetween}>
                  <div className={uiStyles.row}>
                    <label htmlFor="intelligence-ask-limit" className={uiStyles.mutedText}>
                      Context chunks:
                    </label>
                    <select
                      id="intelligence-ask-limit"
                      className={selectClassName()}
                      style={{ width: 'auto' }}
                      value={askLimit}
                      onChange={(event) => setAskLimit(Number(event.target.value))}
                      disabled={isAsking}
                    >
                      {ASK_LIMIT_OPTIONS.map((opt) => (
                        <option key={opt} value={opt}>
                          Top {opt}
                        </option>
                      ))}
                    </select>
                  </div>

                  <Button type="submit" variant="primary" disabled={isAsking}>
                    {isAsking
                      ? 'Retrieving & Answering...'
                      : activeConversation
                        ? 'Send Follow-up'
                        : 'Ask Question'}
                  </Button>
                </div>
              </form>
            </section>
          </div>
        ) : (
          <section
            role="tabpanel"
            id="panel-search"
            aria-labelledby="tab-search"
            aria-label="Hybrid code search"
            className={uiStyles.stack}
          >
            <form className={uiStyles.stack} onSubmit={handleSearchSubmit} noValidate>
              {searchError ? <StateNotice variant="error">{searchError}</StateNotice> : null}

              <div className={uiStyles.row} style={{ alignItems: 'flex-end' }}>
                <div style={{ flex: '1 1 320px' }}>
                  <FormField
                    id="intelligence-search-input"
                    label="Lexical / Hybrid Code Search Query"
                  >
                    <input
                      id="intelligence-search-input"
                      type="text"
                      className={inputClassName()}
                      value={searchQueryInput}
                      onChange={(event) => setSearchQueryInput(event.target.value)}
                      placeholder="e.g. SessionGuard, verifyWebhookSignature, incrementalIndexer"
                      maxLength={500}
                      disabled={isSearching}
                    />
                  </FormField>
                </div>

                <div style={{ width: 120 }}>
                  <FormField id="intelligence-search-limit" label="Max Hits">
                    <select
                      id="intelligence-search-limit"
                      className={selectClassName()}
                      value={searchLimit}
                      onChange={(event) => setSearchLimit(Number(event.target.value))}
                      disabled={isSearching}
                    >
                      {SEARCH_LIMIT_OPTIONS.map((opt) => (
                        <option key={opt} value={opt}>
                          {opt}
                        </option>
                      ))}
                    </select>
                  </FormField>
                </div>

                <Button type="submit" variant="primary" disabled={isSearching}>
                  {isSearching ? 'Searching...' : 'Search Code'}
                </Button>
              </div>
            </form>

            {searchResult?.staleContextWarning ? (
              <StaleIndexBanner
                warning={searchResult.staleContextWarning}
                workspaceId={workspaceId}
              />
            ) : null}

            {isSearching && !searchResult ? (
              <StateNotice variant="loading">Searching indexed GitHub code chunks...</StateNotice>
            ) : !searchResult ? (
              <StateNotice variant="empty">
                Search across symbols, file paths, lexical terms, and embeddings within your
                selected repositories.
              </StateNotice>
            ) : searchResult.hits.length === 0 ? (
              <StateNotice variant="empty">
                No indexed code hits matched <code>{searchResult.query}</code>. Ensure your selected
                repositories have completed indexing.
              </StateNotice>
            ) : (
              <div className={uiStyles.stack}>
                <div className={uiStyles.mutedText}>
                  Showing {searchResult.hits.length} of {searchResult.total} matches for{' '}
                  <code>{searchResult.query}</code>
                </div>

                <DataList ariaLabel="Code search hits">
                  {searchResult.hits.map((hit) => (
                    <DataListItem key={hit.chunkId} as="article">
                      <div className={uiStyles.rowBetween}>
                        <code
                          title={`Commit ${hit.commitSha}`}
                          className={uiStyles.metaText}
                          style={{ wordBreak: 'break-all' }}
                        >
                          {hit.repository}@{hit.branch} ({shortSha(hit.commitSha)}) {hit.filePath}:
                          {hit.startLine}-{hit.endLine}
                        </code>
                        <div className={uiStyles.row}>
                          {hit.matchSources.map((source) => (
                            <Badge key={source} variant={getMatchSourceBadgeVariant(source)}>
                              {source}
                            </Badge>
                          ))}
                          <Badge variant="neutral">score {hit.score.toFixed(3)}</Badge>
                        </div>
                      </div>

                      {hit.symbols.length > 0 ? (
                        <div className={uiStyles.row}>
                          <span className={uiStyles.metaText}>Symbols:</span>
                          {hit.symbols.map((sym) => (
                            <code key={sym} className={uiStyles.metaText}>
                              {sym}
                            </code>
                          ))}
                        </div>
                      ) : null}

                      <CodeBlock ariaLabel={`Code excerpt for ${hit.filePath}`}>
                        {hit.excerpt}
                      </CodeBlock>

                      <div className={uiStyles.rowBetween}>
                        <span className={uiStyles.metaText}>
                          Commit: <code>{hit.commitSha}</code>
                        </span>
                        <Button size="sm" onClick={() => handleAskAboutHit(hit)}>
                          Ask Q&amp;A about this snippet
                        </Button>
                      </div>
                    </DataListItem>
                  ))}
                </DataList>
              </div>
            )}
          </section>
        )}
      </SectionCard>
    </AppShell>
  );
}

export default function WorkspaceIntelligencePage() {
  const params = useParams<{ workspaceId: string | string[] }>();
  const rawWorkspaceId = params?.workspaceId;
  const workspaceId = Array.isArray(rawWorkspaceId)
    ? (rawWorkspaceId[0] ?? '')
    : (rawWorkspaceId ?? '');

  return (
    <Suspense
      fallback={
        <AppShell activeTopNav="workspaces">
          <PageHeader title="Code Intelligence Q&A" />
          <StateNotice variant="loading">Loading Code Intelligence workspace...</StateNotice>
        </AppShell>
      }
    >
      <WorkspaceIntelligenceContent workspaceId={workspaceId} />
    </Suspense>
  );
}
