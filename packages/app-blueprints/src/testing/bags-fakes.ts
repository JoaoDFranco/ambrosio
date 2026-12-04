// SPDX-License-Identifier: Apache-2.0
// In-memory fakes for discovery and knowledge-bag ports.

import type {
  ApprovalConsumeRequest,
  ApprovalGate,
  ApprovalReceipt,
  Tx,
  UseCaseContext,
} from '@ambrosio/app-kit';
import { InMemoryUnitOfWork } from '@ambrosio/app-kit/testing';
import {
  appError,
  hashPayload,
  decodeCursor,
  encodeCursor,
  err,
  ok,
  type AppError,
  type Page,
  type Result,
} from '@ambrosio/kernel';

import type {
  DiscoveryContext,
  SuggestInstallInput,
} from '@ambrosio/domain-blueprints';
import type {
  AgentDiscoveryStats,
  AgentInventory,
  BagLearningV2Ports,
  BagOutcomeReader,
  BagPredictionLog,
  BagPorts,
  BagProposalInput,
  BagProposalSink,
  BagWeightReader,
  BagWeightRecord,
  RecordLearningInput,
  CatalogueSuggestions,
  DiscoveryStats,
  InventoryAgent,
  PolicyProposalInput,
  PolicyProposalSink,
  ReferenceHistoryEntry,
  ReferenceListQuery,
  ReferenceRepository,
  ReferenceSignalRepository,
  ReferenceSignalRow,
  StoredReferenceRow,
} from '../ports/bags.js';

function compareKeys(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}

export class InMemoryReferenceRepository implements ReferenceRepository {
  private readonly rows = new Map<string, StoredReferenceRow>();
  private readonly historyById = new Map<string, ReferenceHistoryEntry[]>();
  private readonly hiddenByAgent = new Map<string, string[]>();
  private readonly outcomeCounts = new Map<string, number>();
  private readonly explorationCounts = new Map<string, number>();
  private readonly lowStreaks = new Map<string, number>();
  private readonly lockedT1 = new Set<string>();
  private readonly signalSink: InMemoryReferenceSignalRepository | null;
  /** Decision-column writes (the review role). */
  readonly writes: string[] = [];
  /** Learning-column writes (the meta role). */
  readonly learningWrites: string[] = [];
  /** When set, `recordLearning` fails on its history entry and writes nothing. */
  failHistoryWrite = false;

  constructor(signals: InMemoryReferenceSignalRepository | null = null) {
    this.signalSink = signals;
  }

  setLowStreak(id: string, streak: number): void {
    this.lowStreaks.set(id, streak);
  }

  lockT1(id: string): void {
    this.lockedT1.add(id);
  }

  outcomeCount(id: string): number {
    return this.outcomeCounts.get(id) ?? 0;
  }

  historyFor(id: string): readonly ReferenceHistoryEntry[] {
    return this.historyById.get(id) ?? [];
  }

  outcomesPort(): BagOutcomeReader {
    return {
      alreadyRecorded: async (tx, referenceId, prId) => {
        void tx;
        const rows = this.signalSink?.rows ?? [];
        return await Promise.resolve(
          ok(
            rows.some(
              (row) =>
                row.referenceId === referenceId && row.kind === 'run_outcome' && row.ref === prId,
            ),
          ),
        );
      },
    };
  }

  weightsPort(predictionLog: BagPredictionLog | null = null): BagWeightReader {
    return {
      load: async (tx, referenceId) => {
        void tx;
        const row = this.rows.get(referenceId);
        if (row === undefined) {
          return await Promise.resolve(ok(null));
        }
        const record: BagWeightRecord = {
          referenceId,
          layer: row.reference.layer,
          status: row.reference.status,
          revision: row.revision,
          counters: {
            weight: row.reference.weight,
            injectedCount: row.reference.usage.injected,
            citedCount: row.reference.usage.cited,
            lastVerifiedSha: row.reference.lastVerifiedSha ?? null,
            outcomes: this.outcomeCounts.get(referenceId) ?? 0,
            explorationN: this.explorationCounts.get(referenceId) ?? 0,
          },
          lowStreak: this.lowStreaks.get(referenceId) ?? 0,
          lockedT1: this.lockedT1.has(referenceId),
        };
        return await Promise.resolve(ok(record));
      },
      predictionLog: async (tx, layer) => {
        void tx;
        void layer;
        return await Promise.resolve(
          ok(predictionLog ?? { log: [], daysOfData: 0, currentHalfLife: 20 }),
        );
      },
    };
  }

  seed(row: StoredReferenceRow): void {
    this.rows.set(row.id, row);
  }

  hide(agentKey: string, referenceKey: string): void {
    this.hiddenByAgent.set(agentKey, [...(this.hiddenByAgent.get(agentKey) ?? []), referenceKey]);
  }

  all(): readonly StoredReferenceRow[] {
    return [...this.rows.values()];
  }

  async list(
    tx: Tx,
    query: ReferenceListQuery,
  ): Promise<Result<Page<StoredReferenceRow>, AppError>> {
    void tx;
    let offset = 0;
    if (query.cursor !== undefined) {
      const decoded = decodeCursor(query.cursor);
      if (!decoded.ok) {
        return err(decoded.error);
      }
      offset = Number(decoded.value['offset'] ?? 0);
    }
    const matching = [...this.rows.values()]
      .filter(
        (row) =>
          row.reference.agents.includes(query.agentKey) &&
          (query.layer === undefined || row.reference.layer === query.layer) &&
          (query.status === undefined || row.reference.status === query.status),
      )
      .sort((left, right) => compareKeys(left.reference.key, right.reference.key));
    const items = matching.slice(offset, offset + query.limit);
    const next = offset + query.limit;
    return await Promise.resolve(
      ok({ items, nextCursor: next < matching.length ? encodeCursor({ offset: next }) : null }),
    );
  }

  async listForAgents(
    tx: Tx,
    agentKeys: readonly string[],
  ): Promise<Result<readonly StoredReferenceRow[], AppError>> {
    void tx;
    const wanted = new Set(agentKeys);
    return await Promise.resolve(
      ok([...this.rows.values()].filter((row) => row.reference.agents.some((a) => wanted.has(a)))),
    );
  }

  async get(tx: Tx, id: string): Promise<Result<StoredReferenceRow | null, AppError>> {
    void tx;
    return await Promise.resolve(ok(this.rows.get(id) ?? null));
  }

  async insert(
    tx: Tx,
    row: StoredReferenceRow,
    history: ReferenceHistoryEntry,
  ): Promise<Result<void, AppError>> {
    void tx;
    const duplicate = [...this.rows.values()].some((r) => r.reference.key === row.reference.key);
    if (this.rows.has(row.id) || duplicate) {
      return err(appError('conflict', 'reference already exists', { key: row.reference.key }));
    }
    this.rows.set(row.id, row);
    this.historyById.set(row.id, [history]);
    this.writes.push(`insert:${row.id}`);
    return await Promise.resolve(ok(undefined));
  }

  async lockForUpdate(tx: Tx, id: string): Promise<Result<StoredReferenceRow | null, AppError>> {
    void tx;
    return await Promise.resolve(ok(this.rows.get(id) ?? null));
  }

  async decideUpdate(
    tx: Tx,
    row: StoredReferenceRow,
    history: ReferenceHistoryEntry | null,
  ): Promise<Result<void, AppError>> {
    void tx;
    if (!this.rows.has(row.id)) {
      return err(appError('not_found', 'reference not found', { id: row.id }));
    }
    this.rows.set(row.id, row);
    if (history !== null) {
      this.historyById.set(row.id, [...(this.historyById.get(row.id) ?? []), history]);
    }
    this.writes.push(`update:${row.id}`);
    return await Promise.resolve(ok(undefined));
  }

  async recordLearning(tx: Tx, input: RecordLearningInput): Promise<Result<void, AppError>> {
    void tx;
    const row = this.rows.get(input.referenceId);
    if (row === undefined) {
      return err(appError('not_found', 'reference not found', { id: input.referenceId }));
    }
    if (this.failHistoryWrite && input.history !== null) {
      return err(appError('unavailable', 'history write failed'));
    }
    const counters = input.counters;
    this.rows.set(
      row.id,
      Object.freeze({
        ...row,
        reference: {
          ...row.reference,
          weight: counters.weight,
          usage: { injected: counters.injectedCount, cited: counters.citedCount },
          ...(counters.lastVerifiedSha !== null
            ? { lastVerifiedSha: counters.lastVerifiedSha }
            : {}),
        },
      }),
    );
    this.outcomeCounts.set(row.id, counters.outcomes);
    this.explorationCounts.set(row.id, counters.explorationN);
    this.signalSink?.rows.push(input.signal);
    if (input.history !== null) {
      this.historyById.set(row.id, [...(this.historyById.get(row.id) ?? []), input.history]);
    }
    this.learningWrites.push(`learn:${row.id}`);
    return await Promise.resolve(ok(undefined));
  }

  async history(tx: Tx, id: string): Promise<Result<readonly ReferenceHistoryEntry[], AppError>> {
    void tx;
    return await Promise.resolve(ok(this.historyById.get(id) ?? []));
  }

  async hiddenKeys(tx: Tx, agentKey: string): Promise<Result<readonly string[], AppError>> {
    void tx;
    return await Promise.resolve(ok(this.hiddenByAgent.get(agentKey) ?? []));
  }

  async countMergedCodeForPr(tx: Tx, prRef: string): Promise<Result<number, AppError>> {
    void tx;
    const count = [...this.rows.values()].filter((row) => row.mergedPrRef === prRef).length;
    return await Promise.resolve(ok(count));
  }
}

export class InMemoryReferenceSignalRepository implements ReferenceSignalRepository {
  readonly rows: ReferenceSignalRow[] = [];

  async append(tx: Tx, row: ReferenceSignalRow): Promise<Result<void, AppError>> {
    void tx;
    this.rows.push(row);
    return await Promise.resolve(ok(undefined));
  }

  async listForReference(
    tx: Tx,
    referenceId: string,
  ): Promise<Result<readonly ReferenceSignalRow[], AppError>> {
    void tx;
    return await Promise.resolve(ok(this.rows.filter((row) => row.referenceId === referenceId)));
  }
}

/** Read-only inventory; records every call so tests can show nothing writes installs. */
export class InMemoryAgentInventory implements AgentInventory {
  private readonly agents: InventoryAgent[];
  readonly calls: string[] = [];

  constructor(agents: readonly InventoryAgent[] = []) {
    this.agents = [...agents];
  }

  async listInstalled(ctx: UseCaseContext): Promise<Result<readonly InventoryAgent[], AppError>> {
    void ctx;
    this.calls.push('listInstalled');
    return await Promise.resolve(ok([...this.agents]));
  }
}

export class StaticDiscoveryStats implements DiscoveryStats {
  private readonly byAgent: Readonly<Record<string, AgentDiscoveryStats>>;

  constructor(byAgent: Readonly<Record<string, AgentDiscoveryStats>> = {}) {
    this.byAgent = byAgent;
  }

  async statsFor(
    ctx: UseCaseContext,
    agentKey: string,
  ): Promise<Result<AgentDiscoveryStats, AppError>> {
    void ctx;
    const stats = this.byAgent[agentKey] ?? {
      evalScore: 0,
      trackRecord: { planned: 0, kept: 0, removedByMe: 0 },
    };
    return await Promise.resolve(ok(stats));
  }
}

export class RecordingPolicyProposalSink implements PolicyProposalSink {
  readonly proposals: PolicyProposalInput[] = [];

  async propose(
    ctx: UseCaseContext,
    input: PolicyProposalInput,
  ): Promise<Result<{ readonly proposalId: string }, AppError>> {
    void ctx;
    this.proposals.push(input);
    return await Promise.resolve(ok({ proposalId: `policy-proposal-${this.proposals.length}` }));
  }
}

export class StaticCatalogueSuggestions implements CatalogueSuggestions {
  private readonly suggestions: readonly SuggestInstallInput[];

  constructor(suggestions: readonly SuggestInstallInput[] = []) {
    this.suggestions = suggestions;
  }

  async suggest(
    ctx: UseCaseContext,
    context: DiscoveryContext,
  ): Promise<Result<readonly SuggestInstallInput[], AppError>> {
    void ctx;
    void context;
    return await Promise.resolve(ok(this.suggestions));
  }
}

/** Binds approval ids to payload hashes and refuses a second consume; records every call. */
export class FakeApprovalGate implements ApprovalGate {
  private readonly expected = new Map<string, string>();
  private readonly consumedIds = new Set<string>();
  readonly calls: ApprovalConsumeRequest[] = [];

  register(approvalId: string, payload: unknown): void {
    this.expected.set(approvalId, hashPayload(payload));
  }

  get consumedCount(): number {
    return this.consumedIds.size;
  }

  async consume(tx: Tx, request: ApprovalConsumeRequest): Promise<Result<ApprovalReceipt>> {
    void tx;
    this.calls.push(request);
    const id = request.approvalId;
    if (id === undefined) {
      return err(appError('approval_required', 'approval id is required'));
    }
    if (this.consumedIds.has(id)) {
      return err(appError('approval_used', 'approval token was already consumed'));
    }
    const expected = this.expected.get(id);
    if (expected === undefined) {
      return err(appError('approval_invalid', 'unknown approval token'));
    }
    if (request.action !== 'knowledge.accept' || hashPayload(request.payload) !== expected) {
      return err(appError('approval_invalid', 'approval does not match the payload'));
    }
    this.consumedIds.add(id);
    return await Promise.resolve(
      ok({ approvalId: id, payloadHash: expected, consumedAt: '2026-01-20T12:00:00.000Z' }),
    );
  }
}

/** Keeps one proposal per `(key, kind)`, as the adapter does, and can be told to fail. */
export class RecordingBagProposals implements BagProposalSink {
  readonly created: BagProposalInput[] = [];
  failNext = false;

  async create(
    ctx: UseCaseContext,
    input: BagProposalInput,
  ): Promise<Result<{ readonly proposalId: string }, AppError>> {
    void ctx;
    if (this.failNext) {
      this.failNext = false;
      return err(appError('unavailable', 'proposal store is down'));
    }
    const index = this.created.findIndex(
      (existing) => existing.key === input.key && existing.kind === input.kind,
    );
    if (index >= 0) {
      return await Promise.resolve(ok({ proposalId: `bag-proposal-${index + 1}` }));
    }
    this.created.push(input);
    return await Promise.resolve(ok({ proposalId: `bag-proposal-${this.created.length}` }));
  }
}

export type InMemoryBagPorts = BagPorts & {
  readonly references: InMemoryReferenceRepository;
  readonly signals: InMemoryReferenceSignalRepository;
  readonly agents: InMemoryAgentInventory;
  readonly stats: StaticDiscoveryStats;
  readonly policyProposals: RecordingPolicyProposalSink;
  readonly catalogueSuggestions: StaticCatalogueSuggestions;
  readonly approvals: FakeApprovalGate;
  readonly learning: BagLearningV2Ports & {
    readonly metaPool: InMemoryUnitOfWork;
    readonly proposals: RecordingBagProposals;
  };
};

/** Builds a full set of in-memory bag ports; the meta pool writes into the same reference store. */
export function createInMemoryBagPorts(
  overrides: Partial<InMemoryBagPorts> = {},
): InMemoryBagPorts {
  const signals = overrides.signals ?? new InMemoryReferenceSignalRepository();
  const references = overrides.references ?? new InMemoryReferenceRepository(signals);
  const proposals = new RecordingBagProposals();
  return {
    references,
    signals,
    agents: overrides.agents ?? new InMemoryAgentInventory(),
    stats: overrides.stats ?? new StaticDiscoveryStats(),
    policyProposals: overrides.policyProposals ?? new RecordingPolicyProposalSink(),
    catalogueSuggestions: overrides.catalogueSuggestions ?? new StaticCatalogueSuggestions(),
    approvals: overrides.approvals ?? new FakeApprovalGate(),
    learning: overrides.learning ?? {
      metaPool: new InMemoryUnitOfWork(),
      references,
      outcomes: references.outcomesPort(),
      weights: references.weightsPort(),
      proposals,
    },
  };
}
