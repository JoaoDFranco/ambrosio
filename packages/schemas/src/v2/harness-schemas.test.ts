// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { HARNESS_KINDS } from '../common';
import {
  HARNESS_DESCRIPTORS,
  HarnessArtifactBundleSchema,
  HarnessDescriptorSchema,
  HarnessMountSchema,
  HarnessProbeResultSchema,
  HarnessTurnOutcomeSchema,
  HarnessTurnRequestSchema,
} from './harness-schemas';

const HASH = `sha256:${'a'.repeat(64)}`;

const MOUNT = {
  runId: 'run-1',
  stepId: 'step-1',
  mountRelativeDir: 'workspaces/acme/runs/run-1/harness-mount',
  readOnlyMounts: [{ label: 'repo_shadow', relativePath: 'workspaces/acme/shadow' }],
} as const;

const TURN = {
  runId: 'run-1',
  stepId: 'step-1',
  harness: 'claude-code',
  modelRole: 'opus_max',
  modelFamily: { familyId: 'anthropic-claude', kind: 'frontier_cloud' },
  reasoningTier: 'max',
  planHash: HASH,
  policyBundleHash: HASH,
  brainWatermark: 4,
  mount: MOUNT,
  toolPolicy: {
    version: 1,
    runId: 'run-1',
    stepId: 'step-1',
    shell: { allow: [], deny: [] },
    mcp: { allow: [] },
    network: false,
    writeRoots: [],
    forbiddenFlags: [],
  },
  airgapped: false,
} as const;

describe('harness descriptors', () => {
  it('provides one valid descriptor for every harness kind', () => {
    for (const kind of HARNESS_KINDS) {
      const descriptor = HARNESS_DESCRIPTORS[kind];
      expect(descriptor.kind).toBe(kind);
      expect(Value.Check(HarnessDescriptorSchema, descriptor)).toBe(true);
    }
  });
});

describe('harness probe result', () => {
  const probe = {
    kind: 'codex',
    binaryFound: true,
    version: '1.2.3',
    versionCompatible: true,
    authReady: false,
    checkedAt: '2026-01-15T09:30:00Z',
  };

  it('accepts readiness booleans', () => {
    expect(Value.Check(HarnessProbeResultSchema, probe)).toBe(true);
  });

  it('rejects an extra credential property', () => {
    expect(Value.Check(HarnessProbeResultSchema, { ...probe, apiKey: 'secret' })).toBe(false);
  });
});

describe('artifact IR', () => {
  it('accepts a bundle with one rule artifact', () => {
    const bundle = {
      artifacts: [
        {
          kind: 'rule',
          name: 'house-style',
          sourceHarness: 'cursor',
          sourcePath: '.cursor/rules/house-style.mdc',
          frontmatter: { alwaysApply: 'true' },
          body: 'Keep it short.',
          appliesTo: ['**/*.ts'],
          contentSha256: HASH,
        },
      ],
      bundleSha256: HASH,
    };
    expect(Value.Check(HarnessArtifactBundleSchema, bundle)).toBe(true);
    expect(Value.Check(HarnessArtifactBundleSchema, structuredClone(bundle))).toBe(true);
  });

  it('rejects an artifact with an absolute source path', () => {
    const bundle = {
      artifacts: [
        {
          kind: 'skill',
          name: 'x1',
          sourceHarness: 'cursor',
          sourcePath: '/etc/passwd',
          frontmatter: {},
          body: '',
          appliesTo: [],
          contentSha256: HASH,
        },
      ],
      bundleSha256: HASH,
    };
    expect(Value.Check(HarnessArtifactBundleSchema, bundle)).toBe(false);
  });
});

describe('harness mount', () => {
  it('accepts workspace-relative directories', () => {
    expect(Value.Check(HarnessMountSchema, MOUNT)).toBe(true);
  });

  it('rejects an absolute mount directory', () => {
    expect(Value.Check(HarnessMountSchema, { ...MOUNT, mountRelativeDir: '/tmp/mount' })).toBe(
      false,
    );
  });

  it('rejects a parent-directory segment in any mount path', () => {
    expect(Value.Check(HarnessMountSchema, { ...MOUNT, mountRelativeDir: 'a/../b' })).toBe(false);
    expect(
      Value.Check(HarnessMountSchema, {
        ...MOUNT,
        readOnlyMounts: [{ label: 'hooks', relativePath: '../escape' }],
      }),
    ).toBe(false);
  });
});

describe('harness turn contracts', () => {
  it('round-trips a turn request through JSON', () => {
    const roundTripped: unknown = JSON.parse(JSON.stringify(TURN));
    expect(Value.Check(HarnessTurnRequestSchema, roundTripped)).toBe(true);
  });

  it('rejects a turn request with a negative brain watermark', () => {
    expect(Value.Check(HarnessTurnRequestSchema, { ...TURN, brainWatermark: -1 })).toBe(false);
  });

  it('accepts every outcome status and rejects unknown ones', () => {
    for (const status of ['succeeded', 'failed', 'cancelled', 'blocked_by_cage']) {
      expect(
        Value.Check(HarnessTurnOutcomeSchema, {
          status,
          exitCode: 0,
          artifacts: [{ path: 'out/a.md', sha256: HASH }],
          cageViolations: [],
        }),
      ).toBe(true);
    }
    expect(
      Value.Check(HarnessTurnOutcomeSchema, {
        status: 'lost',
        exitCode: 0,
        artifacts: [],
        cageViolations: [],
      }),
    ).toBe(false);
  });
});
