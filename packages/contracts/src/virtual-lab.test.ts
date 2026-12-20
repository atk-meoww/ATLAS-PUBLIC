import { describe, expect, it } from 'vitest';
import {
  VIRTUAL_LAB_NAME_PATTERN,
  confirmVirtualLabBridgedSchema,
  createVirtualLabActionSchema,
  createVirtualLabPlanSchema,
  createVirtualLabSnapshotSchema,
  decideVirtualLabActionResponseSchema,
  decideVirtualLabActionSchema,
  kaliOfficialGuidanceResponseSchema,
  listVirtualLabActionsQuerySchema,
  listVirtualLabActionsResponseSchema,
  listVirtualLabPlansQuerySchema,
  listVirtualLabPlansResponseSchema,
  listVirtualLabSnapshotsResponseSchema,
  verifyVirtualLabConsentResponseSchema,
  virtualLabActionRequestSummarySchema,
  virtualLabActionStatusSchema,
  virtualLabActionTypeSchema,
  virtualLabDeviceCompleteActionSchema,
  virtualLabDeviceVerifyConsentSchema,
  virtualLabHostResourcesRequestSchema,
  virtualLabHostResourcesResponseSchema,
  virtualLabNetworkModeSchema,
  virtualLabPreviewHashInputSchema,
  virtualLabSafeNetworkModeSchema,
  virtualLabSha256VerifyResponseSchema,
  virtualLabSnapshotSummarySchema,
  virtualLabVerifySha256RequestSchema,
  virtualLabVmPlanDetailSchema,
  virtualLabVmPlanSummarySchema,
  virtualLabVmStatusSchema,
} from './index';

describe('virtual-lab contracts', () => {
  it('validates Virtual Lab enum schemas', () => {
    for (const mode of ['NAT', 'HOST_ONLY', 'INTERNAL', 'BRIDGED']) {
      expect(virtualLabNetworkModeSchema.parse(mode)).toBe(mode);
    }
    for (const safeMode of ['NAT', 'HOST_ONLY', 'INTERNAL']) {
      expect(virtualLabSafeNetworkModeSchema.parse(safeMode)).toBe(safeMode);
    }
    expect(() => virtualLabSafeNetworkModeSchema.parse('BRIDGED')).toThrow();

    for (const status of [
      'DRAFT',
      'PROVISIONING',
      'READY',
      'RUNNING',
      'STOPPED',
      'ERROR',
      'DELETED',
    ]) {
      expect(virtualLabVmStatusSchema.parse(status)).toBe(status);
    }

    for (const actionType of [
      'CREATE_VM',
      'CREATE_SNAPSHOT',
      'MODIFY_VM',
      'START_VM',
      'STOP_VM',
      'DELETE_VM',
    ]) {
      expect(virtualLabActionTypeSchema.parse(actionType)).toBe(actionType);
    }

    for (const actionStatus of [
      'PENDING_CONSENT',
      'APPROVED',
      'DENIED',
      'EXECUTED',
      'FAILED',
      'EXPIRED',
    ]) {
      expect(virtualLabActionStatusSchema.parse(actionStatus)).toBe(actionStatus);
    }
  });

  it('defaults createVirtualLabPlanSchema to NAT, enforces bounded specs, and rejects BRIDGED or flag-like vmName', () => {
    const defaulted = createVirtualLabPlanSchema.parse({
      name: '  Kali Lab  ',
      vmName: 'kali-lab.01',
    });
    expect(defaulted).toEqual({
      name: 'Kali Lab',
      vmName: 'kali-lab.01',
      guestOs: 'Debian_64',
      cpuCount: 2,
      memoryMb: 4096,
      diskGb: 40,
      networkMode: 'NAT',
    });

    for (const safeMode of ['HOST_ONLY', 'INTERNAL'] as const) {
      expect(
        createVirtualLabPlanSchema.parse({
          name: 'Isolated VM',
          vmName: 'isolated_vm',
          networkMode: safeMode,
        }).networkMode,
      ).toBe(safeMode);
    }

    expect(() =>
      createVirtualLabPlanSchema.parse({
        name: 'Unsafe Bridged VM',
        vmName: 'kali-bridged',
        networkMode: 'BRIDGED',
      }),
    ).toThrow();

    for (const badVmName of [
      '--delete',
      '-v',
      '.hidden',
      'vm name',
      'vm;rm',
      'vm/path',
      'a'.repeat(64),
    ]) {
      expect(VIRTUAL_LAB_NAME_PATTERN.test(badVmName)).toBe(false);
      expect(() =>
        createVirtualLabPlanSchema.parse({
          name: 'Invalid VM',
          vmName: badVmName,
        }),
      ).toThrow();
    }

    expect(() =>
      createVirtualLabPlanSchema.parse({ name: 'Zero CPU', vmName: 'vm1', cpuCount: 0 }),
    ).toThrow();
    expect(() =>
      createVirtualLabPlanSchema.parse({ name: 'Too many CPUs', vmName: 'vm1', cpuCount: 17 }),
    ).toThrow();
    expect(() =>
      createVirtualLabPlanSchema.parse({ name: 'Low RAM', vmName: 'vm1', memoryMb: 256 }),
    ).toThrow();
    expect(() =>
      createVirtualLabPlanSchema.parse({ name: 'Too much RAM', vmName: 'vm1', memoryMb: 65537 }),
    ).toThrow();
    expect(() =>
      createVirtualLabPlanSchema.parse({ name: 'Tiny disk', vmName: 'vm1', diskGb: 9 }),
    ).toThrow();
    expect(() =>
      createVirtualLabPlanSchema.parse({ name: 'Huge disk', vmName: 'vm1', diskGb: 2049 }),
    ).toThrow();
  });

  it('requires dual explicit booleans for confirmVirtualLabBridgedSchema', () => {
    expect(
      confirmVirtualLabBridgedSchema.parse({
        confirmBridged: true,
        acknowledgeWarning: true,
      }),
    ).toEqual({
      confirmBridged: true,
      acknowledgeWarning: true,
    });

    expect(() =>
      confirmVirtualLabBridgedSchema.parse({
        confirmBridged: true,
        acknowledgeWarning: false,
      }),
    ).toThrow();
    expect(() =>
      confirmVirtualLabBridgedSchema.parse({
        confirmBridged: false,
        acknowledgeWarning: true,
      }),
    ).toThrow();
  });

  it('validates snapshot, action creation, decision, and query schemas', () => {
    expect(
      createVirtualLabSnapshotSchema.parse({
        snapshotName: 'pre-modify-01',
        description: '  Baseline snapshot  ',
      }),
    ).toEqual({
      snapshotName: 'pre-modify-01',
      description: 'Baseline snapshot',
    });

    expect(() =>
      createVirtualLabSnapshotSchema.parse({
        snapshotName: '--help',
      }),
    ).toThrow();

    expect(
      createVirtualLabActionSchema.parse({
        planId: 'plan_1',
        deviceId: 'dev_1',
        actionType: 'CREATE_VM',
      }),
    ).toEqual({
      planId: 'plan_1',
      deviceId: 'dev_1',
      actionType: 'CREATE_VM',
    });

    expect(
      createVirtualLabActionSchema.parse({
        planId: 'plan_1',
        deviceId: 'dev_1',
        actionType: 'CREATE_SNAPSHOT',
        snapshotName: 'before-upgrade',
      }).snapshotName,
    ).toBe('before-upgrade');

    expect(() =>
      createVirtualLabActionSchema.parse({
        planId: 'plan_1',
        deviceId: 'dev_1',
        actionType: 'CREATE_SNAPSHOT',
      }),
    ).toThrow();

    expect(() =>
      createVirtualLabActionSchema.parse({
        planId: 'plan_1',
        deviceId: 'dev_1',
        actionType: 'START_VM',
        snapshotName: 'unexpected',
      }),
    ).toThrow();

    expect(
      createVirtualLabActionSchema.parse({
        planId: 'plan_1',
        deviceId: 'dev_1',
        actionType: 'MODIFY_VM',
        modifySpecs: { cpuCount: 4, memoryMb: 8192 },
      }).modifySpecs,
    ).toEqual({ cpuCount: 4, memoryMb: 8192 });

    expect(() =>
      createVirtualLabActionSchema.parse({
        planId: 'plan_1',
        deviceId: 'dev_1',
        actionType: 'MODIFY_VM',
      }),
    ).toThrow();

    expect(() =>
      createVirtualLabActionSchema.parse({
        planId: 'plan_1',
        deviceId: 'dev_1',
        actionType: 'MODIFY_VM',
        modifySpecs: {},
      }),
    ).toThrow();

    expect(decideVirtualLabActionSchema.parse({ decision: 'approve', reason: ' LGTM ' })).toEqual({
      decision: 'approve',
      reason: 'LGTM',
    });
    expect(decideVirtualLabActionSchema.parse({ decision: 'deny' })).toEqual({
      decision: 'deny',
    });

    expect(listVirtualLabPlansQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(listVirtualLabActionsQuerySchema.parse({ status: '' })).toEqual({ limit: 50 });
  });

  it('validates device consent, completion, canonical preview hash input, host resources, and sha256 verification schemas', () => {
    const validSha256 = 'a'.repeat(64);
    expect(
      virtualLabDeviceVerifyConsentSchema.parse({
        consentToken: 'atlas_vl_con_1234',
        previewSha256: validSha256,
      }),
    ).toEqual({
      consentToken: 'atlas_vl_con_1234',
      previewSha256: validSha256,
    });
    expect(() =>
      virtualLabDeviceVerifyConsentSchema.parse({
        consentToken: 'atlas_vl_con_1234',
        previewSha256: 'bad',
      }),
    ).toThrow();

    expect(
      virtualLabDeviceCompleteActionSchema.parse({
        consentToken: 'atlas_vl_con_1234',
        previewSha256: validSha256,
        exitCode: 0,
        stdout: 'VM created',
      }),
    ).toEqual({
      consentToken: 'atlas_vl_con_1234',
      previewSha256: validSha256,
      executionStatus: 'EXECUTED',
      exitCode: 0,
      stdout: 'VM created',
    });

    expect(
      virtualLabPreviewHashInputSchema.parse({
        actionType: 'CREATE_VM',
        planId: 'plan_1',
        vmName: 'kali-lab',
        networkMode: 'NAT',
        commandArgs: ['createvm', '--name', 'kali-lab'],
      }).commandArgs,
    ).toHaveLength(3);

    expect(virtualLabHostResourcesRequestSchema.parse({})).toEqual({});
    expect(
      virtualLabVerifySha256RequestSchema.parse({
        filePath: 'kali-linux-2025.4-installer-amd64.iso',
        expectedSha256: 'A'.repeat(64),
      }),
    ).toEqual({
      filePath: 'kali-linux-2025.4-installer-amd64.iso',
      expectedSha256: 'a'.repeat(64),
    });
    expect(() =>
      virtualLabVerifySha256RequestSchema.parse({
        filePath: 'kali.iso',
        expectedSha256: 'not-hex',
      }),
    ).toThrow();
  });

  it('validates Virtual Lab response summary schemas without exposing consentTokenHash', () => {
    const now = '2026-12-20T00:00:00.000Z';
    const plan = virtualLabVmPlanSummarySchema.parse({
      id: 'plan_1',
      workspaceId: 'ws_1',
      createdByUserId: 'usr_1',
      name: 'Kali Security Lab',
      vmName: 'kali-lab-01',
      guestOs: 'Debian_64',
      cpuCount: 2,
      memoryMb: 4096,
      diskGb: 40,
      networkMode: 'NAT',
      status: 'DRAFT',
      bridgedWarningAccepted: false,
      bridgedConfirmedByUserId: null,
      bridgedConfirmedAt: null,
      lastHypervisorCheckAt: null,
      notes: null,
      createdAt: now,
      updatedAt: now,
    });

    const snapshot = virtualLabSnapshotSummarySchema.parse({
      id: 'snap_1',
      workspaceId: 'ws_1',
      planId: 'plan_1',
      snapshotName: 'baseline-01',
      description: 'Initial clean snapshot',
      createdByUserId: 'usr_1',
      actionRequestId: null,
      createdAt: now,
    });

    const action = virtualLabActionRequestSummarySchema.parse({
      id: 'vact_1',
      workspaceId: 'ws_1',
      planId: 'plan_1',
      deviceId: 'dev_1',
      requestedByUserId: 'usr_1',
      actionType: 'CREATE_VM',
      status: 'APPROVED',
      commandArgs: ['createvm', '--name', 'kali-lab-01', '--ostype', 'Debian_64', '--register'],
      previewText: 'VBoxManage createvm --name kali-lab-01 --ostype Debian_64 --register',
      previewSha256: 'b'.repeat(64),
      consentExpiresAt: now,
      decidedByUserId: 'usr_1',
      decidedAt: now,
      decisionReason: 'Approved',
      executedAt: null,
      exitCode: null,
      stdout: null,
      stderr: null,
      errorMessage: null,
      snapshotId: null,
      createdAt: now,
      updatedAt: now,
    });

    expect(
      virtualLabVmPlanDetailSchema.parse({
        plan,
        snapshots: [snapshot],
        actions: [action],
      }).plan.id,
    ).toBe('plan_1');
    expect(listVirtualLabPlansResponseSchema.parse({ items: [plan], total: 1 }).total).toBe(1);
    expect(listVirtualLabSnapshotsResponseSchema.parse({ items: [snapshot], total: 1 }).total).toBe(
      1,
    );
    expect(listVirtualLabActionsResponseSchema.parse({ items: [action], total: 1 }).total).toBe(1);
    expect(
      decideVirtualLabActionResponseSchema.parse({ action, consentToken: 'atlas_vl_con_once' })
        .consentToken,
    ).toBe('atlas_vl_con_once');
    expect(
      verifyVirtualLabConsentResponseSchema.parse({
        approved: true,
        action,
        plan,
        snapshotCount: 1,
      }).snapshotCount,
    ).toBe(1);

    expect(
      kaliOfficialGuidanceResponseSchema.parse({
        officialLinks: [
          {
            label: 'Official Kali Downloads',
            url: 'https://www.kali.org/get-kali/',
            purpose: 'Official Kali installer and VM images',
          },
        ],
        checksumVerificationSteps: ['Download SHA256SUMS from the official Kali mirror.'],
        gpgSignatureVerificationSteps: [
          'Verify SHA256SUMS.gpg using the official Kali archive key.',
        ],
        securityNotice: 'Never trust unverified mirrors or hardcoded checksums.',
      }).officialLinks,
    ).toHaveLength(1);

    expect(
      virtualLabHostResourcesResponseSchema.parse({
        platform: 'win32',
        cpuCores: 8,
        totalMemoryMb: 16384,
        availableMemoryMb: 8192,
        freeDiskGb: 120.5,
        totalDiskGb: 512,
        hypervisor: {
          virtualBoxAvailable: false,
          vboxManagePath: null,
          vboxManageVersion: null,
          hyperVAvailable: false,
          hyperVStatus: 'Not detected',
        },
        warnings: ['VirtualBox (VBoxManage) is not available on PATH.'],
        checkedAt: now,
      }).warnings,
    ).toHaveLength(1);

    expect(
      virtualLabSha256VerifyResponseSchema.parse({
        filePath: 'kali.iso',
        sizeBytes: 1024,
        actualSha256: 'c'.repeat(64),
        expectedSha256: 'c'.repeat(64),
        matches: true,
      }).matches,
    ).toBe(true);
  });
});
