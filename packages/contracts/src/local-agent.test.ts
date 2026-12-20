import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LOCAL_AGENT_PORT,
  MAX_LOCAL_WRITE_CONTENT_BYTES,
  createAllowlistEntrySchema,
  createPairingCodeResponseSchema,
  createPairingCodeSchema,
  decideLocalActionResponseSchema,
  decideLocalActionSchema,
  exchangePairingCodeResponseSchema,
  exchangePairingCodeSchema,
  listLocalActionsQuerySchema,
  listLocalActionsResponseSchema,
  listLocalAllowlistResponseSchema,
  listLocalDevicesResponseSchema,
  localActionStatusSchema,
  localActionTypeSchema,
  localAgentActionRequestSummarySchema,
  localCapabilitySchema,
  localDeviceSessionResponseSchema,
  localDeviceStatusSchema,
  localDeviceSummarySchema,
  localDirectoryAllowlistSummarySchema,
  reportLocalActionExecutionSchema,
  requestLocalActionSchema,
  syncLocalAuditSchema,
  validateLocalAllowlistDirectoryPath,
  verifyDeviceAccessSchema,
  verifyLocalConsentResponseSchema,
  verifyLocalConsentSchema,
} from './index';

describe('local-agent contracts', () => {
  describe('enums and pairing schemas', () => {
    it('validates capability, device status, action type, and action status enums', () => {
      for (const cap of [
        'read',
        'file_write',
        'run_tests',
        'install_package',
        'shell_command',
        'vm_manage',
      ]) {
        expect(localCapabilitySchema.parse(cap)).toBe(cap);
      }
      expect(() => localCapabilitySchema.parse('root_exec')).toThrow();

      for (const status of ['PENDING_PAIRING', 'ACTIVE', 'REVOKED', 'EXPIRED']) {
        expect(localDeviceStatusSchema.parse(status)).toBe(status);
      }

      for (const actionType of [
        'READ_FILE',
        'LIST_DIRECTORY',
        'GIT_STATUS',
        'FILE_WRITE',
        'RUN_TESTS',
        'INSTALL_PACKAGE',
        'SHELL_COMMAND',
      ]) {
        expect(localActionTypeSchema.parse(actionType)).toBe(actionType);
      }

      for (const actionStatus of [
        'PENDING_CONSENT',
        'APPROVED',
        'DENIED',
        'EXECUTED',
        'FAILED',
        'EXPIRED',
      ]) {
        expect(localActionStatusSchema.parse(actionStatus)).toBe(actionStatus);
      }
    });

    it('validates createPairingCodeSchema defaults and deduplicates capabilities', () => {
      const defaulted = createPairingCodeSchema.parse({
        deviceName: '  Workstation-1  ',
      });
      expect(defaulted).toEqual({
        deviceName: 'Workstation-1',
        capabilities: ['read'],
      });

      const deduped = createPairingCodeSchema.parse({
        deviceName: 'MacBook Pro',
        capabilities: ['read', 'file_write', 'read', 'run_tests', 'vm_manage'],
      });
      expect(deduped.capabilities).toEqual(['read', 'file_write', 'run_tests', 'vm_manage']);

      const allSix = createPairingCodeSchema.parse({
        deviceName: 'LabHost',
        capabilities: [
          'read',
          'file_write',
          'run_tests',
          'install_package',
          'shell_command',
          'vm_manage',
        ],
      });
      expect(allSix.capabilities).toHaveLength(6);

      expect(() =>
        createPairingCodeSchema.parse({ deviceName: 'DevBox', capabilities: [] }),
      ).toThrow();
      expect(() =>
        createPairingCodeSchema.parse({
          deviceName: 'DevBox',
          capabilities: [
            'read',
            'file_write',
            'run_tests',
            'install_package',
            'shell_command',
            'vm_manage',
            'read',
          ],
        }),
      ).toThrow();
    });

    it('validates exchangePairingCodeSchema loopback port bounds (1024..65535, default 4765)', () => {
      const parsed = exchangePairingCodeSchema.parse({
        pairingCode: 'atlas_pair_12345678',
        platform: 'windows',
        agentVersion: '0.1.0',
      });
      expect(parsed.loopbackPort).toBe(DEFAULT_LOCAL_AGENT_PORT);

      expect(
        exchangePairingCodeSchema.parse({
          pairingCode: 'atlas_pair_12345678',
          deviceName: 'Desktop',
          platform: 'linux',
          agentVersion: '0.1.0',
          loopbackPort: 65535,
        }).loopbackPort,
      ).toBe(65535);

      for (const badPort of [0, 80, 443, 1023, 65536]) {
        expect(() =>
          exchangePairingCodeSchema.parse({
            pairingCode: 'atlas_pair_12345678',
            platform: 'windows',
            agentVersion: '0.1.0',
            loopbackPort: badPort,
          }),
        ).toThrow();
      }
    });
  });

  describe('allowlist directory path validation', () => {
    it('accepts valid absolute POSIX and Windows drive directory paths', () => {
      expect(validateLocalAllowlistDirectoryPath('/Users/alice/workspace/atlas/')).toEqual({
        valid: true,
        normalizedPath: '/Users/alice/workspace/atlas',
      });
      expect(validateLocalAllowlistDirectoryPath('d:\\Code\\ATLAS\\')).toEqual({
        valid: true,
        normalizedPath: 'D:\\Code\\ATLAS',
      });
      expect(validateLocalAllowlistDirectoryPath('C:/projects/atlas')).toEqual({
        valid: true,
        normalizedPath: 'C:\\projects\\atlas',
      });
      expect(
        createAllowlistEntrySchema.parse({
          repositoryId: 'repo_1',
          localPath: 'D:\\Code\\ATLAS',
        }),
      ).toEqual({
        repositoryId: 'repo_1',
        localPath: 'D:\\Code\\ATLAS',
      });
    });

    it('rejects empty, relative, traversal .., root-only (/ or C:\\), UNC, and .git paths', () => {
      const invalidPaths = [
        '',
        '   ',
        '.',
        '..',
        'relative/repo',
        './relative/repo',
        '../escape',
        'C:relative\\repo',
        'C:',
        'C:\\',
        'C:/',
        '/',
        '///',
        '\\\\server\\share\\repo',
        '//server/share/repo',
        '\\\\.\\PhysicalDrive0',
        '\\\\?\\C:\\Code\\ATLAS',
        '/Users/alice/../etc',
        'C:\\Users\\alice\\..\\Windows',
        '/Users/alice/atlas/.git',
        'C:\\Code\\ATLAS\\.GIT\\hooks',
        '/Users/alice/atlas\0',
        '/Users/alice/atlas\n',
        '/Users/alice\\atlas',
      ];

      for (const candidate of invalidPaths) {
        const result = validateLocalAllowlistDirectoryPath(candidate);
        expect(result.valid, `Expected rejection for allowlist path: ${candidate}`).toBe(false);

        expect(() =>
          createAllowlistEntrySchema.parse({
            repositoryId: 'repo_1',
            localPath: candidate,
          }),
        ).toThrow();
      }
    });
  });

  describe('action request, consent, and audit sync schemas', () => {
    it('requires writeContent (<= 512 KiB) for FILE_WRITE and disallows it on other actions', () => {
      const validWrite = requestLocalActionSchema.parse({
        deviceId: 'dev_1',
        repositoryId: 'repo_1',
        actionType: 'FILE_WRITE',
        targetPath: 'src\\auth\\guard.ts',
        previewTitle: 'Update guard',
        previewDetail: 'Add null cookie guard',
        writeContent: 'export const ok = true;\n',
      });
      expect(validWrite.writeContent).toBe('export const ok = true;\n');

      expect(() =>
        requestLocalActionSchema.parse({
          deviceId: 'dev_1',
          repositoryId: 'repo_1',
          actionType: 'FILE_WRITE',
          targetPath: 'src/auth/guard.ts',
          previewTitle: 'Update guard',
          previewDetail: 'Missing content',
        }),
      ).toThrow();

      expect(() =>
        requestLocalActionSchema.parse({
          deviceId: 'dev_1',
          repositoryId: 'repo_1',
          actionType: 'FILE_WRITE',
          targetPath: 'src/auth/guard.ts',
          previewTitle: 'Oversized write',
          previewDetail: 'Too big',
          writeContent: 'é'.repeat(300000),
        }),
      ).toThrow();

      expect(
        requestLocalActionSchema.parse({
          deviceId: 'dev_1',
          repositoryId: 'repo_1',
          actionType: 'FILE_WRITE',
          targetPath: 'src/auth/guard.ts',
          previewTitle: 'Max write',
          previewDetail: 'Exact 512 KiB',
          writeContent: 'a'.repeat(MAX_LOCAL_WRITE_CONTENT_BYTES),
        }).writeContent?.length,
      ).toBe(MAX_LOCAL_WRITE_CONTENT_BYTES);

      expect(() =>
        requestLocalActionSchema.parse({
          deviceId: 'dev_1',
          repositoryId: 'repo_1',
          actionType: 'READ_FILE',
          targetPath: 'src/auth/guard.ts',
          previewTitle: 'Read file',
          previewDetail: 'Read',
          writeContent: 'unexpected',
        }),
      ).toThrow();
    });

    it('validates targetPath safety and bounded commandArgs on requestLocalActionSchema', () => {
      const runTests = requestLocalActionSchema.parse({
        deviceId: 'dev_1',
        repositoryId: 'repo_1',
        actionType: 'RUN_TESTS',
        targetPath: '.',
        previewTitle: 'Run vitest',
        previewDetail: 'Execute pnpm test',
        commandArgs: ['pnpm', 'test'],
      });
      expect(runTests.commandArgs).toEqual(['pnpm', 'test']);

      for (const fileAction of ['READ_FILE', 'FILE_WRITE'] as const) {
        expect(() =>
          requestLocalActionSchema.parse({
            deviceId: 'dev_1',
            repositoryId: 'repo_1',
            actionType: fileAction,
            targetPath: '.',
            previewTitle: 'Invalid dot target',
            previewDetail: 'Should reject dot',
            ...(fileAction === 'FILE_WRITE' ? { writeContent: 'x' } : {}),
          }),
        ).toThrow();
      }

      for (const badTarget of [
        '../secret.txt',
        '/etc/passwd',
        'C:\\Windows\\win.ini',
        '\\\\server\\share\\file.txt',
        '.git/config',
      ]) {
        expect(() =>
          requestLocalActionSchema.parse({
            deviceId: 'dev_1',
            repositoryId: 'repo_1',
            actionType: 'READ_FILE',
            targetPath: badTarget,
            previewTitle: 'Bad target',
            previewDetail: 'Should reject unsafe path',
          }),
        ).toThrow();
      }

      expect(() =>
        requestLocalActionSchema.parse({
          deviceId: 'dev_1',
          repositoryId: 'repo_1',
          actionType: 'RUN_TESTS',
          targetPath: '.',
          previewTitle: 'Too many args',
          previewDetail: 'Over 32 args',
          commandArgs: Array.from({ length: 33 }, (_, i) => `arg_${i}`),
        }),
      ).toThrow();

      expect(() =>
        requestLocalActionSchema.parse({
          deviceId: 'dev_1',
          repositoryId: 'repo_1',
          actionType: 'SHELL_COMMAND',
          targetPath: '.',
          previewTitle: 'Control char arg',
          previewDetail: 'Null byte in arg',
          commandArgs: ['echo', 'bad\0arg'],
        }),
      ).toThrow();
    });

    it('validates consent, decision, execution report, access verify, and audit sync schemas', () => {
      expect(decideLocalActionSchema.parse({ decision: 'approve', comment: ' LGTM ' })).toEqual({
        decision: 'approve',
        comment: 'LGTM',
      });
      expect(decideLocalActionSchema.parse({ decision: 'deny' })).toEqual({
        decision: 'deny',
      });

      const validSha256 = 'a'.repeat(64);
      expect(
        verifyLocalConsentSchema.parse({
          consentToken: 'atlas_consent_tok_1',
          previewSha256: validSha256,
        }),
      ).toEqual({
        consentToken: 'atlas_consent_tok_1',
        previewSha256: validSha256,
      });
      expect(
        verifyLocalConsentSchema.parse({
          consentToken: 'atlas_consent_tok_1',
          previewSha256: validSha256,
          allowlistId: 'alw_1',
          approvedRoot: 'D:\\Code\\ATLAS',
        }),
      ).toEqual({
        consentToken: 'atlas_consent_tok_1',
        previewSha256: validSha256,
        allowlistId: 'alw_1',
        approvedRoot: 'D:\\Code\\ATLAS',
      });
      expect(() =>
        verifyLocalConsentSchema.parse({
          consentToken: 'atlas_consent_tok_1',
          previewSha256: 'short',
        }),
      ).toThrow();

      expect(
        reportLocalActionExecutionSchema.parse({
          consentToken: 'atlas_consent_tok_1',
          previewSha256: validSha256,
          exitCode: 0,
          summary: 'All 12 tests passed',
        }),
      ).toEqual({
        consentToken: 'atlas_consent_tok_1',
        previewSha256: validSha256,
        executionStatus: 'EXECUTED',
        exitCode: 0,
        summary: 'All 12 tests passed',
      });

      expect(listLocalActionsQuerySchema.parse({})).toEqual({ limit: 50 });
      expect(verifyDeviceAccessSchema.parse({ repositoryId: 'repo_1' })).toEqual({
        repositoryId: 'repo_1',
      });

      expect(
        syncLocalAuditSchema.parse({
          events: [
            {
              eventType: 'fs.read',
              actionType: 'READ_FILE',
              targetPath: 'src/main.ts',
              allowed: true,
              timestamp: '2026-12-19T02:00:00.000Z',
            },
          ],
        }).events,
      ).toHaveLength(1);
    });

    it('validates all Local Agent response summary schemas without exposing hash fields', () => {
      const now = '2026-12-19T02:00:00.000Z';
      const device = localDeviceSummarySchema.parse({
        id: 'dev_1',
        workspaceId: 'ws_1',
        pairedByUserId: 'usr_1',
        deviceName: 'Win11-Dev',
        platform: 'windows',
        agentVersion: '0.1.0',
        loopbackPort: 4765,
        status: 'ACTIVE',
        tokenPrefix: 'atlas_dev_ab12',
        tokenExpiresAt: now,
        capabilities: ['read', 'file_write'],
        lastSeenAt: now,
        revokedAt: null,
        revokedByUserId: null,
        createdAt: now,
        updatedAt: now,
      });

      expect(
        createPairingCodeResponseSchema.parse({
          pairingId: 'pair_1',
          workspaceId: 'ws_1',
          deviceName: 'Win11-Dev',
          capabilities: ['read', 'file_write'],
          pairingCode: 'atlas_pair_secret_once',
          expiresAt: now,
          createdAt: now,
        }).pairingId,
      ).toBe('pair_1');

      expect(
        exchangePairingCodeResponseSchema.parse({
          device,
          deviceToken: 'atlas_dev_secret_once',
          expiresAt: now,
        }).device.id,
      ).toBe('dev_1');

      const allowlist = localDirectoryAllowlistSummarySchema.parse({
        id: 'alw_1',
        workspaceId: 'ws_1',
        deviceId: 'dev_1',
        repositoryId: 'repo_1',
        localPath: 'D:\\Code\\ATLAS',
        approvedByUserId: 'usr_1',
        revokedAt: null,
        createdAt: now,
        updatedAt: now,
      });

      const action = localAgentActionRequestSummarySchema.parse({
        id: 'act_1',
        workspaceId: 'ws_1',
        deviceId: 'dev_1',
        repositoryId: 'repo_1',
        allowlistId: 'alw_1',
        approvedRoot: 'D:\\Code\\ATLAS',
        requestedByUserId: 'usr_1',
        actionType: 'FILE_WRITE',
        targetPath: 'src/index.ts',
        previewTitle: 'Write src/index.ts',
        previewDetail: 'Update export',
        previewSha256: 'b'.repeat(64),
        commandArgs: [],
        writeContent: 'export const x = 1;',
        status: 'APPROVED',
        consentedByUserId: 'usr_1',
        consentedAt: now,
        expiresAt: now,
        executedAt: null,
        executionExitCode: null,
        executionSummary: null,
        createdAt: now,
        updatedAt: now,
      });

      expect(
        decideLocalActionResponseSchema.parse({
          action,
          consentToken: 'atlas_consent_once',
        }).consentToken,
      ).toBe('atlas_consent_once');

      expect(
        localDeviceSessionResponseSchema.parse({
          device,
          allowlists: [allowlist],
          capabilities: ['read', 'file_write'],
        }).allowlists,
      ).toHaveLength(1);

      expect(
        verifyLocalConsentResponseSchema.parse({
          approved: true,
          action,
        }).approved,
      ).toBe(true);

      expect(listLocalDevicesResponseSchema.parse({ items: [device], total: 1 }).total).toBe(1);
      expect(listLocalAllowlistResponseSchema.parse({ items: [allowlist], total: 1 }).total).toBe(
        1,
      );
      expect(listLocalActionsResponseSchema.parse({ items: [action], total: 1 }).total).toBe(1);

      expect(
        localAgentActionRequestSummarySchema.parse({
          ...action,
          allowlistId: null,
          approvedRoot: null,
        }).allowlistId,
      ).toBeNull();
    });
  });
});
