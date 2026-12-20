import { describe, expect, it } from 'vitest';
import {
  addWorkspaceMemberSchema,
  authMeResponseSchema,
  createProjectSchema,
  createWorkspaceSchema,
  loginRequestSchema,
  registerRequestSchema,
  updateWorkspaceMemberRoleSchema,
  updateWorkspaceSchema,
  workspaceRoleSchema,
} from './index';

describe('auth and workspace contracts', () => {
  describe('auth schemas', () => {
    it('validates registration payload with trimmed email and displayName', () => {
      const parsed = registerRequestSchema.parse({
        email: '  dev@atlas.local  ',
        password: 'correct-horse-battery',
        displayName: '  Atlas Dev  ',
      });

      expect(parsed).toEqual({
        email: 'dev@atlas.local',
        password: 'correct-horse-battery',
        displayName: 'Atlas Dev',
      });
    });

    it('rejects invalid registration email, short/long password, and blank displayName', () => {
      expect(() =>
        registerRequestSchema.parse({
          email: 'not-an-email',
          password: 'password123',
          displayName: 'Atlas',
        }),
      ).toThrow();

      expect(() =>
        registerRequestSchema.parse({
          email: 'dev@atlas.local',
          password: 'short',
          displayName: 'Atlas',
        }),
      ).toThrow();

      expect(() =>
        registerRequestSchema.parse({
          email: 'dev@atlas.local',
          password: 'a'.repeat(129),
          displayName: 'Atlas',
        }),
      ).toThrow();

      expect(() =>
        registerRequestSchema.parse({
          email: 'dev@atlas.local',
          password: 'password123',
          displayName: '   ',
        }),
      ).toThrow();

      expect(() =>
        registerRequestSchema.parse({
          email: 'dev@atlas.local',
          password: 'password123',
          displayName: 'x'.repeat(81),
        }),
      ).toThrow();
    });

    it('validates login request and rejects empty password', () => {
      expect(
        loginRequestSchema.parse({
          email: 'dev@atlas.local',
          password: 'p',
        }),
      ).toEqual({
        email: 'dev@atlas.local',
        password: 'p',
      });

      expect(() =>
        loginRequestSchema.parse({
          email: 'dev@atlas.local',
          password: '',
        }),
      ).toThrow();
    });

    it('validates authMeResponseSchema', () => {
      const now = new Date().toISOString();
      const parsed = authMeResponseSchema.parse({
        sessionId: 'sess_123',
        user: {
          id: 'usr_123',
          email: 'dev@atlas.local',
          displayName: 'Atlas Dev',
          createdAt: now,
        },
        expiresAt: now,
      });

      expect(parsed.sessionId).toBe('sess_123');
      expect(parsed.user.email).toBe('dev@atlas.local');
    });
  });

  describe('workspace schemas', () => {
    it('validates allowed workspace roles and rejects unknown roles', () => {
      expect(workspaceRoleSchema.parse('OWNER')).toBe('OWNER');
      expect(workspaceRoleSchema.parse('ADMIN')).toBe('ADMIN');
      expect(workspaceRoleSchema.parse('DEVELOPER')).toBe('DEVELOPER');
      expect(workspaceRoleSchema.parse('VIEWER')).toBe('VIEWER');
      expect(() => workspaceRoleSchema.parse('SUPERADMIN')).toThrow();
    });

    it('validates createWorkspaceSchema with optional slug and rejects invalid slugs', () => {
      expect(createWorkspaceSchema.parse({ name: 'Core Platform' })).toEqual({
        name: 'Core Platform',
      });
      expect(createWorkspaceSchema.parse({ name: 'Core Platform', slug: 'core-platform' })).toEqual(
        {
          name: 'Core Platform',
          slug: 'core-platform',
        },
      );
      expect(() =>
        createWorkspaceSchema.parse({ name: 'Core Platform', slug: 'Invalid Slug!' }),
      ).toThrow();
    });

    it('requires at least one field in updateWorkspaceSchema', () => {
      expect(updateWorkspaceSchema.parse({ name: 'Renamed' })).toEqual({ name: 'Renamed' });
      expect(updateWorkspaceSchema.parse({ slug: 'renamed-ws' })).toEqual({ slug: 'renamed-ws' });
      expect(() => updateWorkspaceSchema.parse({})).toThrow();
    });

    it('validates member addition and role updates', () => {
      expect(addWorkspaceMemberSchema.parse({ email: 'member@atlas.local' })).toEqual({
        email: 'member@atlas.local',
        role: 'DEVELOPER',
      });
      expect(addWorkspaceMemberSchema.parse({ email: 'admin@atlas.local', role: 'ADMIN' })).toEqual(
        {
          email: 'admin@atlas.local',
          role: 'ADMIN',
        },
      );
      expect(updateWorkspaceMemberRoleSchema.parse({ role: 'VIEWER' })).toEqual({
        role: 'VIEWER',
      });
    });

    it('validates createProjectSchema including nullable description', () => {
      expect(
        createProjectSchema.parse({
          name: 'API Gateway',
          slug: 'api-gateway',
          description: null,
        }),
      ).toEqual({
        name: 'API Gateway',
        slug: 'api-gateway',
        description: null,
      });

      expect(() =>
        createProjectSchema.parse({
          name: '   ',
        }),
      ).toThrow();
    });
  });
});
