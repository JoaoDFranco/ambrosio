// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { UseCaseContext } from '@ambrosio/app-kit';
import {
  promotionPayloadHash,
  type FederatedUnitView,
  type LineageNode,
  type OkfBundle,
  type OkfDocument,
  type PromotionPayload,
} from '@ambrosio/domain-federation';
import { appError, err, ok, type Iso8601 } from '@ambrosio/kernel';
import type { FederatedBrainMount } from '@ambrosio/schemas';

import {
  FederationSyncAndFlywheelService,
  SYNC_JITTER_WINDOW_SECONDS,
  type FederationPorts,
  type PromoteInput,
} from './federation-sync-and-flywheel';
import {
  FixedJitter,
  HashBoundApprovals,
  InMemoryMountReplicas,
  InMemoryTeamOutbox,
  PrefixHumanActors,
  ScriptedBlindReplay,
  ScriptedCorrections,
  ScriptedFlywheelModels,
  ScriptedSyncPort,
  SeededJitter,
  StaticLineage,
  StaticProjectBindings,
  StaticScreening,
  TEST_CTX,
  createTestDeps,
} from './testing';

const NOW = '2026-01-15T12:00:00.000Z' as Iso8601;

const MOUNTS: readonly FederatedBrainMount[] = [
  {
    brainId: 'personal',
    accessMode: 'read_write',
    classificationCeiling: 'confidential',
    mountedAt: NOW,
  },
  {
    brainId: 'team:alpha',
    accessMode: 'read_write',
    classificationCeiling: 'internal',
    mountedAt: NOW,
  },
  {
    brainId: 'team:beta',
    accessMode: 'read_only_archive',
    classificationCeiling: 'internal',
    mountedAt: NOW,
  },
];

const PAYLOAD: PromotionPayload = {
  statement: 'Retry idempotent writes with a stable key.',
  body: 'Every retry reuses the first attempt key so the server collapses duplicates.',
  tags: ['reliability'],
};

function node(overrides: Partial<LineageNode> & { id: string }): LineageNode {
  return {
    kind: 'unit',
    classification: 'internal',
    visibility: 'shared',
    storageScope: 'brain',
    derivedFrom: [],
    ...overrides,
  };
}

function document(unitKey: string, body: string, rev = 3): OkfDocument {
  return {
    path: `units/decision/${unitKey}.md`,
    frontmatter: {
      type: 'decision',
      title: unitKey,
      description: `Statement of ${unitKey}`,
      tags: ['edit'],
      timestamp: NOW,
      tier: 'T1',
      originBrainId: 'team:alpha',
      unitKey,
      rev,
      dependsOn: [],
      referencedBy: [],
      classification: 'internal',
    },
    body,
  };
}

function bundle(documents: readonly OkfDocument[]): OkfBundle {
  return { brainId: 'team:alpha', generatedAt: NOW, documents, logEntries: [] };
}

function setup(
  toggles: Parameters<typeof createTestDeps>[0] = { 'brain.federation.enabled': 'on' },
  jitter: FixedJitter | SeededJitter = new FixedJitter([0.5]),
) {
  const harness = createTestDeps(toggles);
  const sync = new ScriptedSyncPort();
  const replicas = new InMemoryMountReplicas(MOUNTS);
  replicas.setBundle('team:alpha', bundle([document('unit-a', 'current body', 4)]));
  const bindings = new StaticProjectBindings({ 'project-1': ['team:alpha'] });
  const lineage = new StaticLineage({
    'unit-a': {
      sourceBrain: 'personal',
      rootLineageIds: ['unit-a'],
      nodes: [node({ id: 'unit-a' })],
    },
  });
  const screening = new StaticScreening();
  const outbox = new InMemoryTeamOutbox();
  const approvals = new HashBoundApprovals(harness.clock);
  const corrections = new ScriptedCorrections();
  const models = new ScriptedFlywheelModels();
  const replay = new ScriptedBlindReplay();
  const ports: FederationPorts = {
    sync,
    replicas,
    bindings,
    lineage,
    screening,
    outbox,
    approvals,
    jitter,
    actors: new PrefixHumanActors(),
    corrections,
    models,
    replay,
  };
  const service = new FederationSyncAndFlywheelService(harness.deps, ports);
  return {
    ...harness,
    sync,
    replicas,
    bindings,
    lineage,
    screening,
    outbox,
    approvals,
    corrections,
    models,
    replay,
    service,
  };
}

function approvalPayload(input: PromoteInput): Record<string, unknown> {
  return {
    entries: [
      {
        unitKey: input.unitKey,
        fromScope: 'personal',
        toScope: input.targetBrainId,
        baseRev: input.baseRev,
        payloadHash: promotionPayloadHash(input.payload),
      },
    ],
  };
}

function promotionEntry(): Record<string, unknown> {
  const [entry] = approvalPayload(promoteInput())['entries'] as Record<string, unknown>[];
  return entry ?? {};
}

function promoteInput(overrides: Partial<PromoteInput> = {}): PromoteInput {
  return {
    projectId: 'project-1',
    unitKey: 'unit-a',
    targetBrainId: 'team:alpha',
    baseRev: 4,
    payload: PAYLOAD,
    approvalId: 'approval-1',
    ...overrides,
  };
}

describe('mounted brain sync', () => {
  it('keeps every jittered start delay inside the 900 second window over 1000 seeded samples', () => {
    const { service, clock } = setup(undefined, new SeededJitter(20260115));
    const start = clock.now().getTime();
    for (let index = 0; index < 1000; index += 1) {
      const schedule = service.scheduleSync();
      expect(schedule.delaySeconds).toBeGreaterThanOrEqual(0);
      expect(schedule.delaySeconds).toBeLessThan(SYNC_JITTER_WINDOW_SECONDS);
      expect(new Date(schedule.nextRunAt).getTime() - start).toBe(schedule.delaySeconds * 1000);
    }
  });

  it('floors the jitter unit into whole seconds', () => {
    const { service } = setup(undefined, new FixedJitter([0, 0.5, 0.9999]));
    expect(
      [service.scheduleSync(), service.scheduleSync(), service.scheduleSync()].map(
        (s) => s.delaySeconds,
      ),
    ).toEqual([0, 450, 899]);
  });

  it('reports unavailable with the replica flag when the host cannot be reached', async () => {
    const { service, sync, replicas } = setup();
    sync.next = err(appError('external_failed', 'network down'));
    const result = await service.syncMount(TEST_CTX, 'team:alpha');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unavailable');
      expect(result.error.details?.['replicaServing']).toBe(true);
      expect(result.error.details?.['delaySeconds']).toBe(450);
      expect(typeof result.error.details?.['nextRunAt']).toBe('string');
    }
    expect(replicas.applied).toHaveLength(0);
  });

  it('treats a not-modified answer as a no-op and sends the stored entity tag', async () => {
    const { service, sync, replicas } = setup();
    replicas.setEtag('team:alpha', 'etag-7');
    const result = await service.syncMount(TEST_CTX, 'team:alpha');
    expect(result.ok && result.value.status).toBe('not_modified');
    expect(result.ok && result.value.applied).toBe(0);
    expect(sync.fetches[0]?.etag).toBe('etag-7');
    expect(replicas.applied).toHaveLength(0);
  });

  it('applies a fetched delta in one unit of work and stores its entity tag', async () => {
    const { service, sync, replicas, uow } = setup();
    sync.next = ok({ etag: 'etag-8', bundle: bundle([document('unit-z', 'body')]) });
    const result = await service.syncMount(TEST_CTX, 'team:alpha');
    expect(result.ok && result.value.status).toBe('applied');
    expect(result.ok && result.value.applied).toBe(1);
    expect(replicas.applied).toHaveLength(1);
    expect(uow.commits).toBe(1);
  });

  it('refuses a brain that is not mounted and refuses when federation is off', async () => {
    const { service } = setup();
    const missing = await service.syncMount(TEST_CTX, 'team:gamma');
    expect(!missing.ok && missing.error.code).toBe('not_found');
    const off = setup({});
    const refused = await off.service.syncMount(TEST_CTX, 'team:alpha');
    expect(!refused.ok && refused.error.code).toBe('toggle_off');
  });
});

describe('promotion', () => {
  async function promote(
    s: ReturnType<typeof setup>,
    input: PromoteInput = promoteInput(),
    ctx: UseCaseContext = TEST_CTX,
    register = true,
  ) {
    if (register) {
      s.approvals.register(input.approvalId, approvalPayload(input));
    }
    return s.service.promote(ctx, input);
  }

  function failureCode(result: Awaited<ReturnType<typeof promote>>): unknown {
    return result.ok ? null : result.error.details?.['code'];
  }

  it('stages one outbox row and emits brain.promoted together when every gate passes', async () => {
    const s = setup();
    const result = await promote(s);
    expect(result.ok).toBe(true);
    expect(s.outbox.rows).toHaveLength(1);
    expect(s.outbox.rows[0]?.status).toBe('staged');
    expect(s.outbox.rows[0]?.payloadHash).toBe(promotionPayloadHash(PAYLOAD));
    expect(s.events.events.map((event) => event.type)).toEqual(['brain.promoted']);
    expect(s.approvals.consumed).toHaveLength(1);
  });

  it('blocks a seeded secret at the scrub stage and stages nothing', async () => {
    const s = setup();
    const input = promoteInput({ payload: { ...PAYLOAD, body: `key AKIA${'0'.repeat(16)}` } });
    const result = await promote(s, input);
    expect(failureCode(result)).toBe('promotion_secret_or_pii');
    expect(s.outbox.rows).toHaveLength(0);
    expect(s.approvals.consumed).toHaveLength(0);
    expect(s.events.events).toHaveLength(0);
  });

  it('blocks candidate personal data at the scrub stage', async () => {
    const s = setup();
    const input = promoteInput({ payload: { ...PAYLOAD, body: 'Call +1 415 555 0100 about it.' } });
    expect(failureCode(await promote(s, input))).toBe('promotion_secret_or_pii');
    const terms = setup();
    terms.screening.terms = ['Zephyr'];
    const named = promoteInput({ payload: { ...PAYLOAD, body: 'Zephyr owns this.' } });
    expect(failureCode(await promote(terms, named))).toBe('promotion_secret_or_pii');
  });

  it('fails closed when the external secret scan cannot run', async () => {
    const s = setup();
    s.screening.scan = err(appError('unavailable', 'scanner down'));
    const result = await promote(s);
    expect(!result.ok && result.error.code).toBe('unavailable');
    expect(s.outbox.rows).toHaveLength(0);
  });

  it('blocks a unit that sits two hops from a restricted source before the scrub stage', async () => {
    const s = setup();
    const secretBody = promoteInput({
      payload: { ...PAYLOAD, body: `key AKIA${'0'.repeat(16)}` },
    });
    const deep = new StaticLineage({
      'unit-a': {
        sourceBrain: 'personal',
        rootLineageIds: ['unit-a'],
        nodes: [
          node({ id: 'unit-a', derivedFrom: ['unit-b'] }),
          node({ id: 'unit-b', derivedFrom: ['source-c'] }),
          node({ id: 'source-c', kind: 'source', classification: 'restricted' }),
        ],
      },
    });
    const restricted = new FederationSyncAndFlywheelService(s.deps, {
      ...portsOf(s),
      lineage: deep,
    });
    s.approvals.register(secretBody.approvalId, approvalPayload(secretBody));
    const result = await restricted.promote(TEST_CTX, secretBody);
    expect(failureCode(result)).toBe('promotion_lineage_blocked');
    expect(!result.ok && result.error.details?.['reason']).toBe('lineage_restricted');
    expect(s.outbox.rows).toHaveLength(0);
  });

  it('blocks private and sidecar ancestry', async () => {
    const s = setup();
    for (const [overrides, reason] of [
      [{ visibility: 'private' as const }, 'lineage_private'],
      [{ storageScope: 'external_sidecar' as const }, 'lineage_sidecar'],
    ] as const) {
      const lineage = new StaticLineage({
        'unit-a': {
          sourceBrain: 'personal',
          rootLineageIds: ['unit-a'],
          nodes: [node({ id: 'unit-a', ...overrides })],
        },
      });
      const service = new FederationSyncAndFlywheelService(s.deps, { ...portsOf(s), lineage });
      const input = promoteInput();
      s.approvals.register(input.approvalId, approvalPayload(input));
      const result = await service.promote(TEST_CTX, input);
      expect(!result.ok && result.error.details?.['reason']).toBe(reason);
    }
  });

  it('blocks a local home directory path and suggests the generalised text', async () => {
    const s = setup();
    const input = promoteInput({
      payload: { ...PAYLOAD, body: 'Config lives in /Users/alice/src/app/config.yaml' },
    });
    const result = await promote(s, input);
    expect(failureCode(result)).toBe('promotion_path_unsafe');
    const suggested = !result.ok
      ? (result.error.details?.['suggestedPayload'] as PromotionPayload)
      : null;
    expect(suggested?.body).toBe('Config lives in ~/src/app/config.yaml');
    expect(s.outbox.rows).toHaveLength(0);
  });

  it('rejects a missing approval and a wrong-hash approval without staging', async () => {
    const missing = setup();
    const none = await promote(missing, promoteInput({ approvalId: 'unknown' }), TEST_CTX, false);
    expect(!none.ok && none.error.code).toBe('approval_invalid');

    const wrong = setup();
    wrong.approvals.register('approval-1', {
      entries: [{ ...promotionEntry(), payloadHash: 'sha256:other' }],
    });
    const mismatch = await wrong.service.promote(TEST_CTX, promoteInput());
    expect(!mismatch.ok && mismatch.error.code).toBe('approval_invalid');
    expect(wrong.outbox.rows).toHaveLength(0);
    expect(wrong.events.events).toHaveLength(0);
  });

  it('binds the approval to spec entries with an empty destination binding', async () => {
    const s = setup();
    await promote(s);
    expect(s.approvals.consumed[0]?.payload).toEqual({
      entries: [
        {
          unitKey: 'unit-a',
          fromScope: 'personal',
          toScope: 'team:alpha',
          baseRev: 4,
          payloadHash: promotionPayloadHash(PAYLOAD),
        },
      ],
    });
    expect(s.approvals.consumed[0]?.binding).toEqual({});
  });

  it('rejects a promotion whose base revision no longer matches the replica and consumes nothing', async () => {
    const s = setup();
    s.replicas.setBundle('team:alpha', bundle([document('unit-a', 'newer body', 5)]));
    const result = await promote(s);
    expect(failureCode(result)).toBe('base_revision_changed');
    expect(!result.ok && result.error.code).toBe('conflict');
    expect(s.approvals.consumed).toHaveLength(0);
    expect(s.outbox.rows).toHaveLength(0);
  });

  it('rejects a base revision the approval was not issued for', async () => {
    const s = setup();
    s.approvals.register('approval-1', approvalPayload(promoteInput({ baseRev: 2 })));
    const result = await s.service.promote(TEST_CTX, promoteInput({ baseRev: 4 }));
    expect(!result.ok && result.error.code).toBe('approval_invalid');
    expect(s.outbox.rows).toHaveLength(0);
  });

  it('rejects a machine actor before any lookup', async () => {
    const s = setup();
    const result = await promote(s, promoteInput(), { ...TEST_CTX, actor: 'job:dream' });
    expect(failureCode(result)).toBe('auto_promotion_forbidden');
    expect(s.approvals.consumed).toHaveLength(0);
    expect(s.outbox.rows).toHaveLength(0);
  });

  it('rejects targets that are personal, archived, unmounted or unbound', async () => {
    const s = setup();
    for (const target of ['personal', 'team:beta', 'team:gamma'] as const) {
      const result = await promote(s, promoteInput({ targetBrainId: target }));
      expect(result.ok).toBe(false);
    }
    const unbound = setup();
    unbound.replicas.listMounts = (tx) =>
      new InMemoryMountReplicas([
        ...MOUNTS,
        {
          brainId: 'team:delta',
          accessMode: 'read_write',
          classificationCeiling: 'internal',
          mountedAt: NOW,
        },
      ]).listMounts(tx);
    const result = await promote(unbound, promoteInput({ targetBrainId: 'team:delta' }));
    expect(failureCode(result)).toBe('promotion_target_invalid');
  });

  it('consumes an approval once so a replay is refused', async () => {
    const s = setup();
    expect((await promote(s)).ok).toBe(true);
    const again = await s.service.promote(TEST_CTX, promoteInput());
    expect(!again.ok && again.error.code).toBe('approval_used');
    expect(s.outbox.rows).toHaveLength(1);
  });

  it('refuses when federation is off', async () => {
    const s = setup({});
    const result = await promote(s);
    expect(!result.ok && result.error.code).toBe('toggle_off');
  });
});

function portsOf(s: ReturnType<typeof setup>): FederationPorts {
  return {
    sync: s.sync,
    replicas: s.replicas,
    bindings: s.bindings,
    lineage: s.lineage,
    screening: s.screening,
    outbox: s.outbox,
    approvals: s.approvals,
    jitter: new FixedJitter([0]),
    actors: new PrefixHumanActors(),
    corrections: s.corrections,
    models: s.models,
    replay: s.replay,
  };
}

describe('flywheel', () => {
  function prepare() {
    const s = setup();
    s.replicas.setBundle('team:alpha', bundle([document('unit-a', 'old body')]));
    s.corrections.clusters_ = [
      { id: 'cluster-1', summary: 'wrong retry advice', corrections: ['use a stable key'] },
    ];
    s.corrections.failures = [{ id: 'case-1', description: 'duplicate charge' }];
    s.models.diff = ok({ document: document('unit-a', 'new body'), rationale: 'tighten' });
    return s;
  }

  it('stops before staging when the blind replay still reproduces the failure', async () => {
    const s = prepare();
    s.replay.replayOutcome = ok({ passed: false, detail: 'still duplicates' });
    const result = await s.service.runFlywheel(TEST_CTX, 'team:alpha');
    expect(result.ok && result.value).toEqual({
      status: 'stopped',
      phase: 'replay',
      reason: 'failure_case-1_still_reproduces',
    });
    expect(s.outbox.rows).toHaveLength(0);
    expect(s.replay.probesRun).toBe(0);
  });

  it('stops when a regression probe fails', async () => {
    const s = prepare();
    s.replay.probeOutcome = ok({ passed: false, failures: ['probe-3'] });
    const result = await s.service.runFlywheel(TEST_CTX, 'team:alpha');
    expect(result.ok && result.value).toMatchObject({ status: 'stopped', phase: 'probes' });
    expect(s.outbox.rows).toHaveLength(0);
  });

  it('stages the base revision held by the replica bundle', async () => {
    const s = prepare();
    s.replicas.setBundle('team:alpha', bundle([document('unit-a', 'old body', 3)]));
    await s.service.runFlywheel(TEST_CTX, 'team:alpha');
    expect(s.outbox.rows[0]?.baseRev).toBe(3);
  });

  it('stops when the drafted edit disagrees with the replica about the unit revision', async () => {
    const s = prepare();
    s.models.diff = ok({ document: document('unit-a', 'new body', 9), rationale: 'tighten' });
    const result = await s.service.runFlywheel(TEST_CTX, 'team:alpha');
    expect(result.ok && result.value).toEqual({
      status: 'stopped',
      phase: 'compile',
      reason: 'base_revision_mismatch',
    });
    expect(s.outbox.rows).toHaveLength(0);
    expect(s.replay.replays).toHaveLength(0);
  });

  it('replays against the pack with the edit applied and never against the original', async () => {
    const s = prepare();
    await s.service.runFlywheel(TEST_CTX, 'team:alpha');
    const pack = s.replay.replays[0]?.pack;
    expect(pack?.documents.map((doc) => doc.body)).toEqual(['new body']);
  });

  it('stages a passing edit for sign-off and publishes nothing', async () => {
    const s = prepare();
    const result = await s.service.runFlywheel(TEST_CTX, 'team:alpha');
    expect(result.ok && result.value.status).toBe('staged');
    expect(s.outbox.rows).toHaveLength(1);
    expect(s.outbox.rows[0]?.approvalId).toBeNull();
    expect(s.outbox.rows[0]?.status).toBe('staged');
    expect(s.events.events).toHaveLength(0);
    expect(s.approvals.consumed).toHaveLength(0);
    expect(s.sync.pushes).toHaveLength(0);
  });

  it('stops at diagnosis when there is nothing to cluster and at compile when the model fails', async () => {
    const empty = prepare();
    empty.corrections.clusters_ = [];
    const idle = await empty.service.runFlywheel(TEST_CTX, 'team:alpha');
    expect(idle.ok && idle.value).toMatchObject({ status: 'stopped', phase: 'diagnose' });

    const broken = prepare();
    broken.models.diff = err(appError('unavailable', 'model down'));
    const failed = await broken.service.runFlywheel(TEST_CTX, 'team:alpha');
    expect(failed.ok && failed.value).toMatchObject({ status: 'stopped', phase: 'compile' });
  });

  it('refuses archives and the personal brain', async () => {
    const s = prepare();
    expect((await s.service.runFlywheel(TEST_CTX, 'team:beta')).ok).toBe(false);
    expect((await s.service.runFlywheel(TEST_CTX, 'personal')).ok).toBe(false);
  });
});

describe('federated read labelling', () => {
  function view(overrides: Partial<FederatedUnitView>): FederatedUnitView {
    return {
      brainId: 'personal',
      unitKey: 'u',
      rev: 1,
      subjectKey: 'subject',
      assertionHash: 'h1',
      tier: 'T2',
      locked: false,
      policyDomain: 'technical',
      ...overrides,
    };
  }

  it('labels a cross-brain disagreement instead of dropping either unit', () => {
    const { service } = setup();
    const [read] = service.labelFederatedUnits([
      view({ brainId: 'team:alpha', unitKey: 'a', assertionHash: 'h1' }),
      view({ brainId: 'team:beta', unitKey: 'b', assertionHash: 'h2' }),
    ]);
    expect(read?.kind).toBe('conflict');
    expect(read?.conflictLabel).toBe('[CROSS-BRAIN CONFLICT]');
    expect(read?.units.map((entry) => entry.unit.unitKey)).toEqual(['a', 'b']);
    expect(read?.units.map((entry) => entry.provenanceLabel)).toEqual([
      '[BRAIN: team/alpha]',
      '[BRAIN: team/beta]',
    ]);
  });

  it('lets a locked company position win while keeping the overridden unit visible', () => {
    const { service } = setup();
    const [read] = service.labelFederatedUnits([
      view({
        brainId: 'company:acme',
        unitKey: 'c',
        tier: 'T1',
        locked: true,
        policyDomain: 'security',
        assertionHash: 'h1',
      }),
      view({ brainId: 'personal', unitKey: 'p', assertionHash: 'h2' }),
    ]);
    expect(read?.kind).toBe('locked_precedence');
    expect(read?.units.map((entry) => entry.standing)).toEqual(['winner', 'overridden']);
    expect(read?.conflictLabel).toBe('[CROSS-BRAIN CONFLICT]');
  });

  it('leaves agreeing and single units unlabelled by conflict', () => {
    const { service } = setup();
    const reads = service.labelFederatedUnits([
      view({ brainId: 'team:alpha', unitKey: 'a', subjectKey: 's1' }),
      view({ brainId: 'team:beta', unitKey: 'b', subjectKey: 's1' }),
      view({ unitKey: 'solo', subjectKey: 's2' }),
    ]);
    expect(reads.map((read) => [read.kind, read.conflictLabel])).toEqual([
      ['agreement', null],
      ['single', null],
    ]);
  });
});
