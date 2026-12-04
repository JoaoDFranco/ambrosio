// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import {
  ECOSYSTEM_DECISIONS,
  ECOSYSTEM_ITEM_KINDS,
  EcosystemManifestEntry,
} from './ecosystem-entry';

const entry = {
  path: '~/.cursor/skills/foo/SKILL.md',
  kind: 'skill',
  tool: 'cursor',
  scope: 'global',
  owner: 'me',
  bytes: 4120,
  alwaysOnTokens: 0,
  onDemandTokens: 1030,
  duplicateGroup: 'dg_3',
  mcpWriteTools: null,
  lastModified: '2026-09-30',
  decision: 'merge',
};

describe('ecosystem-entry', () => {
  it('accepts the example entry and rejects a secret value field', () => {
    expect(Value.Check(EcosystemManifestEntry, entry)).toBe(true);
    expect(Value.Check(EcosystemManifestEntry, { ...entry, value: 'secret-api-key' })).toBe(false);
  });

  it('exports closed kind and decision lists', () => {
    expect(ECOSYSTEM_ITEM_KINDS).toContain('skill');
    expect(ECOSYSTEM_DECISIONS).toContain('merge');
  });
});
