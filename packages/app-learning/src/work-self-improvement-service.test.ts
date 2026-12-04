// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, ApprovalReceipt, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  AllowAllApprovalGate,
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import type { ActivitySession } from '@ambrosio/domain-learning';
import { ok, type Iso8601 } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import type {
  AliasProposalStore,
  AutomationRegistry,
  DigestAlert,
  DigestAlerts,
  PatternDraft,
  PatternDrafter,
  SelfImprovementMatrix,
  ShellAliasDraft,
  ShellExportPort,
  SkillGatePort,
  StoredAliasProposal,
  SelfImprovementProposalKeys,
  SuggestionCategory,
  SensorCandidatePort,
} from './ports/work-self-improvement';
import {
  CIRCUIT_BREAKER_FAILURES,
  CIRCUIT_BREAKER_WINDOW_DAYS,
  SELF_IMPROVEMENT_CHECKBOXES,
  WorkSelfImprovementService,
} from './work-self-improvement-service';

const ctx: UseCaseContext = {
  actor: 'human:test.user',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

const NOW = new Date('2026-06-01T12:00:00.000Z');
const NOW_ISO = NOW.toISOString();
const MS_PER_DAY = 86_400_000;

const ALL_OFF: SelfImprovementMatrix = {
  suggestSkills: false,
  suggestSensors: false,
  suggestShellAliases: false,
  suggestHooks: false,
  autoRunTier3Harbor: false,
};

function sessions(): readonly ActivitySession[] {
  return Array.from({ length: 4 }, (_, index) => ({
    sessionId: `session-${String(index)}`,
    day: index < 2 ? '2026-05-20' : '2026-05-21',
    tokens: [
      { verb: 'git', subcommand: 'status', toolKind: 'vcs' },
      { verb: 'git', subcommand: 'commit', toolKind: 'vcs' },
    ],
  }));
}

class Spies {
  settingsReads = 0;
  activityReads = 0;
  draftCalls: SuggestionCategory[][] = [];
  gate: { kind: string; runTier3: boolean }[] = [];
  sensors: unknown[] = [];
  stagedAliases: { patternKey: string; aliases: readonly ShellAliasDraft[] }[] = [];
  exports: {
    workspaceSlug: string;
    aliases: readonly ShellAliasDraft[];
    receipt: ApprovalReceipt;
  }[] = [];
  failures: { id: string; at: string }[] = [];
  suspended: { id: string; reason: string }[] = [];
  alerts: DigestAlert[] = [];
  stored: StoredAliasProposal | null = {
    proposalId: 'alias-proposal-1',
    workspaceSlug: 'example-workspace',
    aliases: [{ name: 'gs', body: 'git status' }],
  };
}

function build(
  options: {
    enabled?: boolean;
    matrix?: Partial<SelfImprovementMatrix>;
    drafts?: PatternDraft[];
  } = {},
) {
  const spies = new Spies();
  const matrix: SelfImprovementMatrix = { ...ALL_OFF, ...options.matrix };
  const gate = new AllowAllApprovalGate({ now: () => NOW });
  const deps: AppDeps = {
    clock: { now: () => NOW },
    ids: { next: () => 'id-1' },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    toggles: new StaticToggles(
      options.enabled === false ? {} : { 'selfImprovement.enabled': 'on' },
    ),
    settings: new StaticSettings(),
    logger: newRecordingLogger(),
  };
  const drafter: PatternDrafter = {
    draft: (_ctx, request) => {
      spies.draftCalls.push([...request.categories]);
      return Promise.resolve(ok(options.drafts ?? []));
    },
  };
  const skillGate: SkillGatePort = {
    submitDraft: (_ctx, draft) => {
      spies.gate.push({ kind: draft.kind, runTier3: draft.runTier3 });
      return Promise.resolve(ok({ status: 'quarantined' as const }));
    },
  };
  const sensors: SensorCandidatePort = {
    stage: (_ctx, candidate) => {
      spies.sensors.push(candidate);
      return Promise.resolve(ok({ status: 'staged' as const }));
    },
  };
  const proposalKeys = new Set<string>();
  const keys: SelfImprovementProposalKeys = {
    has: (_tx, _ctx, key) => Promise.resolve(ok(proposalKeys.has(key))),
    remember: (_tx, _ctx, key) => {
      proposalKeys.add(key);
      return Promise.resolve(ok(undefined));
    },
  };
  const aliases: AliasProposalStore = {
    stage: (_tx: Tx, _ctx, input) => {
      if (spies.stagedAliases.some((entry) => entry.patternKey === input.patternKey)) {
        return Promise.resolve(ok({ proposalId: 'alias-proposal-1', staged: false }));
      }
      spies.stagedAliases.push(input);
      return Promise.resolve(ok({ proposalId: 'alias-proposal-1', staged: true }));
    },
    get: () => Promise.resolve(ok(spies.stored)),
  };
  const shellExport: ShellExportPort = {
    stage: (_ctx, input) => {
      spies.exports.push({
        workspaceSlug: input.workspaceSlug,
        aliases: input.aliases,
        receipt: input.approvalReceipt,
      });
      return Promise.resolve(
        ok({
          relativePath: 'exports/example-workspace.sh',
          sourceSnippet: 'source exports/example-workspace.sh',
        }),
      );
    },
  };
  const automations: AutomationRegistry = {
    recordFailure: (_tx, id, at) => {
      spies.failures.push({ id, at });
      return Promise.resolve(ok(undefined));
    },
    failuresSince: (_tx, id, sinceIso: Iso8601) =>
      Promise.resolve(
        ok(spies.failures.filter((entry) => entry.id === id && entry.at >= sinceIso).length),
      ),
    suspend: (_tx, id, reason) => {
      spies.suspended.push({ id, reason });
      return Promise.resolve(ok(undefined));
    },
  };
  const alerts: DigestAlerts = {
    append: (_tx, _ctx, alert) => {
      spies.alerts.push(alert);
      return Promise.resolve(ok(undefined));
    },
  };
  const service = new WorkSelfImprovementService(deps, {
    approvals: gate,
    settings: {
      matrix: () => {
        spies.settingsReads += 1;
        return Promise.resolve(ok(matrix));
      },
    },
    activity: {
      sessions: () => {
        spies.activityReads += 1;
        return Promise.resolve(ok(sessions()));
      },
    },
    drafter,
    skillGate,
    sensors,
    aliases,
    proposalKeys: keys,
    shellExport,
    automations,
    alerts,
  });
  return { service, spies, gate, proposalKeys };
}

const skillDraft: PatternDraft = { category: 'suggestSkills', manifestYaml: 'name: commit-flow' };

describe('WorkSelfImprovementService mining', () => {
  it('lists the five checkboxes', () => {
    expect(SELF_IMPROVEMENT_CHECKBOXES).toHaveLength(5);
  });

  it('reads nothing and proposes nothing when self-improvement is off', async () => {
    const h = build({ enabled: false, matrix: { suggestSkills: true }, drafts: [skillDraft] });
    const result = await h.service.mineAndPropose(ctx, NOW_ISO);
    expect(result).toEqual({
      ok: true,
      value: { patterns: 0, proposals: 0, skippedCategories: [] },
    });
    expect(h.spies.settingsReads).toBe(0);
    expect(h.spies.activityReads).toBe(0);
    expect(h.spies.draftCalls).toHaveLength(0);
    expect(h.spies.gate).toHaveLength(0);
  });

  it('makes no model call and no proposal for any unchecked category', async () => {
    const h = build({ drafts: [skillDraft] });
    const result = await h.service.mineAndPropose(ctx, NOW_ISO);
    expect(result).toEqual({
      ok: true,
      value: {
        patterns: 0,
        proposals: 0,
        skippedCategories: [
          'suggestSkills',
          'suggestSensors',
          'suggestShellAliases',
          'suggestHooks',
        ],
      },
    });
    expect(h.spies.draftCalls).toHaveLength(0);
    expect(h.spies.activityReads).toBe(0);
  });

  it('asks the drafter only for the checked categories and lists the others as skipped', async () => {
    const h = build({ matrix: { suggestSkills: true }, drafts: [skillDraft] });
    const result = await h.service.mineAndPropose(ctx, NOW_ISO);
    expect(result.ok && result.value.skippedCategories).toEqual([
      'suggestSensors',
      'suggestShellAliases',
      'suggestHooks',
    ]);
    expect(h.spies.draftCalls.length).toBeGreaterThan(0);
    for (const categories of h.spies.draftCalls) {
      expect(categories).toEqual(['suggestSkills']);
    }
  });

  it('sends skill drafts to the gate and runs tier three only when its box is checked', async () => {
    const off = build({ matrix: { suggestSkills: true }, drafts: [skillDraft] });
    await off.service.mineAndPropose(ctx, NOW_ISO);
    expect(off.spies.gate.length).toBeGreaterThan(0);
    expect(off.spies.gate.every((entry) => entry.kind === 'skill' && !entry.runTier3)).toBe(true);

    const on = build({
      matrix: { suggestSkills: true, autoRunTier3Harbor: true },
      drafts: [skillDraft],
    });
    await on.service.mineAndPropose(ctx, NOW_ISO);
    expect(on.spies.gate.every((entry) => entry.runTier3)).toBe(true);
  });

  it('sends hook drafts to the same gate as hooks', async () => {
    const h = build({
      matrix: { suggestHooks: true },
      drafts: [{ category: 'suggestHooks', manifestYaml: 'name: guard' }],
    });
    await h.service.mineAndPropose(ctx, NOW_ISO);
    expect(h.spies.gate.every((entry) => entry.kind === 'hook')).toBe(true);
  });

  it('stages no new proposals when mining runs twice on the same activity', async () => {
    const h = build({ matrix: { suggestSkills: true }, drafts: [skillDraft] });
    const first = await h.service.mineAndPropose(ctx, NOW_ISO);
    expect(first.ok && first.value.proposals).toBeGreaterThan(0);
    const gatesBefore = h.spies.gate.length;
    const second = await h.service.mineAndPropose(ctx, NOW_ISO);
    expect(second).toEqual({
      ok: true,
      value: {
        patterns: first.ok ? first.value.patterns : 0,
        proposals: 0,
        skippedCategories: [
          'suggestSensors',
          'suggestShellAliases',
          'suggestHooks',
        ],
      },
    });
    expect(h.spies.gate.length).toBe(gatesBefore);
  });

  it('sends reviewer rule drafts to the sensor compiler port', async () => {
    const h = build({
      matrix: { suggestSensors: true },
      drafts: [{ category: 'suggestSensors', rule: { id: 'rule-1' } }],
    });
    const result = await h.service.mineAndPropose(ctx, NOW_ISO);
    expect(h.spies.sensors).toEqual([{ rule: { id: 'rule-1' }, origin: 'self_improvement' }]);
    expect(result.ok && result.value.proposals).toBe(1);
  });

  it('stages valid aliases as proposals only and drops invalid ones', async () => {
    const h = build({
      matrix: { suggestShellAliases: true },
      drafts: [
        { category: 'suggestShellAliases', alias: { name: 'gs', body: 'git status' } },
        { category: 'suggestShellAliases', alias: { name: 'Bad Name', body: 'git status' } },
      ],
    });
    await h.service.mineAndPropose(ctx, NOW_ISO);
    expect(h.spies.stagedAliases.length).toBeGreaterThan(0);
    for (const staged of h.spies.stagedAliases) {
      expect(staged.aliases).toEqual([{ name: 'gs', body: 'git status' }]);
    }
    expect(h.spies.exports).toHaveLength(0);
  });

  it('ignores a draft for a category that was not requested', async () => {
    const h = build({
      matrix: { suggestSkills: true },
      drafts: [{ category: 'suggestHooks', manifestYaml: 'x: 1' }],
    });
    const result = await h.service.mineAndPropose(ctx, NOW_ISO);
    expect(result.ok && result.value.proposals).toBe(0);
    expect(h.spies.gate).toHaveLength(0);
  });
});

describe('WorkSelfImprovementService shell export', () => {
  it('returns approval_required when no approval is given and stages nothing', async () => {
    const h = build();
    const result = await h.service.exportShellAliases(ctx, {
      proposalId: 'alias-proposal-1',
      approvalId: '',
    });
    expect(result.ok ? null : result.error.code).toBe('approval_required');
    expect(h.spies.exports).toHaveLength(0);
  });

  it('consumes a shell export approval bound to the proposal and the aliases, then stages the export', async () => {
    const h = build();
    const result = await h.service.exportShellAliases(ctx, {
      proposalId: 'alias-proposal-1',
      approvalId: 'approval-1',
    });
    expect(result).toEqual({
      ok: true,
      value: {
        relativePath: 'exports/example-workspace.sh',
        sourceSnippet: 'source exports/example-workspace.sh',
      },
    });
    expect(h.gate.consumed).toHaveLength(1);
    expect(h.gate.consumed[0]?.action).toBe('shell.export');
    expect(h.gate.consumed[0]?.payload).toEqual({
      proposalId: 'alias-proposal-1',
      aliases: [{ name: 'gs', body: 'git status' }],
    });
    expect(h.spies.exports[0]?.receipt.approvalId).toBe('approval-1');
  });

  it('does not accept the same approval twice', async () => {
    const h = build();
    await h.service.exportShellAliases(ctx, {
      proposalId: 'alias-proposal-1',
      approvalId: 'approval-1',
    });
    const again = await h.service.exportShellAliases(ctx, {
      proposalId: 'alias-proposal-1',
      approvalId: 'approval-1',
    });
    expect(again.ok ? null : again.error.code).toBe('approval_used');
    expect(h.spies.exports).toHaveLength(1);
  });

  it.each([
    ['an upper-case name', { name: 'GS', body: 'git status' }],
    ['a name that starts with a digit', { name: '1gs', body: 'git status' }],
    ['a name longer than 32 characters', { name: 'a'.repeat(33), body: 'git status' }],
    ['a body with a backtick', { name: 'gs', body: 'echo `id`' }],
    ['a body with command substitution', { name: 'gs', body: 'echo $(id)' }],
    ['a multi-line body', { name: 'gs', body: 'git status\nrm -rf /' }],
    ['an empty body', { name: 'gs', body: '   ' }],
  ])('rejects %s before consuming the approval', async (_title, alias) => {
    const h = build();
    h.spies.stored = {
      proposalId: 'alias-proposal-1',
      workspaceSlug: 'example-workspace',
      aliases: [alias],
    };
    const result = await h.service.exportShellAliases(ctx, {
      proposalId: 'alias-proposal-1',
      approvalId: 'approval-1',
    });
    expect(result.ok ? null : result.error.code).toBe('validation_failed');
    expect(h.gate.consumed).toHaveLength(0);
    expect(h.spies.exports).toHaveLength(0);
  });

  it('accepts a 32-character alias name', async () => {
    const h = build();
    h.spies.stored = {
      proposalId: 'alias-proposal-1',
      workspaceSlug: 'example-workspace',
      aliases: [{ name: `a${'b'.repeat(31)}`, body: 'git status' }],
    };
    const result = await h.service.exportShellAliases(ctx, {
      proposalId: 'alias-proposal-1',
      approvalId: 'approval-1',
    });
    expect(result.ok).toBe(true);
  });

  it('reports a missing proposal', async () => {
    const h = build();
    h.spies.stored = null;
    const result = await h.service.exportShellAliases(ctx, {
      proposalId: 'missing',
      approvalId: 'approval-1',
    });
    expect(result.ok ? null : result.error.code).toBe('not_found');
  });
});

describe('WorkSelfImprovementService circuit breaker', () => {
  it('suspends an automation on its second failure within seven days and raises a digest alert', async () => {
    expect(CIRCUIT_BREAKER_FAILURES).toBe(2);
    expect(CIRCUIT_BREAKER_WINDOW_DAYS).toBe(7);
    const h = build();
    const first = await h.service.recordAutomationFailure(ctx, 'automation-1', NOW_ISO);
    expect(first).toEqual({ ok: true, value: { suspended: false } });
    const second = await h.service.recordAutomationFailure(
      ctx,
      'automation-1',
      new Date(NOW.getTime() + 6 * MS_PER_DAY).toISOString(),
    );
    expect(second).toEqual({ ok: true, value: { suspended: true } });
    expect(h.spies.suspended).toHaveLength(1);
    expect(h.spies.alerts).toHaveLength(1);
    expect(h.spies.alerts[0]?.automationId).toBe('automation-1');
  });

  it('does not suspend or alert again on a third failure inside the window', async () => {
    const h = build();
    await h.service.recordAutomationFailure(ctx, 'automation-1', NOW_ISO);
    await h.service.recordAutomationFailure(
      ctx,
      'automation-1',
      new Date(NOW.getTime() + MS_PER_DAY).toISOString(),
    );
    const third = await h.service.recordAutomationFailure(
      ctx,
      'automation-1',
      new Date(NOW.getTime() + 2 * MS_PER_DAY).toISOString(),
    );
    expect(third).toEqual({ ok: true, value: { suspended: false } });
    expect(h.spies.suspended).toHaveLength(1);
    expect(h.spies.alerts).toHaveLength(1);
  });

  it('does not suspend when two failures are eight days apart', async () => {
    const h = build();
    await h.service.recordAutomationFailure(ctx, 'automation-1', NOW_ISO);
    const second = await h.service.recordAutomationFailure(
      ctx,
      'automation-1',
      new Date(NOW.getTime() + 8 * MS_PER_DAY).toISOString(),
    );
    expect(second).toEqual({ ok: true, value: { suspended: false } });
    expect(h.spies.suspended).toHaveLength(0);
    expect(h.spies.alerts).toHaveLength(0);
  });

  it('counts failures per automation', async () => {
    const h = build();
    await h.service.recordAutomationFailure(ctx, 'automation-1', NOW_ISO);
    const other = await h.service.recordAutomationFailure(ctx, 'automation-2', NOW_ISO);
    expect(other).toEqual({ ok: true, value: { suspended: false } });
  });

  it('rejects a malformed failure time', async () => {
    const h = build();
    expect((await h.service.recordAutomationFailure(ctx, 'automation-1', 'later')).ok).toBe(false);
  });
});
