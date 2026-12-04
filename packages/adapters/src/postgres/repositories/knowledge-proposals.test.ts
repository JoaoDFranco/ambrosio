// SPDX-License-Identifier: Apache-2.0
import type { Tx, UnitOfWork, UseCaseContext } from '@ambrosio/app-kit';
import { newRecordingLogger, StaticToggles } from '@ambrosio/app-kit/testing';
import {
  ExactAcceptService,
  toStoredProposal,
  type AcceptPorts,
  type ProposalCandidate,
  type ProposalRepository,
  type StoredProposal,
  type UnitIdentity,
} from '@ambrosio/app-knowledge';
import {
  HashBoundApprovalGate,
  MutableClock,
  MutableSettings,
  acceptApprovalPayload,
  addProposal,
  sequentialIds,
  updateProposal,
} from '@ambrosio/app-knowledge/testing';
import { batchHash } from '@ambrosio/domain-platform';
import {
  ok,
  sha256Hex,
  type AppError,
  type Clock,
  type DomainEvent,
  type Result,
} from '@ambrosio/kernel';
import type { ProposalV2, UnitFlavourV2 } from '@ambrosio/schemas';
import { sql } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';

import { createDatabase } from '../db.js';
import { PgUnitOfWork, txOf } from '../unit-of-work.js';
import {
  HeldRollback,
  createGate,
  explain,
  planNodes,
  purgeWorkspace,
  seedBulkUnits,
  seedChangeset,
  seedRevision,
  seedSource,
  seedSourceCapture,
  seedSourceEvent,
  seedUnit,
  seedWorkspace,
  settlesWithin,
} from './knowledge-db-test.js';
import {
  PgProposalRejector,
  PgProposalRepository,
  PgReviewWritePort,
  PgValidatorContextReader,
  type ValidatorContextSettings,
} from './knowledge-proposals.js';
import { PgUnitRepository } from './knowledge-units.js';
import { highestRevisionQuery, stagedRevisionQuery } from './knowledge-rows.js';
import {
  databaseTestsConfigured,
  ownerTestDatabaseUrl,
  rolledBackAs,
  setLocalRole,
} from './repository-db-test.js';
import { RepositoryFailure } from './repository-support.js';

const NO_TX: Tx = { __brain: 'unused' } as unknown as Tx;
const CREATED = '2026-05-01T00:00:00.000Z';
const DECIDED = '2026-06-01T12:30:00.000Z';
const WORKSPACE = '00000000-0000-4000-8000-00000000f0a1';
const PAYLOAD_HASH = `sha256:${'a'.repeat(64)}`;
const CLOCK: Clock = { now: () => new Date(DECIDED) };

let counter = 0;

function idOf(): string {
  counter += 1;
  return `00000000-0000-4000-8000-${(0xf000_0000 + counter).toString(16).padStart(12, '0')}`;
}

function proposalOf(workspaceId: string, overrides: Partial<StoredProposal> = {}): StoredProposal {
  return {
    id: idOf(),
    workspaceId,
    kind: 'ku_create',
    op: 'ADD',
    producedBy: 'run:extraction',
    rationale: 'seeded proposal',
    targetRef: null,
    diff: { statement: { after: 'refunds within fourteen days' } },
    riskClass: 'B',
    evidence: [],
    status: 'open',
    decidedBy: null,
    decidedAt: null,
    createdAt: CREATED,
    changesetId: null,
    baseRev: 0,
    payloadHash: PAYLOAD_HASH,
    groundTruthSha: null,
    version: 1,
    supersedesProposalId: null,
    supersededBy: null,
    payload: { key: 'billing/refund-window', statement: 'refunds within fourteen days' },
    validation: {
      schemaOk: true,
      citationSpansOk: true,
      classificationOk: true,
      scopeOk: true,
      flags: [],
    },
    adaptationLocus: 'external-state',
    extras: {
      targetUnitId: null,
      originKeys: ['seed:origin'],
      authorityClass: 'document',
      flags: [],
    },
    ...overrides,
  };
}

function contextOf(workspaceId: string, actor: string): UseCaseContext {
  return { actor, workspaceId, requestId: 'request-1' };
}

async function failureCodeOf(action: Promise<unknown>): Promise<string | null> {
  try {
    await action;
    return null;
  } catch (error) {
    return error instanceof RepositoryFailure ? error.failure.code : 'unexpected';
  }
}

const FLAVOUR: UnitFlavourV2 = {
  key: 'core/business-rule',
  memoryType: 'semantic',
  schema: { required: ['rule'], properties: { rule: { type: 'string' } } },
  verification: { method: 'owner-confirmation' },
  halfLifeDays: 180,
  dok: [1],
  template: 'book/rule',
  extractors: ['doc'],
  verificationMode: 'truth',
  ordering: 'none',
  timePrecisionRule: 'required',
  outcomeContractRequired: false,
};

function candidateOf(
  workspaceId: string,
  overrides: {
    readonly op?: ProposalV2['op'];
    readonly payload?: unknown;
    readonly target?: ProposalV2['target'];
  } = {},
): ProposalCandidate {
  return {
    origin: { key: 'seed:origin' },
    proposal: {
      id: idOf(),
      workspaceId,
      kind: 'ku_create',
      originKeys: ['seed:origin'],
      op: overrides.op ?? 'ADD',
      target: overrides.target ?? { unitId: null, unitKey: null },
      baseRev: 0,
      payload: overrides.payload ?? {},
      payloadHash: PAYLOAD_HASH,
      authorityClass: 'document',
      validation: {
        schemaOk: true,
        citationSpansOk: true,
        classificationOk: true,
        scopeOk: true,
        flags: [],
      },
      riskClass: 'B',
      adaptationLocus: 'external-state',
      version: 1,
      supersedesProposalId: null,
      flags: [],
    },
  };
}

function settingsOf(
  workspaceId: string,
  texts: Readonly<Record<string, string>> = {},
): ValidatorContextSettings {
  return {
    workspaceId,
    flavours: new Map([[FLAVOUR.key, FLAVOUR]]),
    allowedScopePrefixes: ['team:', 'company:'],
    snapshots: { get: (sourceId) => Promise.resolve(ok(texts[sourceId] ?? null)) },
  };
}

const IDENTITY: UnitIdentity = {
  classification: 'internal',
  flavour: 'fact',
  brainScope: 'personal',
  liftTier: 'T2',
  t3Meta: null,
  locked: false,
  orgRole: null,
};

describe('PgProposalRepository argument checks', () => {
  const repository = new PgProposalRepository();

  it('rejects an empty workspace id on every read', async () => {
    const outcomes = [
      await repository.get(NO_TX, '', WORKSPACE),
      await repository.list(NO_TX, ' ', {}),
      await repository.listByPayloadKey(NO_TX, '', 'key', 'value'),
    ];
    for (const outcome of outcomes) {
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error.code).toBe('validation_failed');
      }
    }
  });

  it('treats an id that is not a UUID as unknown instead of querying', async () => {
    const outcome = await repository.get(NO_TX, WORKSPACE, 'nope');
    expect(outcome.ok && outcome.value).toBeNull();
  });

  it('rejects a cursor that this list did not issue', async () => {
    const outcome = await repository.list(NO_TX, WORKSPACE, { cursor: '!!not-a-cursor!!' });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('validation_failed');
    }
  });

  it('refuses to store a proposal that is not open or already carries a decision', async () => {
    const decided: Partial<StoredProposal>[] = [
      { status: 'accepted' },
      { status: 'rejected' },
      { decidedBy: 'user-1' },
      { decidedAt: DECIDED },
      { changesetId: idOf() },
    ];
    for (const overrides of decided) {
      const code = await failureCodeOf(repository.insert(NO_TX, proposalOf(WORKSPACE, overrides)));
      expect(code).toBe('validation_failed');
    }
  });

  it('refuses to accept or reject a proposal on behalf of a machine or without a decider', async () => {
    for (const status of ['accepted', 'rejected'] as const) {
      for (const decidedBy of [null, '', 'run:extraction', 'job:nightly', 'agent:bot']) {
        const code = await failureCodeOf(
          repository.updateStatus(NO_TX, proposalOf(WORKSPACE), status, decidedBy, DECIDED, null),
        );
        expect(code).toBe('forbidden');
      }
    }
  });

  it('rejects a dream run filter that is not a UUID', async () => {
    const outcome = await repository.list(NO_TX, WORKSPACE, { dreamRunId: 'nope' });
    expect(!outcome.ok && outcome.error.code).toBe('validation_failed');
  });

  it('returns nothing to reopen for an id that is not a UUID', async () => {
    const outcome = await repository.reopenForChangeset(NO_TX, 'nope');
    expect(outcome.ok).toBe(true);
  });
});

describe('PgProposalRejector argument checks', () => {
  const rejector = new PgProposalRejector(CLOCK);

  it('refuses an empty workspace, a machine actor and a proposal id that is not a UUID', async () => {
    const empty = await rejector.reject(NO_TX, contextOf('', 'user-1'), {
      proposalId: WORKSPACE,
      reason: 'not needed',
    });
    expect(!empty.ok && empty.error.code).toBe('validation_failed');
    for (const actor of ['run:extraction', 'job:nightly', '']) {
      const machine = await rejector.reject(NO_TX, contextOf(WORKSPACE, actor), {
        proposalId: WORKSPACE,
        reason: 'not needed',
      });
      expect(!machine.ok && machine.error.code).toBe('validation_failed');
    }
    const unknown = await rejector.reject(NO_TX, contextOf(WORKSPACE, 'user-1'), {
      proposalId: 'nope',
      reason: 'not needed',
    });
    expect(!unknown.ok && unknown.error.code).toBe('not_found');
  });
});

describe('PgReviewWritePort argument checks', () => {
  const port = new PgReviewWritePort();

  it('answers without querying for ids that are not UUIDs', async () => {
    const locked = await port.lockUnitForUpdate(NO_TX, 'nope');
    const facts = await port.sourceFacts(NO_TX, ['nope']);
    const truth = await port.currentGroundTruthSha(NO_TX, 'nope');
    const raised = await port.raiseUnitClassification(NO_TX, 'nope', 'confidential');
    expect(locked.ok && locked.value).toBeNull();
    expect(facts.ok && facts.value).toEqual([]);
    expect(truth.ok && truth.value).toBeNull();
    expect(!raised.ok && raised.error.code).toBe('not_found');
  });

  it('rejects an empty workspace id when locking a unit by key', async () => {
    const outcome = await port.lockUnitByKey(NO_TX, '', 'billing/refund-window', IDENTITY);
    expect(!outcome.ok && outcome.error.code).toBe('validation_failed');
  });
});

describe('PgValidatorContextReader argument checks', () => {
  it('rejects an empty workspace, a proposal of another workspace and an unregistered flavour', async () => {
    const reader = new PgValidatorContextReader(settingsOf(WORKSPACE));
    const empty = await reader.load(NO_TX, candidateOf(''));
    expect(!empty.ok && empty.error.code).toBe('validation_failed');
    const foreign = await reader.load(NO_TX, candidateOf('00000000-0000-4000-8000-00000000f0b2'));
    expect(!foreign.ok && foreign.error.code).toBe('forbidden');
    const unregistered = await reader.load(
      NO_TX,
      candidateOf(WORKSPACE, { payload: { flavour: 'core/unknown' } }),
    );
    expect(!unregistered.ok && unregistered.error.code).toBe('validation_failed');
  });

  it('fails closed when the proposal carries no known classification', async () => {
    const reader = new PgValidatorContextReader(settingsOf(WORKSPACE));
    for (const classification of [undefined, 'secret', 7]) {
      const outcome = await reader.load(
        NO_TX,
        candidateOf(WORKSPACE, {
          payload: { flavour: 'core/business-rule', classification },
        }),
      );
      expect(!outcome.ok && outcome.error.code).toBe('validation_failed');
    }
  });
});

describe.skipIf(!databaseTestsConfigured())('PgProposalRepository', () => {
  const repository = new PgProposalRepository();

  it('stores a proposal on the application pool and reads it back', async () => {
    const proposal = proposalOf(WORKSPACE);
    const found = await rolledBackAs('app', async (tx) => {
      await repository.insert(tx, proposal);
      return repository.get(tx, WORKSPACE, proposal.id);
    });
    expect(found.ok && found.value).toEqual(proposal);
  });

  it('reads a stored proposal on the read and review pools', async () => {
    const proposal = proposalOf(WORKSPACE, { evidence: [] });
    const seen = await rolledBackAs('owner', async (tx) => {
      await repository.insert(tx, proposal);
      await setLocalRole(tx, 'read');
      const read = await repository.get(tx, WORKSPACE, proposal.id);
      await setLocalRole(tx, 'review');
      const review = await repository.get(tx, WORKSPACE, proposal.id);
      return { read, review };
    });
    expect(seen.read.ok && seen.read.value?.id).toBe(proposal.id);
    expect(seen.review.ok && seen.review.value?.id).toBe(proposal.id);
  });

  it('never returns a proposal of another workspace', async () => {
    const proposal = proposalOf(WORKSPACE);
    const found = await rolledBackAs('owner', async (tx) => {
      const other = await seedWorkspace(tx, 'proposals');
      await repository.insert(tx, proposal);
      await setLocalRole(tx, 'read');
      return {
        byId: await repository.get(tx, other, proposal.id),
        list: await repository.list(tx, other, {}),
        byPayload: await repository.listByPayloadKey(tx, other, 'key', 'billing/refund-window'),
      };
    });
    expect(found.byId.ok && found.byId.value).toBeNull();
    expect(found.list.ok && found.list.value.items).toEqual([]);
    expect(found.byPayload.ok && found.byPayload.value).toEqual([]);
  });

  it('refuses a status change on the application pool', async () => {
    const proposal = proposalOf(WORKSPACE);
    const code = await rolledBackAs('app', async (tx) => {
      await repository.insert(tx, proposal);
      return failureCodeOf(
        repository.updateStatus(tx, proposal, 'rejected', 'user-1', DECIDED, null),
      );
    });
    expect(code).toBe('forbidden');
  });

  it('decides an open proposal once and refuses a second decision', async () => {
    const proposal = proposalOf(WORKSPACE);
    const seen = await rolledBackAs('owner', async (tx) => {
      const changeset = await seedChangeset(tx, { status: 'staged' });
      await repository.insert(tx, proposal);
      await setLocalRole(tx, 'review');
      await repository.updateStatus(tx, proposal, 'accepted', 'user-1', DECIDED, changeset.id);
      const decided = await repository.get(tx, WORKSPACE, proposal.id);
      const second = await failureCodeOf(
        repository.updateStatus(tx, proposal, 'rejected', 'user-2', DECIDED, null),
      );
      return { changeset, decided, second };
    });
    expect(seen.decided.ok && seen.decided.value?.status).toBe('accepted');
    expect(seen.decided.ok && seen.decided.value?.decidedBy).toBe('user-1');
    expect(seen.decided.ok && seen.decided.value?.decidedAt).toBe(DECIDED);
    expect(seen.decided.ok && seen.decided.value?.changesetId).toBe(seen.changeset.id);
    expect(seen.second).toBe('conflict');
  });

  it('refuses to decide a proposal of another workspace', async () => {
    const proposal = proposalOf(WORKSPACE);
    const code = await rolledBackAs('owner', async (tx) => {
      await repository.insert(tx, proposal);
      await setLocalRole(tx, 'review');
      return failureCodeOf(
        repository.updateStatus(
          tx,
          { ...proposal, workspaceId: '00000000-0000-4000-8000-00000000f0b2' },
          'rejected',
          'user-1',
          DECIDED,
          null,
        ),
      );
    });
    expect(code).toBe('conflict');
  });

  it('returns the proposals of an abandoned changeset to open and leaves the others decided', async () => {
    const abandoned = proposalOf(WORKSPACE);
    const kept = proposalOf(WORKSPACE);
    const seen = await rolledBackAs('owner', async (tx) => {
      const first = await seedChangeset(tx, { status: 'staged' });
      const second = await seedChangeset(tx, { status: 'staged' });
      await repository.insert(tx, abandoned);
      await repository.insert(tx, kept);
      await setLocalRole(tx, 'review');
      await repository.updateStatus(tx, abandoned, 'accepted', 'user-1', DECIDED, first.id);
      await repository.updateStatus(tx, kept, 'accepted', 'user-1', DECIDED, second.id);
      const reopened = await repository.reopenForChangeset(tx, first.id);
      return {
        reopened,
        abandoned: await repository.get(tx, WORKSPACE, abandoned.id),
        kept: await repository.get(tx, WORKSPACE, kept.id),
      };
    });
    expect(seen.reopened.ok).toBe(true);
    const reopened = seen.abandoned.ok ? seen.abandoned.value : null;
    expect(reopened?.status).toBe('open');
    expect(reopened?.decidedBy).toBeNull();
    expect(reopened?.decidedAt).toBeNull();
    expect(reopened?.changesetId).toBeNull();
    expect(seen.kept.ok && seen.kept.value?.status).toBe('accepted');
  });

  it('lists proposals by id with a status filter and a cursor', async () => {
    const proposals = [1, 2, 3].map(() => proposalOf(WORKSPACE));
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'proposals');
      const stored = proposals.map((proposal) => ({ ...proposal, workspaceId }));
      for (const proposal of stored) {
        await repository.insert(tx, proposal);
      }
      await setLocalRole(tx, 'review');
      const [first] = stored;
      if (first !== undefined) {
        await repository.updateStatus(tx, first, 'rejected', 'user-1', DECIDED, null);
      }
      const page = await repository.list(tx, workspaceId, { limit: 2 });
      const rest = await repository.list(tx, workspaceId, {
        limit: 2,
        cursor: page.ok ? (page.value.nextCursor ?? undefined) : undefined,
      });
      const open = await repository.list(tx, workspaceId, { status: 'open' });
      const rejected = await repository.list(tx, workspaceId, { status: 'rejected' });
      return {
        ids: stored.map((proposal) => proposal.id).sort(),
        first,
        page,
        rest,
        open,
        rejected,
      };
    });
    expect(seen.page.ok && seen.page.value.items.map((item) => item.id)).toEqual(
      seen.ids.slice(0, 2),
    );
    expect(seen.page.ok && seen.page.value.nextCursor).not.toBeNull();
    expect(seen.rest.ok && seen.rest.value.items.map((item) => item.id)).toEqual(seen.ids.slice(2));
    expect(seen.rest.ok && seen.rest.value.nextCursor).toBeNull();
    expect(seen.open.ok && seen.open.value.items).toHaveLength(2);
    expect(seen.rejected.ok && seen.rejected.value.items.map((item) => item.id)).toEqual([
      seen.first?.id,
    ]);
  });

  it('filters a list by kind and by the dream run that produced the proposal', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'proposals');
      const run = await sql<{ id: string }>`
        INSERT INTO work.dream_run (mode, lease_epoch, current_stage, status)
        VALUES ('manual_quick', 1, 1, 'running')
        RETURNING id
      `.execute(txOf(tx));
      const dreamRunId = run.rows[0]?.id ?? '';
      const created = proposalOf(workspaceId, { dreamRunId });
      const updated = proposalOf(workspaceId, { kind: 'ku_update', op: 'UPDATE' });
      await repository.insert(tx, created);
      await repository.insert(tx, updated);
      const idsOf = async (
        filter: Parameters<PgProposalRepository['list']>[2],
      ): Promise<string[]> => {
        const page = await repository.list(tx, workspaceId, filter);
        return page.ok ? page.value.items.map((item) => item.id) : [];
      };
      return {
        created: created.id,
        updated: updated.id,
        byKind: await idsOf({ kind: 'ku_update' }),
        byRun: await idsOf({ dreamRunId }),
        both: await idsOf({ kind: 'ku_update', dreamRunId }),
        stored: await repository.get(tx, workspaceId, created.id),
      };
    });
    expect(seen.byKind).toEqual([seen.updated]);
    expect(seen.byRun).toEqual([seen.created]);
    expect(seen.both).toEqual([]);
    expect(seen.stored.ok && seen.stored.value?.dreamRunId).not.toBeNull();
  });

  it('leaves a superseded version out of lists and names its successor', async () => {
    const older = proposalOf(WORKSPACE);
    const newer = proposalOf(WORKSPACE, { version: 2, supersedesProposalId: older.id });
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'proposals');
      const first = { ...older, workspaceId };
      const second = { ...newer, workspaceId };
      await repository.insert(tx, first);
      await repository.insert(tx, second);
      await setLocalRole(tx, 'read');
      return {
        listed: await repository.list(tx, workspaceId, {}),
        older: await repository.get(tx, workspaceId, first.id),
      };
    });
    expect(seen.listed.ok && seen.listed.value.items.map((item) => item.id)).toEqual([newer.id]);
    expect(seen.older.ok && seen.older.value?.supersededBy).toBe(newer.id);
  });

  it('finds proposals whose payload holds a string under a key', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'proposals');
      const matching = proposalOf(workspaceId, { payload: { key: 'billing/refund-window' } });
      const other = proposalOf(workspaceId, { payload: { key: 'billing/dispute-window' } });
      const numeric = proposalOf(workspaceId, { payload: { key: 7 } });
      for (const proposal of [matching, other, numeric]) {
        await repository.insert(tx, proposal);
      }
      await setLocalRole(tx, 'read');
      return {
        matching,
        found: await repository.listByPayloadKey(tx, workspaceId, 'key', 'billing/refund-window'),
        none: await repository.listByPayloadKey(tx, workspaceId, 'key', '7'),
      };
    });
    expect(seen.found.ok && seen.found.value.map((item) => item.id)).toEqual([seen.matching.id]);
    expect(seen.none.ok && seen.none.value).toEqual([]);
  });

  it('hides a row that was stored without the exact-operation columns', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'proposals');
      const legacy = await sql<{ id: string }>`
        INSERT INTO work.proposal (workspace_id, kind, payload, rationale, evidence, produced_by)
        VALUES (${workspaceId}::uuid, 'skill_delta', '{}'::jsonb, 'older row', '[]'::jsonb, 'seed')
        RETURNING id
      `.execute(txOf(tx));
      const legacyId = legacy.rows[0]?.id ?? '';
      await setLocalRole(tx, 'read');
      return {
        byId: await repository.get(tx, workspaceId, legacyId),
        listed: await repository.list(tx, workspaceId, {}),
      };
    });
    expect(seen.byId.ok && seen.byId.value).toBeNull();
    expect(seen.listed.ok && seen.listed.value.items).toEqual([]);
  });
});

describe.skipIf(!databaseTestsConfigured())('PgProposalRejector', () => {
  const repository = new PgProposalRepository();
  const rejector = new PgProposalRejector(CLOCK);

  async function inReview<Outcome>(
    act: (tx: Tx, seeded: { workspaceId: string; proposal: StoredProposal }) => Promise<Outcome>,
  ): Promise<Outcome> {
    return rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'reject');
      const proposal = proposalOf(workspaceId);
      await repository.insert(tx, proposal);
      await setLocalRole(tx, 'review');
      return act(tx, { workspaceId, proposal });
    });
  }

  it('rejects an open proposal once and records the human and the time', async () => {
    const seen = await inReview(async (tx, { workspaceId, proposal }) => {
      const first = await rejector.reject(tx, contextOf(workspaceId, 'user-1'), {
        proposalId: proposal.id,
        reason: 'duplicates another rule',
      });
      const second = await rejector.reject(tx, contextOf(workspaceId, 'user-2'), {
        proposalId: proposal.id,
        reason: 'duplicates another rule',
      });
      return { first, second, stored: await repository.get(tx, workspaceId, proposal.id) };
    });
    expect(seen.first.ok).toBe(true);
    expect(seen.stored.ok && seen.stored.value?.status).toBe('rejected');
    expect(seen.stored.ok && seen.stored.value?.decidedBy).toBe('user-1');
    expect(seen.stored.ok && seen.stored.value?.decidedAt).toBe(DECIDED);
    expect(!seen.second.ok && seen.second.error.code).toBe('conflict');
    expect(!seen.second.ok && seen.second.error.details?.['reason']).toBe('proposal_not_open');
  });

  it('refuses a machine actor and leaves the proposal open', async () => {
    const seen = await inReview(async (tx, { workspaceId, proposal }) => {
      const outcome = await rejector.reject(tx, contextOf(workspaceId, 'run:extraction'), {
        proposalId: proposal.id,
        reason: 'automatic',
      });
      return { outcome, stored: await repository.get(tx, workspaceId, proposal.id) };
    });
    expect(!seen.outcome.ok && seen.outcome.error.code).toBe('validation_failed');
    expect(seen.stored.ok && seen.stored.value?.status).toBe('open');
  });

  it('reports a proposal that does not exist or belongs to another workspace as not found', async () => {
    const seen = await inReview(async (tx, { proposal }) => {
      const other = await rejector.reject(tx, contextOf(WORKSPACE, 'user-1'), {
        proposalId: proposal.id,
        reason: 'wrong workspace',
      });
      const unknown = await rejector.reject(tx, contextOf(proposal.workspaceId, 'user-1'), {
        proposalId: idOf(),
        reason: 'unknown',
      });
      return { other, unknown };
    });
    expect(!seen.other.ok && seen.other.error.code).toBe('not_found');
    expect(!seen.unknown.ok && seen.unknown.error.code).toBe('not_found');
  });

  it('refuses to reject a proposal that a newer version supersedes', async () => {
    const seen = await inReview(async (tx, { workspaceId, proposal }) => {
      await setLocalRole(tx, 'ingest');
      const newer = proposalOf(workspaceId, { version: 2, supersedesProposalId: proposal.id });
      await repository.insert(tx, newer);
      await setLocalRole(tx, 'review');
      return rejector.reject(tx, contextOf(workspaceId, 'user-1'), {
        proposalId: proposal.id,
        reason: 'old version',
      });
    });
    expect(!seen.ok && seen.error.code).toBe('conflict');
  });

  it('refuses to reject on a role that cannot write proposals', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'reject');
      const proposal = proposalOf(workspaceId);
      await repository.insert(tx, proposal);
      await setLocalRole(tx, 'read');
      return rejector.reject(tx, contextOf(workspaceId, 'user-1'), {
        proposalId: proposal.id,
        reason: 'not allowed',
      });
    });
    expect(!outcome.ok && outcome.error.code).toBe('forbidden');
  });
});

describe.skipIf(!databaseTestsConfigured())('PgReviewWritePort', () => {
  const port = new PgReviewWritePort();

  it('locks a unit and reports its visible state, highest revision and staged work', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'accept');
      const unit = await seedUnit(tx, workspaceId, {
        key: 'billing/refund-window',
        classification: 'confidential',
        effective: 'confidential',
        brainScope: 'team:billing',
      });
      const published = await seedChangeset(tx);
      const staged = await seedChangeset(tx, { status: 'staged' });
      const first = await seedRevision(tx, unit.id, 1, { changesetId: published.id });
      await seedRevision(tx, unit.id, 2, { changesetId: staged.id });
      const bare = await seedUnit(tx, workspaceId);
      await setLocalRole(tx, 'review');
      return {
        unit,
        first,
        bare,
        locked: await port.lockUnitForUpdate(tx, unit.id),
        bareLocked: await port.lockUnitForUpdate(tx, bare.id),
        missing: await port.lockUnitForUpdate(tx, '00000000-0000-4000-8000-00000000f0ff'),
      };
    });
    const locked = seen.locked.ok ? seen.locked.value : null;
    expect(locked?.key).toBe('billing/refund-window');
    expect(locked?.visibleRevisionId).toBe(seen.first);
    expect(locked?.visibleRev).toBe(1);
    expect(locked?.visibleUnitStatus).toBe('accepted');
    expect(locked?.maxRev).toBe(2);
    expect(locked?.hasStagedRevision).toBe(true);
    expect(locked?.identity).toEqual({
      classification: 'confidential',
      flavour: 'fact',
      brainScope: 'team:billing',
      liftTier: 'T2',
      t3Meta: null,
      locked: false,
      orgRole: null,
    });
    const bare = seen.bareLocked.ok ? seen.bareLocked.value : null;
    expect(bare?.visibleRevisionId).toBeNull();
    expect(bare?.visibleRev).toBe(0);
    expect(bare?.visibleUnitStatus).toBeNull();
    expect(bare?.maxRev).toBe(0);
    expect(bare?.hasStagedRevision).toBe(false);
    expect(seen.missing.ok && seen.missing.value).toBeNull();
  });

  it('refuses to lock a unit on a role that cannot write units', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'accept');
      const unit = await seedUnit(tx, workspaceId);
      await setLocalRole(tx, 'read');
      return port.lockUnitForUpdate(tx, unit.id);
    });
    expect(!outcome.ok && outcome.error.code).toBe('forbidden');
  });

  it('locks the unit that holds a key and returns null for a free key', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'accept');
      const other = await seedWorkspace(tx, 'accept');
      const unit = await seedUnit(tx, workspaceId, { key: 'billing/refund-window' });
      await seedRevision(tx, unit.id, 1);
      await seedUnit(tx, other, { key: 'billing/foreign-only' });
      await setLocalRole(tx, 'review');
      return {
        unit,
        held: await port.lockUnitByKey(tx, workspaceId, 'billing/refund-window', IDENTITY),
        free: await port.lockUnitByKey(tx, workspaceId, 'billing/unused', IDENTITY),
        foreign: await port.lockUnitByKey(tx, workspaceId, 'billing/foreign-only', IDENTITY),
      };
    });
    expect(seen.held.ok && seen.held.value?.unitId).toBe(seen.unit.id);
    expect(seen.free.ok && seen.free.value).toBeNull();
    expect(seen.foreign.ok && seen.foreign.value).toBeNull();
  });

  it('reuses a unit that never published only when the identity is the same', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'accept');
      const unit = await seedUnit(tx, workspaceId, { key: 'billing/refund-window' });
      await setLocalRole(tx, 'review');
      return {
        unit,
        same: await port.lockUnitByKey(tx, workspaceId, 'billing/refund-window', IDENTITY),
        looser: await port.lockUnitByKey(tx, workspaceId, 'billing/refund-window', {
          ...IDENTITY,
          classification: 'public',
        }),
        otherScope: await port.lockUnitByKey(tx, workspaceId, 'billing/refund-window', {
          ...IDENTITY,
          brainScope: 'team:billing',
        }),
      };
    });
    expect(seen.same.ok && seen.same.value?.unitId).toBe(seen.unit.id);
    expect(!seen.looser.ok && seen.looser.error.code).toBe('conflict');
    expect(!seen.looser.ok && seen.looser.error.details?.['reason']).toBe('unit_identity_differs');
    expect(!seen.otherScope.ok && seen.otherScope.error.code).toBe('conflict');
  });

  it('does not compare identities for a unit that has a published revision', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'accept');
      const unit = await seedUnit(tx, workspaceId, { key: 'billing/refund-window' });
      await seedRevision(tx, unit.id, 1);
      await setLocalRole(tx, 'review');
      return port.lockUnitByKey(tx, workspaceId, 'billing/refund-window', {
        ...IDENTITY,
        classification: 'public',
      });
    });
    expect(outcome.ok && outcome.value?.visibleRev).toBe(1);
  });

  it('reports the content hash and the deletion or correction events of sources', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'accept');
      const plain = await seedSource(tx, workspaceId);
      const deleted = await seedSource(tx, workspaceId);
      const corrected = await seedSource(tx, workspaceId);
      await seedSourceEvent(tx, { sourceId: deleted.id, kind: 'deleted' });
      await seedSourceEvent(tx, { sourceId: corrected.id, kind: 'corrected' });
      await setLocalRole(tx, 'review');
      const facts = await port.sourceFacts(tx, [corrected.id, plain.id, deleted.id, plain.id]);
      return { plain, deleted, corrected, facts };
    });
    const facts = seen.facts.ok
      ? Object.fromEntries(seen.facts.value.map((fact) => [fact.sourceId, fact]))
      : {};
    expect(Object.keys(facts)).toHaveLength(3);
    expect(facts[seen.plain.id]).toMatchObject({
      hasDeletedEvent: false,
      hasCorrectedEvent: false,
    });
    expect(facts[seen.deleted.id]).toMatchObject({
      hasDeletedEvent: true,
      hasCorrectedEvent: false,
    });
    expect(facts[seen.corrected.id]).toMatchObject({
      hasDeletedEvent: false,
      hasCorrectedEvent: true,
    });
    expect(facts[seen.plain.id]?.sourceKey).toMatch(/^sha256:[0-9]{64}$/);
  });

  it('formats the live ground truth of code, test and schema sources and gives none for documents', async () => {
    const hex = (digit: string): string => digit.repeat(64);
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'accept');
      const code = await seedSource(tx, workspaceId, 'internal', {
        kind: 'code',
        authorityClass: 'code',
        contentHash: `sha256:${hex('1')}`,
      });
      const test = await seedSource(tx, workspaceId, 'internal', {
        kind: 'test',
        authorityClass: 'test',
        contentHash: `sha256:${hex('2')}`,
      });
      const schema = await seedSource(tx, workspaceId, 'internal', {
        kind: 'schema',
        authorityClass: 'schema',
        contentHash: `sha256:${hex('3')}`,
      });
      const document = await seedSource(tx, workspaceId, 'internal', {
        authorityClass: 'document',
        contentHash: `sha256:${hex('4')}`,
      });
      await setLocalRole(tx, 'review');
      const truth = async (id: string) => {
        const outcome = await port.currentGroundTruthSha(tx, id);
        return outcome.ok ? outcome.value : outcome.error.code;
      };
      return {
        code: await truth(code.id),
        test: await truth(test.id),
        schema: await truth(schema.id),
        document: await truth(document.id),
        unknown: await truth('00000000-0000-4000-8000-00000000f0fe'),
      };
    });
    expect(seen.code).toBe(`git:${hex('1')}`);
    expect(seen.test).toBe(`git:${hex('2')}`);
    expect(seen.schema).toBe(`ddl:sha256:${hex('3')}`);
    expect(seen.document).toBeNull();
    expect(seen.unknown).toBeNull();
  });

  it('formats the ground truth by the kind of the source and ignores its authority class', async () => {
    const hex = (digit: string): string => digit.repeat(64);
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'accept');
      const codeKindDocumentClass = await seedSource(tx, workspaceId, 'internal', {
        kind: 'code',
        authorityClass: 'document',
        contentHash: `sha256:${hex('5')}`,
      });
      const schemaKindCodeClass = await seedSource(tx, workspaceId, 'internal', {
        kind: 'schema',
        authorityClass: 'code',
        contentHash: `sha256:${hex('6')}`,
      });
      const noteKindCodeClass = await seedSource(tx, workspaceId, 'internal', {
        kind: 'note',
        authorityClass: 'code',
        contentHash: `sha256:${hex('7')}`,
      });
      await setLocalRole(tx, 'review');
      const truth = async (id: string) => {
        const outcome = await port.currentGroundTruthSha(tx, id);
        return outcome.ok ? outcome.value : outcome.error.code;
      };
      return {
        code: await truth(codeKindDocumentClass.id),
        schema: await truth(schemaKindCodeClass.id),
        note: await truth(noteKindCodeClass.id),
      };
    });
    expect(seen.code).toBe(`git:${hex('5')}`);
    expect(seen.schema).toBe(`ddl:sha256:${hex('6')}`);
    expect(seen.note).toBeNull();
  });

  it('follows a source to its newest capture under the same origin key', async () => {
    const hex = (digit: string): string => digit.repeat(64);
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'accept');
      const originKey = 'repo:billing/refunds.ts';
      const first = await seedSource(tx, workspaceId, 'internal', {
        kind: 'code',
        authorityClass: 'code',
        contentHash: `sha256:${hex('a')}`,
        originKey,
        capturedAt: '2026-05-01T00:00:00.000Z',
      });
      const second = await seedSource(tx, workspaceId, 'internal', {
        kind: 'code',
        authorityClass: 'code',
        contentHash: `sha256:${hex('b')}`,
        originKey,
        capturedAt: '2026-05-02T00:00:00.000Z',
      });
      for (const [source, capturedAt] of [
        [first, '2026-05-01T00:00:00.000Z'],
        [second, '2026-05-02T00:00:00.000Z'],
      ] as const) {
        await seedSourceCapture(tx, {
          workspaceId,
          sourceId: source.id,
          kind: 'code',
          originKey,
          capturedAt,
        });
      }
      await setLocalRole(tx, 'review');
      return port.currentGroundTruthSha(tx, first.id);
    });
    expect(seen.ok && seen.value).toBe(`git:${'b'.repeat(64)}`);
  });

  it('raises a unit classification and refuses one that is not stricter', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'accept');
      const unit = await seedUnit(tx, workspaceId, { classification: 'internal' });
      await seedRevision(tx, unit.id, 1);
      await setLocalRole(tx, 'review');
      const raised = await port.raiseUnitClassification(tx, unit.id, 'confidential');
      const stored = await sql<{ classification: string; effective: string }>`
        SELECT classification, effective_classification AS effective
        FROM brain.knowledge_unit WHERE id = ${unit.id}::uuid
      `.execute(txOf(tx));
      const same = await port.raiseUnitClassification(tx, unit.id, 'confidential');
      return { raised, stored: stored.rows[0], same };
    });
    expect(seen.raised.ok).toBe(true);
    expect(seen.stored).toEqual({ classification: 'confidential', effective: 'confidential' });
    expect(!seen.same.ok && seen.same.error.code).toBe('precondition_failed');
  });

  it('reports a unit that does not exist as not found when raising its classification', async () => {
    const outcome = await rolledBackAs('review', async (tx) =>
      port.raiseUnitClassification(tx, '00000000-0000-4000-8000-00000000f0fd', 'confidential'),
    );
    expect(!outcome.ok && outcome.error.code).toBe('not_found');
  });

  it('holds shared source locks until the transaction ends', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const before = await sql<{ held: string }>`
        SELECT count(*)::text AS held FROM pg_locks
        WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND mode = 'ShareLock'
      `.execute(txOf(tx));
      const ids = [
        '00000000-0000-4000-8000-00000000f0f3',
        '00000000-0000-4000-8000-00000000f0f1',
        '00000000-0000-4000-8000-00000000f0f3',
      ];
      const outcome = await port.lockSourcesShared(tx, ids);
      const after = await sql<{ held: string }>`
        SELECT count(*)::text AS held FROM pg_locks
        WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND mode = 'ShareLock'
      `.execute(txOf(tx));
      return {
        outcome,
        gained: Number(after.rows[0]?.held) - Number(before.rows[0]?.held),
      };
    });
    expect(seen.outcome.ok).toBe(true);
    expect(seen.gained).toBe(2);
  });

  it('reads the highest revision and the staged work of a unit through the revision indexes', async () => {
    const plans = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'accept');
      await seedBulkUnits(tx, workspaceId, 10_000);
      const target = await sql<{ id: string }>`
        SELECT id FROM brain.knowledge_unit WHERE workspace_id = ${workspaceId}::uuid LIMIT 1
      `.execute(txOf(tx));
      const unitId = target.rows[0]?.id ?? '';
      await setLocalRole(tx, 'review');
      const visibility = sql`
        SELECT *
        FROM brain.visible_units_of(brain.current_watermark(), ARRAY[${unitId}]::uuid[])
      `;
      const locked = await port.lockUnitForUpdate(tx, unitId);
      return {
        highest: planNodes(await explain(tx, highestRevisionQuery(unitId))),
        staged: planNodes(await explain(tx, stagedRevisionQuery(unitId))),
        visibility: planNodes(await explain(tx, visibility)),
        locked: locked.ok ? locked.value?.maxRev : null,
      };
    });
    expect(plans.locked).toBe(1);
    expect(
      plans.visibility.some((node) => node.type === 'Seq Scan' && node.relation === 'ku_revision'),
    ).toBe(false);
    for (const nodes of [plans.highest, plans.staged]) {
      expect(
        nodes.some((node) => node.type === 'Seq Scan' && node.relation === 'ku_revision'),
      ).toBe(false);
      expect(
        nodes.some((node) => node.index !== null && node.index.startsWith('ku_revision_unit_id')),
      ).toBe(true);
    }
  });
});

describe.skipIf(!databaseTestsConfigured())('PgValidatorContextReader', () => {
  const QUOTE = 'retry limit is five';
  const TEXT = 'The retry limit is five attempts.';

  async function asReader<Outcome>(
    seed: (tx: Tx, workspaceId: string) => Promise<unknown>,
    act: (tx: Tx, workspaceId: string, seeded: unknown) => Promise<Outcome>,
  ): Promise<Outcome> {
    return rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'context');
      const seeded = await seed(tx, workspaceId);
      await setLocalRole(tx, 'read');
      return act(tx, workspaceId, seeded);
    });
  }

  it('builds a span for each cited quote and the classification of each cited source', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'context');
      const internal = await seedSource(tx, workspaceId, 'internal');
      const confidential = await seedSource(tx, workspaceId, 'confidential');
      await setLocalRole(tx, 'read');
      const reader = new PgValidatorContextReader(settingsOf(workspaceId, { [internal.id]: TEXT }));
      const unknownSource = '00000000-0000-4000-8000-00000000f0fc';
      const context = await reader.load(
        tx,
        candidateOf(workspaceId, {
          payload: {
            flavour: 'core/business-rule',
            body: { rule: 'retries stop after five attempts' },
            classification: 'confidential',
            validFrom: '2026-01-01',
            precision: 'day',
            evidence: [
              {
                sourceId: internal.id,
                locator: { section: 'limits' },
                quote: QUOTE,
                stance: 'supports',
              },
              {
                sourceId: confidential.id,
                locator: { section: 'notes' },
                quote: QUOTE,
                stance: 'supports',
              },
              { sourceId: unknownSource, locator: { section: 'x' }, stance: 'supports' },
            ],
          },
        }),
      );
      return context;
    });
    expect(seen.ok).toBe(true);
    if (!seen.ok) {
      return;
    }
    const context = seen.value;
    expect(context.evidenceClassifications).toEqual(['internal', 'confidential', 'restricted']);
    expect(context.spans).toHaveLength(2);
    expect(context.spans[0]).toEqual({
      snapshotText: TEXT,
      locator: { start: TEXT.indexOf(QUOTE), end: TEXT.indexOf(QUOTE) + QUOTE.length },
      quote: QUOTE,
      quoteSha256: sha256Hex(QUOTE),
    });
    expect(context.spans[1]?.snapshotText).toBe('');
    expect(context.flavour.key).toBe('core/business-rule');
    expect(context.body).toEqual({ rule: 'retries stop after five attempts' });
    expect(context.classification).toBe('confidential');
    expect(context.validFrom).toBe('2026-01-01');
    expect(context.precision).toBe('day');
    expect(context.allowedScopePrefixes).toEqual(['team:', 'company:']);
    expect(context.update).toBeNull();
  });

  it('uses character offsets from a locator when it carries them', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'context');
      const source = await seedSource(tx, workspaceId);
      await setLocalRole(tx, 'read');
      const reader = new PgValidatorContextReader(settingsOf(workspaceId, { [source.id]: TEXT }));
      return reader.load(
        tx,
        candidateOf(workspaceId, {
          payload: {
            flavour: 'core/business-rule',
            classification: 'internal',
            evidence: [
              {
                sourceId: source.id,
                locator: { start: 4, end: 23 },
                quote: QUOTE,
                stance: 'supports',
              },
            ],
          },
        }),
      );
    });
    expect(seen.ok && seen.value.spans[0]?.locator).toEqual({ start: 4, end: 23 });
  });

  it('never reads a source of another workspace', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'context');
      const other = await seedWorkspace(tx, 'context');
      const foreign = await seedSource(tx, other, 'public');
      await setLocalRole(tx, 'read');
      const reader = new PgValidatorContextReader(settingsOf(workspaceId, { [foreign.id]: TEXT }));
      return reader.load(
        tx,
        candidateOf(workspaceId, {
          payload: {
            flavour: 'core/business-rule',
            classification: 'internal',
            evidence: [
              { sourceId: foreign.id, locator: { section: 'x' }, quote: QUOTE, stance: 'supports' },
            ],
          },
        }),
      );
    });
    expect(seen.ok && seen.value.evidenceClassifications).toEqual(['restricted']);
  });

  it('reports the state of every unit a proposal names', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'context');
      const accepted = await seedUnit(tx, workspaceId, { key: 'billing/accepted' });
      await seedRevision(tx, accepted.id, 1);
      const disputed = await seedUnit(tx, workspaceId, {
        key: 'billing/disputed',
        confidence: 'disputed',
      });
      await seedRevision(tx, disputed.id, 1);
      const deprecated = await seedUnit(tx, workspaceId, { key: 'billing/deprecated' });
      await seedRevision(tx, deprecated.id, 1, { unitStatus: 'deprecated' });
      const staged = await seedChangeset(tx, { status: 'staged' });
      const unpublished = await seedUnit(tx, workspaceId, { key: 'billing/unpublished' });
      await seedRevision(tx, unpublished.id, 1, { changesetId: staged.id });
      const bare = await seedUnit(tx, workspaceId, { key: 'billing/bare' });
      await setLocalRole(tx, 'read');
      const reader = new PgValidatorContextReader(settingsOf(workspaceId));
      const unknownId = '00000000-0000-4000-8000-00000000f0fb';
      const context = await reader.load(
        tx,
        candidateOf(workspaceId, {
          op: 'UPDATE',
          target: { unitId: bare.id, unitKey: 'billing/bare' },
          payload: {
            flavour: 'core/business-rule',
            classification: 'internal',
            toUnitId: accepted.id,
            refinesUnitId: unknownId,
            supersedesUnitId: disputed.id,
            mergeAwayKeys: ['billing/deprecated', 'billing/unpublished', 'billing/missing'],
          },
        }),
      );
      return { context, unknownId };
    });
    expect(seen.context.ok).toBe(true);
    if (!seen.context.ok) {
      return;
    }
    const statuses = Object.fromEntries(
      seen.context.value.relationTargets.map((target) => [target.unitKey, target.status]),
    );
    expect(statuses).toEqual({
      'billing/accepted': 'accepted',
      [seen.unknownId]: null,
      'billing/disputed': 'disputed',
      'billing/bare': 'proposed',
      'billing/deprecated': 'deprecated',
      'billing/unpublished': 'proposed',
      'billing/missing': null,
    });
  });

  it('takes the unit key of the target for an update', async () => {
    const seen = await asReader(
      () => Promise.resolve(undefined),
      async (tx, workspaceId) => {
        const reader = new PgValidatorContextReader(settingsOf(workspaceId));
        return reader.load(
          tx,
          candidateOf(workspaceId, {
            op: 'UPDATE',
            target: { unitId: null, unitKey: 'billing/refund-window' },
            payload: { flavour: 'core/business-rule', classification: 'internal' },
          }),
        );
      },
    );
    expect(seen.ok && seen.value.unitKey).toBe('billing/refund-window');
  });

  describe('latest visible revision', () => {
    it('returns the newest published revision and the payload at the base revision', async () => {
      const seen = await rolledBackAs('owner', async (tx) => {
        const workspaceId = await seedWorkspace(tx, 'context');
        const unit = await seedUnit(tx, workspaceId, { key: 'billing/refund-window' });
        const published = await seedChangeset(tx);
        const staged = await seedChangeset(tx, { status: 'staged' });
        const first = await seedRevision(tx, unit.id, 1, {
          statement: 'first statement',
          changesetId: published.id,
        });
        const second = await seedRevision(tx, unit.id, 2, {
          statement: 'second statement',
          changesetId: published.id,
        });
        await seedRevision(tx, unit.id, 3, {
          statement: 'staged statement',
          changesetId: staged.id,
        });
        await setLocalRole(tx, 'read');
        const reader = new PgValidatorContextReader(settingsOf(workspaceId));
        return {
          first,
          second,
          latest: await reader.latestVisible(tx, 'billing/refund-window'),
          based: await reader.latestVisible(tx, 'billing/refund-window', 1),
          unknown: await reader.latestVisible(tx, 'billing/unknown'),
        };
      });
      const latest = seen.latest.ok ? seen.latest.value : null;
      expect(latest?.revisionId).toBe(seen.second);
      expect(latest?.rev).toBe(2);
      expect(latest?.statement).toBe('second statement');
      expect(latest).not.toHaveProperty('baselinePayload');
      const based = seen.based.ok ? seen.based.value : null;
      expect(based?.rev).toBe(2);
      expect(based?.baselinePayload).toEqual({ statement: 'first statement', body: {} });
      expect(seen.unknown.ok && seen.unknown.value).toBeNull();
    });

    it('returns null for a unit without a published revision and ignores other workspaces', async () => {
      const seen = await rolledBackAs('owner', async (tx) => {
        const workspaceId = await seedWorkspace(tx, 'context');
        const other = await seedWorkspace(tx, 'context');
        const staged = await seedChangeset(tx, { status: 'staged' });
        const unit = await seedUnit(tx, workspaceId, { key: 'billing/unpublished' });
        await seedRevision(tx, unit.id, 1, { changesetId: staged.id });
        const foreign = await seedUnit(tx, other, { key: 'billing/foreign' });
        await seedRevision(tx, foreign.id, 1);
        await setLocalRole(tx, 'read');
        const reader = new PgValidatorContextReader(settingsOf(workspaceId));
        return {
          unpublished: await reader.latestVisible(tx, 'billing/unpublished'),
          foreign: await reader.latestVisible(tx, 'billing/foreign'),
        };
      });
      expect(seen.unpublished.ok && seen.unpublished.value).toBeNull();
      expect(seen.foreign.ok && seen.foreign.value).toBeNull();
    });
  });
});

const REVIEWER = 'owner.example';
const START = '2026-06-01T12:00:00.000Z';

let acceptCounter = 0;

function proposalIdOf(): string {
  acceptCounter += 1;
  return `00000000-0000-4000-8000-${(0xe000_0000 + acceptCounter).toString(16).padStart(12, '0')}`;
}

function failureOf(result: Result<unknown>): AppError {
  if (result.ok) {
    throw new Error('expected a failed result');
  }
  return result.error;
}

/** Runs each unit of work as a savepoint of the transaction a test already holds. */
class SavepointUnitOfWork implements UnitOfWork {
  private readonly tx: Tx;
  private depth = 0;

  constructor(tx: Tx) {
    this.tx = tx;
  }

  async run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    this.depth += 1;
    const name = sql.raw(`accept_${String(this.depth)}`);
    await sql`SAVEPOINT ${name}`.execute(txOf(this.tx));
    try {
      const value = await fn(this.tx);
      await sql`RELEASE SAVEPOINT ${name}`.execute(txOf(this.tx));
      return value;
    } catch (error) {
      await sql`ROLLBACK TO SAVEPOINT ${name}`.execute(txOf(this.tx));
      throw error;
    }
  }

  read<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return fn(this.tx);
  }
}

class DiscardingEventSink {
  readonly events: DomainEvent[] = [];

  append(_tx: Tx, events: readonly DomainEvent[]): Promise<void> {
    this.events.push(...events);
    return Promise.resolve();
  }
}

type Wiring = {
  readonly service: ExactAcceptService;
  readonly approvals: HashBoundApprovalGate;
  readonly clock: MutableClock;
};

function wire(uow: UnitOfWork, proposals: ProposalRepository = new PgProposalRepository()): Wiring {
  const clock = new MutableClock(START);
  const approvals = new HashBoundApprovalGate(clock);
  const ids = sequentialIds('cccccccc');
  const ports: AcceptPorts = {
    review: new PgReviewWritePort(),
    approvals,
    changesets: {
      async stageAccepted(tx, input) {
        const id = ids.next();
        await sql`
          INSERT INTO brain.changeset (id, batch_hash, proposal_ids, status, staged_by)
          VALUES (${id}::uuid, ${input.batchHash}, ${input.proposalIds}::uuid[], 'staged', ${input.actor})
        `.execute(txOf(tx));
        return ok({ changesetId: id });
      },
    },
    units: new PgUnitRepository(),
    proposals,
    validate: { check: () => Promise.resolve(ok(undefined)) },
  };
  const service = new ExactAcceptService(
    {
      clock,
      ids: sequentialIds('dddddddd'),
      uow,
      events: new DiscardingEventSink(),
      toggles: new StaticToggles(),
      settings: new MutableSettings(),
      logger: newRecordingLogger(),
    },
    ports,
  );
  return { service, approvals, clock };
}

function approve(wiring: Wiring, proposals: readonly ProposalV2[], approvalId: string): string {
  wiring.approvals.register(approvalId, acceptApprovalPayload(proposals));
  return approvalId;
}

async function store(
  tx: Tx,
  proposal: ProposalV2,
  producedBy: string = REVIEWER,
): Promise<StoredProposal> {
  const stored = toStoredProposal(proposal, { producedBy, createdAt: START });
  await new PgProposalRepository().insert(tx, stored);
  return stored;
}

function ctxOf(workspaceId: string): { actor: string; workspaceId: string; requestId: string } {
  return { actor: REVIEWER, workspaceId, requestId: '33333333-3333-4333-8333-333333333333' };
}

async function countsOf(
  tx: Tx,
  workspaceId: string,
): Promise<{ changesets: number; revisions: number; units: number; open: number }> {
  const db = txOf(tx);
  const result = await sql<{
    changesets: number;
    revisions: number;
    units: number;
    open: number;
  }>`
    SELECT
      (SELECT count(*)::int FROM brain.changeset c
        WHERE c.staged_by = ${REVIEWER}
          AND EXISTS (
            SELECT 1 FROM work.proposal p
            WHERE p.workspace_id = ${workspaceId}::uuid AND p.id = ANY (c.proposal_ids)
          )) AS changesets,
      (SELECT count(*)::int FROM brain.ku_revision r
        JOIN brain.knowledge_unit u ON u.id = r.unit_id
        WHERE u.workspace_id = ${workspaceId}::uuid AND r.changeset_id IS NOT NULL) AS revisions,
      (SELECT count(*)::int FROM brain.knowledge_unit WHERE workspace_id = ${workspaceId}::uuid) AS units,
      (SELECT count(*)::int FROM work.proposal
        WHERE workspace_id = ${workspaceId}::uuid AND status = 'open') AS open
  `.execute(db);
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error('count query returned no row');
  }
  return row;
}

describe.skipIf(!databaseTestsConfigured())('exact accept on the review role', () => {
  it('stages an ADD, writes its revision and decides the proposal in one transaction', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'accept');
      const proposal = addProposal(
        proposalIdOf(),
        'acme/rules/new',
        'a new rule',
        {},
        { workspaceId },
      );
      await store(tx, proposal);
      const wiring = wire(new SavepointUnitOfWork(tx));
      const approvalId = approve(wiring, [proposal], 'approval-add');
      await sql`SET LOCAL ROLE "ambrosio_review"`.execute(txOf(tx));
      const result = await wiring.service.acceptInTx(tx, ctxOf(workspaceId), {
        target: { kind: 'proposal', proposal },
        approvalId,
      });
      const decided = await new PgProposalRepository().get(tx, workspaceId, proposal.id);
      return { result, decided, counts: await countsOf(tx, workspaceId) };
    });
    expect(seen.result.ok).toBe(true);
    expect(seen.decided.ok && seen.decided.value?.status).toBe('accepted');
    expect(seen.decided.ok && seen.decided.value?.decidedBy).toBe(REVIEWER);
    expect(seen.counts).toMatchObject({ changesets: 1, revisions: 1, units: 1, open: 0 });
  });

  it('refuses a machine-authored revision that cites no evidence', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'accept');
      const proposal = addProposal(
        proposalIdOf(),
        'acme/rules/machine',
        'machine statement',
        {
          origin: 'machine',
          humanStatement: null,
          machineStatement: 'machine statement',
          blueprintVersion: '1.0.0',
          model: 'extractor',
        },
        { workspaceId },
      );
      await store(tx, proposal, 'run:extraction');
      const wiring = wire(new SavepointUnitOfWork(tx));
      const approvalId = approve(wiring, [proposal], 'approval-machine');
      await sql`SET LOCAL ROLE "ambrosio_review"`.execute(txOf(tx));
      const result = await wiring.service.acceptInTx(tx, ctxOf(workspaceId), {
        target: { kind: 'proposal', proposal },
        approvalId,
      });
      return { result, counts: await countsOf(tx, workspaceId) };
    });
    expect(failureOf(seen.result).code).toBe('invariant_violated');
    expect(seen.counts).toMatchObject({ revisions: 0, open: 1 });
  });

  it('returns base_revision_changed when the unit moved past the approved revision', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'accept');
      const unit = await seedUnit(tx, workspaceId, { key: 'acme/rules/moved' });
      const first = await seedChangeset(tx);
      const second = await seedChangeset(tx);
      await seedRevision(tx, unit.id, 1, { changesetId: first.id });
      await seedRevision(tx, unit.id, 2, { changesetId: second.id });
      const proposal = updateProposal(proposalIdOf(), unit, 1, 'stale update', {}, { workspaceId });
      await store(tx, proposal);
      const before = await countsOf(tx, workspaceId);
      const wiring = wire(new SavepointUnitOfWork(tx));
      const approvalId = approve(wiring, [proposal], 'approval-stale');
      await sql`SET LOCAL ROLE "ambrosio_review"`.execute(txOf(tx));
      const result = await wiring.service.acceptInTx(tx, ctxOf(workspaceId), {
        target: { kind: 'proposal', proposal },
        approvalId,
      });
      const stored = await new PgProposalRepository().get(tx, workspaceId, proposal.id);
      return {
        result,
        stored,
        before,
        after: await countsOf(tx, workspaceId),
        consumed: wiring.approvals.isConsumed(approvalId),
      };
    });
    expect(failureOf(seen.result).code).toBe('base_revision_changed');
    expect(seen.after).toEqual(seen.before);
    expect(seen.after).toMatchObject({ changesets: 0, units: 1, open: 1 });
    expect(seen.stored.ok && seen.stored.value?.status).toBe('open');
    expect(seen.consumed).toBe(false);
  });

  it('returns payload_hash_mismatch when the stored payload no longer matches the approved one', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'accept');
      const proposal = addProposal(
        proposalIdOf(),
        'acme/rules/tampered',
        'approved text',
        {},
        { workspaceId },
      );
      await store(tx, proposal);
      await sql`
        UPDATE work.proposal
        SET payload = jsonb_set(payload, '{statement}', '"edited after approval"'::jsonb)
        WHERE id = ${proposal.id}::uuid
      `.execute(txOf(tx));
      const wiring = wire(new SavepointUnitOfWork(tx));
      const approvalId = approve(wiring, [proposal], 'approval-tampered');
      await sql`SET LOCAL ROLE "ambrosio_review"`.execute(txOf(tx));
      const result = await wiring.service.acceptInTx(tx, ctxOf(workspaceId), {
        target: { kind: 'proposal', proposal },
        approvalId,
      });
      return { result, counts: await countsOf(tx, workspaceId) };
    });
    expect(failureOf(seen.result).code).toBe('payload_hash_mismatch');
    expect(seen.counts).toMatchObject({ changesets: 0, revisions: 0, units: 0, open: 1 });
  });

  const hex = (digit: string): string => digit.repeat(64);

  it.each([
    {
      label: 'code',
      kind: 'code',
      live: `sha256:${hex('b')}`,
      seen: `git:${hex('a')}`,
    },
    {
      label: 'schema',
      kind: 'schema',
      live: `sha256:${hex('d')}`,
      seen: `ddl:sha256:${hex('c')}`,
    },
  ] as const)(
    'returns ground_truth_changed and writes nothing when the live $label source differs from the one the reviewer saw',
    async ({ kind, live, seen: reviewed }) => {
      const seen = await rolledBackAs('owner', async (tx) => {
        const workspaceId = await seedWorkspace(tx, 'accept');
        const originKey = `repo:grounded-${kind}`;
        const source = await seedSource(tx, workspaceId, 'internal', {
          kind,
          authorityClass: kind,
          contentHash: live,
          originKey,
        });
        await seedSourceCapture(tx, {
          workspaceId,
          sourceId: source.id,
          kind,
          originKey,
          capturedAt: START,
        });
        const proposal = addProposal(
          proposalIdOf(),
          `acme/rules/grounded-${kind}`,
          'grounded rule',
          { groundTruthSourceId: source.id },
          { workspaceId, groundTruthSha: reviewed },
        );
        await store(tx, proposal);
        const before = await countsOf(tx, workspaceId);
        const wiring = wire(new SavepointUnitOfWork(tx));
        const approvalId = approve(wiring, [proposal], `approval-ground-${kind}`);
        await sql`SET LOCAL ROLE "ambrosio_review"`.execute(txOf(tx));
        const result = await wiring.service.acceptInTx(tx, ctxOf(workspaceId), {
          target: { kind: 'proposal', proposal },
          approvalId,
        });
        return {
          result,
          before,
          after: await countsOf(tx, workspaceId),
          consumed: wiring.approvals.isConsumed(approvalId),
        };
      });
      expect(failureOf(seen.result).code).toBe('ground_truth_changed');
      expect(seen.after).toEqual(seen.before);
      expect(seen.after).toMatchObject({ changesets: 0, revisions: 0, units: 0, open: 1 });
      expect(seen.consumed).toBe(false);
    },
  );

  it('accepts a proposal whose ground truth still matches the newest capture of the live source', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'accept');
      const originKey = 'repo:grounded-ok';
      const source = await seedSource(tx, workspaceId, 'internal', {
        kind: 'code',
        authorityClass: 'code',
        contentHash: `sha256:${hex('a')}`,
        originKey,
      });
      await seedSourceCapture(tx, {
        workspaceId,
        sourceId: source.id,
        kind: 'code',
        originKey,
        capturedAt: START,
      });
      const proposal = addProposal(
        proposalIdOf(),
        'acme/rules/grounded-ok',
        'grounded rule',
        { groundTruthSourceId: source.id },
        { workspaceId, groundTruthSha: `git:${hex('a')}` },
      );
      await store(tx, proposal);
      const wiring = wire(new SavepointUnitOfWork(tx));
      const approvalId = approve(wiring, [proposal], 'approval-ground-ok');
      await sql`SET LOCAL ROLE "ambrosio_review"`.execute(txOf(tx));
      return wiring.service.acceptInTx(tx, ctxOf(workspaceId), {
        target: { kind: 'proposal', proposal },
        approvalId,
      });
    });
    expect(seen.ok).toBe(true);
  });

  it('refuses the whole batch and writes nothing when a later member is stale', async () => {
    const seen = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'accept');
      const unit = await seedUnit(tx, workspaceId, { key: 'acme/rules/batch-stale' });
      const first = await seedChangeset(tx);
      const second = await seedChangeset(tx);
      await seedRevision(tx, unit.id, 1, { changesetId: first.id });
      await seedRevision(tx, unit.id, 2, { changesetId: second.id });
      const fresh = addProposal(
        proposalIdOf(),
        'acme/rules/batch-fresh',
        'fresh',
        {},
        { workspaceId },
      );
      const stale = updateProposal(proposalIdOf(), unit, 1, 'stale update', {}, { workspaceId });
      await store(tx, fresh);
      await store(tx, stale);
      const proposals = [fresh, stale];
      const before = await countsOf(tx, workspaceId);
      const wiring = wire(new SavepointUnitOfWork(tx));
      const approvalId = approve(wiring, proposals, 'approval-batch');
      await sql`SET LOCAL ROLE "ambrosio_review"`.execute(txOf(tx));
      const result = await wiring.service.accept(ctxOf(workspaceId), {
        target: {
          kind: 'batch',
          proposals,
          batchHash: batchHash(proposals.map((p) => p.payloadHash)),
        },
        approvalId,
      });
      return {
        result,
        before,
        after: await countsOf(tx, workspaceId),
        consumed: wiring.approvals.isConsumed(approvalId),
      };
    });
    expect(failureOf(seen.result).code).toBe('base_revision_changed');
    expect(seen.after).toEqual(seen.before);
    expect(seen.after).toMatchObject({ changesets: 0, units: 1, open: 2 });
    expect(seen.consumed).toBe(false);
  });
});

describe.skipIf(!databaseTestsConfigured())('concurrent exact accepts', () => {
  const handles: ReturnType<typeof createDatabase>[] = [];

  function connect(): ReturnType<typeof createDatabase> {
    const url = ownerTestDatabaseUrl();
    if (url === undefined) {
      throw new Error('owner database url is not configured');
    }
    const handle = createDatabase({ connectionString: url });
    handles.push(handle);
    return handle;
  }

  afterAll(async () => {
    await Promise.all(handles.map((handle) => handle.close()));
  });

  type Held = {
    readonly result: Result<unknown>;
    readonly counts: Awaited<ReturnType<typeof countsOf>>;
  };

  async function acceptHeld(
    workspaceId: string,
    proposal: ProposalV2,
    approvalId: string,
    started: { readonly open: () => void } | null,
    hold: Promise<void> | null,
  ): Promise<Held> {
    const wiring = wire(new PgUnitOfWork(connect().db));
    approve(wiring, [proposal], approvalId);
    try {
      return await new PgUnitOfWork(connect().db).run(async (tx) => {
        await sql`SET LOCAL ROLE "ambrosio_review"`.execute(txOf(tx));
        const result = await wiring.service.acceptInTx(tx, ctxOf(workspaceId), {
          target: { kind: 'proposal', proposal },
          approvalId,
        });
        started?.open();
        if (hold !== null) {
          await hold;
        }
        throw new HeldRollback({ result, counts: await countsOf(tx, workspaceId) });
      });
    } catch (error) {
      if (error instanceof HeldRollback) {
        return error.outcome as Held;
      }
      throw error;
    }
  }

  it('makes a second accept of the same unit key wait until the first transaction ends', async () => {
    const setup = connect();
    const setupUow = new PgUnitOfWork(setup.db);
    const workspaceId = await setupUow.run(async (tx) => seedWorkspace(tx, 'accept-race'));
    try {
      const first = addProposal(
        proposalIdOf(),
        'acme/rules/race',
        'first writer',
        {},
        { workspaceId },
      );
      const second = addProposal(
        proposalIdOf(),
        'acme/rules/race',
        'second writer',
        {},
        { workspaceId },
      );
      await setupUow.run(async (tx) => {
        await store(tx, first);
        await store(tx, second);
      });

      const staged = createGate();
      const release = createGate();
      const holder = acceptHeld(workspaceId, first, 'approval-left', staged, release.passed);
      await staged.passed;
      const waiting = acceptHeld(workspaceId, second, 'approval-right', null, null);

      expect(await settlesWithin(waiting, 400)).toBe(false);
      release.open();
      const firstOutcome = await holder;
      const secondOutcome = await waiting;

      expect(firstOutcome.result.ok).toBe(true);
      expect(firstOutcome.counts).toMatchObject({ changesets: 1, revisions: 1, units: 1, open: 1 });
      expect(secondOutcome.result.ok).toBe(true);
      expect(secondOutcome.counts).toMatchObject({
        changesets: 1,
        revisions: 1,
        units: 1,
        open: 1,
      });
      const remaining = await setupUow.read(async (tx) => countsOf(tx, workspaceId));
      expect(remaining).toMatchObject({ changesets: 0, revisions: 0, units: 0, open: 2 });
    } finally {
      await setup.db.transaction().execute(async (trx) => purgeWorkspace(trx, workspaceId));
    }
  });
});
