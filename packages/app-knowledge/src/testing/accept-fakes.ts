// SPDX-License-Identifier: Apache-2.0
// In-memory fakes for the exact-accept transaction: pool units of work with rollback, the
// payload-hash-bound approval gate, the review-pool writer and proposal fixtures.

import type {
  ApprovalConsumeRequest,
  ApprovalGate,
  ApprovalReceipt,
  Tx,
  UnitOfWork,
  UseCaseContext,
} from '@ambrosio/app-kit';
import { InMemoryUnitOfWork } from '@ambrosio/app-kit/testing';
import {
  CLASSIFICATION_RANK,
  type Classification,
  type KnowledgeUnit,
  type KuRevision,
} from '@ambrosio/domain-knowledge';
import {
  appError,
  err,
  hashPayload,
  ok,
  toIso,
  type Clock,
  type IdGenerator,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import type {
  ApprovalAction,
  AuthorityClass,
  ProposalOpV2,
  ProposalV2,
  RiskClass,
} from '@ambrosio/schemas';

import type {
  AcceptLockedUnit,
  ApprovalEntry,
  PoolUnitsOfWork,
  ReviewWritePort,
  SourceFact,
  UnitIdentity,
} from '../ports/accept';
import type { StoredRevision, UnitProposalPayload } from '../ports/knowledge';
import { proposalKindForOp } from '../proposals';
import { identitiesEqual, type BrainState, type Snapshotable } from './knowledge-fakes';

export const TEST_WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';
export const TEST_REQUEST_ID = '33333333-3333-4333-8333-333333333333';
export const TEST_OWNER = 'owner.example';

export function testContext(
  actor: string = TEST_OWNER,
  workspaceId: string = TEST_WORKSPACE_ID,
): UseCaseContext {
  return { actor, workspaceId, requestId: TEST_REQUEST_ID };
}

/** Sequential uuid-shaped ids; a second prefix keeps independent generators apart. */
export function sequentialIds(prefix = '00000000'): IdGenerator {
  let n = 0;
  return {
    next: () => {
      n += 1;
      return `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`;
    },
  };
}

export class MutableClock implements Clock {
  private current: Date;

  constructor(start: string = '2026-01-01T12:00:00.000Z') {
    this.current = new Date(start);
  }

  now(): Date {
    return new Date(this.current.getTime());
  }

  advanceMs(milliseconds: number): void {
    this.current = new Date(this.current.getTime() + milliseconds);
  }

  iso(): Iso8601 {
    return toIso(this.current);
  }
}

/**
 * A unit of work that restores the registered stores when its callback throws, so a failed
 * transaction leaves no rows and no consumed approval behind. It counts commits and rollbacks.
 */
export class SnapshotUnitOfWork implements UnitOfWork {
  private readonly inner = new InMemoryUnitOfWork();
  private readonly stores: readonly Snapshotable[];

  constructor(stores: readonly Snapshotable[]) {
    this.stores = stores;
  }

  get commits(): number {
    return this.inner.commits;
  }

  get rollbacks(): number {
    return this.inner.rollbacks;
  }

  async run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const restores = this.stores.map((store) => store.snapshot());
    try {
      return await this.inner.run(fn);
    } catch (error) {
      for (const restore of [...restores].reverse()) {
        restore();
      }
      throw error;
    }
  }

  read<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.inner.read(fn);
  }
}

export type FakePoolUnitsOfWork = PoolUnitsOfWork & {
  readonly review: SnapshotUnitOfWork;
  readonly read: SnapshotUnitOfWork;
  readonly app: SnapshotUnitOfWork;
};

/** The three pools over one set of stores; each pool rolls the stores back on a throw. */
export function createPoolUnitsOfWork(stores: readonly Snapshotable[]): FakePoolUnitsOfWork {
  return {
    review: new SnapshotUnitOfWork(stores),
    read: new SnapshotUnitOfWork(stores),
    app: new SnapshotUnitOfWork(stores),
  };
}

type RegisteredApproval = {
  readonly payloadHash: string;
  readonly action: ApprovalAction;
  readonly expiresAt: Iso8601 | null;
  readonly consumed: boolean;
};

/**
 * Single-use approval fake bound to the action and the payload hash. It is rolled back with the
 * transaction that consumed it, so a failed accept leaves the approval usable.
 */
export class HashBoundApprovalGate implements ApprovalGate, Snapshotable {
  private readonly clock: Clock;
  private approvals = new Map<string, RegisteredApproval>();
  private consumedRequests: ApprovalConsumeRequest[] = [];

  constructor(clock: Clock) {
    this.clock = clock;
  }

  get consumed(): readonly ApprovalConsumeRequest[] {
    return this.consumedRequests;
  }

  isConsumed(approvalId: string): boolean {
    return this.approvals.get(approvalId)?.consumed === true;
  }

  register(
    approvalId: string,
    payload: unknown,
    action: ApprovalAction = 'knowledge.accept',
    expiresAt: Iso8601 | null = null,
  ): void {
    this.approvals.set(approvalId, {
      payloadHash: hashPayload(payload),
      action,
      expiresAt,
      consumed: false,
    });
  }

  snapshot(): () => void {
    const approvals = new Map(this.approvals);
    const requests = [...this.consumedRequests];
    return () => {
      this.approvals = new Map(approvals);
      this.consumedRequests = [...requests];
    };
  }

  consume(tx: Tx, request: ApprovalConsumeRequest): Promise<Result<ApprovalReceipt>> {
    void tx;
    if (request.approvalId === undefined) {
      return Promise.resolve(err(appError('approval_required', 'an approval id is required')));
    }
    const approval = this.approvals.get(request.approvalId);
    if (approval === undefined) {
      return Promise.resolve(err(appError('approval_invalid', 'the approval is unknown')));
    }
    if (approval.consumed) {
      return Promise.resolve(err(appError('approval_used', 'the approval was already consumed')));
    }
    if (approval.action !== request.action) {
      return Promise.resolve(
        err(appError('approval_invalid', 'the approval was issued for another action')),
      );
    }
    const payloadHash = hashPayload(request.payload);
    if (approval.payloadHash !== payloadHash) {
      return Promise.resolve(
        err(appError('approval_invalid', 'the approval is bound to a different payload')),
      );
    }
    const now = toIso(this.clock.now());
    if (approval.expiresAt !== null && now >= approval.expiresAt) {
      return Promise.resolve(err(appError('stale', 'the approval has expired')));
    }
    this.approvals.set(request.approvalId, { ...approval, consumed: true });
    this.consumedRequests.push(request);
    return Promise.resolve(ok({ approvalId: request.approvalId, payloadHash, consumedAt: now }));
  }
}

/** Review-pool writer over the shared brain state; it records the order of every lock. */
export class FakeReviewWritePort implements ReviewWritePort {
  readonly lockLog: string[] = [];
  /** Runs just before shared source locks are granted, to model a withdrawal that commits first. */
  beforeSourceLock: ((sourceIds: readonly string[]) => void) | null = null;
  private readonly state: BrainState;

  constructor(state: BrainState) {
    this.state = state;
  }

  resetLockLog(): void {
    this.lockLog.length = 0;
  }

  lockUnitForUpdate(tx: Tx, unitId: string): Promise<Result<AcceptLockedUnit | null>> {
    void tx;
    this.lockLog.push(`unit:${unitId}`);
    return Promise.resolve(ok(this.state.lockedView(unitId)));
  }

  lockUnitByKey(
    tx: Tx,
    workspaceId: string,
    key: string,
    expected: UnitIdentity,
  ): Promise<Result<AcceptLockedUnit | null>> {
    void tx;
    this.lockLog.push(`key:${key}`);
    const unitId = this.state.keyIndex.get(`${workspaceId}\0${key}`);
    if (unitId === undefined) {
      return Promise.resolve(ok(null));
    }
    const locked = this.state.lockedView(unitId);
    if (locked === null) {
      return Promise.resolve(ok(null));
    }
    if (locked.visibleRev === 0 && !identitiesEqual(locked.identity, expected)) {
      return Promise.resolve(
        err(
          appError('conflict', 'the key belongs to a unit with a different identity', {
            reason: 'unit_identity_differs',
            key,
          }),
        ),
      );
    }
    return Promise.resolve(ok(locked));
  }

  sourceFacts(tx: Tx, sourceIds: readonly string[]): Promise<Result<readonly SourceFact[]>> {
    void tx;
    const facts: SourceFact[] = [];
    for (const sourceId of sourceIds) {
      const source = this.state.sources.get(sourceId);
      if (source !== undefined) {
        facts.push({
          sourceId,
          sourceKey: source.sourceKey,
          hasDeletedEvent: source.deleted,
          hasCorrectedEvent: source.corrected,
        });
      }
    }
    return Promise.resolve(ok(facts));
  }

  currentGroundTruthSha(tx: Tx, locator: string): Promise<Result<string | null>> {
    void tx;
    return Promise.resolve(ok(this.state.sources.get(locator)?.groundTruthSha ?? null));
  }

  raiseUnitClassification(
    tx: Tx,
    unitId: string,
    classification: Classification,
  ): Promise<Result<void>> {
    void tx;
    const unit = this.state.units.get(unitId);
    if (unit === undefined) {
      return Promise.resolve(err(appError('not_found', 'unit not found')));
    }
    const current = this.state.effective.get(unitId) ?? unit.classification;
    if (CLASSIFICATION_RANK[classification] <= CLASSIFICATION_RANK[current]) {
      return Promise.resolve(
        err(appError('precondition_failed', 'the classification is not more restrictive')),
      );
    }
    this.state.units.set(unitId, Object.freeze({ ...unit, classification }));
    const identity = this.state.identities.get(unitId);
    if (identity !== undefined) {
      this.state.identities.set(unitId, { ...identity, classification });
    }
    this.state.effective.set(unitId, classification);
    this.state.visibilityEpoch += 1;
    return Promise.resolve(ok(undefined));
  }

  lockSourcesShared(tx: Tx, sourceIds: readonly string[]): Promise<Result<void>> {
    void tx;
    this.beforeSourceLock?.(sourceIds);
    for (const sourceId of sourceIds) {
      this.lockLog.push(`source:${sourceId}`);
    }
    return Promise.resolve(ok(undefined));
  }
}

export function unitPayload(overrides: Partial<UnitProposalPayload> = {}): UnitProposalPayload {
  return {
    origin: 'human',
    schemaId: 'ambrosio.ku/business-rule@1',
    body: { rule: 'rule text' },
    statement: 'statement text',
    humanStatement: 'statement text',
    machineStatement: null,
    dok: 1,
    classification: 'internal',
    halfLife: 'medium',
    confidence: 'supported',
    scope: { domains: ['analytics'], concepts: [], repos: [] },
    ...overrides,
  };
}

export type ProposalBuild = {
  readonly id: string;
  readonly op: ProposalOpV2;
  readonly payload: unknown;
  readonly targetKey: string | null;
  readonly targetUnitId?: string | null;
  readonly baseRev?: number;
  readonly workspaceId?: string;
  readonly groundTruthSha?: string;
  readonly riskClass?: RiskClass;
  readonly version?: number;
  readonly supersedesProposalId?: string | null;
  readonly originKeys?: readonly string[];
  readonly authorityClass?: AuthorityClass;
};

/** Builds a proposal whose payload hash is the hash of its payload. */
export function buildProposal(input: ProposalBuild): ProposalV2 {
  return {
    id: input.id,
    workspaceId: input.workspaceId ?? TEST_WORKSPACE_ID,
    kind: proposalKindForOp(input.op),
    op: input.op,
    target: { unitId: input.targetUnitId ?? null, unitKey: input.targetKey },
    baseRev: input.baseRev ?? (input.op === 'ADD' ? 0 : 1),
    payload: input.payload,
    payloadHash: hashPayload(input.payload),
    ...(input.groundTruthSha !== undefined ? { groundTruthSha: input.groundTruthSha } : {}),
    authorityClass: input.authorityClass ?? 'document',
    validation: {
      schemaOk: true,
      citationSpansOk: true,
      classificationOk: true,
      scopeOk: true,
      flags: [],
    },
    riskClass: input.riskClass ?? 'B',
    adaptationLocus: 'external-state',
    version: input.version ?? 1,
    supersedesProposalId: input.supersedesProposalId ?? null,
    flags: [],
    originKeys: [...(input.originKeys ?? ['origin-1'])],
  };
}

export type SeedUnitOptions = {
  readonly id: string;
  readonly key: string;
  readonly statement?: string;
  readonly classification?: Classification;
  readonly dok?: KnowledgeUnit['dok'];
  readonly workspaceId?: string;
  readonly status?: 'accepted' | 'deprecated' | 'superseded';
  readonly humanConfirmed?: boolean;
  readonly revisionId?: string;
  readonly origin?: KuRevision['origin'];
};

/** Seeds one unit with a single published, accepted revision and returns both rows. */
export function seedAcceptedUnit(
  state: BrainState,
  options: SeedUnitOptions,
): { readonly unit: KnowledgeUnit; readonly revision: StoredRevision } {
  const statement = options.statement ?? `${options.key} text`;
  const revisionId = options.revisionId ?? `${options.id}-r1`;
  const unit: KnowledgeUnit = Object.freeze({
    id: options.id,
    workspaceId: options.workspaceId ?? TEST_WORKSPACE_ID,
    key: options.key,
    flavour: 'business-rule',
    status: options.status ?? 'accepted',
    currentRevisionId: revisionId,
    dok: options.dok ?? 1,
    confidence: 'supported' as const,
    humanConfirmed: options.humanConfirmed ?? true,
    classification: options.classification ?? 'internal',
    halfLife: 'medium' as const,
    scope: { domains: ['analytics'], concepts: [], repos: [] },
    validFrom: null,
    validTo: null,
    lastVerifiedAt: null,
    supersededBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  state.seedUnit(unit);
  const origin = options.origin ?? 'human';
  const revision = state.seedRevision(
    Object.freeze({
      id: revisionId,
      unitId: unit.id,
      rev: 1,
      schemaId: 'ambrosio.ku/business-rule@1',
      body: { rule: statement },
      statement,
      humanStatement: origin === 'machine' ? null : statement,
      machineStatement: origin === 'human' ? null : statement,
      origin,
      actor: origin === 'machine' ? 'run:seed' : TEST_OWNER,
      runId: origin === 'machine' ? 'seed' : null,
      blueprintVersion: origin === 'machine' ? '1.0.0' : null,
      model: origin === 'machine' ? 'extractor' : null,
      changeKind: 'create' as const,
      changeReason: 'seed',
      parentRevId: null,
      reviewStatus: 'accepted' as const,
      reviewedBy: TEST_OWNER,
      reviewedAt: '2026-01-01T00:00:00.000Z',
      createdAt: '2026-01-01T00:00:00.000Z',
    }),
    { unitStatus: options.status ?? 'accepted', humanConfirmed: options.humanConfirmed ?? true },
  );
  return { unit, revision };
}

/** A uuid-shaped identifier for the n-th fixture row. */
export function testUuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

/** An ADD proposal for a new unit key whose payload is a plain human statement. */
export function addProposal(
  id: string,
  key: string,
  statement = 'statement text',
  payload: Partial<UnitProposalPayload> = {},
  build: Partial<ProposalBuild> = {},
): ProposalV2 {
  return buildProposal({
    id,
    op: 'ADD',
    targetKey: key,
    payload: unitPayload({
      statement,
      humanStatement: statement,
      body: { rule: statement },
      ...payload,
    }),
    ...build,
  });
}

/** An UPDATE proposal against an existing unit at the given base revision. */
export function updateProposal(
  id: string,
  unit: { readonly id: string; readonly key: string },
  baseRev: number,
  statement = 'updated statement',
  payload: Partial<UnitProposalPayload> = {},
  build: Partial<ProposalBuild> = {},
): ProposalV2 {
  return buildProposal({
    id,
    op: 'UPDATE',
    targetKey: unit.key,
    targetUnitId: unit.id,
    baseRev,
    payload: unitPayload({
      statement,
      humanStatement: statement,
      body: { rule: statement },
      ...payload,
    }),
    ...build,
  });
}

/** The payload that a `knowledge.accept` approval is bound to. */
export function acceptApprovalPayload(proposals: readonly ProposalV2[]): {
  readonly entries: readonly ApprovalEntry[];
} {
  const entries = [...proposals]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((proposal) => ({
      proposalId: proposal.id,
      baseRev: proposal.baseRev,
      payloadHash: proposal.payloadHash,
      ...(proposal.groundTruthSha !== undefined ? { groundTruthSha: proposal.groundTruthSha } : {}),
    }));
  return { entries };
}

/** Registers a single-use approval for exactly these proposals and returns its id. */
export function registerAcceptApproval(
  approvals: HashBoundApprovalGate,
  proposals: readonly ProposalV2[],
  approvalId = 'approval-1',
  expiresAt: Iso8601 | null = null,
): string {
  approvals.register(approvalId, acceptApprovalPayload(proposals), 'knowledge.accept', expiresAt);
  return approvalId;
}
