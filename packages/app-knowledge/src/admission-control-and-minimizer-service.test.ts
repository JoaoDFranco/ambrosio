// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { AppDeps } from '@ambrosio/app-kit';
import {
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { admissionCandidateHash, type AdmissionCandidate } from '@ambrosio/domain-knowledge';
import { ok } from '@ambrosio/kernel';
import type {
  RoutedProjectBrainBinding,
  RoutedProjectBrainEnvelope,
  TeamRoutingMode,
} from '@ambrosio/schemas';

import {
  AdmissionControlAndMinimizerService,
  type AdmissionRequest,
} from './admission-control-and-minimizer-service';
import {
  InMemoryAdmissionAudit,
  InMemoryTeamOutboxRows,
  MutableClock,
  RecordingMinimizer,
  RecordingPersonalProposals,
  ScriptedPromotionGate,
  ScriptedScoringModels,
  SnapshotUnitOfWork,
  StaticTeamCharters,
  sequentialIds,
  testContext,
} from './testing';

const WRITABLE_ROLES: readonly RoutedProjectBrainBinding['bindingRole'][] = [
  'write_team',
  'shared_fanout',
];

function binding(
  brainId: string,
  role: RoutedProjectBrainBinding['bindingRole'],
  order: number,
): RoutedProjectBrainBinding {
  return {
    projectId: 'project-1',
    brainId,
    bindingRole: role,
    bindingOrder: order,
    scopeFilter: { repoFilter: [], pathGlobs: [], domainPrefixes: [], catalogFilter: [] },
  };
}

function envelope(
  mode: TeamRoutingMode,
  bindings: readonly RoutedProjectBrainBinding[],
  sidecar = false,
): RoutedProjectBrainEnvelope {
  return {
    projectId: 'project-1',
    projectSlug: 'checkout',
    teamRoutingMode: mode,
    allowedReadScopes: sidecar ? [] : ['personal', ...bindings.map((item) => item.brainId)],
    readOnlyArchiveScopes: [],
    personalWriteEnabled: !sidecar,
    targetTeamBrains: bindings
      .filter((item) => WRITABLE_ROLES.includes(item.bindingRole))
      .map((item) => ({
        brainId: item.brainId,
        bindingRole: item.bindingRole,
        repoFilter: [],
        pathGlobs: [],
        domainPrefixes: [],
        catalogFilter: [],
      })),
    classificationCeiling: 'confidential',
    sidecarAirgap: sidecar,
    envelopeHash: `sha256:${'0'.repeat(64)}`,
  };
}

const SINGLE = envelope('single_team', [binding('team:alpha', 'write_team', 0)]);
const MULTI = envelope('multi_team', [
  binding('team:alpha', 'write_team', 0),
  binding('team:beta', 'shared_fanout', 1),
]);

function candidate(overrides: Partial<AdmissionCandidate> = {}): AdmissionCandidate {
  return {
    text: 'TRANSCRIPT-MARKER the engineer said retries must reuse the idempotency key.',
    storageScope: 'brain',
    ephemeral: false,
    episodeState: 'closed_verified',
    contentCategory: 'service_invariant',
    evidence: [
      {
        originKey: 'origin-1',
        synthetic: false,
        quoteHashOk: true,
        probePassed: false,
        ownerPinned: false,
      },
    ],
    ...overrides,
  };
}

function request(overrides: Partial<AdmissionRequest> = {}): AdmissionRequest {
  return {
    candidate: candidate(),
    claim: 'Retries must reuse the idempotency key.',
    evidenceLocator: 'doc:retries#12',
    lineage: [
      {
        id: 'origin-1',
        kind: 'source',
        classification: 'internal',
        visibility: 'shared',
        storageScope: 'brain',
        derivedFrom: [],
      },
    ],
    ...overrides,
  };
}

function setup() {
  const clock = new MutableClock();
  const audit = new InMemoryAdmissionAudit();
  const outbox = new InMemoryTeamOutboxRows();
  const proposals = new RecordingPersonalProposals();
  const uow = new SnapshotUnitOfWork([audit, outbox, proposals]);
  const deps: AppDeps = {
    clock,
    ids: sequentialIds('bbbbbbbb'),
    uow,
    events: new RecordingEventSink(),
    toggles: new StaticToggles(),
    settings: new StaticSettings(),
    logger: newRecordingLogger(),
  };
  const models = new ScriptedScoringModels();
  models.utilityScores = {
    personal: 0.5,
    teams: { 'team:alpha': 0.5, 'team:beta': 0.5, 'team:gamma': 1 },
  };
  models.similarityScores = {
    personal: 0.5,
    teams: { 'team:alpha': 0.5, 'team:beta': 0.5, 'team:gamma': 0 },
  };
  const minimizer = new RecordingMinimizer();
  const gate = new ScriptedPromotionGate();
  const service = new AdmissionControlAndMinimizerService(deps, {
    audit,
    outbox,
    models,
    charters: new StaticTeamCharters(),
    minimizer,
    gate,
    proposals,
  });
  return { service, audit, outbox, proposals, models, minimizer, gate, uow };
}

const ctx = testContext();

describe('admission firewall', () => {
  const rejected: [string, Partial<AdmissionCandidate>, string][] = [
    ['a sidecar artifact', { storageScope: 'external_sidecar' }, 'external_sidecar'],
    ['an ephemeral turn', { ephemeral: true }, 'ephemeral'],
    ['a secret', { text: `key AKIA${'0'.repeat(16)}` }, 'secret'],
    ['a personal life term', { text: 'My salary negotiation notes.' }, 'personal_life'],
    ['an identifier', { text: 'Employee 123-45-6789 asked.' }, 'sensitive_identifier'],
    ['unresolved chatter', { episodeState: 'open_exploratory' }, 'unresolved_exploration'],
  ];

  for (const [label, overrides, category] of rejected) {
    it(`rejects ${label} before any model call and keeps only a hash audit row`, async () => {
      const s = setup();
      const result = await s.service.admit(
        ctx,
        request({ candidate: candidate(overrides) }),
        MULTI,
      );
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      expect(result.value.verdict.stage0Verdict).toBe('rejected_firewall');
      expect(result.value.verdict.stage0Category).toBe(category);
      expect(result.value.proposalId).toBeNull();
      expect(result.value.staged).toEqual([]);
      expect(s.models.calls).toBe(0);
      expect(s.minimizer.inputs).toHaveLength(0);
      expect(s.proposals.submissions).toHaveLength(0);
      expect(s.outbox.rows).toHaveLength(0);
      expect(s.audit.rows).toHaveLength(1);
      const row = s.audit.rows[0];
      expect(row?.candidateSha256).toMatch(/^sha256:/);
      expect(row?.stage0Verdict).toBe('rejected_firewall');
      expect(Object.keys(row ?? {})).not.toContain('text');
      const serialised = JSON.stringify(s.audit.rows);
      expect(serialised).not.toContain(overrides.text ?? 'TRANSCRIPT-MARKER');
    });
  }

  it('also screens the distilled claim, which is what a team would receive', async () => {
    const s = setup();
    const result = await s.service.admit(
      ctx,
      request({ claim: `Use key AKIA${'0'.repeat(16)} for retries.` }),
      SINGLE,
    );
    expect(result.ok && result.value.verdict.stage0Category).toBe('secret');
    expect(s.models.calls).toBe(0);
    expect(s.outbox.rows).toHaveLength(0);
  });

  it('refuses a sidecar-isolated project because it has no write target', async () => {
    const s = setup();
    const isolated = envelope('sidecar_isolated', [], true);
    const result = await s.service.admit(ctx, request(), isolated);
    expect(!result.ok && result.error.details?.['code']).toBe('envelope_scope_violation');
    expect(s.audit.rows).toHaveLength(0);
    expect(s.models.calls).toBe(0);
  });
});

describe('dual-horizon thresholds', () => {
  it('admits personal at or above 0.65 and a team at or above 0.75 independently', async () => {
    const s = setup();
    s.models.utilityScores.teams['team:beta'] = 0.3;
    const result = await s.service.admit(ctx, request(), MULTI);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const { verdict } = result.value;
    expect(verdict.scorePersonal).toBeGreaterThanOrEqual(0.65);
    expect(verdict.scoresTeam['team:alpha']).toBeGreaterThanOrEqual(0.75);
    expect(verdict.scoresTeam['team:beta']).toBeLessThan(0.75);
    expect(verdict.admittedPersonal).toBe(true);
    expect(verdict.admittedTeams).toEqual(['team:alpha']);
    expect(result.value.staged.map((row) => row.brainId)).toEqual(['team:alpha']);
    expect(s.outbox.rows.map((row) => row.targetBrainId)).toEqual(['team:alpha']);
  });

  it('stages nothing for a team when the personal horizon falls below 0.65', async () => {
    const s = setup();
    s.models.utilityScores.personal = 0.1;
    const weak = candidate({ contentCategory: 'meeting_summary' });
    const result = await s.service.admit(ctx, request({ candidate: weak }), SINGLE);
    expect(result.ok && result.value.verdict.scorePersonal).toBeLessThan(0.65);
    expect(result.ok && result.value.verdict.admittedPersonal).toBe(false);
    expect(result.ok && result.value.proposalId).toBeNull();
    expect(s.outbox.rows).toHaveLength(0);
    expect(s.audit.rows).toHaveLength(1);
  });

  it('submits an admitted personal candidate as a proposal through the pipeline port', async () => {
    const s = setup();
    const result = await s.service.admit(ctx, request(), SINGLE);
    expect(result.ok && result.value.proposalId).toBe('proposal-1');
    expect(s.proposals.submissions).toHaveLength(1);
    expect(s.proposals.submissions[0]?.claim).toBe('Retries must reuse the idempotency key.');
  });

  it('applies the synthetic-correlation penalty to a candidate backed only by one synthetic origin', async () => {
    const s = setup();
    const synthetic = candidate({
      evidence: [
        {
          originKey: 'origin-s',
          synthetic: true,
          quoteHashOk: false,
          probePassed: false,
          ownerPinned: false,
        },
      ],
    });
    const result = await s.service.admit(ctx, request({ candidate: synthetic }), SINGLE);
    expect(result.ok && result.value.verdict.admittedPersonal).toBe(false);
    expect(s.outbox.rows).toHaveLength(0);
  });

  it('fails closed when a scoring model is unavailable and writes nothing', async () => {
    const s = setup();
    s.models.failing = true;
    const result = await s.service.admit(ctx, request(), SINGLE);
    expect(!result.ok && result.error.code).toBe('unavailable');
    expect(s.audit.rows).toHaveLength(0);
    expect(s.proposals.submissions).toHaveLength(0);
  });
});

describe('team minimiser', () => {
  it('hands the minimiser only the claim, evidence locator and charter, never transcript text', async () => {
    const s = setup();
    await s.service.admit(ctx, request(), SINGLE);
    expect(s.minimizer.inputs).toHaveLength(1);
    const input = s.minimizer.inputs[0];
    expect(Object.keys(input ?? {}).sort()).toEqual([
      'claim',
      'evidenceLocator',
      'teamCharter',
      'transmissionNorm',
    ]);
    expect(JSON.stringify(s.minimizer.inputs)).not.toContain('TRANSCRIPT-MARKER');
    expect(input?.teamCharter).toBe('Charter of team:alpha');
  });

  it('strips local paths from the claim before the minimiser sees it', async () => {
    const s = setup();
    await s.service.admit(
      ctx,
      request({ claim: 'Keep config in /Users/alice/src/app.yaml for retries.' }),
      SINGLE,
    );
    expect(s.minimizer.inputs[0]?.claim).toBe('Keep config in ~/src/app.yaml for retries.');
  });

  it('stages only for teams inside the envelope even when another team would score high', async () => {
    const s = setup();
    const result = await s.service.admit(ctx, request(), SINGLE);
    expect(result.ok && result.value.verdict.admittedTeams).toEqual(['team:alpha']);
    expect(Object.keys(result.ok ? result.value.verdict.scoresTeam : {})).toEqual(['team:alpha']);
    expect(s.outbox.rows.map((row) => row.targetBrainId)).toEqual(['team:alpha']);
    expect(s.outbox.rows[0]?.status).toBe('staged');
    expect(s.outbox.rows[0]?.payloadHash).toMatch(/^sha256:/);
  });

  it('never targets a bound read-only brain or an archive', async () => {
    const s = setup();
    const readOnly = envelope('single_team', [
      binding('team:alpha', 'write_team', 0),
      binding('team:beta', 'read_only', 1),
      binding('team:archive', 'read_only', 2),
    ]);
    s.models.utilityScores.teams['team:archive'] = 1;
    await s.service.admit(ctx, request(), readOnly);
    expect(s.outbox.rows.map((row) => row.targetBrainId)).toEqual(['team:alpha']);
  });

  it('withholds a team whose minimised text leaks a path or personal contact data and still keeps the personal proposal', async () => {
    const s = setup();
    s.minimizer.respond = () => ok('Call +1 415 555 0100 about retries.');
    const result = await s.service.admit(ctx, request(), SINGLE);
    expect(result.ok && result.value.withheld.map((item) => item.brainId)).toEqual(['team:alpha']);
    expect(result.ok && result.value.proposalId).toBe('proposal-1');
    expect(s.outbox.rows).toHaveLength(0);
  });

  it('withholds a team when the promotion checks block the minimised claim', async () => {
    const s = setup();
    s.gate.blocked.set(admissionCandidateHash(candidate()), 'lineage_private');
    const result = await s.service.admit(ctx, request(), SINGLE);
    expect(result.ok && result.value.withheld).toEqual([
      { brainId: 'team:alpha', reason: 'lineage_private' },
    ]);
    expect(s.outbox.rows).toHaveLength(0);
    expect(s.audit.rows).toHaveLength(1);
  });

  it('passes the candidate lineage to the promotion gate instead of the evidence locator', async () => {
    const s = setup();
    await s.service.admit(ctx, request(), SINGLE);
    const asked = s.gate.requests[0];
    expect(asked?.unitKey).toBe(admissionCandidateHash(candidate()));
    expect(asked?.lineage?.rootLineageIds).toEqual(['origin-1']);
    expect(asked?.lineage?.nodes.map((node) => node.id)).toEqual(['origin-1']);
  });

  it('keeps a team outbox empty when the evidence lineage is private or restricted', async () => {
    for (const bad of [
      { visibility: 'private' as const, classification: 'internal' as const },
      { visibility: 'shared' as const, classification: 'restricted' as const },
    ]) {
      const s = setup();
      const result = await s.service.admit(
        ctx,
        request({
          lineage: [
            {
              id: 'origin-1',
              kind: 'source',
              storageScope: 'brain',
              derivedFrom: [],
              ...bad,
            },
          ],
        }),
        SINGLE,
      );
      expect(result.ok && result.value.withheld).toHaveLength(1);
      expect(s.outbox.rows).toHaveLength(0);
    }
  });

  it('rolls the audit row, proposal and outbox rows back together when one write fails', async () => {
    const s = setup();
    s.proposals.failing = true;
    const result = await s.service.admit(ctx, request(), MULTI);
    expect(result.ok).toBe(false);
    expect(s.audit.rows).toHaveLength(0);
    expect(s.outbox.rows).toHaveLength(0);
    expect(s.uow.rollbacks).toBe(1);
  });

  it('commits the audit row, proposal and outbox rows in one transaction', async () => {
    const s = setup();
    const result = await s.service.admit(ctx, request(), MULTI);
    expect(result.ok).toBe(true);
    expect(s.uow.commits).toBe(1);
    expect(s.audit.rows).toHaveLength(1);
    expect(s.outbox.rows.length).toBeGreaterThan(0);
  });
});
