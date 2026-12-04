// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import {
  ImportPackRequest,
  LintPacksQuery,
  PackLintResponse,
  PacksResponse,
  PolicyBundleResponse,
} from './packs';

const sha256 = `sha256:${'e'.repeat(64)}`;

describe('packs API schemas', () => {
  it('PacksResponse items include install metadata and content hash', () => {
    expect(
      Value.Check(PacksResponse, {
        items: [
          {
            id: 'core',
            version: '1.0.0',
            layer: 'core',
            visibility: 'public',
            source: 'path:/packs/core',
            hash: sha256,
            trusted: true,
            installedAt: '2026-03-28T12:00:00Z',
          },
        ],
      }),
    ).toBe(true);
  });

  it('ImportPackRequest accepts path and archive sources without commit', () => {
    expect(Value.Check(ImportPackRequest, { source: { kind: 'path', ref: '/tmp/pack' } })).toBe(
      true,
    );
    expect(
      Value.Check(ImportPackRequest, { source: { kind: 'archive', ref: '/tmp/pack.tgz' } }),
    ).toBe(true);
  });

  it('PackLintResponse accepts error and warning severities only', () => {
    expect(
      Value.Check(PackLintResponse, {
        ok: false,
        issues: [
          {
            path: 'pack.yaml',
            severity: 'error',
            rule: 'semver',
            message: 'invalid version',
          },
          {
            path: 'models.yaml',
            severity: 'warning',
            rule: 'duplicate-key',
            message: 'duplicate job profile',
          },
        ],
      }),
    ).toBe(true);
    expect(
      Value.Check(PackLintResponse, {
        ok: true,
        issues: [{ path: 'x', severity: 'info', rule: 'r', message: 'm' }],
      }),
    ).toBe(false);
  });

  it('LintPacksQuery allows an omitted path and rejects empty path strings', () => {
    expect(Value.Check(LintPacksQuery, {})).toBe(true);
    expect(Value.Check(LintPacksQuery, { path: '/packs/core' })).toBe(true);
    expect(Value.Check(LintPacksQuery, { path: '' })).toBe(false);
  });

  it('PolicyBundleResponse accepts a valid PolicyBundle document', () => {
    expect(
      Value.Check(PolicyBundleResponse, {
        bundleHash: sha256,
        rules: ['no-secrets-in-logs'],
        brainlifts: ['core.policy.feature-flags@r1'],
        conventions: ['typescript-strict'],
      }),
    ).toBe(true);
  });
});
