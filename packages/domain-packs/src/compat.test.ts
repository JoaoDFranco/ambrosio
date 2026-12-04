// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { checkPackCompat, parseSemver, satisfies, type InstalledPack } from './compat';

function expectSatisfies(version: string, range: string, expected: boolean): void {
  const result = satisfies(version, range);
  expect(result.ok).toBe(true);
  if (!result.ok) {
    return;
  }
  expect(result.value).toBe(expected);
}

function expectUnsupportedRange(version: string, range: string): void {
  const result = satisfies(version, range);
  expect(result.ok).toBe(false);
  if (result.ok) {
    return;
  }
  expect(result.error.code).toBe('unsupported');
}

describe('parseSemver and satisfies', () => {
  it('matches comparator, caret, tilde, compound and alternative ranges', () => {
    expectSatisfies('1.2.3', '>=1.0.0', true);
    expectSatisfies('1.2.3', '^1', true);
    expectSatisfies('1.2.4', '~1.2', true);
    expectSatisfies('1.5.0', '>=1.0.0 <2.0.0', true);
    expectSatisfies('2.0.0', '>=1.0.0 || >=2.0.0', true);
    expectSatisfies('0.2.4', '^0.2.3', true);
    const parsed = parseSemver('1.0.0');
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.major).toBe(1);
    }
  });

  it('rejects versions outside caret and tilde upper bounds', () => {
    expectSatisfies('2.0.0', '^1', false);
    expectSatisfies('0.3.0', '^0.2.3', false);
    expectSatisfies('1.3.0', '~1.2', false);
    expectSatisfies('1.3.0', '~1.2.3', false);
  });

  it('applies caret and tilde bounds at 0.x', () => {
    expectSatisfies('0.0.3', '^0.0.3', true);
    expectSatisfies('0.0.4', '^0.0.3', false);
    expectSatisfies('0.0.9', '^0.0', true);
    expectSatisfies('0.1.0', '^0.0', false);
    expectSatisfies('0.9.9', '^0', true);
    expectSatisfies('1.0.0', '^0', false);
    expectSatisfies('0.2.9', '~0.2.3', true);
    expectSatisfies('0.2.2', '~0.2.3', false);
    expectSatisfies('0.3.0', '~0.2.3', false);
    expectSatisfies('0.9.9', '~0', true);
    expectSatisfies('1.0.0', '~0', false);
  });

  it('rejects malformed caret and tilde components', () => {
    expectUnsupportedRange('10.0.0', '^1e1');
    expectUnsupportedRange('1.0.0', '^01');
    expectUnsupportedRange('1.0.0', '^0x1');
    expectUnsupportedRange('0.5.0', '^-1');
    expectUnsupportedRange('1.0.0', '~0x1');
    expectUnsupportedRange('1.0.0', '~1.');
  });

  it('applies the prerelease tuple rule across every clause of one alternative', () => {
    expectSatisfies('1.0.0-beta.2', '>=1.0.0-beta.1 <2.0.0', true);
    expectSatisfies('1.0.0-beta.2', '>=1.0.0 <2.0.0', false);
    expectSatisfies('1.0.0-beta.2', '>=1.0.0-beta.3 <2.0.0', false);
    expectSatisfies('1.0.0-beta.2', '>=2.0.0 || >=1.0.0-beta.1 <2.0.0', true);
  });

  it('evaluates comparator boundaries', () => {
    expectSatisfies('2.0.0', '>1.0.0', true);
    expectSatisfies('1.0.0', '>1.0.0', false);
    expectSatisfies('1.0.0', '>=1.0.0', true);
    expectSatisfies('0.9.9', '>=1.0.0', false);
    expectSatisfies('1.0.0', '<2.0.0', true);
    expectSatisfies('2.0.0', '<2.0.0', false);
    expectSatisfies('2.0.0', '<=2.0.0', true);
    expectSatisfies('2.0.1', '<=2.0.0', false);
  });

  it('applies prerelease rules against comparators on the same tuple', () => {
    expectSatisfies('1.0.0-beta', '>=1.0.0-beta', true);
    expectSatisfies('2.0.0-beta', '>=1.0.0-beta', false);
    expectSatisfies('1.0.0', '>=1.0.0-beta', true);
  });

  it('returns unsupported for unparsable or partial ranges', () => {
    const result = satisfies('1.0.0', 'not-a-range');
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('unsupported');
    expectUnsupportedRange('1.0.0', '');
    expectUnsupportedRange('1.0.0', '||');
    expectUnsupportedRange('5.0.0', '>=1.0.0 <2');
    expectUnsupportedRange('5.0.0', '>=1.0.0 garbage');
    expectUnsupportedRange('1.0.0', '^');
    expectUnsupportedRange('1.0.0', '~');
    expectUnsupportedRange('1.0.0', '^1.2.3.4');
  });
});

describe('checkPackCompat', () => {
  const manifest = {
    apiVersion: 'ambrosio/v1' as const,
    kind: 'Pack' as const,
    metadata: { id: 'example-org', version: '0.1.0', visibility: 'private' as const },
    spec: {
      requires: { ambrosio: '>=1.0.0' },
      dependsOn: ['core@^1'],
      layer: 'org' as const,
      locked: [],
      contents: ['flavours'],
    },
  };

  it('reports incompatible-core when the running core does not satisfy requires.ambrosio', () => {
    const installed: InstalledPack[] = [{ id: 'core', version: '1.0.0' }];
    const issues = checkPackCompat(manifest, '0.9.0', installed);
    expect(issues.some((issue) => issue.rule === 'incompatible-core')).toBe(true);
  });

  it('reports unresolved-dependency when dependsOn is not satisfied', () => {
    const issues = checkPackCompat(manifest, '1.0.0', []);
    expect(issues.some((issue) => issue.rule === 'unresolved-dependency')).toBe(true);
  });

  it('reports incompatible-core when requires.ambrosio is malformed', () => {
    const malformed = {
      ...manifest,
      spec: { ...manifest.spec, requires: { ambrosio: '>=1.0.0 <2' }, dependsOn: [] },
    };
    const issues = checkPackCompat(malformed, '1.5.0', []);
    expect(issues.filter((issue) => issue.rule === 'incompatible-core')).toHaveLength(1);
  });

  it('reports unresolved-dependency when a dependsOn range is malformed', () => {
    const malformed = { ...manifest, spec: { ...manifest.spec, dependsOn: ['core@^1.2.3.4'] } };
    const issues = checkPackCompat(malformed, '1.0.0', [{ id: 'core', version: '1.0.0' }]);
    expect(issues.filter((issue) => issue.rule === 'unresolved-dependency')).toHaveLength(1);
  });

  it('skips the core range check when the core version is not supplied', () => {
    const issues = checkPackCompat(manifest, undefined, [{ id: 'core', version: '1.0.0' }]);
    expect(issues).toHaveLength(0);
  });
});
