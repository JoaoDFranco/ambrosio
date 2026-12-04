// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { lintPacks } from './lint';
import { validatePackManifest } from './pack';

const validOrgManifest = {
  apiVersion: 'ambrosio/v1',
  kind: 'Pack',
  metadata: { id: 'example-org', version: '0.1.0', visibility: 'private' },
  spec: {
    requires: { ambrosio: '>=1.0.0' },
    dependsOn: ['core@^1'],
    layer: 'org',
    locked: ['policies.externalWrites.requireApproval', 'policies.classification.blockRestricted'],
    contents: ['flavours', 'workflows', 'policies.yaml'],
  },
};

describe('validatePackManifest', () => {
  it('accepts a valid organisation manifest with locked keys', () => {
    const result = validatePackManifest(validOrgManifest);
    expect(result.ok).toBe(true);
  });

  it('rejects a manifest without apiVersion and reports JSON paths', () => {
    const withoutApiVersion = { ...validOrgManifest } as Record<string, unknown>;
    delete withoutApiVersion['apiVersion'];
    const result = validatePackManifest(withoutApiVersion);
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    const issues = result.error.details?.issues;
    expect(Array.isArray(issues)).toBe(true);
    expect(
      (issues as Array<{ path: string }>).some((issue) => issue.path.includes('apiVersion')),
    ).toBe(true);
  });

  it('rejects an invalid semver in metadata.version with paths', () => {
    const result = validatePackManifest({
      ...validOrgManifest,
      metadata: { ...validOrgManifest.metadata, version: 'not-semver' },
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    const issues = result.error.details?.issues;
    expect(Array.isArray(issues)).toBe(true);
    expect(
      (issues as Array<{ path: string }>).some((issue) => issue.path.includes('version')),
    ).toBe(true);
  });

  it('reports locked-key-violation for a personal manifest that declares locked keys', () => {
    const manifest = {
      apiVersion: 'ambrosio/v1',
      kind: 'Pack',
      metadata: { id: 'me', version: '0.0.1', visibility: 'private' },
      spec: {
        requires: { ambrosio: '>=1.0.0' },
        dependsOn: [],
        layer: 'personal',
        locked: ['policies.externalWrites.requireApproval'],
        contents: ['policies.yaml'],
      },
    };
    const validated = validatePackManifest(manifest);
    expect(validated.ok).toBe(true);
    if (!validated.ok) {
      return;
    }
    const report = lintPacks([{ manifest: validated.value, files: [] }]);
    expect(report.issues.some((issue) => issue.rule === 'locked-key-violation')).toBe(true);
  });
});
