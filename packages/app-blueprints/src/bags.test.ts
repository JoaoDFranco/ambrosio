// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { hashPayload } from '@ambrosio/kernel';
import type {
  KnowledgeReference,
  SettingKey,
  SettingValue,
  ToggleKey,
  ToggleMode,
} from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import {
  BagService,
  referenceDecisionPayload,
  type DecideReferenceInput,
  type ProposeReferenceInput,
  type ReferenceDecision,
} from './bags.js';
import type { StoredReferenceRow } from './ports/bags.js';
import {
  InMemoryAgentInventory,
  createInMemoryBagPorts,
  type InMemoryBagPorts,
} from './testing/bags-fakes.js';

const ctx: UseCaseContext = {
  actor: 'human:test.user',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

const NOW = new Date('2026-01-20T12:00:00.000Z');
const MERGE_SHA = 'a'.repeat(40);

type Setup = {
  readonly service: BagService;
  readonly ports: InMemoryBagPorts;
  readonly events: RecordingEventSink;
};

function setup(
  toggles: Partial<Record<ToggleKey, ToggleMode>> = {},
  settings: Partial<{ [K in SettingKey]: SettingValue<K> }> = {},
): Setup {
  let counter = 0;
  const events = new RecordingEventSink();
  const deps: AppDeps = {
    clock: { now: () => NOW },
    ids: {
      next: () => {
        counter += 1;
        return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
      },
    },
    uow: new InMemoryUnitOfWork(),
    events,
    toggles: new StaticToggles(toggles),
    settings: new StaticSettings(settings),
    logger: newRecordingLogger(),
  };
  const ports = createInMemoryBagPorts();
  return { service: new BagService(deps, ports), ports, events };
}

function reference(slug: string, overrides: Partial<KnowledgeReference> = {}): KnowledgeReference {
  return {
    key: `impl/ref/${slug}@r1`,
    agents: ['impl'],
    layer: 'personal',
    kind: 'convention',
    body: 'Prefer the shared retry helper for outbound calls.',
    pointers: [],
    appliesWhen: {},
    origin: 'machine',
    source: { kind: 'manual' },
    status: 'active',
    weight: 0.5,
    usage: { injected: 0, cited: 0 },
    ...overrides,
  };
}

function seed(ports: InMemoryBagPorts, id: string, ref: KnowledgeReference): StoredReferenceRow {
  const row: StoredReferenceRow = {
    id,
    reference: ref,
    revision: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  ports.references.seed(row);
  return row;
}

function decision(
  ports: InMemoryBagPorts,
  row: StoredReferenceRow,
  spec: ReferenceDecision,
  approvalId = `approval-${row.id}-${spec.decision}`,
): DecideReferenceInput {
  const payloadHash = hashPayload(referenceDecisionPayload(row, row.revision, spec));
  ports.approvals.register(approvalId, {
    referenceId: row.id,
    baseRev: row.revision,
    payloadHash,
  });
  return { ...spec, referenceId: row.id, baseReferenceRev: row.revision, payloadHash, approvalId };
}

function mergedCodeInput(overrides: Partial<ProposeReferenceInput> = {}): ProposeReferenceInput {
  return {
    agentKey: 'impl',
    slug: 'flag-gated-metric',
    origin: 'machine',
    request: {
      layer: 'team',
      kind: 'exemplar',
      body: 'For metric changes behind a flag, follow this merged change.',
      pointers: [{ kind: 'pr', ref: 'org/repo#12', mergedSha: MERGE_SHA }],
      appliesWhen: { languages: ['scala'] },
      source: { kind: 'merged_code' },
    },
    mergedCode: {
      prRef: 'org/repo#12',
      mergeSha: MERGE_SHA,
      mergedAt: '2026-01-10T00:00:00.000Z',
      authoredByMe: false,
      reverted: false,
    },
    ...overrides,
  };
}

describe('BagService selection', () => {
  it('stays within 1500 tokens, excludes candidates unless enabled and returns a stable hash', async () => {
    const longBody = `Prefer the shared helper. ${'x'.repeat(780)}`;
    const refs = Array.from({ length: 10 }, (_, index) =>
      reference(`long-${index}`, { body: longBody }),
    );
    const candidate = reference('fresh', { status: 'candidate' });

    const forward = setup();
    refs.forEach((ref, index) => seed(forward.ports, `id-${index}`, ref));
    seed(forward.ports, 'id-candidate', candidate);
    const selected = await forward.service.selectForStep(ctx, 'impl', {});
    expect(selected.ok).toBe(true);
    if (!selected.ok) return;
    expect(selected.value.totalTokens).toBeLessThanOrEqual(1500);
    expect(selected.value.included.length).toBeGreaterThan(0);
    expect(selected.value.included.map((entry) => entry.key)).not.toContain(candidate.key);
    const expectedHash = hashPayload(
      selected.value.included
        .map((entry) => ({ key: entry.key, revision: entry.revision }))
        .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0)),
    );
    expect(selected.value.bagSnapshotHash).toBe(expectedHash);

    const reversed = setup();
    [...refs].reverse().forEach((ref, index) => seed(reversed.ports, `id-${index}`, ref));
    const again = await reversed.service.selectForStep(ctx, 'impl', {});
    expect(again.ok && again.value.bagSnapshotHash).toBe(expectedHash);

    const withCandidates = setup({ 'bags.useCandidates': 'on' });
    seed(withCandidates.ports, 'id-candidate', candidate);
    const unconfirmed = await withCandidates.service.selectForStep(ctx, 'impl', {});
    expect(unconfirmed.ok && unconfirmed.value.included).toEqual([
      { key: candidate.key, keyAtRevision: candidate.key, revision: 1, unconfirmed: true },
    ]);
  });

  it('returns an empty selection when bags are disabled and never selects stale references', async () => {
    const off = setup({ 'bags.enabled': 'off' });
    seed(off.ports, 'id-1', reference('one'));
    const empty = await off.service.selectForStep(ctx, 'impl', {});
    expect(empty.ok && empty.value.included).toEqual([]);
    expect(empty.ok && empty.value.bagSnapshotHash).toBe(hashPayload([]));

    const on = setup();
    seed(on.ports, 'id-1', reference('old', { status: 'stale' }));
    seed(on.ports, 'id-2', reference('gone', { status: 'retired' }));
    const none = await on.service.selectForStep(ctx, 'impl', {});
    expect(none.ok && none.value.included).toEqual([]);
  });
});

describe('BagService proposals', () => {
  it('routes a candidate that says must to a policy proposal instead of storing it', async () => {
    const { service, ports } = setup();
    const result = await service.propose(ctx, {
      agentKey: 'impl',
      slug: 'hard-rule',
      origin: 'human',
      request: {
        layer: 'personal',
        kind: 'note',
        body: 'Tests must enable the flag explicitly.',
        pointers: [],
        appliesWhen: {},
        source: { kind: 'my_note' },
      },
    });
    expect(result.ok && result.value).toEqual({
      kind: 'policy_proposal',
      proposalId: 'policy-proposal-1',
    });
    expect(ports.policyProposals.proposals).toEqual([
      {
        agentKey: 'impl',
        text: 'Tests must enable the flag explicitly.',
        target: 'policy_rule',
        riskClass: 'D',
      },
    ]);
    expect(ports.references.all()).toEqual([]);
  });

  it('activates my confirmed note, keeps machine references as candidates and records the event', async () => {
    const { service, events } = setup();
    const note = await service.propose(ctx, {
      agentKey: 'impl',
      slug: 'blocking-map',
      origin: 'human',
      confirmedWordingAndScope: true,
      request: {
        layer: 'personal',
        kind: 'note',
        body: 'When reviewing futures code, look for blocking calls inside map.',
        pointers: [],
        appliesWhen: {},
        source: { kind: 'my_note' },
      },
    });
    expect(note.ok && note.value.kind === 'reference' && note.value.row.reference.status).toBe(
      'active',
    );
    const machine = await service.propose(ctx, {
      agentKey: 'impl',
      slug: 'retry-helper',
      origin: 'machine',
      request: {
        layer: 'personal',
        kind: 'convention',
        body: 'Prefer the shared retry helper.',
        pointers: [],
        appliesWhen: {},
        source: { kind: 'run_outcome' },
      },
    });
    expect(
      machine.ok && machine.value.kind === 'reference' && machine.value.row.reference.status,
    ).toBe('candidate');
    expect(events.events.map((event) => event.type)).toEqual([
      'reference.proposed',
      'reference.proposed',
    ]);
  });

  it('rejects a reference request that does not match the published shape', async () => {
    const { service } = setup();
    const result = await service.propose(ctx, {
      agentKey: 'impl',
      slug: 'bad',
      origin: 'machine',
      request: { layer: 'team', kind: 'rumour', body: 'x', pointers: [], appliesWhen: {} },
    });
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });
});

describe('BagService merged-code learning', () => {
  const on = { 'learning.fromColleagueCode': 'on' } as const;

  it('rejects merged-code references when learning from colleagues code is off', async () => {
    const { service } = setup();
    const result = await service.propose(ctx, mergedCodeInput());
    expect(!result.ok && result.error.code).toBe('toggle_off');
  });

  it('rejects merged-code references from my own pull request or for the public layer', async () => {
    const { service, ports } = setup(on);
    const mine = await service.propose(
      ctx,
      mergedCodeInput({
        mergedCode: {
          prRef: 'org/repo#12',
          mergeSha: MERGE_SHA,
          mergedAt: '2026-01-10T00:00:00.000Z',
          authoredByMe: true,
          reverted: false,
        },
      }),
    );
    expect(!mine.ok && mine.error.code).toBe('forbidden');
    const base = mergedCodeInput();
    const publicLayer = await service.propose(ctx, {
      ...base,
      request: { ...(base.request as Record<string, unknown>), layer: 'public' },
    });
    expect(!publicLayer.ok && publicLayer.error.code).toBe('forbidden');
    expect(ports.references.all()).toEqual([]);
  });

  it('accepts colleague code only after the revert window and at most three per pull request', async () => {
    const early = setup(on);
    const tooSoon = await early.service.propose(
      ctx,
      mergedCodeInput({
        mergedCode: {
          prRef: 'org/repo#12',
          mergeSha: MERGE_SHA,
          mergedAt: '2026-01-15T00:00:00.000Z',
          authoredByMe: false,
          reverted: false,
        },
      }),
    );
    expect(!tooSoon.ok && tooSoon.error.code).toBe('forbidden');

    const { service } = setup(on);
    for (const slug of ['one', 'two', 'three']) {
      const accepted = await service.propose(ctx, mergedCodeInput({ slug }));
      expect(
        accepted.ok && accepted.value.kind === 'reference' && accepted.value.row.reference,
      ).toMatchObject({ status: 'candidate', origin: 'machine', lastVerifiedSha: MERGE_SHA });
    }
    const fourth = await service.propose(ctx, mergedCodeInput({ slug: 'four' }));
    expect(!fourth.ok && fourth.error.code).toBe('forbidden');
  });

  it('stores no author, reviewer or person fields on references and signals', async () => {
    const { service, ports } = setup(on);
    const proposed = await service.propose(ctx, mergedCodeInput());
    expect(proposed.ok).toBe(true);
    const row = ports.references.all()[0];
    expect(row).toBeDefined();
    if (row === undefined) return;
    await service.recordSignal(ctx, {
      referenceId: row.id,
      ref: 'run_1',
      signal: { kind: 'verdict', falsePositive: true },
    });
    const text = JSON.stringify({ refs: ports.references.all(), signals: ports.signals.rows });
    for (const field of ['author', 'reviewer', 'person', 'login', 'test.user']) {
      expect(text).not.toContain(field);
    }
  });
});

describe('BagService package safety', () => {
  it('never writes agent installs or package directories from any bag call', async () => {
    const { service, ports } = setup({ 'bags.autoApplyMetadata': 'on' });
    const row = seed(ports, 'id-1', reference('one', { status: 'candidate' }));
    await service.list(ctx, 'impl', {}, {});
    await service.propose(ctx, {
      agentKey: 'impl',
      slug: 'two',
      origin: 'machine',
      request: {
        layer: 'personal',
        kind: 'check',
        body: 'Check the flag default.',
        pointers: [],
        appliesWhen: {},
        source: { kind: 'manual' },
      },
    });
    await service.decide(ctx, decision(ports, row, { decision: 'accept' }));
    await service.selectForStep(ctx, 'impl', {});
    await service.recordSignal(ctx, {
      referenceId: row.id,
      ref: 'run_2',
      signal: { kind: 'run_outcome', cited: true, prMerged: true, commentOnSamePoint: false },
    });
    await service.history(ctx, row.id);

    expect(Object.getOwnPropertyNames(InMemoryAgentInventory.prototype).sort()).toEqual([
      'constructor',
      'listInstalled',
    ]);
    expect(ports.agents.calls).toEqual([]);
    expect(Object.keys(ports).sort()).toEqual([
      'agents',
      'approvals',
      'catalogueSuggestions',
      'learning',
      'policyProposals',
      'references',
      'signals',
      'stats',
    ]);
    expect(ports.references.writes.length).toBeGreaterThan(0);
  });
});

describe('BagService signals', () => {
  it('marks a reference stale when a sweep sees a changed snippet hash', async () => {
    const { service, ports } = setup();
    const row = seed(ports, 'id-1', reference('anchored', { lastVerifiedSha: MERGE_SHA }));
    const result = await service.recordSignal(ctx, {
      referenceId: row.id,
      ref: 'sweep_1',
      signal: {
        kind: 'sweep',
        snippetHash: 'sha256:old',
        observedSnippetHash: 'sha256:new',
        verifiedSha: 'b'.repeat(40),
      },
    });
    expect(result.ok && result.value.outcome).toBe('applied');
    expect(result.ok && result.value.row.reference.status).toBe('stale');
    expect(ports.signals.rows).toHaveLength(1);
  });

  it('queues weight changes unless metadata auto-apply is on, and always records the signal', async () => {
    const off = setup();
    const row = seed(off.ports, 'id-1', reference('weighted'));
    const queued = await off.service.recordSignal(ctx, {
      referenceId: row.id,
      ref: 'review_1',
      signal: { kind: 'verdict', falsePositive: true },
    });
    expect(queued.ok && queued.value.outcome).toBe('queued');
    expect(off.ports.references.all()[0]?.reference.weight).toBe(0.5);
    expect(off.ports.signals.rows[0]).toMatchObject({
      kind: 'verdict',
      ref: 'review_1',
      applied: false,
      delta: { weight: { before: 0.5, after: 0.35 } },
    });

    const on = setup({ 'bags.autoApplyMetadata': 'on' });
    const onRow = seed(on.ports, 'id-1', reference('weighted'));
    const applied = await on.service.recordSignal(ctx, {
      referenceId: onRow.id,
      ref: 'review_1',
      signal: { kind: 'verdict', falsePositive: true },
    });
    expect(applied.ok && applied.value.outcome).toBe('applied');
    expect(on.ports.references.all()[0]?.reference.weight).toBe(0.35);
  });
});

describe('BagService decisions and listing', () => {
  it('refuses to accept a reference beyond the active cap for its agent and layer', async () => {
    const { service, ports } = setup({}, { 'bags.maxActivePerAgentLayer': 1 });
    seed(ports, 'id-1', reference('one'));
    const candidate = seed(ports, 'id-2', reference('two', { status: 'candidate' }));
    const result = await service.decide(ctx, decision(ports, candidate, { decision: 'accept' }));
    expect(!result.ok && result.error.code).toBe('precondition_failed');
  });

  it('bumps the revision on edit, records the decision and keeps team references read-only', async () => {
    const { service, ports, events } = setup();
    const row = seed(ports, 'id-1', reference('mine'));
    const edited = await service.decide(
      ctx,
      decision(ports, row, {
        decision: 'edit',
        body: 'Prefer the shared retry helper with jitter.',
      }),
    );
    expect(edited.ok && edited.value.reference.key).toBe('impl/ref/mine@r2');
    expect(edited.ok && edited.value.revision).toBe(2);
    expect(events.events.map((event) => event.type)).toEqual(['reference.decided']);
    const history = await service.history(ctx, row.id);
    expect(history.ok && history.value.events.map((entry) => entry.revision)).toEqual([2]);

    const team = seed(ports, 'id-2', reference('shared', { layer: 'team' }));
    const refused = await service.decide(
      ctx,
      decision(ports, team, { decision: 'edit', body: 'Changed.' }),
    );
    expect(!refused.ok && refused.error.code).toBe('forbidden');

    const rejectActive = await service.decide(ctx, decision(ports, team, { decision: 'reject' }));
    expect(!rejectActive.ok && rejectActive.error.code).toBe('precondition_failed');
  });

  it('accepts a candidate once: consumes its approval, bumps the revision and appends reference.decided', async () => {
    const { service, ports, events } = setup();
    const candidate = seed(ports, 'id-2', reference('two', { status: 'candidate' }));
    const accepted = await service.decide(ctx, decision(ports, candidate, { decision: 'accept' }));
    expect(accepted.ok && accepted.value.revision).toBe(2);
    expect(accepted.ok && accepted.value.reference.status).toBe('active');
    expect(ports.approvals.consumedCount).toBe(1);
    expect(events.events.map((event) => event.type)).toEqual(['reference.decided']);
  });

  it('writes nothing and consumes nothing for a stale revision, a hash mismatch, a replay or a machine actor', async () => {
    const { service, ports, events } = setup();
    const candidate = seed(ports, 'id-2', reference('two', { status: 'candidate' }));
    const good = decision(ports, candidate, { decision: 'accept' });

    const stale = await service.decide(ctx, { ...good, baseReferenceRev: 9 });
    expect(!stale.ok && stale.error.code).toBe('base_revision_changed');

    const mismatch = await service.decide(ctx, { ...good, payloadHash: hashPayload({ other: 1 }) });
    expect(!mismatch.ok && mismatch.error.code).toBe('payload_hash_mismatch');

    const machine = await service.decide({ ...ctx, actor: 'job:sweep' }, good);
    expect(!machine.ok && machine.error.code).toBe('forbidden');

    const serviceActor = await service.decide({ ...ctx, actor: 'mcp:connector' }, good);
    expect(!serviceActor.ok && serviceActor.error.code).toBe('forbidden');

    expect(ports.approvals.consumedCount).toBe(0);
    expect(ports.references.writes).toEqual([]);
    expect(events.events).toEqual([]);

    const first = await service.decide(ctx, good);
    expect(first.ok).toBe(true);
    const replay = await service.decide(ctx, good);
    expect(replay.ok).toBe(false);
    expect(ports.approvals.consumedCount).toBe(1);
    expect(ports.references.writes).toHaveLength(1);
  });

  it('returns the gate error unchanged for an unknown or reused approval and writes nothing', async () => {
    const { service, ports } = setup();
    const candidate = seed(ports, 'id-2', reference('two', { status: 'candidate' }));
    const good = decision(ports, candidate, { decision: 'accept' });
    const unknown = await service.decide(ctx, { ...good, approvalId: 'missing' });
    expect(!unknown.ok && unknown.error.code).toBe('approval_invalid');
    expect(ports.references.writes).toEqual([]);
  });

  it('pages a bag and flags a team reference I hid without changing it', async () => {
    const { service, ports } = setup();
    seed(ports, 'id-1', reference('a'));
    seed(ports, 'id-2', reference('b'));
    const hidden = seed(ports, 'id-3', reference('c', { layer: 'team' }));
    ports.references.hide('impl', hidden.reference.key);

    const first = await service.list(ctx, 'impl', {}, { limit: 2 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.items.map((item) => item.id)).toEqual(['id-1', 'id-2']);
    expect(first.value.nextCursor).not.toBeNull();
    const second = await service.list(
      ctx,
      'impl',
      {},
      { limit: 2, cursor: first.value.nextCursor ?? '' },
    );
    expect(second.ok && second.value.items).toEqual([
      { id: 'id-3', reference: hidden.reference, revision: 1, hiddenForMe: true },
    ]);
    const teamOnly = await service.list(ctx, 'impl', { layer: 'team' }, {});
    expect(teamOnly.ok && teamOnly.value.items.map((item) => item.id)).toEqual(['id-3']);
    expect(ports.references.writes).toEqual([]);
  });
});
