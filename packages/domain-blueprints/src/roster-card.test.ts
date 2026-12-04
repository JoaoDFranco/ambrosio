// SPDX-License-Identifier: Apache-2.0
import { estimateTokens } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';
import type { AgentPackageManifest } from '@ambrosio/schemas';

import type { AgentInstall, AgentPackage } from './agent-package';
import {
  buildRosterCard,
  DEFAULT_CARD_TOKENS,
  renderRosterCard,
  type RosterCardStats,
} from './roster-card';

const manifest: AgentPackageManifest = {
  apiVersion: 'ambrosio/v1',
  kind: 'AgentPackage',
  metadata: {
    key: 'frontend-implementer',
    version: '2.1.0',
    description: 'Implements UI changes',
    license: 'Apache-2.0',
    source: { kind: 'git', url: 'https://example.com/f.git', commit: 'a'.repeat(40) },
    contentHash: `sha256:${'d'.repeat(64)}`,
  },
  spec: {
    blueprint: 'blueprint.yaml',
    card: {
      whenToUse: ['ui', 'frontend'],
      notFor: ['backend-only'],
      inputs: ['dossier'],
      outputs: ['patch'],
      typicalCost: { minutes: 20, cursorUsage: 'medium' },
    },
    permissions: { shell: ['pnpm test'], mcp: ['github'], network: false, scripts: [] },
    knowledgeBag: { required: false, layers: ['team'], tokenBudget: 1500 },
    compat: { ambrosio: '>=1.1.0' },
  },
};

const pkg: AgentPackage = Object.freeze({ manifest });

function trustedInstall(overrides: Partial<AgentInstall> = {}): AgentInstall {
  return Object.freeze({
    agentKey: 'frontend-implementer',
    version: '2.1.0',
    status: 'trusted',
    pinned: false,
    scriptsTrusted: true,
    versionHistory: Object.freeze([]),
    package: pkg,
    ...overrides,
  });
}

function stats(overrides: Partial<RosterCardStats> = {}): RosterCardStats {
  return Object.freeze({
    lane: 'interactive',
    modelClass: 'deep-reasoner',
    evalScore: 0.91,
    trackRecord: Object.freeze({ planned: 4, kept: 3, removedByMe: 1 }),
    bagSummary: Object.freeze({
      size: 12,
      freshness: 'fresh',
      mainScopes: ['src/ui', 'typescript'],
    }),
    ...overrides,
  });
}

describe('renderRosterCard', () => {
  it('keeps rendered cards within the default token budget while preserving identity fields', () => {
    const card = buildRosterCard(pkg, trustedInstall(), stats());
    const verbose = buildRosterCard(
      pkg,
      trustedInstall(),
      stats({
        bagSummary: Object.freeze({
          size: 400,
          freshness: 'stale-but-detailed '.repeat(40),
          mainScopes: ['scope '.repeat(20)],
        }),
      }),
    );
    const text = renderRosterCard(verbose, DEFAULT_CARD_TOKENS);
    expect(estimateTokens(text)).toBeLessThanOrEqual(DEFAULT_CARD_TOKENS);
    expect(text).toContain(`key: ${card.key}`);
    expect(text).toContain(`version: ${card.version}`);
    expect(text).toContain(`status: ${card.status}`);
    expect(text).toContain(`lane: ${card.lane}`);
  });
});

describe('buildRosterCard', () => {
  it('includes track record and bag summary without person fields', () => {
    const card = buildRosterCard(pkg, trustedInstall(), stats());
    expect(card.trackRecord).toEqual({ planned: 4, kept: 3, removedByMe: 1 });
    expect(card.bagSummary.mainScopes).toEqual(['src/ui', 'typescript']);
    const keys = Object.keys(card);
    expect(keys.some((key) => /author|colleague|person|owner/i.test(key))).toBe(false);
  });
});
