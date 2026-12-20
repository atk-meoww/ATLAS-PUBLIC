import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { AuthSessionInfo } from '@atlas/shared-types';

vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    ...props
  }: {
    href: string;
    children: ReactNode;
    [key: string]: unknown;
  }) => createElement('a', { href, ...props }, children),
}));

import {
  AppShell,
  Badge,
  Button,
  CodeBlock,
  DataList,
  DataListItem,
  DataTable,
  FormField,
  FormFieldGroup,
  PageHeader,
  SectionCard,
  StateNotice,
  TabBar,
  WORKSPACE_SECTIONS,
  WorkspaceNav,
  buttonClassName,
  checkboxLabelClassName,
  fieldControlClassName,
  inputClassName,
  selectClassName,
  textareaClassName,
} from './index';

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const GLOBALS_CSS_PATH = resolve(CURRENT_DIR, '../app/globals.css');
const DESKTOP_SHELL_PATH = resolve(CURRENT_DIR, '../../../desktop/dist-shell/index.html');

describe('UI primitives SSR rendering and accessibility', () => {
  it('renders PageHeader, SectionCard, DataList, DataListItem, and DataTable', () => {
    const html = renderToStaticMarkup(
      createElement(
        'div',
        null,
        createElement(PageHeader, {
          title: 'Sync Jobs',
          meta: 'Workspace Telemetry',
          description: 'Inspect background indexing runs.',
          actions: createElement(Button, { variant: 'primary' }, 'Refresh'),
        }),
        createElement(SectionCard, {
          title: 'Queue Metrics',
          description: 'Live worker counts',
          busy: true,
          actions: createElement(Badge, { variant: 'ok', children: 'Online' }),
          children: [
            createElement(DataList, {
              key: 'list',
              ariaLabel: 'Recent runs',
              scrollable: true,
              maxHeight: 320,
              children: createElement(DataListItem, {
                active: true,
                as: 'article',
                children: createElement('span', null, 'Run #1'),
              }),
            }),
            createElement(
              DataTable,
              {
                key: 'table',
                caption: 'Background jobs table',
                columns: [
                  { key: 'id', header: 'Job' },
                  { key: 'attempts', header: 'Attempts', align: 'right' },
                ],
              },
              createElement(
                'tr',
                null,
                createElement('td', null, 'job-1'),
                createElement('td', null, '1'),
              ),
            ),
          ],
        }),
      ),
    );

    expect(html).toContain('<h1>Sync Jobs</h1>');
    expect(html).toContain('Workspace Telemetry');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('aria-label="Recent runs"');
    expect(html).toContain('data-active="true"');
    expect(html).toContain('<caption class="sr-only">Background jobs table</caption>');
    expect(html).toContain('<th scope="col">Job</th>');
    expect(html).toContain('job-1');
  });

  it('renders FormField with htmlFor and role="alert" error and FormFieldGroup with fieldset/legend', () => {
    const html = renderToStaticMarkup(
      createElement(
        'form',
        null,
        createElement(FormField, {
          id: 'repo-branch',
          label: 'Branch',
          hint: 'Defaults to repository default branch',
          error: 'Branch name is invalid',
          required: true,
          children: createElement('input', {
            id: 'repo-branch',
            className: inputClassName(),
            defaultValue: 'main',
          }),
        }),
        createElement(FormFieldGroup, {
          legend: 'Allowed Capabilities',
          hint: 'Select at least one capability',
          error: 'Select a capability',
          children: createElement(
            'label',
            { className: checkboxLabelClassName() },
            createElement('input', { type: 'checkbox' }),
            'FILE_READ',
          ),
        }),
      ),
    );

    expect(html).toContain('for="repo-branch"');
    expect(html).toContain('Defaults to repository default branch');
    expect(html).toContain('role="alert"');
    expect(html).toContain('Branch name is invalid');
    expect(html).toContain('<fieldset');
    expect(html).toContain('<legend');
    expect(html).toContain('Allowed Capabilities');
    expect(html).toContain('Select a capability');
    expect(fieldControlClassName('input')).toContain('input');
    expect(selectClassName()).toContain('select');
    expect(textareaClassName()).toContain('textarea');
  });

  it('renders Button, buttonClassName, Badge, TabBar, and CodeBlock', () => {
    const html = renderToStaticMarkup(
      createElement(
        'div',
        null,
        createElement(Button, { variant: 'danger', size: 'sm' }, 'Revoke'),
        createElement(
          'a',
          { href: '/workspaces', className: buttonClassName({ variant: 'primary' }) },
          'Open',
        ),
        createElement(Badge, { variant: 'warn', children: 'Stale' }),
        createElement(TabBar, {
          ariaLabel: 'Authentication mode',
          activeTabId: 'signin',
          onSelect: () => undefined,
          tabs: [
            { id: 'signin', label: 'Sign In', controlsId: 'panel-auth' },
            { id: 'register', label: 'Register', controlsId: 'panel-auth' },
          ],
        }),
        createElement(CodeBlock, {
          ariaLabel: 'Unified diff',
          maxHeight: 240,
          children: '--- a/x\n+++ b/x',
        }),
      ),
    );

    expect(html).toContain('type="button"');
    expect(html).toContain('Revoke');
    expect(html).toContain('btnPrimary');
    expect(html).toContain('Stale');
    expect(html).toContain('role="tablist"');
    expect(html).toContain('aria-label="Authentication mode"');
    expect(html).toContain('id="tab-signin"');
    expect(html).toContain('id="tab-register"');
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain('aria-controls="panel-auth"');
    expect(html).toContain('<pre');
    expect(html).toContain('aria-label="Unified diff"');
    expect(html).toContain('--- a/x');
  });

  it('renders StateNotice variants with proper ARIA roles', () => {
    const errorHtml = renderToStaticMarkup(
      createElement(StateNotice, {
        variant: 'error',
        title: 'Request failed',
        children: 'Unauthorized',
      }),
    );
    const loadingHtml = renderToStaticMarkup(
      createElement(StateNotice, { variant: 'loading', children: 'Loading workspace...' }),
    );
    const infoHtml = renderToStaticMarkup(
      createElement(StateNotice, { variant: 'info', live: true, children: 'Sync queued' }),
    );
    const emptyHtml = renderToStaticMarkup(
      createElement(StateNotice, {
        variant: 'empty',
        title: 'No items',
        actions: createElement(Button, null, 'Select Repository'),
        children: 'Select a repository to begin.',
      }),
    );

    expect(errorHtml).toContain('role="alert"');
    expect(errorHtml).toContain('Request failed');
    expect(loadingHtml).toContain('role="status"');
    expect(loadingHtml).toContain('aria-busy="true"');
    expect(infoHtml).toContain('role="status"');
    expect(infoHtml).toContain('aria-live="polite"');
    expect(emptyHtml).not.toContain('role="alert"');
    expect(emptyHtml).toContain('Select Repository');
  });
});

describe('AppShell and WorkspaceNav', () => {
  const session: AuthSessionInfo = {
    sessionId: 'sess-1',
    expiresAt: '2026-12-31T00:00:00.000Z',
    user: {
      id: 'user-1',
      email: 'ada@example.com',
      displayName: 'Ada Lovelace',
      createdAt: '2026-12-01T00:00:00.000Z',
    },
  };

  it('renders skip link, main landmark, top nav active state, session info, and all 8 workspace routes', () => {
    expect(WORKSPACE_SECTIONS).toHaveLength(8);

    const html = renderToStaticMarkup(
      createElement(AppShell, {
        activeTopNav: 'workspaces',
        session,
        workspace: { id: 'ws-123', name: 'Core Platform', role: 'OWNER' },
        activeSection: 'bugs',
        headerActions: createElement(Button, { size: 'sm' }, 'Sign Out'),
        children: createElement('p', null, 'Workspace content'),
      }),
    );

    expect(html).toContain('href="#main-content"');
    expect(html).toContain('Skip to main content');
    expect(html).toContain('<main id="main-content" tabindex="-1"');
    expect(html).toContain('Ada Lovelace');
    expect(html).toContain('ada@example.com');
    expect(html).toContain('Core Platform');
    expect(html).toContain('OWNER');
    expect(html).toContain('Sign Out');

    const expectedRoutes = [
      '/workspaces/ws-123/github',
      '/workspaces/ws-123/jobs',
      '/workspaces/ws-123/intelligence',
      '/workspaces/ws-123/bugs',
      '/workspaces/ws-123/drive',
      '/workspaces/ws-123/handoff',
      '/workspaces/ws-123/local-agent',
      '/workspaces/ws-123/virtual-lab',
    ];
    for (const route of expectedRoutes) {
      expect(html).toContain(`href="${route}"`);
    }

    expect(html).toContain(
      'href="/workspaces/ws-123/bugs" class="workspaceNavLink" aria-current="page"',
    );
  });

  it('does not mark any sub-route active when activeSection is overview', () => {
    const html = renderToStaticMarkup(
      createElement(WorkspaceNav, {
        workspaceId: 'ws-1',
        activeSection: 'overview',
      }),
    );

    expect(html).not.toContain('aria-current="page"');
  });

  it('encodes special characters and traversal sequences in workspaceId inside WorkspaceNav', () => {
    const html = renderToStaticMarkup(
      createElement(WorkspaceNav, {
        workspaceId: 'ws/../../admin?q=<script>',
        activeSection: 'github',
      }),
    );

    expect(html).toContain('/workspaces/ws%2F..%2F..%2Fadmin%3Fq%3D%3Cscript%3E/github');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('/workspaces/ws/../../admin');
  });

  it('renders Sign In link with aria-current="page" when unauthenticated on login and hides Sign In when authenticated', () => {
    const unauthHtml = renderToStaticMarkup(
      createElement(AppShell, {
        activeTopNav: 'login',
        session: null,
        children: createElement('p', null, 'Auth form'),
      }),
    );
    expect(unauthHtml).toContain('href="/login" class="topNavLink" aria-current="page"');

    const authHtml = renderToStaticMarkup(
      createElement(AppShell, {
        activeTopNav: 'home',
        session,
        children: createElement('p', null, 'Home'),
      }),
    );
    expect(authHtml).not.toContain('href="/login"');
    expect(authHtml).toContain('href="/" class="topNavLink" aria-current="page"');
  });
});

describe('Additional edge-case regression coverage', () => {
  it('renders FormFieldGroup error with isolated role="alert" and actions slot', () => {
    const html = renderToStaticMarkup(
      createElement(FormFieldGroup, {
        legend: 'Drive Items',
        error: 'Select at most 10 items',
        actions: createElement(Button, { size: 'sm' }, 'Clear'),
        children: createElement('input', { type: 'checkbox' }),
      }),
    );

    expect(html).toContain('<fieldset');
    expect(html).toContain('<legend');
    expect(html).toContain('Drive Items');
    expect(html).toContain('Clear');
    expect(html).toContain('role="alert"');
    expect(html).toContain('Select at most 10 items');
  });

  it('supports TabBar disabled state, buttonId override, and aria-selected="false" on inactive tabs', () => {
    const html = renderToStaticMarkup(
      createElement(TabBar, {
        ariaLabel: 'Mode',
        activeTabId: 'qa',
        disabled: true,
        onSelect: () => undefined,
        tabs: [
          { id: 'qa', buttonId: 'custom-qa-tab', label: 'Q&A', controlsId: 'panel-qa' },
          { id: 'search', label: 'Search', controlsId: 'panel-search' },
        ],
      }),
    );

    expect(html).toContain('id="custom-qa-tab"');
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain('aria-selected="false"');
    expect(html).toContain('disabled=""');
  });

  it('preserves Button default type="button", explicit type="submit", disabled, and StateNotice alert/status rules', () => {
    const btnHtml = renderToStaticMarkup(
      createElement(
        'div',
        null,
        createElement(Button, null, 'Default'),
        createElement(Button, { type: 'submit', variant: 'primary', disabled: true }, 'Submit'),
      ),
    );
    expect(btnHtml).toContain('type="button"');
    expect(btnHtml).toContain('btnSecondary');
    expect(btnHtml).toContain('type="submit"');
    expect(btnHtml).toContain('btnPrimary');
    expect(btnHtml).toContain('disabled=""');

    const errorLiveHtml = renderToStaticMarkup(
      createElement(StateNotice, { variant: 'error', live: true, children: 'Fatal error' }),
    );
    expect(errorLiveHtml).toContain('role="alert"');
    expect(errorLiveHtml).not.toContain('aria-live="polite"');

    const okHtml = renderToStaticMarkup(
      createElement(StateNotice, { variant: 'ok', children: 'Saved' }),
    );
    expect(okHtml).toContain('role="status"');
    expect(okHtml).not.toContain('aria-live="polite"');
  });

  it('supports visible DataTable caption and right-aligned column headers', () => {
    const html = renderToStaticMarkup(
      createElement(
        DataTable,
        {
          caption: 'Visible table caption',
          captionHidden: false,
          ariaLabel: 'Metrics table',
          columns: [
            { key: 'name', header: 'Name' },
            { key: 'count', header: 'Count', align: 'right' },
          ],
        },
        createElement(
          'tr',
          null,
          createElement('td', null, 'Jobs'),
          createElement('td', null, '4'),
        ),
      ),
    );

    expect(html).toContain('aria-label="Metrics table"');
    expect(html).toContain('<caption class="tableCaption">Visible table caption</caption>');
    expect(html).toContain('<th scope="col" class="alignRight">Count</th>');
  });
});

describe('Design tokens and desktop shell parity', () => {
  it('verifies globals.css defines light/dark tokens, focus-visible, skip-link, and zero gradients/shadows', () => {
    const css = readFileSync(GLOBALS_CSS_PATH, 'utf8');

    expect(css).toContain('color-scheme: light dark;');
    expect(css).toContain('@media (prefers-color-scheme: dark)');
    expect(css).toContain('--muted: #5b6270;');
    expect(css).toContain('--muted: #9aa2b1;');
    expect(css).toContain('--accent: #355c8a;');
    expect(css).toContain('--accent: #6b9bd2;');
    expect(css).toContain(':focus-visible');
    expect(css).toContain('.sr-only');
    expect(css).toContain('.skip-link');
    expect(css).not.toContain('linear-gradient');
    expect(css).not.toContain('box-shadow');
  });

  it('verifies desktop offline shell aligns with light/dark tokens and preserves loopback notices', () => {
    const html = readFileSync(DESKTOP_SHELL_PATH, 'utf8');

    expect(html).toContain('<meta name="color-scheme" content="light dark" />');
    expect(html).toContain('@media (prefers-color-scheme: dark)');
    expect(html).toContain('http://127.0.0.1:3000');
    expect(html).toContain('http://127.0.0.1:4000');
    expect(html).toContain('127.0.0.1');
    expect(html).toContain('localhost');
    expect(html).toContain('[::1]');
    expect(html).toContain('explicit pairing, repository allowlisting, and per-action');
    expect(html).not.toContain('linear-gradient');
    expect(html).not.toContain('box-shadow');
  });
});
