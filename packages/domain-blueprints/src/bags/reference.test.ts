// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { KnowledgeReference } from '@ambrosio/schemas';

import {
  canEditThroughPersonalLayer,
  checkActiveCap,
  createReference,
  importReferenceStatus,
  proposeRetirements,
  routeCandidate,
  transitionReference,
} from './reference';

const gitSha = 'c'.repeat(40);

function teamReference(overrides: Partial<KnowledgeReference> = {}): KnowledgeReference {
  return {
    key: 'implementer-backend/ref/example@r1',
    agents: ['implementer-backend'],
    layer: 'team',
    kind: 'exemplar',
    body: 'Follow the merged pattern for flag-gated metrics.',
    pointers: [{ kind: 'pr', ref: 'acme/repo#12', mergedSha: gitSha }],
    appliesWhen: { paths: ['**/analytics/**'] },
    origin: 'machine',
    source: { kind: 'merged_code' },
    status: 'candidate',
    weight: 0.5,
    usage: { injected: 0, cited: 0 },
    ...overrides,
  } as KnowledgeReference;
}

describe('createReference', () => {
  it('rejects merged_code on the public layer and from an unmerged pull request', () => {
    const publicAttempt = createReference({
      key: 'core/ref/public@r1',
      agents: ['implementer-backend'],
      layer: 'public',
      kind: 'convention',
      body: 'Prefer explicit flags in tests.',
      pointers: [],
      appliesWhen: {},
      origin: 'human',
      source: { kind: 'merged_code' },
    });
    expect(publicAttempt.ok).toBe(false);
    if (publicAttempt.ok) {
      throw new Error('expected failure');
    }
    expect(publicAttempt.error.code).toBe('validation_failed');

    const unmerged = createReference({
      key: 'implementer-backend/ref/unmerged@r1',
      agents: ['implementer-backend'],
      layer: 'team',
      kind: 'exemplar',
      body: 'Pattern from a merged pull request.',
      pointers: [{ kind: 'pr', ref: 'acme/repo#9', mergedSha: gitSha }],
      appliesWhen: {},
      origin: 'machine',
      source: { kind: 'merged_code' },
      mergedCodeRules: { prMerged: false, authoredByMe: false },
    });
    expect(unmerged.ok).toBe(false);
    if (unmerged.ok) {
      throw new Error('expected failure');
    }
    expect(unmerged.error.code).toBe('validation_failed');
  });

  it('rejects counter_example sources that are not my_note', () => {
    const attempt = createReference({
      key: 'implementer-backend/ref/counter@r1',
      agents: ['implementer-backend'],
      layer: 'team',
      kind: 'counter_example',
      body: 'Do not use blocking calls here.',
      pointers: [],
      appliesWhen: {},
      origin: 'human',
      source: { kind: 'verdict' },
    });
    expect(attempt.ok).toBe(false);
    if (attempt.ok) {
      throw new Error('expected failure');
    }
    expect(attempt.error.code).toBe('validation_failed');
  });

  it('rejects merged_code exemplars authored by me or without a mergedSha pointer', () => {
    const ownPr = createReference({
      key: 'implementer-backend/ref/own@r1',
      agents: ['implementer-backend'],
      layer: 'team',
      kind: 'exemplar',
      body: 'Pattern from my pull request.',
      pointers: [{ kind: 'pr', ref: 'acme/repo#4', mergedSha: gitSha }],
      appliesWhen: {},
      origin: 'machine',
      source: { kind: 'merged_code' },
      mergedCodeRules: { prMerged: true, authoredByMe: true },
    });
    expect(ownPr.ok).toBe(false);
    if (ownPr.ok) {
      throw new Error('expected failure');
    }
    expect(ownPr.error.code).toBe('validation_failed');

    const missingSha = createReference({
      key: 'implementer-backend/ref/no-sha@r1',
      agents: ['implementer-backend'],
      layer: 'team',
      kind: 'exemplar',
      body: 'Pattern without merge SHA.',
      pointers: [{ kind: 'pr', ref: 'acme/repo#5' }],
      appliesWhen: {},
      origin: 'machine',
      source: { kind: 'merged_code' },
      mergedCodeRules: { prMerged: true, authoredByMe: false },
    });
    expect(missingSha.ok).toBe(false);
    if (missingSha.ok) {
      throw new Error('expected failure');
    }
    expect(missingSha.error.code).toBe('validation_failed');
  });

  it('always creates machine and personal references as candidates', () => {
    const created = createReference({
      key: 'implementer-backend/ref/imported@r1',
      agents: ['implementer-backend'],
      layer: 'team',
      kind: 'convention',
      body: 'Prefer explicit flags in tests.',
      pointers: [],
      appliesWhen: {},
      origin: 'machine',
      source: { kind: 'import' },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      throw new Error('expected success');
    }
    expect(created.value.status).toBe('candidate');

    const personal = createReference({
      key: 'implementer-backend/ref/mine@r1',
      agents: ['implementer-backend'],
      layer: 'personal',
      kind: 'convention',
      body: 'Prefer explicit flags in tests.',
      pointers: [],
      appliesWhen: {},
      origin: 'machine',
      source: { kind: 'import' },
      reviewedInTeamCatalogue: true,
    });
    expect(personal.ok).toBe(true);
    if (!personal.ok) {
      throw new Error('expected success');
    }
    expect(personal.value.status).toBe('candidate');
  });

  it('starts a reviewed team catalogue entry active only with the cap input and room for every agent', () => {
    const input = {
      key: 'implementer-backend/ref/reviewed@r1',
      agents: ['implementer-backend', 'reviewer-backend'],
      layer: 'team' as const,
      kind: 'convention' as const,
      body: 'Prefer explicit flags in tests.',
      pointers: [],
      appliesWhen: {},
      origin: 'human' as const,
      source: { kind: 'import' as const },
      reviewedInTeamCatalogue: true,
    };
    const missingCap = createReference(input);
    expect(missingCap.ok).toBe(false);
    if (missingCap.ok) {
      throw new Error('expected failure');
    }
    expect(missingCap.error.code).toBe('validation_failed');

    const full: KnowledgeReference[] = [];
    for (let index = 0; index < 150; index += 1) {
      full.push(
        teamReference({
          key: `reviewer-backend/ref/active-${index}@r1`,
          agents: ['reviewer-backend'],
          status: 'active',
          kind: 'check',
          source: { kind: 'manual' },
        }),
      );
    }
    const capped = createReference({ ...input, activeCap: { references: full } });
    expect(capped.ok).toBe(false);
    if (capped.ok) {
      throw new Error('expected failure');
    }
    expect(capped.error.code).toBe('budget_exceeded');

    const accepted = createReference({ ...input, activeCap: { references: [] } });
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) {
      throw new Error('expected success');
    }
    expect(accepted.value.status).toBe('active');
  });

  it('rejects weights outside the unit interval', () => {
    const attempt = createReference({
      key: 'implementer-backend/ref/heavy@r1',
      agents: ['implementer-backend'],
      layer: 'team',
      kind: 'convention',
      body: 'Prefer explicit flags in tests.',
      pointers: [],
      appliesWhen: {},
      origin: 'human',
      source: { kind: 'manual' },
      weight: 1.5,
    });
    expect(attempt.ok).toBe(false);
    if (attempt.ok) {
      throw new Error('expected failure');
    }
    expect(attempt.error.code).toBe('validation_failed');
  });

  it('rejects normative wording at creation time', () => {
    const attempt = createReference({
      key: 'implementer-backend/ref/norm@r1',
      agents: ['implementer-backend'],
      layer: 'team',
      kind: 'convention',
      body: 'Never skip the migration gate.',
      pointers: [],
      appliesWhen: {},
      origin: 'human',
      source: { kind: 'manual' },
    });
    expect(attempt.ok).toBe(false);
    if (attempt.ok) {
      throw new Error('expected failure');
    }
    expect(attempt.error.code).toBe('validation_failed');
  });
});

describe('routeCandidate', () => {
  it('routes text containing must to a Class D policy proposal instead of a bag reference', () => {
    expect(routeCandidate('Teams must enable the flag in tests.')).toEqual({
      route: 'policy_proposal',
      riskClass: 'D',
    });
    expect(routeCandidate('Prefer enabling the flag in tests.')).toEqual({
      route: 'bag_reference',
    });
  });

  it('matches must and never case-insensitively as whole words only', () => {
    expect(routeCandidate('Never skip the legacy path.')).toEqual({
      route: 'policy_proposal',
      riskClass: 'D',
    });
    expect(routeCandidate('MUST enable the flag explicitly.')).toEqual({
      route: 'policy_proposal',
      riskClass: 'D',
    });
    expect(routeCandidate('Must enable the flag explicitly.')).toEqual({
      route: 'policy_proposal',
      riskClass: 'D',
    });
    expect(routeCandidate('Spread mustard on the legacy bun.')).toEqual({
      route: 'bag_reference',
    });
  });
});

describe('transitionReference', () => {
  it('requires a human decision to activate a candidate and rejects active to candidate', () => {
    const candidate = teamReference({
      status: 'candidate',
      kind: 'convention',
      source: { kind: 'manual' },
    });
    const blocked = transitionReference(candidate, 'active');
    expect(blocked.ok).toBe(false);
    if (blocked.ok) {
      throw new Error('expected failure');
    }
    expect(blocked.error.code).toBe('invariant_violated');

    const activated = transitionReference(candidate, 'active', {
      humanDecision: true,
      activeCap: { references: [] },
    });
    expect(activated.ok).toBe(true);
    if (!activated.ok) {
      throw new Error('expected success');
    }
    expect(activated.value.status).toBe('active');
    expect(activated.value.key).toBe('implementer-backend/ref/example@r2');

    const active = teamReference({
      status: 'active',
      kind: 'convention',
      source: { kind: 'manual' },
    });
    const backwards = transitionReference(active, 'candidate');
    expect(backwards.ok).toBe(false);
    if (backwards.ok) {
      throw new Error('expected failure');
    }
    expect(backwards.error.code).toBe('invariant_violated');
  });

  it('returns budget_exceeded when activating a 151st reference for one agent and layer', () => {
    const activeReferences: KnowledgeReference[] = [];
    for (let index = 0; index < 150; index += 1) {
      activeReferences.push(
        teamReference({
          key: `implementer-backend/ref/active-${index}@r1`,
          status: 'active',
          kind: 'check',
          source: { kind: 'manual' },
        }),
      );
    }
    const candidate = teamReference({
      key: 'implementer-backend/ref/new-active@r1',
      status: 'candidate',
      kind: 'check',
      source: { kind: 'manual' },
    });
    const cap = checkActiveCap({
      agentKey: 'implementer-backend',
      layer: 'team',
      references: activeReferences,
    });
    expect(cap.ok).toBe(false);
    if (cap.ok) {
      throw new Error('expected cap failure');
    }
    expect(cap.error.code).toBe('budget_exceeded');

    const activation = transitionReference(candidate, 'active', {
      humanDecision: true,
      activeCap: { references: activeReferences },
    });
    expect(activation.ok).toBe(false);
    if (activation.ok) {
      throw new Error('expected activation failure');
    }
    expect(activation.error.code).toBe('budget_exceeded');
  });

  it('rejects activation when the active references are not supplied', () => {
    const candidate = teamReference({
      status: 'candidate',
      kind: 'check',
      source: { kind: 'manual' },
    });
    const activation = transitionReference(candidate, 'active', { humanDecision: true });
    expect(activation.ok).toBe(false);
    if (activation.ok) {
      throw new Error('expected failure');
    }
    expect(activation.error.code).toBe('validation_failed');

    const stale = { ...candidate, status: 'stale' as const };
    const reVerified = transitionReference(stale, 'active', { humanDecision: true });
    expect(reVerified.ok).toBe(false);
    if (reVerified.ok) {
      throw new Error('expected failure');
    }
    expect(reVerified.error.code).toBe('validation_failed');
  });

  it('checks the cap for every agent that holds the reference, not only the first', () => {
    const crowdedSecondAgent: KnowledgeReference[] = [];
    for (let index = 0; index < 150; index += 1) {
      crowdedSecondAgent.push(
        teamReference({
          key: `reviewer-backend/ref/active-${index}@r1`,
          agents: ['reviewer-backend'],
          status: 'active',
          kind: 'check',
          source: { kind: 'manual' },
        }),
      );
    }
    const shared = teamReference({
      agents: ['implementer-backend', 'reviewer-backend'],
      status: 'candidate',
      kind: 'check',
      source: { kind: 'manual' },
    });
    const activation = transitionReference(shared, 'active', {
      humanDecision: true,
      activeCap: { references: crowdedSecondAgent },
    });
    expect(activation.ok).toBe(false);
    if (activation.ok) {
      throw new Error('expected activation failure');
    }
    expect(activation.error.code).toBe('budget_exceeded');

    const roomy = transitionReference(shared, 'active', {
      humanDecision: true,
      activeCap: { references: crowdedSecondAgent, maxActive: 151 },
    });
    expect(roomy.ok).toBe(true);
  });

  it('rejects same-status transitions as invariant violations', () => {
    const statuses = ['candidate', 'active', 'stale', 'retired'] as const;
    for (const status of statuses) {
      const result = transitionReference(
        teamReference({ status, kind: 'check', source: { kind: 'manual' } }),
        status,
        { humanDecision: true, activeCap: { references: [] } },
      );
      expect(result.ok).toBe(false);
      if (result.ok) {
        throw new Error('expected failure');
      }
      expect(result.error.code).toBe('invariant_violated');
    }
  });

  it('allows stale to active with human decision and active or stale to retired', () => {
    const stale = teamReference({
      status: 'stale',
      kind: 'check',
      source: { kind: 'manual' },
    });
    const blocked = transitionReference(stale, 'active');
    expect(blocked.ok).toBe(false);
    if (blocked.ok) {
      throw new Error('expected failure');
    }
    expect(blocked.error.code).toBe('invariant_violated');

    const reVerified = transitionReference(stale, 'active', {
      humanDecision: true,
      activeCap: { references: [] },
    });
    expect(reVerified.ok).toBe(true);
    if (!reVerified.ok) {
      throw new Error('expected success');
    }
    expect(reVerified.value.status).toBe('active');

    const active = teamReference({
      status: 'active',
      kind: 'check',
      source: { kind: 'manual' },
    });
    const toStale = transitionReference(active, 'stale');
    expect(toStale.ok).toBe(true);
    if (!toStale.ok) {
      throw new Error('expected success');
    }
    expect(toStale.value.status).toBe('stale');

    const retiredFromActive = transitionReference(active, 'retired');
    expect(retiredFromActive.ok).toBe(true);
    if (!retiredFromActive.ok) {
      throw new Error('expected success');
    }
    expect(retiredFromActive.value.status).toBe('retired');

    const retiredFromStale = transitionReference({ ...active, status: 'stale' }, 'retired');
    expect(retiredFromStale.ok).toBe(true);
    if (!retiredFromStale.ok) {
      throw new Error('expected success');
    }
    expect(retiredFromStale.value.status).toBe('retired');
  });

  it('activates a human-origin note only after wording and scope are confirmed', () => {
    const note = teamReference({
      status: 'candidate',
      kind: 'note',
      origin: 'human',
      source: { kind: 'my_note' },
      layer: 'personal',
    });
    const blocked = transitionReference(note, 'active', { humanDecision: true });
    expect(blocked.ok).toBe(false);
    if (blocked.ok) {
      throw new Error('expected failure');
    }
    expect(blocked.error.code).toBe('invariant_violated');

    const confirmed = transitionReference(note, 'active', {
      confirmedWordingAndScope: true,
      activeCap: { references: [] },
    });
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) {
      throw new Error('expected success');
    }
    expect(confirmed.value.status).toBe('active');
  });

  it('activates team catalogue imports without a separate human decision', () => {
    const imported = teamReference({
      status: 'candidate',
      kind: 'convention',
      source: { kind: 'import' },
    });
    const activated = transitionReference(imported, 'active', {
      fromReviewedTeamCatalogueMerge: true,
      activeCap: { references: [] },
    });
    expect(activated.ok).toBe(true);
    if (!activated.ok) {
      throw new Error('expected success');
    }
    expect(activated.value.status).toBe('active');
  });
});

describe('importReferenceStatus', () => {
  it('starts imports as candidate except reviewed team catalogue entries', () => {
    expect(importReferenceStatus('personal', true)).toBe('candidate');
    expect(importReferenceStatus('team', false)).toBe('candidate');
    expect(importReferenceStatus('team', true)).toBe('active');
  });
});

describe('canEditThroughPersonalLayer', () => {
  it('allows personal references and blocks team references', () => {
    expect(
      canEditThroughPersonalLayer(
        teamReference({ layer: 'personal', source: { kind: 'my_note' } }),
      ),
    ).toBe(true);
    expect(canEditThroughPersonalLayer(teamReference())).toBe(false);
  });
});

describe('proposeRetirements', () => {
  it('returns Class C proposals for the lowest-value active references', () => {
    const references: KnowledgeReference[] = [
      teamReference({
        key: 'implementer-backend/ref/high@r1',
        status: 'active',
        weight: 0.9,
        kind: 'check',
        source: { kind: 'manual' },
      }),
      teamReference({
        key: 'implementer-backend/ref/low@r1',
        status: 'active',
        weight: 0.1,
        kind: 'check',
        source: { kind: 'manual' },
      }),
    ];
    const proposals = proposeRetirements(references, 'implementer-backend', 'team', 1);
    expect(proposals).toEqual([
      {
        riskClass: 'C',
        referenceKey: 'implementer-backend/ref/low@r1',
        reason: 'active_cap',
      },
    ]);
  });
});
