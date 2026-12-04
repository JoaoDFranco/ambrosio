// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import type { AgentPackageManifest } from '@ambrosio/schemas';

import type { AgentInstall, AgentPackage } from './agent-package';
import {
  firstEligibilityFailure,
  prefilterAgents,
  TRIAL_NOT_SHORTLISTED_REASON,
  type DiscoveryContext,
  type PrefilterAgentEntry,
} from './prefilter';
import { buildRosterCard, type RosterCardStats } from './roster-card';

const openPolicy = {
  shell: { allow: ['pnpm test', 'rg'], deny: [] as string[] },
  mcp: ['github'],
  network: false,
  scripts: [] as string[],
};

function baseContext(overrides: Partial<DiscoveryContext> = {}): DiscoveryContext {
  return Object.freeze({
    workKind: 'implement',
    repos: ['acme/monolith'],
    stack: ['typescript'],
    touchedPaths: ['packages/ui'],
    availableTools: ['pnpm test', 'mcp:github'],
    requiredLane: 'interactive',
    lockedPolicy: openPolicy,
    allowlists: openPolicy,
    ...overrides,
  });
}

function manifestForKey(key: string, whenToUse: readonly string[]): AgentPackageManifest {
  return {
    apiVersion: 'ambrosio/v1',
    kind: 'AgentPackage',
    metadata: {
      key,
      version: '1.0.0',
      description: `${key} agent`,
      license: 'Apache-2.0',
      source: { kind: 'git', url: `https://example.com/${key}.git`, commit: 'c'.repeat(40) },
      contentHash: `sha256:${'e'.repeat(64)}`,
    },
    spec: {
      blueprint: 'blueprint.yaml',
      card: {
        whenToUse: [...whenToUse],
        notFor: [],
        inputs: [],
        outputs: [],
        typicalCost: { minutes: 5, cursorUsage: 'low' },
      },
      permissions: { shell: ['pnpm test'], mcp: ['github'], network: false, scripts: [] },
      knowledgeBag: { required: false, layers: ['team'], tokenBudget: 1500 },
      compat: { ambrosio: '>=1.1.0' },
    },
  };
}

function entryForKey(
  key: string,
  whenToUse: readonly string[],
  status: AgentInstall['status'] = 'trusted',
): PrefilterAgentEntry {
  const manifest = manifestForKey(key, whenToUse);
  const pkg: AgentPackage = Object.freeze({ manifest });
  const stats: RosterCardStats = Object.freeze({
    lane: 'interactive',
    modelClass: 'fast-coder',
    evalScore: 0.5,
    trackRecord: Object.freeze({ planned: 0, kept: 0, removedByMe: 0 }),
    bagSummary: Object.freeze({
      size: 1,
      freshness: 'fresh',
      mainScopes: ['typescript', 'acme/monolith'],
    }),
  });
  const install: AgentInstall = Object.freeze({
    agentKey: key,
    version: '1.0.0',
    status,
    pinned: false,
    scriptsTrusted: false,
    versionHistory: Object.freeze([]),
    package: pkg,
  });
  return Object.freeze({ card: buildRosterCard(pkg, install, stats), install });
}

describe('prefilterAgents', () => {
  it('returns at most twenty shortlisted cards in deterministic order for forty-five installs', () => {
    const entries = Array.from({ length: 45 }, (_, index) =>
      entryForKey(`agent-${String(index).padStart(2, '0')}`, ['implement', 'typescript']),
    );
    const first = prefilterAgents(entries, baseContext());
    const second = prefilterAgents(entries, baseContext());
    expect(first.shortlist.length).toBeLessThanOrEqual(20);
    expect(first.shortlist.map((ranked) => ranked.card.key)).toEqual(
      second.shortlist.map((ranked) => ranked.card.key),
    );
  });

  it('records a lane mismatch in the considered list', () => {
    const laneMismatch = entryForKey('lane-agent', ['implement']);
    const laneCard = buildRosterCard(
      laneMismatch.install.package,
      laneMismatch.install,
      Object.freeze({
        lane: 'background',
        modelClass: 'fast-coder',
        evalScore: 0.5,
        trackRecord: Object.freeze({ planned: 0, kept: 0, removedByMe: 0 }),
        bagSummary: Object.freeze({ size: 1, freshness: 'fresh', mainScopes: ['typescript'] }),
      }),
    );
    const laneEntry = Object.freeze({ card: laneCard, install: laneMismatch.install });
    const relaxedContext = baseContext({ repos: [], stack: [] });
    expect(firstEligibilityFailure(laneEntry, relaxedContext)?.reason.startsWith('lane:')).toBe(
      true,
    );
    const result = prefilterAgents([laneEntry], relaxedContext);
    const laneReason =
      result.considered.find((item) => item.agentKey === 'lane-agent')?.reason ?? '';
    expect(laneReason.startsWith('lane:')).toBe(true);
  });

  it('records missing tools in the considered list', () => {
    const toolEntry = entryForKey('tool-agent', ['implement']);
    const toolCard = buildRosterCard(toolEntry.install.package, toolEntry.install, {
      lane: 'interactive',
      modelClass: 'fast-coder',
      evalScore: 0.5,
      trackRecord: Object.freeze({ planned: 0, kept: 0, removedByMe: 0 }),
      bagSummary: Object.freeze({ size: 1, freshness: 'fresh', mainScopes: ['typescript'] }),
    });
    const toolCardWithMissingTool = Object.freeze({
      ...toolCard,
      toolsNeeded: Object.freeze(['missing-tool']),
    });
    const toolMismatch = Object.freeze({
      card: toolCardWithMissingTool,
      install: toolEntry.install,
    });

    const result = prefilterAgents([toolMismatch], baseContext({ repos: [], stack: [] }));
    const toolReason =
      result.considered.find((item) => item.agentKey === 'tool-agent')?.reason ?? '';
    expect(toolReason.startsWith('tools:')).toBe(true);
  });

  it('shortlists trial agents only when named or bound for shadow mode', () => {
    const trial = entryForKey('trial-agent', ['implement'], 'trial');
    const unnamed = prefilterAgents([trial], baseContext());
    expect(unnamed.shortlist).toHaveLength(0);
    expect(unnamed.considered[0]?.reason).toBe(TRIAL_NOT_SHORTLISTED_REASON);

    const named = prefilterAgents([trial], baseContext(), {
      namedAgentKeys: ['trial-agent'],
    });
    expect(named.shortlist.map((ranked) => ranked.card.key)).toEqual(['trial-agent']);

    const preferred = prefilterAgents([trial], baseContext(), {
      preferredAgentKeys: ['trial-agent'],
    });
    expect(preferred.shortlist.map((ranked) => ranked.card.key)).toEqual(['trial-agent']);
  });

  it('shortlists shadow trials only beside an installed trusted peer', () => {
    const trial = entryForKey('trial-agent', ['implement'], 'trial');
    const trusted = entryForKey('trusted-peer', ['implement'], 'trusted');
    const binding = Object.freeze({
      trialAgentKey: 'trial-agent',
      trustedAgentKey: 'trusted-peer',
      role: 'implementer',
    });

    const valid = prefilterAgents([trial, trusted], baseContext(), {
      shadowTrials: [binding],
    });
    expect(valid.shortlist.map((ranked) => ranked.card.key)).toContain('trial-agent');

    const missingPeer = prefilterAgents([trial], baseContext(), { shadowTrials: [binding] });
    expect(missingPeer.shortlist).toHaveLength(0);
    expect(missingPeer.considered[0]?.reason).toBe(TRIAL_NOT_SHORTLISTED_REASON);

    const nonTrustedPeer = entryForKey('trial-peer', ['implement'], 'trial');
    const invalidPeer = prefilterAgents([trial, nonTrustedPeer], baseContext(), {
      shadowTrials: [
        Object.freeze({
          trialAgentKey: 'trial-agent',
          trustedAgentKey: 'trial-peer',
          role: 'implementer',
        }),
      ],
    });
    expect(invalidPeer.shortlist).toHaveLength(0);
  });
});
