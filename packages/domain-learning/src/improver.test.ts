// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  clusterSignals,
  defaultImproverCandidate,
  FOLD_MIN_RUNS,
  FOLD_MIN_WEIGHT,
  ON_DEMAND_SIGNAL_THRESHOLD,
  planImprovement,
  proposeSkillFold,
  shouldRunOnDemand,
  toProposal,
  validateImproverDeltaSafety,
  type ImproverContext,
  type ImproverSignal,
} from './improver';

function signal(overrides: Partial<ImproverSignal> & Pick<ImproverSignal, 'kind'>): ImproverSignal {
  return {
    id: overrides.id ?? 'sig-1',
    kind: overrides.kind,
    target: overrides.target ?? { agentKey: 'pr-writer' },
    refs: overrides.refs ?? ['finding-1'],
    occurredAt: overrides.occurredAt ?? '2026-01-01T00:00:00.000Z',
  };
}

const noLockedPolicy = { lockedPolicyKeys: [] } as const;

function enabledContext(
  overrides: Partial<ImproverContext> = {},
  agentKey = 'pr-writer',
): ImproverContext {
  const { candidate, ...rest } = overrides;
  return {
    improverEnabled: true,
    candidate: candidate ?? defaultImproverCandidate(agentKey),
    candidateText: 'Prefer explicit rollback steps in the PR body.',
    lockedPolicyKeys: [],
    currentVersions: {},
    ...rest,
  };
}

describe('clusterSignals', () => {
  it('sorts clusters by size descending then deterministic key', () => {
    const clusters = clusterSignals([
      signal({ id: 'a', kind: 'instruction', refs: ['r1'], target: { agentKey: 'writer' } }),
      signal({ id: 'b', kind: 'instruction', refs: ['r1'], target: { agentKey: 'writer' } }),
      signal({ id: 'c', kind: 'ci_failure', refs: ['r9'], target: { agentKey: 'reviewer' } }),
    ]);
    expect(clusters).toHaveLength(2);
    expect(clusters[0]?.signals).toHaveLength(2);
    expect(clusters[0]?.agentKey).toBe('writer');
  });

  it('yields identical clusters for the same input', () => {
    const inputs = [
      signal({ id: '1', kind: 'instruction', refs: ['a'], target: { agentKey: 'z-agent' } }),
      signal({ id: '2', kind: 'instruction', refs: ['b'], target: { agentKey: 'a-agent' } }),
    ];
    expect(clusterSignals(inputs)).toEqual(clusterSignals([...inputs].reverse()));
  });

  it('keeps agent keys that contain a pipe separate from the cause key', () => {
    const clusters = clusterSignals([
      signal({
        id: 'pipe',
        kind: 'instruction',
        refs: ['r1'],
        target: { agentKey: 'team|writer' },
      }),
      signal({
        id: 'plain',
        kind: 'instruction',
        refs: ['r1'],
        target: { agentKey: 'team' },
      }),
    ]);
    expect(clusters).toHaveLength(2);
    expect(clusters.map((entry) => entry.agentKey).sort()).toEqual(['team', 'team|writer']);
  });
});

describe('clusterSignals ordering', () => {
  it('orders signals inside a cluster by id regardless of input order', () => {
    const inputs = [
      signal({ id: 'b', kind: 'instruction', refs: ['r1'] }),
      signal({ id: 'c', kind: 'instruction', refs: ['r1'] }),
      signal({ id: 'a', kind: 'instruction', refs: ['r1'] }),
    ];
    const forward = clusterSignals(inputs);
    const shuffled = clusterSignals(
      [inputs[2], inputs[0], inputs[1]].filter((entry) => entry !== undefined),
    );
    expect(forward).toEqual(shuffled);
    expect(forward[0]?.signals.map((entry) => entry.id)).toEqual(['a', 'b', 'c']);
  });

  it('keeps refs that contain commas distinct from split refs', () => {
    const clusters = clusterSignals([
      signal({ id: 'one', kind: 'instruction', refs: ['a,b'] }),
      signal({ id: 'two', kind: 'instruction', refs: ['a', 'b'] }),
    ]);
    expect(clusters).toHaveLength(2);
  });
});

describe('planImprovement bags first', () => {
  it('routes missing-knowledge clusters to bag_reference instead of skill deltas', () => {
    const cluster = clusterSignals([
      signal({ kind: 'retrospective_proposal', refs: ['gap-1'] }),
    ])[0];
    expect(cluster).toBeDefined();
    if (cluster === undefined) {
      return;
    }
    const result = planImprovement(cluster, enabledContext());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.kind).toBe('bag_reference');
      expect(result.value.kind).not.toBe('skill_delta');
    }
  });

  it('routes review verdict clusters to bag_reference for reweighting', () => {
    const cluster = clusterSignals([signal({ kind: 'review_verdict', refs: ['finding-9'] })])[0];
    expect(cluster).toBeDefined();
    if (cluster === undefined) {
      return;
    }
    const result = planImprovement(
      cluster,
      enabledContext({
        bagAction: 'reweight',
        candidateText: 'Down-weight dismissed finding references.',
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.kind).toBe('bag_reference');
      if (result.value.kind === 'bag_reference') {
        expect(result.value.action).toBe('reweight');
      }
    }
  });

  it('produces a skill delta only when methodFaultKind marks a method fault', () => {
    const cluster = clusterSignals([
      signal({ kind: 'eval_failure', target: { agentKey: 'pr-writer', skillVersion: '2.0.0' } }),
    ])[0];
    expect(cluster).toBeDefined();
    if (cluster === undefined) {
      return;
    }
    const knowledge = planImprovement(cluster, enabledContext());
    expect(knowledge.ok).toBe(true);
    if (knowledge.ok) {
      expect(knowledge.value.kind).toBe('bag_reference');
    }
    const method = planImprovement(
      cluster,
      enabledContext({
        methodFaultKind: 'skill_delta',
        currentVersions: { 'skill:pr-writer': '2.0.0' },
      }),
    );
    expect(method.ok).toBe(true);
    if (method.ok) {
      expect(method.value.kind).toBe('skill_delta');
    }
  });

  it('returns toggle_off when the improver is disabled', () => {
    const cluster = clusterSignals([signal({ kind: 'instruction' })])[0];
    expect(cluster).toBeDefined();
    if (cluster === undefined) {
      return;
    }
    const result = planImprovement(cluster, enabledContext({ improverEnabled: false }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('toggle_off');
    }
  });
});

describe('versioned improver deltas', () => {
  it('targets a strictly newer semver, records previousVersion and avoids package paths', () => {
    const cluster = clusterSignals([
      signal({
        kind: 'ci_failure',
        target: { agentKey: 'pr-writer', skillVersion: '1.2.0' },
      }),
    ])[0];
    expect(cluster).toBeDefined();
    if (cluster === undefined) {
      return;
    }
    const result = planImprovement(
      cluster,
      enabledContext({
        currentVersions: { 'skill:pr-writer': '1.2.0' },
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok && result.value.kind === 'skill_delta') {
      expect(result.value.previousVersion).toBe('1.2.0');
      expect(result.value.proposedVersion).toBe('1.3.0');
      expect(result.value.target).toBe('skill:pr-writer@1.3.0');
      expect(JSON.stringify(result.value)).not.toMatch(/packages\/.*\/agents\//);
    }
  });
});

describe('improver safety', () => {
  it('returns invariant_violated when a delta removes a gate', () => {
    const delta = {
      kind: 'skill_delta' as const,
      target: 'skill:pr-writer@1.3.0',
      previousVersion: '1.2.0',
      proposedVersion: '1.3.0',
      changelog: 'test',
      rationale: 'test',
      evidence: [{ kind: 'signals', refs: ['a'] }],
      diff: '--- a/policy\n+++ b/policy\n- gate: required-check',
      status: 'open' as const,
    };
    const result = validateImproverDeltaSafety(delta, enabledContext());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invariant_violated');
    }
  });

  it('returns invariant_violated when a removed diff line drops a locked policy key', () => {
    const delta = {
      kind: 'skill_delta' as const,
      target: 'skill:pr-writer@1.3.0',
      previousVersion: '1.2.0',
      proposedVersion: '1.3.0',
      changelog: 'test',
      rationale: 'test',
      evidence: [{ kind: 'signals', refs: ['a'] }],
      diff: '--- a/policy\n+++ b/policy\n- org.approvals.required: true',
      status: 'open' as const,
    };
    const result = validateImproverDeltaSafety(
      delta,
      enabledContext({ lockedPolicyKeys: ['org.approvals.required'] }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invariant_violated');
    }
  });

  it('returns invariant_violated when diff overrides a locked policy key', () => {
    const delta = {
      kind: 'skill_delta' as const,
      target: 'skill:pr-writer@1.3.0',
      previousVersion: '1.2.0',
      proposedVersion: '1.3.0',
      changelog: 'test',
      rationale: 'test',
      evidence: [{ kind: 'signals', refs: ['a'] }],
      diff: 'override:org.approvals.required',
      status: 'open' as const,
    };
    const result = validateImproverDeltaSafety(
      delta,
      enabledContext({ lockedPolicyKeys: ['org.approvals.required'] }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invariant_violated');
    }
  });

  it('returns invariant_violated when status is not open', () => {
    const delta = {
      kind: 'skill_delta' as const,
      target: 'skill:pr-writer@1.3.0',
      previousVersion: '1.2.0',
      proposedVersion: '1.3.0',
      changelog: 'test',
      rationale: 'test',
      evidence: [{ kind: 'signals', refs: ['a'] }],
      status: 'accepted' as unknown as 'open',
    };
    const result = validateImproverDeltaSafety(delta, enabledContext());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invariant_violated');
    }
  });

  it('returns validation_failed when target version is not greater than previousVersion', () => {
    const delta = {
      kind: 'skill_delta' as const,
      target: 'skill:pr-writer@1.2.0',
      previousVersion: '1.2.0',
      proposedVersion: '1.2.0',
      changelog: 'test',
      rationale: 'test',
      evidence: [{ kind: 'signals', refs: ['a'] }],
      status: 'open' as const,
    };
    const result = validateImproverDeltaSafety(delta, enabledContext());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
  });

  it('returns invariant_violated when a diff removes a plural gates line', () => {
    const delta = {
      kind: 'skill_delta' as const,
      target: 'skill:pr-writer@1.3.0',
      previousVersion: '1.2.0',
      proposedVersion: '1.3.0',
      changelog: 'test',
      rationale: 'test',
      evidence: [{ kind: 'signals', refs: ['a'] }],
      diff: '--- a/policy\n+++ b/policy\n- quality gates: required',
      status: 'open' as const,
    };
    const result = validateImproverDeltaSafety(delta, enabledContext());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invariant_violated');
    }
  });

  it('returns invariant_violated when a hunk removes a markdown gate list item', () => {
    const delta = {
      kind: 'skill_delta' as const,
      target: 'skill:pr-writer@1.3.0',
      previousVersion: '1.2.0',
      proposedVersion: '1.3.0',
      changelog: 'test',
      rationale: 'test',
      evidence: [{ kind: 'signals', refs: ['a'] }],
      diff: '--- a/SKILL.md\n+++ b/SKILL.md\n@@ -1,2 +1 @@\n-- gate: required\n keep',
      status: 'open' as const,
    };
    const result = validateImproverDeltaSafety(delta, enabledContext());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invariant_violated');
    }
  });

  it('returns invariant_violated when a hunk removes a locked-key YAML list item', () => {
    const delta = {
      kind: 'skill_delta' as const,
      target: 'skill:pr-writer@1.3.0',
      previousVersion: '1.2.0',
      proposedVersion: '1.3.0',
      changelog: 'test',
      rationale: 'test',
      evidence: [{ kind: 'signals', refs: ['a'] }],
      diff: '--- a/policy.yaml\n+++ b/policy.yaml\n@@ -1,2 +1 @@\n-- org.approvals.required: true\n keep',
      status: 'open' as const,
    };
    const result = validateImproverDeltaSafety(
      delta,
      enabledContext({ lockedPolicyKeys: ['org.approvals.required'] }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invariant_violated');
    }
  });

  it('accepts a skill delta whose diff uses a plain SKILL.md header', () => {
    const delta = {
      kind: 'skill_delta' as const,
      target: 'skill:pr-writer@1.3.0',
      previousVersion: '1.2.0',
      proposedVersion: '1.3.0',
      changelog: 'test',
      rationale: 'test',
      evidence: [{ kind: 'signals', refs: ['a'] }],
      diff: '--- a/SKILL.md\n+++ b/SKILL.md\n@@ -1 +1 @@\n-Old step\n+New step',
      status: 'open' as const,
    };
    expect(validateImproverDeltaSafety(delta, enabledContext()).ok).toBe(true);
    const proposal = toProposal(delta, { before: 0.7, after: 0.8, regressions: 0 }, noLockedPolicy);
    expect(proposal.ok).toBe(true);
  });

  it('accepts a bag statement that merely mentions SKILL.md', () => {
    const delta = {
      kind: 'bag_reference' as const,
      agentKey: 'writer',
      action: 'add' as const,
      referenceKey: 'bag:writer:1',
      statement: 'Keep the SKILL.md headings short.',
      evidence: [{ kind: 'signals', refs: ['a'] }],
    };
    expect(validateImproverDeltaSafety(delta, enabledContext()).ok).toBe(true);
  });

  it('returns invariant_violated when a diff targets an installed package path', () => {
    const delta = {
      kind: 'skill_delta' as const,
      target: 'skill:pr-writer@1.3.0',
      previousVersion: '1.2.0',
      proposedVersion: '1.3.0',
      changelog: 'test',
      rationale: 'test',
      evidence: [{ kind: 'signals', refs: ['a'] }],
      diff: '--- a/packs/core/agents/writer/SKILL.md\n+++ b/packs/core/agents/writer/SKILL.md\n',
      status: 'open' as const,
    };
    const result = validateImproverDeltaSafety(delta, enabledContext());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invariant_violated');
    }
  });

  it('rejects bag statements that reference installed pack paths', () => {
    const delta = {
      kind: 'bag_reference' as const,
      agentKey: 'writer',
      action: 'add' as const,
      referenceKey: 'bag:writer:1',
      statement: 'See packs/core/agents/writer/SKILL.md for the canonical wording.',
      evidence: [{ kind: 'signals', refs: ['a'] }],
    };
    const result = validateImproverDeltaSafety(delta, enabledContext());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invariant_violated');
    }
  });
});

describe('normative routing and evaluation gate', () => {
  it('routes must/never candidates to policy_rule_proposal', () => {
    const cluster = clusterSignals([signal({ kind: 'retrospective_proposal' })])[0];
    expect(cluster).toBeDefined();
    if (cluster === undefined) {
      return;
    }
    const result = planImprovement(
      cluster,
      enabledContext({ candidateText: 'Teams must never skip rollback planning.' }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.kind).toBe('policy_rule_proposal');
    }
  });

  it('rejects skill deltas without evaluation results when building proposals', () => {
    const delta = {
      kind: 'skill_delta' as const,
      target: 'skill:pr-writer@1.3.0',
      previousVersion: '1.2.0',
      proposedVersion: '1.3.0',
      changelog: 'test',
      rationale: 'test',
      evidence: [{ kind: 'signals', refs: ['a'] }],
      status: 'open' as const,
    };
    const result = toProposal(delta, undefined, noLockedPolicy);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('precondition_failed');
    }
  });
});

describe('toProposal recommendation', () => {
  it('flags reject when regressions remain', () => {
    const delta = {
      kind: 'skill_delta' as const,
      target: 'skill:pr-writer@1.3.0',
      previousVersion: '1.2.0',
      proposedVersion: '1.3.0',
      changelog: 'test',
      rationale: 'test',
      evidence: [{ kind: 'signals', refs: ['a'] }],
      status: 'open' as const,
    };
    const result = toProposal(delta, { before: 0.9, after: 0.8, regressions: 1 }, noLockedPolicy);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.recommendation).toBe('reject');
      expect(result.value.proposal.status).toBe('open');
    }
  });

  it('flags accept when evaluation improves without regressions', () => {
    const delta = {
      kind: 'skill_delta' as const,
      target: 'skill:pr-writer@1.3.0',
      previousVersion: '1.2.0',
      proposedVersion: '1.3.0',
      changelog: 'test',
      rationale: 'test',
      evidence: [{ kind: 'signals', refs: ['a'] }],
      status: 'open' as const,
    };
    const result = toProposal(delta, { before: 0.7, after: 0.85, regressions: 0 }, noLockedPolicy);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.recommendation).toBe('accept');
    }
  });

  it('returns validation_failed for bag_reference deltas', () => {
    const delta = {
      kind: 'bag_reference' as const,
      agentKey: 'writer',
      action: 'add' as const,
      referenceKey: 'bag:writer:1',
      statement: 'note',
      evidence: [{ kind: 'signals', refs: ['a'] }],
    };
    const result = toProposal(delta, { before: 1, after: 1, regressions: 0 }, noLockedPolicy);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
  });

  it('returns validation_failed for policy_rule_proposal deltas', () => {
    const delta = {
      kind: 'policy_rule_proposal' as const,
      agentKey: 'writer',
      statement: 'Teams must never skip rollback planning.',
      evidence: [{ kind: 'signals', refs: ['a'] }],
    };
    const result = toProposal(delta, { before: 1, after: 1, regressions: 0 }, noLockedPolicy);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
  });

  it('returns validation_failed when proposed version is not above previousVersion', () => {
    const delta = {
      kind: 'skill_delta' as const,
      target: 'skill:pr-writer@1.1.0',
      previousVersion: '1.2.0',
      proposedVersion: '1.1.0',
      changelog: 'test',
      rationale: 'test',
      evidence: [{ kind: 'signals', refs: ['a'] }],
      status: 'open' as const,
    };
    const result = toProposal(delta, { before: 0.8, after: 0.9, regressions: 0 }, noLockedPolicy);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
  });

  it('returns validation_failed for malformed evaluation scores', () => {
    const delta = {
      kind: 'skill_delta' as const,
      target: 'skill:pr-writer@1.3.0',
      previousVersion: '1.2.0',
      proposedVersion: '1.3.0',
      changelog: 'test',
      rationale: 'test',
      evidence: [{ kind: 'signals', refs: ['a'] }],
      status: 'open' as const,
    };
    const result = toProposal(
      delta,
      { before: Number.NaN, after: 0.9, regressions: 0 },
      noLockedPolicy,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
  });

  it('applies locked policy checks using proposal context', () => {
    const delta = {
      kind: 'skill_delta' as const,
      target: 'skill:pr-writer@1.3.0',
      previousVersion: '1.2.0',
      proposedVersion: '1.3.0',
      changelog: 'test',
      rationale: 'test',
      evidence: [{ kind: 'signals', refs: ['a'] }],
      diff: '- org.approvals.required: true',
      status: 'open' as const,
    };
    const result = toProposal(
      delta,
      { before: 0.8, after: 0.9, regressions: 0 },
      { lockedPolicyKeys: ['org.approvals.required'] },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invariant_violated');
    }
  });
});

describe('shouldRunOnDemand', () => {
  it('is true at the threshold and false below it', () => {
    expect(shouldRunOnDemand(ON_DEMAND_SIGNAL_THRESHOLD)).toBe(true);
    expect(shouldRunOnDemand(ON_DEMAND_SIGNAL_THRESHOLD - 1)).toBe(false);
  });
});

function foldReadyReference(
  overrides: Partial<{
    referenceKey: string;
    weight: number;
    active: boolean;
    aboutMethod: boolean;
    stableRunCount: number;
  }> = {},
) {
  return {
    referenceKey: overrides.referenceKey ?? 'ref-1',
    weight: overrides.weight ?? FOLD_MIN_WEIGHT,
    active: overrides.active ?? true,
    aboutMethod: overrides.aboutMethod ?? true,
    stableRunCount: overrides.stableRunCount ?? FOLD_MIN_RUNS,
  };
}

describe('proposeSkillFold', () => {
  it('proposes a higher skill version when references meet fold preconditions', () => {
    const result = proposeSkillFold(
      [foldReadyReference()],
      {
        agentKey: 'pr-writer',
        currentSkillTarget: 'skill:pr-writer@1.4.0',
      },
      noLockedPolicy,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.proposedVersion).toBe('1.5.0');
      expect(result.value.previousVersion).toBe('1.4.0');
    }
  });

  it('returns precondition_failed when no references are supplied', () => {
    const result = proposeSkillFold(
      [],
      {
        agentKey: 'pr-writer',
        currentSkillTarget: 'skill:pr-writer@1.0.0',
      },
      noLockedPolicy,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('precondition_failed');
    }
  });

  it('returns precondition_failed when weight is below FOLD_MIN_WEIGHT', () => {
    const result = proposeSkillFold(
      [foldReadyReference({ weight: FOLD_MIN_WEIGHT - 0.01 })],
      {
        agentKey: 'pr-writer',
        currentSkillTarget: 'skill:pr-writer@1.0.0',
      },
      noLockedPolicy,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('precondition_failed');
    }
  });

  it('returns precondition_failed when stable runs are below FOLD_MIN_RUNS', () => {
    const result = proposeSkillFold(
      [foldReadyReference({ stableRunCount: FOLD_MIN_RUNS - 1 })],
      {
        agentKey: 'pr-writer',
        currentSkillTarget: 'skill:pr-writer@1.0.0',
      },
      noLockedPolicy,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('precondition_failed');
    }
  });

  it('returns precondition_failed for non-finite weight or stable run counts', () => {
    for (const reference of [
      foldReadyReference({ weight: Number.NaN }),
      foldReadyReference({ stableRunCount: Number.NaN }),
    ]) {
      const result = proposeSkillFold(
        [reference],
        {
          agentKey: 'pr-writer',
          currentSkillTarget: 'skill:pr-writer@1.0.0',
        },
        noLockedPolicy,
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('precondition_failed');
      }
    }
  });
});
