import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiStatusSnapshot } from '../lib/api-health';

const { fetchApiStatusMock } = vi.hoisted(() => ({
  fetchApiStatusMock: vi.fn<() => Promise<ApiStatusSnapshot>>(),
}));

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

vi.mock('../lib/api-health', () => ({
  fetchApiStatus: fetchApiStatusMock,
}));

import HomePage from './page';

const OFFLINE_SNAPSHOT: ApiStatusSnapshot = {
  state: 'offline',
  liveness: null,
  readiness: null,
  message: 'ATLAS API is currently unreachable. Start @atlas/api to inspect live readiness.',
};

const ONLINE_SNAPSHOT: ApiStatusSnapshot = {
  state: 'online',
  liveness: {
    status: 'ok',
    service: '@atlas/api',
    timestamp: '2026-12-18T00:00:00.000Z',
    uptimeSeconds: 42,
  },
  readiness: {
    status: 'ok',
    service: '@atlas/api',
    timestamp: '2026-12-18T00:00:00.000Z',
    uptimeSeconds: 42,
    dependencies: {
      database: { status: 'ok', latencyMs: 3 },
      redis: { status: 'ok', latencyMs: 2 },
    },
  },
  message: 'API and all configured infrastructure dependencies are healthy.',
};

describe('HomePage SSR regression checks', () => {
  const originalInternalApiUrl = process.env.ATLAS_INTERNAL_API_URL;
  const originalPublicApiUrl = process.env.NEXT_PUBLIC_API_URL;

  beforeEach(() => {
    fetchApiStatusMock.mockReset();
  });

  afterEach(() => {
    if (originalInternalApiUrl === undefined) {
      delete process.env.ATLAS_INTERNAL_API_URL;
    } else {
      process.env.ATLAS_INTERNAL_API_URL = originalInternalApiUrl;
    }

    if (originalPublicApiUrl === undefined) {
      delete process.env.NEXT_PUBLIC_API_URL;
    } else {
      process.env.NEXT_PUBLIC_API_URL = originalPublicApiUrl;
    }
  });

  it.each([
    { label: 'offline', snapshot: OFFLINE_SNAPSHOT, expectedHeading: 'API unreachable' },
    { label: 'online', snapshot: ONLINE_SNAPSHOT, expectedHeading: 'All dependencies healthy' },
  ])(
    'renders updated product copy, single Sign In entry point, and Open Workspaces CTA when API is $label',
    async ({ snapshot, expectedHeading }) => {
      fetchApiStatusMock.mockResolvedValue(snapshot);

      const element = await HomePage();
      const html = renderToStaticMarkup(element);

      expect(fetchApiStatusMock).toHaveBeenCalledTimes(1);

      expect(html).toContain('ATLAS — AI Developer Workspace');
      expect(html).toContain(
        'AI developer workspace — GitHub code intelligence, bug analysis, and Antigravity handoff',
      );
      expect(html).toContain('Security &amp; Source Policies');
      expect(html).toContain(expectedHeading);
      expect(html).toContain(snapshot.message);

      expect(html).not.toContain('Phase 1');
      expect(html).not.toContain('Phase 2');
      expect(html).not.toContain('Foundation');
      expect(html).not.toContain('Sign In / Register');

      expect(html).toContain('Open Workspaces');
      expect(html).toContain('href="/workspaces"');

      const loginLinks = html.match(/href="\/login"/g) ?? [];
      expect(loginLinks).toHaveLength(1);
    },
  );

  it('prefers ATLAS_INTERNAL_API_URL over NEXT_PUBLIC_API_URL during SSR', async () => {
    process.env.ATLAS_INTERNAL_API_URL = 'http://api:4000';
    process.env.NEXT_PUBLIC_API_URL = 'http://127.0.0.1:4000';
    fetchApiStatusMock.mockResolvedValue(ONLINE_SNAPSHOT);

    const element = await HomePage();
    const html = renderToStaticMarkup(element);

    expect(fetchApiStatusMock).toHaveBeenCalledWith('http://api:4000');
    expect(html).toContain('http://api:4000');
  });

  it('falls back to NEXT_PUBLIC_API_URL and default loopback URL when ATLAS_INTERNAL_API_URL is unset', async () => {
    delete process.env.ATLAS_INTERNAL_API_URL;
    process.env.NEXT_PUBLIC_API_URL = 'http://127.0.0.1:4100';
    fetchApiStatusMock.mockResolvedValue(OFFLINE_SNAPSHOT);

    await HomePage();
    expect(fetchApiStatusMock).toHaveBeenLastCalledWith('http://127.0.0.1:4100');

    delete process.env.NEXT_PUBLIC_API_URL;
    await HomePage();
    expect(fetchApiStatusMock).toHaveBeenLastCalledWith('http://127.0.0.1:4000');
  });
});
