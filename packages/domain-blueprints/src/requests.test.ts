// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  applyAgentRequests,
  buildFitReport,
  REQUEST_SCOPE_PRECEDENCE,
  resolveAgentRequests,
  validateAgentSelection,
  type AgentRequest,
} from './requests';
import {
  prefilterAgents,
  TRIAL_NOT_SHORTLISTED_REASON,
  type DiscoveryContext,
  type PrefilterAgentEntry,
} from './prefilter';
import { buildRosterCard, type RosterCardStats } from './roster-card';
import type { AgentInstall, AgentPackage } from './agent-package';
import type { AgentPackageManifest } from '@ambrosio/schemas';

const openPolicy = {
  shell: { allow: ['rg'], deny: [] as string[] },
  mcp: [] as string[],
  network: false,
  scripts: [] as string[],
};

const context: DiscoveryContext = Object.freeze({
  workKind: 'implement',
  repos: ['org/app'],
  stack: ['typescript'],
  touchedPaths: ['src/main.ts'],
  availableTools: ['rg'],
  requiredLane: 'interactive',
  lockedPolicy: openPolicy,
  allowlists: openPolicy,
});

function manifest(key: string, whenToUse: readonly string[]): AgentPackageManifest {
  return {
    apiVersion: 'ambrosio/v1',
    kind: 'AgentPackage',
    metadata: {
      key,
      version: '1.0.0',
      description: key,
      license: 'Apache-2.0',
      source: { kind: 'local' },
      contentHash: `sha256:${'a'.repeat(64)}`,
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
      permissions: { shell: ['rg'], mcp: [], network: false, scripts: [] },
      knowledgeBag: { required: false, layers: ['public'], tokenBudget: 1500 },
      compat: { ambrosio: '>=1.1.0' },
    },
  };
}

function entry(
  key: string,
  whenToUse: readonly string[],
  status: AgentInstall['status'] = 'trusted',
) {
  const manifestValue = manifest(key, whenToUse);
  const pkg: AgentPackage = Object.freeze({ manifest: manifestValue });
  const stats: RosterCardStats = Object.freeze({
    lane: 'interactive',
    modelClass: 'fast-coder',
    evalScore: 0.7,
    trackRecord: Object.freeze({ planned: 1, kept: 1, removedByMe: 0 }),
    bagSummary: Object.freeze({
      size: 2,
      freshness: 'fresh',
      mainScopes: ['typescript', 'org/app'],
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
  const card = buildRosterCard(pkg, install, stats);
  return Object.freeze({ card, install }) satisfies PrefilterAgentEntry;
}

describe('resolveAgentRequests', () => {
  it('returns conflict when require and exclude target the same agent in one scope', () => {
    const requests: AgentRequest[] = [
      Object.freeze({
        scope: 'work_item',
        mode: 'require',
        agentKey: 'reviewer',
        reason: 'need reviewer',
      }),
      Object.freeze({
        scope: 'work_item',
        mode: 'exclude',
        agentKey: 'reviewer',
        reason: 'skip reviewer',
      }),
    ];
    const resolved = resolveAgentRequests(requests);
    expect(resolved.ok).toBe(false);
    if (resolved.ok) {
      return;
    }
    expect(resolved.error.code).toBe('conflict');
  });

  it('keeps require over prefer for the same agent in one scope regardless of input order', () => {
    const preferFirst: AgentRequest[] = [
      Object.freeze({
        scope: 'work_item',
        mode: 'prefer',
        agentKey: 'helper',
        reason: 'nice to have',
      }),
      Object.freeze({
        scope: 'work_item',
        mode: 'require',
        agentKey: 'helper',
        reason: 'must have',
      }),
    ];
    const requireFirst: AgentRequest[] = [
      Object.freeze({
        scope: 'work_item',
        mode: 'require',
        agentKey: 'helper',
        reason: 'must have',
      }),
      Object.freeze({
        scope: 'work_item',
        mode: 'prefer',
        agentKey: 'helper',
        reason: 'nice to have',
      }),
    ];
    const fromPreferFirst = resolveAgentRequests(preferFirst);
    const fromRequireFirst = resolveAgentRequests(requireFirst);
    expect(fromPreferFirst.ok).toBe(true);
    expect(fromRequireFirst.ok).toBe(true);
    if (!fromPreferFirst.ok || !fromRequireFirst.ok) {
      return;
    }
    expect(fromPreferFirst.value[0]?.mode).toBe('require');
    expect(fromRequireFirst.value[0]?.mode).toBe('require');
  });

  it('keeps exclude over prefer for the same agent in one scope regardless of input order', () => {
    const preferFirst: AgentRequest[] = [
      Object.freeze({
        scope: 'profile',
        mode: 'prefer',
        agentKey: 'blocked',
        reason: 'rank boost',
      }),
      Object.freeze({
        scope: 'profile',
        mode: 'exclude',
        agentKey: 'blocked',
        reason: 'never',
      }),
    ];
    const excludeFirst: AgentRequest[] = [
      Object.freeze({
        scope: 'profile',
        mode: 'exclude',
        agentKey: 'blocked',
        reason: 'never',
      }),
      Object.freeze({
        scope: 'profile',
        mode: 'prefer',
        agentKey: 'blocked',
        reason: 'rank boost',
      }),
    ];
    const fromPreferFirst = resolveAgentRequests(preferFirst);
    const fromExcludeFirst = resolveAgentRequests(excludeFirst);
    expect(fromPreferFirst.ok).toBe(true);
    expect(fromExcludeFirst.ok).toBe(true);
    if (!fromPreferFirst.ok || !fromExcludeFirst.ok) {
      return;
    }
    expect(fromPreferFirst.value[0]?.mode).toBe('exclude');
    expect(fromExcludeFirst.value[0]?.mode).toBe('exclude');
  });

  it('lets work-item requests win over profile defaults for the same agent key', () => {
    const requests: AgentRequest[] = [
      Object.freeze({
        scope: 'profile',
        mode: 'exclude',
        agentKey: 'shared-agent',
        reason: 'profile default',
      }),
      Object.freeze({
        scope: 'work_item',
        mode: 'prefer',
        agentKey: 'shared-agent',
        reason: 'work override',
      }),
    ];
    const resolved = resolveAgentRequests(requests);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    expect(resolved.value).toHaveLength(1);
    expect(resolved.value[0]?.scope).toBe('work_item');
    expect(resolved.value[0]?.mode).toBe('prefer');
    expect(REQUEST_SCOPE_PRECEDENCE[0]).toBe('work_item');
  });
});

describe('applyAgentRequests', () => {
  it('keeps a required agent in the selection when prefilter drops it for ranking', () => {
    const entries = Array.from({ length: 21 }, (_, index) =>
      entry(`agent-${String(index).padStart(2, '0')}`, ['implement']),
    );
    const prefilter = prefilterAgents(entries, context, { maxCards: 20 });
    expect(prefilter.shortlist.some((ranked) => ranked.card.key === 'agent-20')).toBe(false);

    const resolved = resolveAgentRequests([
      Object.freeze({
        scope: 'work_item',
        mode: 'require',
        agentKey: 'agent-20',
        reason: 'must use',
      }),
    ]);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }

    const selection = applyAgentRequests(prefilter, entries, resolved.value, context, {
      maxCards: 20,
    });
    expect(selection.shortlist.some((ranked) => ranked.card.key === 'agent-20')).toBe(true);
  });

  it('never keeps excluded agents in the shortlist', () => {
    const agent = entry('blocked-agent', ['implement']);
    const prefilter = prefilterAgents([agent], context);
    const resolved = resolveAgentRequests([
      Object.freeze({
        scope: 'profile',
        mode: 'exclude',
        agentKey: 'blocked-agent',
        reason: 'do not use',
      }),
    ]);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    const selection = applyAgentRequests(prefilter, [agent], resolved.value, context);
    expect(selection.shortlist.some((ranked) => ranked.card.key === 'blocked-agent')).toBe(false);
  });

  it('returns needs_decision when a required agent fails eligibility', () => {
    const toolAgent = entry('needs-tool', ['implement']);
    const cardWithTool = Object.freeze({
      ...toolAgent.card,
      toolsNeeded: Object.freeze(['missing-tool']),
    });
    const mismatch = Object.freeze({
      card: cardWithTool,
      install: toolAgent.install,
    });
    const prefilter = prefilterAgents([mismatch], context);
    const resolved = resolveAgentRequests([
      Object.freeze({
        scope: 'work_item',
        mode: 'require',
        agentKey: 'needs-tool',
        reason: 'must run',
      }),
    ]);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    const selection = applyAgentRequests(prefilter, [mismatch], resolved.value, context);
    expect(selection.needsDecision).toHaveLength(1);
    expect(selection.needsDecision[0]?.status).toBe('needs_decision');
    expect(selection.needsDecision[0]?.reason.startsWith('tools:')).toBe(true);
  });

  it('boosts preferred agents in ranking while still applying eligibility', () => {
    const plain = entry('plain-agent', ['implement']);
    const preferred = entry('preferred-agent', ['implement']);
    const prefilter = prefilterAgents([plain, preferred], context, {
      preferredAgentKeys: ['preferred-agent'],
    });
    expect(prefilter.shortlist[0]?.card.key).toBe('preferred-agent');
    expect(prefilter.shortlist).toHaveLength(2);
    const blockedPreferred = Object.freeze({
      card: Object.freeze({
        ...preferred.card,
        toolsNeeded: Object.freeze(['missing-tool']),
      }),
      install: preferred.install,
    });
    const blockedResult = prefilterAgents([plain, blockedPreferred], context, {
      preferredAgentKeys: ['preferred-agent'],
    });
    expect(blockedResult.shortlist.map((ranked) => ranked.card.key)).toEqual(['plain-agent']);
  });

  it('drops a highly ranked agent when an exclude request targets it', () => {
    const top = entry('top-agent', ['implement', 'typescript', 'org/app']);
    const other = entry('other-agent', ['implement']);
    const prefilter = prefilterAgents([top, other], context, {
      preferredAgentKeys: ['top-agent'],
    });
    expect(prefilter.shortlist[0]?.card.key).toBe('top-agent');
    const resolved = resolveAgentRequests([
      Object.freeze({
        scope: 'work_item',
        mode: 'exclude',
        agentKey: 'top-agent',
        reason: 'skip',
      }),
      Object.freeze({
        scope: 'work_item',
        mode: 'prefer',
        agentKey: 'top-agent',
        reason: 'still prefer',
      }),
    ]);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    expect(resolved.value[0]?.mode).toBe('exclude');
    const selection = applyAgentRequests(prefilter, [top, other], resolved.value, context);
    expect(selection.shortlist.some((ranked) => ranked.card.key === 'top-agent')).toBe(false);
  });

  it('reports cap overflow when required agents exceed the shortlist limit', () => {
    const entries = Array.from({ length: 22 }, (_, index) =>
      entry(`agent-${String(index).padStart(2, '0')}`, ['implement']),
    );
    const prefilter = prefilterAgents(entries, context, { maxCards: 20 });
    const resolved = resolveAgentRequests([
      Object.freeze({
        scope: 'work_item',
        mode: 'require',
        agentKey: 'agent-20',
        reason: 'needed',
      }),
      Object.freeze({
        scope: 'work_item',
        mode: 'require',
        agentKey: 'agent-21',
        reason: 'also needed',
      }),
    ]);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    const selection = applyAgentRequests(prefilter, entries, resolved.value, context, {
      maxCards: 20,
    });
    expect(selection.shortlist).toHaveLength(20);
    expect(selection.shortlist.some((ranked) => ranked.card.key === 'agent-20')).toBe(true);
    expect(selection.shortlist.some((ranked) => ranked.card.key === 'agent-21')).toBe(true);
    expect(selection.capOverflow).toEqual(['agent-18', 'agent-19']);
  });
});

describe('validateAgentSelection', () => {
  it('returns invariant_violated when a required agent lacks selection and waiver', () => {
    const resolved = resolveAgentRequests([
      Object.freeze({
        scope: 'work_item',
        mode: 'require',
        agentKey: 'missing-agent',
        reason: 'must appear',
      }),
    ]);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    const validation = validateAgentSelection(
      Object.freeze({ selectedAgentKeys: [], waivers: [] }),
      resolved.value,
    );
    expect(validation.ok).toBe(false);
    if (validation.ok) {
      return;
    }
    expect(validation.error.code).toBe('invariant_violated');
  });

  it('accepts a recorded waiver for a required agent', () => {
    const resolved = resolveAgentRequests([
      Object.freeze({
        scope: 'work_item',
        mode: 'require',
        agentKey: 'optional-peer',
        reason: 'ideally present',
      }),
    ]);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    const validation = validateAgentSelection(
      Object.freeze({
        selectedAgentKeys: [],
        waivers: [
          Object.freeze({
            agentKey: 'optional-peer',
            reason: 'using a substitute',
            waivedBy: 'operator',
          }),
        ],
      }),
      resolved.value,
    );
    expect(validation.ok).toBe(true);
  });

  it('rejects blank waiver reason and waivedBy for a required agent', () => {
    const resolved = resolveAgentRequests([
      Object.freeze({
        scope: 'work_item',
        mode: 'require',
        agentKey: 'peer',
        reason: 'must appear',
      }),
    ]);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    const blankReason = validateAgentSelection(
      Object.freeze({
        selectedAgentKeys: [],
        waivers: [Object.freeze({ agentKey: 'peer', reason: '   ', waivedBy: 'operator' })],
      }),
      resolved.value,
    );
    expect(blankReason.ok).toBe(false);
    if (blankReason.ok) {
      return;
    }
    expect(blankReason.error.code).toBe('validation_failed');

    const blankWaivedBy = validateAgentSelection(
      Object.freeze({
        selectedAgentKeys: [],
        waivers: [Object.freeze({ agentKey: 'peer', reason: 'skipped', waivedBy: '' })],
      }),
      resolved.value,
    );
    expect(blankWaivedBy.ok).toBe(false);
    if (blankWaivedBy.ok) {
      return;
    }
    expect(blankWaivedBy.error.code).toBe('validation_failed');
  });

  it('returns invariant_violated when selection includes an excluded agent', () => {
    const resolved = resolveAgentRequests([
      Object.freeze({
        scope: 'work_item',
        mode: 'exclude',
        agentKey: 'blocked',
        reason: 'never',
      }),
    ]);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    const validation = validateAgentSelection(
      Object.freeze({ selectedAgentKeys: ['blocked'], waivers: [] }),
      resolved.value,
    );
    expect(validation.ok).toBe(false);
    if (validation.ok) {
      return;
    }
    expect(validation.error.code).toBe('invariant_violated');
  });
});

describe('buildFitReport', () => {
  it('requires a non-empty reason for every considered agent', () => {
    const trial = entry('trial-agent', ['implement'], 'trial');
    const prefilter = prefilterAgents([trial], context);
    const resolved = resolveAgentRequests([]);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    const selection = applyAgentRequests(prefilter, [trial], resolved.value, context);
    const report = buildFitReport({
      selection,
      resolved: resolved.value,
      entries: [trial],
      context,
      selectedForPlan: [],
    });
    expect(report.ok).toBe(true);
    if (!report.ok) {
      return;
    }
    for (const entryRow of report.value.entries) {
      expect(entryRow.reason.trim().length).toBeGreaterThan(0);
    }
    expect(report.value.entries.some((row) => row.reason === TRIAL_NOT_SHORTLISTED_REASON)).toBe(
      true,
    );
  });

  it('returns validation_failed when a considered agent has an empty reason', () => {
    const agent = entry('listed-agent', ['implement']);
    const prefilter = prefilterAgents([agent], context);
    const resolved = resolveAgentRequests([]);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    const baseSelection = applyAgentRequests(prefilter, [agent], resolved.value, context);
    const selection = Object.freeze({
      ...baseSelection,
      considered: Object.freeze([Object.freeze({ agentKey: 'ghost-agent', reason: '   ' })]),
    });
    const report = buildFitReport({
      selection,
      resolved: resolved.value,
      entries: [agent],
      context,
      selectedForPlan: [],
    });
    expect(report.ok).toBe(false);
    if (report.ok) {
      return;
    }
    expect(report.error.code).toBe('validation_failed');
  });

  it('marks shadow trial output not used beside a selected trusted peer', () => {
    const trusted = entry('trusted-peer', ['implement'], 'trusted');
    const trial = entry('trial-agent', ['implement'], 'trial');
    const prefilter = prefilterAgents([trusted, trial], context, {
      namedAgentKeys: [],
      shadowTrials: [
        Object.freeze({
          trialAgentKey: 'trial-agent',
          trustedAgentKey: 'trusted-peer',
          role: 'implementer',
        }),
      ],
    });
    const resolved = resolveAgentRequests([]);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    const selection = applyAgentRequests(prefilter, [trusted, trial], resolved.value, context, {
      shadowTrials: [
        Object.freeze({
          trialAgentKey: 'trial-agent',
          trustedAgentKey: 'trusted-peer',
          role: 'implementer',
        }),
      ],
    });
    const report = buildFitReport({
      selection,
      resolved: resolved.value,
      entries: [trusted, trial],
      context,
      shadowTrials: [
        Object.freeze({
          trialAgentKey: 'trial-agent',
          trustedAgentKey: 'trusted-peer',
          role: 'implementer',
        }),
      ],
      selectedForPlan: ['trusted-peer'],
    });
    expect(report.ok).toBe(true);
    if (!report.ok) {
      return;
    }
    const trialRow = report.value.entries.find((row) => row.agentKey === 'trial-agent');
    expect(trialRow?.used).toBe(false);
    expect(trialRow?.reason.includes('shadow trial beside trusted trusted-peer')).toBe(true);
  });
});
