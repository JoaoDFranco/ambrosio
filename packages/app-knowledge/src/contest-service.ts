// SPDX-License-Identifier: Apache-2.0
// Contest lifecycle: a challenger to an accepted unit waits as a pending row until two independent
// origins agree, then the owner decides one contest at a time. Recency never breaks a tie and a
// contest is never approved in a batch.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import { isHumanActor, normalizeStatement, type KnowledgeUnit } from '@ambrosio/domain-knowledge';
import { batchHash } from '@ambrosio/domain-platform';
import {
  appError,
  canonicalJson,
  createEvent,
  err,
  hashPayload,
  ok,
  sha256Hex,
  toIso,
  type AppError,
  type Result,
} from '@ambrosio/kernel';
import type { ProposalV2 } from '@ambrosio/schemas';

import { issueContestResolution } from './contest-resolution';
import type { ApprovalEntry } from './ports/accept';
import type {
  ContestObservation,
  ContestPorts,
  ContestResolutionChoice,
  PendingContestRow,
} from './ports/contests';
import type { ContestRegistrar, RegisterChallengerInput } from './ports/ingest';
import type { StoredProposal } from './ports/knowledge';
import {
  fromStoredProposal,
  parseUnitPayload,
  proposalKindForOp,
  supersedingUnitKey,
} from './proposals';
import { runOrRollback } from './tx-abort';

/** A pending row whose re-check has not run for this long is queued again. */
export const CONTEST_RECHECK_REQUEUE_DAYS = 7;

export const DEFAULT_REPLAY_LIMIT = 100;

const MILLISECONDS_PER_DAY = 86_400_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function refusal(reason: string, message: string, extra: Record<string, unknown> = {}): AppError {
  return appError('validation_failed', message, { reason, ...extra });
}

function carriesResolution(proposal: ProposalV2): boolean {
  return isRecord(proposal.payload) && typeof proposal.payload['resolvesContest'] === 'string';
}

/**
 * A contest resolution is always a single-proposal accept behind the resolution marker, so a batch
 * may not contain a contest proposal or a proposal that resolves one.
 */
export function assertNoContestInBatch(proposals: readonly ProposalV2[]): Result<void> {
  const member = proposals.find(
    (proposal) => proposal.op === 'CONTEST' || carriesResolution(proposal),
  );
  if (member !== undefined) {
    return err(
      refusal('contest_not_batchable', 'a contest is resolved on its own, never in a batch', {
        proposalId: member.id,
      }),
    );
  }
  return ok(undefined);
}

/** The assertion a challenger makes: the same incumbent, normalised statement and scope. */
export function contestAssertionHash(input: {
  readonly incumbentUnitId: string;
  readonly statement: string;
  readonly scope: KnowledgeUnit['scope'];
}): string {
  return sha256Hex(
    canonicalJson({
      incumbentUnitId: input.incumbentUnitId,
      statement: normalizeStatement(input.statement),
      scope: input.scope,
    }),
  );
}

/**
 * True when two non-synthetic origins saw the claim on different days or at different base SHAs.
 * One origin seen twice is still one origin.
 */
export function contestOpens(observations: readonly ContestObservation[]): boolean {
  const counting = observations.filter((observation) => !observation.synthetic);
  for (let left = 0; left < counting.length; left += 1) {
    for (let right = left + 1; right < counting.length; right += 1) {
      const a = counting[left];
      const b = counting[right];
      if (a === undefined || b === undefined || a.originKey === b.originKey) {
        continue;
      }
      if (a.observedDay !== b.observedDay || a.baseSha !== b.baseSha) {
        return true;
      }
    }
  }
  return false;
}

function coexistingUnitKey(incumbentKey: string, payloadHash: string): string {
  const hex = payloadHash.startsWith('sha256:') ? payloadHash.slice('sha256:'.length) : payloadHash;
  return `${incumbentKey}/coexists-${hex.slice(0, 12)}`;
}

function sortedEntries(entries: readonly ApprovalEntry[]): ApprovalEntry[] {
  return [...entries]
    .map((entry) => ({
      proposalId: entry.proposalId,
      baseRev: entry.baseRev,
      payloadHash: entry.payloadHash,
      ...(entry.groundTruthSha !== undefined ? { groundTruthSha: entry.groundTruthSha } : {}),
    }))
    .sort((a, b) => (a.proposalId < b.proposalId ? -1 : a.proposalId > b.proposalId ? 1 : 0));
}

function entryOf(
  proposal: Pick<ProposalV2, 'id' | 'baseRev' | 'payloadHash' | 'groundTruthSha'>,
): ApprovalEntry {
  return {
    proposalId: proposal.id,
    baseRev: proposal.baseRev,
    payloadHash: proposal.payloadHash,
    ...(proposal.groundTruthSha !== undefined ? { groundTruthSha: proposal.groundTruthSha } : {}),
  };
}

type Incumbent = { readonly unit: KnowledgeUnit; readonly rev: number };

export type PreparedResolution = {
  readonly contestId: string;
  readonly decision: ContestResolutionChoice;
  readonly entries: readonly ApprovalEntry[];
  readonly batchHash: string;
};

export class ContestService implements ContestRegistrar {
  private readonly deps: AppDeps;
  private readonly ports: ContestPorts;

  constructor(deps: AppDeps, ports: ContestPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  /**
   * Registers one challenger on its own review transaction, after the ingest transaction that
   * staged its `CONTEST` proposal has committed. Registering twice changes nothing.
   */
  registerChallenger(
    ctx: UseCaseContext,
    input: RegisterChallengerInput,
  ): Promise<Result<{ readonly state: 'pending' | 'opened'; readonly contestId: string }>> {
    return runOrRollback(this.deps.uow, (tx) => this.registerInTx(tx, ctx, input));
  }

  /** Registers every challenger that is still owed and queues stale pending rows again. */
  async replayOwed(
    ctx: UseCaseContext,
    input: { readonly limit?: number },
  ): Promise<Result<{ registered: number; failed: number }>> {
    const limit = input.limit ?? DEFAULT_REPLAY_LIMIT;
    const cutoff = toIso(
      new Date(
        this.deps.clock.now().getTime() - CONTEST_RECHECK_REQUEUE_DAYS * MILLISECONDS_PER_DAY,
      ),
    );
    const listed = await this.deps.uow.read(async (tx) => {
      const owed = await this.ports.pending.listOwed(tx, limit);
      if (!owed.ok) {
        return owed;
      }
      const stale = await this.ports.pending.listStalePending(tx, cutoff, limit);
      if (!stale.ok) {
        return stale;
      }
      return ok({ owed: owed.value, stale: stale.value });
    });
    if (!listed.ok) {
      return listed;
    }

    let registered = 0;
    let failed = 0;
    for (const item of listed.value.owed) {
      const loaded = await this.deps.uow.read((tx) =>
        this.ports.proposals.get(tx, ctx.workspaceId, item.proposalId),
      );
      if (!loaded.ok || loaded.value === null) {
        failed += 1;
        continue;
      }
      const result = await this.registerChallenger(ctx, {
        candidate: fromStoredProposal(loaded.value),
        incumbentUnitId: item.incumbentUnitId,
        originKey: item.observation.originKey,
        observedDay: item.observation.observedDay,
        synthetic: item.observation.synthetic,
        ...(item.observation.baseSha !== null ? { baseSha: item.observation.baseSha } : {}),
      });
      if (result.ok) {
        registered += 1;
      } else {
        failed += 1;
        this.deps.logger.warn('contest_registration_failed', {
          proposalId: item.proposalId,
          code: result.error.code,
        });
      }
    }

    const unitIds = [...new Set(listed.value.stale.map((row) => row.unitId))].sort();
    if (unitIds.length > 0) {
      const queued = await runOrRollback(this.deps.uow, (tx) =>
        this.ports.dirty.add(tx, unitIds, 'contest_recheck'),
      );
      if (!queued.ok) {
        return queued;
      }
    }
    return ok({ registered, failed });
  }

  /** Applies the Dream re-check of the incumbent to a pending row. */
  recordRecheck(
    ctx: UseCaseContext,
    input: { readonly contestId: string; readonly incumbentHolds: boolean },
  ): Promise<Result<{ readonly state: 'pending' | 'rejected' | 'opened' }>> {
    return runOrRollback<{ readonly state: 'pending' | 'rejected' | 'opened' }>(
      this.deps.uow,
      async (tx) => {
        const row = await this.ports.pending.get(tx, input.contestId);
        if (!row.ok) {
          return row;
        }
        if (row.value === null) {
          return err(appError('not_found', 'the contest does not exist'));
        }
        switch (row.value.status) {
          case 'open':
            return ok({ state: 'opened' as const });
          case 'rejected':
            return ok({ state: 'rejected' as const });
          case 'resolved':
            return err(
              appError('conflict', 'the contest is already resolved', {
                reason: 'contest_not_pending',
              }),
            );
          case 'pending':
            break;
          default:
            return err(appError('invariant_violated', 'unknown contest status'));
        }
        const locked = await this.ports.units.lockUnits(tx, [row.value.unitId]);
        if (!locked.ok) {
          return locked;
        }
        const now = toIso(this.deps.clock.now());
        const marked = await this.ports.pending.markRechecked(tx, row.value.id, now);
        if (!marked.ok) {
          return marked;
        }
        if (!input.incumbentHolds || contestOpens(row.value.observations)) {
          const opened = await this.openInTx(tx, ctx, row.value);
          return opened.ok ? ok({ state: 'opened' as const }) : opened;
        }
        const rejected = await this.ports.pending.setStatus(tx, row.value.id, 'rejected', now);
        return rejected.ok ? ok({ state: 'rejected' as const }) : rejected;
      },
    );
  }

  /**
   * Stages what the owner approves for one open contest and returns the entries to bind. It runs
   * outside any transaction; asking again returns the same proposals while they still apply.
   */
  async prepareResolution(
    ctx: UseCaseContext,
    input: { readonly contestId: string; readonly decision: ContestResolutionChoice },
  ): Promise<Result<PreparedResolution>> {
    const read = await this.deps.uow.read(async (tx) => {
      const row = await this.ports.pending.get(tx, input.contestId);
      if (!row.ok) {
        return row;
      }
      if (row.value === null) {
        return err(appError('not_found', 'the contest does not exist'));
      }
      if (row.value.status !== 'open') {
        return err(
          appError('conflict', 'only an open contest can be resolved', {
            reason: 'contest_not_open',
          }),
        );
      }
      const incumbent = await this.loadIncumbent(tx, ctx, row.value.unitId);
      if (!incumbent.ok) {
        return incumbent;
      }
      const challengers = await this.loadChallengers(tx, ctx, row.value);
      if (!challengers.ok) {
        return challengers;
      }
      const derived = await this.ports.proposals.listByPayloadKey(
        tx,
        ctx.workspaceId,
        'resolvesContest',
        input.contestId,
      );
      if (!derived.ok) {
        return derived;
      }
      return ok({
        incumbent: incumbent.value,
        challengers: challengers.value,
        derived: derived.value,
      });
    });
    if (!read.ok) {
      return read;
    }
    const { incumbent, challengers, derived } = read.value;

    if (input.decision === 'reject') {
      const entries = sortedEntries(
        challengers.map((stored) => ({
          proposalId: stored.id,
          baseRev: incumbent.rev,
          payloadHash: stored.payloadHash,
        })),
      );
      return ok({
        contestId: input.contestId,
        decision: input.decision,
        entries,
        batchHash: batchHash(entries.map((entry) => entry.payloadHash)),
      });
    }

    const decision = input.decision;
    const current = derived.filter(
      (stored) =>
        stored.status === 'open' &&
        stored.supersededBy === null &&
        isRecord(stored.payload) &&
        stored.payload['decision'] === decision,
    );
    const reusable = current.find((stored) =>
      this.appliesToIncumbent(stored, decision, incumbent.rev),
    );
    if (reusable !== undefined) {
      const entry = entryOf({
        id: reusable.id,
        baseRev: reusable.baseRev,
        payloadHash: reusable.payloadHash,
        ...(reusable.groundTruthSha !== null ? { groundTruthSha: reusable.groundTruthSha } : {}),
      });
      return ok({
        contestId: input.contestId,
        decision,
        entries: [entry],
        batchHash: batchHash([entry.payloadHash]),
      });
    }

    const source = challengers.find((stored) => stored.status === 'open');
    if (source === undefined) {
      return err(
        appError('conflict', 'the contest has no open challenger', {
          reason: 'no_open_challenger',
        }),
      );
    }
    const previous = current[0] ?? null;
    const built = this.buildResolutionProposal({
      ctx,
      contestId: input.contestId,
      decision,
      incumbent,
      source,
      previous,
    });
    if (!built.ok) {
      return built;
    }
    const staged = await this.ports.pipeline.stageDerived(ctx, {
      proposal: built.value,
      originKey: `contest:${input.contestId}`,
    });
    if (!staged.ok) {
      return staged;
    }
    if (staged.value.status === 'discarded') {
      return err(
        refusal('resolution_proposal_discarded', 'the resolution proposal failed its checks', {
          reasons: staged.value.reasons,
        }),
      );
    }
    const entry = entryOf(built.value);
    return ok({
      contestId: input.contestId,
      decision,
      entries: [entry],
      batchHash: batchHash([entry.payloadHash]),
    });
  }

  /**
   * Resolves one open contest in a single review transaction: the incumbent is locked first, then
   * the contest row; the approval, the decision and the contest state commit or roll back together.
   */
  resolve(
    ctx: UseCaseContext,
    input: {
      readonly contestId: string;
      readonly decision: ContestResolutionChoice;
      readonly approvalId: string;
      readonly entries: readonly ApprovalEntry[];
    },
  ): Promise<Result<{ readonly changesetId: string | null }>> {
    return runOrRollback(this.deps.uow, (tx) => this.resolveInTx(tx, ctx, input));
  }

  /** Closes every open contest whose resolution changeset has been published. */
  closeResolved(
    _ctx: UseCaseContext,
    input: { readonly changesetId: string },
  ): Promise<Result<{ readonly resolved: number }>> {
    return runOrRollback(this.deps.uow, async (tx) => {
      const rows = await this.ports.pending.resolvedBy(tx, input.changesetId);
      if (!rows.ok) {
        return rows;
      }
      const now = toIso(this.deps.clock.now());
      for (const row of rows.value) {
        const locked = await this.ports.units.lockUnits(tx, [row.unitId]);
        if (!locked.ok) {
          return locked;
        }
        const closed = await this.ports.pending.setStatus(tx, row.id, 'resolved', now);
        if (!closed.ok) {
          return closed;
        }
        const cleared = await this.ports.units.clearDisputed(tx, [row.unitId]);
        if (!cleared.ok) {
          return cleared;
        }
      }
      return ok({ resolved: rows.value.length });
    });
  }

  private async registerInTx(
    tx: Tx,
    ctx: UseCaseContext,
    input: RegisterChallengerInput,
  ): Promise<Result<{ readonly state: 'pending' | 'opened'; readonly contestId: string }>> {
    const loaded = await this.ports.proposals.get(tx, ctx.workspaceId, input.candidate.id);
    if (!loaded.ok) {
      return loaded;
    }
    const stored = loaded.value;
    if (stored === null) {
      return err(appError('not_found', 'the challenger proposal does not exist'));
    }
    if (stored.status !== 'open') {
      return err(
        appError('conflict', 'the challenger proposal is no longer open', {
          reason: 'proposal_not_open',
        }),
      );
    }
    if (stored.op !== 'CONTEST' || stored.extras.targetUnitId !== input.incumbentUnitId) {
      return err(
        refusal(
          'challenger_not_staged_as_contest',
          'the proposal is not a contest against this incumbent',
        ),
      );
    }
    const payload = parseUnitPayload(stored.payload);
    if (!payload.ok) {
      return payload;
    }

    const locked = await this.ports.units.lockUnits(tx, [input.incumbentUnitId]);
    if (!locked.ok) {
      return locked;
    }
    const observation: ContestObservation = {
      originKey: input.originKey,
      observedDay: input.observedDay,
      baseSha: input.baseSha ?? null,
      synthetic: input.synthetic,
      proposalId: stored.id,
      assertionHash: contestAssertionHash({
        incumbentUnitId: input.incumbentUnitId,
        statement: payload.value.statement,
        scope: payload.value.scope,
      }),
    };
    const recorded = await this.ports.pending.recordObservation(tx, {
      unitId: input.incumbentUnitId,
      challengerProposalId: stored.id,
      observation,
    });
    if (!recorded.ok) {
      return recorded;
    }
    if ('conflict' in recorded.value) {
      return err(
        appError('conflict', 'a contest about another assertion is already active', {
          reason: recorded.value.conflict,
          rowId: recorded.value.rowId,
        }),
      );
    }
    const row = recorded.value.row;
    if (row.status === 'open') {
      return ok({ state: 'opened', contestId: row.id });
    }
    if (contestOpens(row.observations)) {
      const opened = await this.openInTx(tx, ctx, row);
      return opened.ok ? ok({ state: 'opened', contestId: row.id }) : opened;
    }
    const queued = await this.ports.dirty.add(tx, [input.incumbentUnitId], 'contest_recheck');
    if (!queued.ok) {
      return queued;
    }
    return ok({ state: 'pending', contestId: row.id });
  }

  private async openInTx(
    tx: Tx,
    ctx: UseCaseContext,
    row: PendingContestRow,
  ): Promise<Result<void>> {
    const now = toIso(this.deps.clock.now());
    const opened = await this.ports.pending.setStatus(tx, row.id, 'open', now);
    if (!opened.ok) {
      return opened;
    }
    const locked = await this.ports.units.lockUnits(tx, [row.unitId]);
    if (!locked.ok) {
      return locked;
    }
    const disputed = await this.ports.units.markDisputed(tx, [row.unitId]);
    if (!disputed.ok) {
      return disputed;
    }
    const origins = [
      ...new Set(
        row.observations
          .filter((observation) => !observation.synthetic)
          .map((observation) => observation.originKey),
      ),
    ].sort();
    await this.deps.events.append(tx, [
      createEvent(
        {
          type: 'ku.contested',
          aggregate: 'knowledge_unit',
          aggregateId: row.unitId,
          payload: {
            workspaceId: ctx.workspaceId,
            unitId: row.unitId,
            contestId: row.id,
            challengerOriginKeys: origins,
          },
          actor: ctx.actor,
        },
        this.deps.clock,
      ),
    ]);
    return ok(undefined);
  }

  private async resolveInTx(
    tx: Tx,
    ctx: UseCaseContext,
    input: {
      readonly contestId: string;
      readonly decision: ContestResolutionChoice;
      readonly approvalId: string;
      readonly entries: readonly ApprovalEntry[];
    },
  ): Promise<Result<{ readonly changesetId: string | null }>> {
    if (!isHumanActor(ctx.actor)) {
      return err(appError('forbidden', 'a contest is resolved by a human decision'));
    }
    const row = await this.ports.pending.get(tx, input.contestId);
    if (!row.ok) {
      return row;
    }
    if (row.value === null) {
      return err(appError('not_found', 'the contest does not exist'));
    }
    const unitLock = await this.ports.units.lockUnits(tx, [row.value.unitId]);
    if (!unitLock.ok) {
      return unitLock;
    }
    const rowLock = await this.ports.pending.lockForResolve(tx, input.contestId);
    if (!rowLock.ok) {
      return rowLock;
    }
    if (rowLock.value === null || rowLock.value.unitId !== row.value.unitId) {
      return err(
        appError('conflict', 'only an open contest can be resolved', {
          reason: 'contest_not_open',
        }),
      );
    }
    const incumbent = await this.loadIncumbent(tx, ctx, rowLock.value.unitId);
    if (!incumbent.ok) {
      return incumbent;
    }
    const challengers = await this.loadChallengers(tx, ctx, row.value);
    if (!challengers.ok) {
      return challengers;
    }
    const entries = sortedEntries(input.entries);

    if (input.decision === 'reject') {
      return this.rejectChallengers(tx, ctx, {
        contestId: input.contestId,
        approvalId: input.approvalId,
        entries,
        challengerIds: rowLock.value.challengerProposalIds,
        challengers: challengers.value,
        incumbent: incumbent.value,
      });
    }

    const decision = input.decision;
    const bound = await this.loadResolutionProposals(tx, ctx, {
      contestId: input.contestId,
      decision,
      entries,
      incumbent: incumbent.value,
    });
    if (!bound.ok) {
      return bound;
    }
    const accepted = await this.ports.accept.acceptInTx(tx, ctx, {
      target: { kind: 'proposal', proposal: fromStoredProposal(bound.value) },
      approvalId: input.approvalId,
      resolution: issueContestResolution(input.contestId, decision),
    });
    if (!accepted.ok) {
      return accepted;
    }
    for (const challenger of challengers.value) {
      if (challenger.status !== 'open') {
        continue;
      }
      const rejected = await this.ports.rejector.reject(tx, ctx, {
        proposalId: challenger.id,
        reason: 'contest_resolved',
      });
      if (!rejected.ok) {
        return rejected;
      }
    }
    const linked = await this.ports.pending.setResolution(
      tx,
      input.contestId,
      accepted.value.changesetId,
    );
    if (!linked.ok) {
      return linked;
    }
    return ok({ changesetId: accepted.value.changesetId });
  }

  private async rejectChallengers(
    tx: Tx,
    ctx: UseCaseContext,
    input: {
      readonly contestId: string;
      readonly approvalId: string;
      readonly entries: readonly ApprovalEntry[];
      readonly challengerIds: readonly string[];
      readonly challengers: readonly StoredProposal[];
      readonly incumbent: Incumbent;
    },
  ): Promise<Result<{ readonly changesetId: string | null }>> {
    const mismatch = (reason: string): AppError =>
      appError('payload_hash_mismatch', 'the approval does not name this contest', { reason });
    const expected = [...input.challengerIds].sort();
    const named = input.entries.map((entry) => entry.proposalId);
    if (expected.length !== named.length || expected.some((id, index) => id !== named[index])) {
      return err(mismatch('resolution_entries'));
    }
    const byId = new Map(input.challengers.map((stored) => [stored.id, stored]));
    for (const entry of input.entries) {
      const stored = byId.get(entry.proposalId);
      if (
        stored === undefined ||
        entry.baseRev !== input.incumbent.rev ||
        entry.payloadHash !== stored.payloadHash
      ) {
        return err(mismatch('resolution_entries'));
      }
    }
    for (const entry of input.entries) {
      const rejected = await this.ports.rejector.reject(tx, ctx, {
        proposalId: entry.proposalId,
        reason: 'contest_rejected',
      });
      if (!rejected.ok) {
        return rejected;
      }
    }
    const consumed = await this.ports.approvals.consume(tx, {
      approvalId: input.approvalId,
      action: 'knowledge.accept',
      payload: { entries: input.entries },
    });
    if (!consumed.ok) {
      return consumed;
    }
    const now = toIso(this.deps.clock.now());
    const closed = await this.ports.pending.setStatus(tx, input.contestId, 'resolved', now);
    if (!closed.ok) {
      return closed;
    }
    const cleared = await this.ports.units.clearDisputed(tx, [input.incumbent.unit.id]);
    if (!cleared.ok) {
      return cleared;
    }
    return ok({ changesetId: null });
  }

  private async loadResolutionProposals(
    tx: Tx,
    ctx: UseCaseContext,
    input: {
      readonly contestId: string;
      readonly decision: 'supersede' | 'coexist';
      readonly entries: readonly ApprovalEntry[];
      readonly incumbent: Incumbent;
    },
  ): Promise<Result<StoredProposal>> {
    const [entry] = input.entries;
    if (entry === undefined || input.entries.length !== 1) {
      return err(
        appError('payload_hash_mismatch', 'a resolution names exactly one proposal', {
          reason: 'resolution_entries',
        }),
      );
    }
    const loaded = await this.ports.proposals.get(tx, ctx.workspaceId, entry.proposalId);
    if (!loaded.ok) {
      return loaded;
    }
    const stored = loaded.value;
    if (stored === null) {
      return err(appError('not_found', 'the resolution proposal does not exist'));
    }
    const mismatch = (): AppError =>
      appError('payload_hash_mismatch', 'the approval does not name this contest', {
        reason: 'resolution_entries',
      });
    if (
      !isRecord(stored.payload) ||
      stored.payload['resolvesContest'] !== input.contestId ||
      stored.payload['decision'] !== input.decision ||
      stored.status !== 'open' ||
      entry.baseRev !== stored.baseRev ||
      entry.payloadHash !== stored.payloadHash
    ) {
      return err(mismatch());
    }
    if (
      stored.supersededBy !== null ||
      !this.appliesToIncumbent(stored, input.decision, input.incumbent.rev)
    ) {
      return err(
        appError(
          'base_revision_changed',
          'the incumbent changed since the resolution was prepared',
        ),
      );
    }
    const siblings = await this.ports.proposals.listByPayloadKey(
      tx,
      ctx.workspaceId,
      'resolvesContest',
      input.contestId,
    );
    if (!siblings.ok) {
      return siblings;
    }
    const active = siblings.value.filter(
      (candidate) =>
        candidate.status === 'open' &&
        candidate.supersededBy === null &&
        isRecord(candidate.payload) &&
        candidate.payload['decision'] === input.decision,
    );
    if (active.length !== 1 || active[0]?.id !== stored.id) {
      return err(mismatch());
    }
    return ok(stored);
  }

  private appliesToIncumbent(
    stored: StoredProposal,
    decision: 'supersede' | 'coexist',
    incumbentRev: number,
  ): boolean {
    if (decision === 'coexist') {
      return true;
    }
    return isRecord(stored.payload) && stored.payload['supersedesBaseRev'] === incumbentRev;
  }

  private buildResolutionProposal(input: {
    readonly ctx: UseCaseContext;
    readonly contestId: string;
    readonly decision: 'supersede' | 'coexist';
    readonly incumbent: Incumbent;
    readonly source: StoredProposal;
    readonly previous: StoredProposal | null;
  }): Result<ProposalV2> {
    const base = fromStoredProposal(input.source);
    if (!isRecord(base.payload)) {
      return err(refusal('challenger_payload_invalid', 'the challenger payload is not an object'));
    }
    const content = Object.fromEntries(
      Object.entries(base.payload).filter(([name]) => name !== 'contest'),
    );
    const payload: Record<string, unknown> =
      input.decision === 'supersede'
        ? {
            ...content,
            resolvesContest: input.contestId,
            decision: 'supersede',
            supersedesUnitId: input.incumbent.unit.id,
            supersedesBaseRev: input.incumbent.rev,
          }
        : {
            ...content,
            resolvesContest: input.contestId,
            decision: 'coexist',
            refinesUnitId: input.incumbent.unit.id,
          };
    const payloadHash = hashPayload(payload);
    const op = input.decision === 'supersede' ? 'SUPERSEDE' : 'ADD';
    const unitKey =
      input.decision === 'supersede'
        ? supersedingUnitKey(input.incumbent.unit.key, payloadHash)
        : coexistingUnitKey(input.incumbent.unit.key, payloadHash);
    const originKeys = [...new Set([...base.originKeys, `contest:${input.contestId}`])];
    const proposal: ProposalV2 = {
      id: this.deps.ids.next(),
      workspaceId: input.ctx.workspaceId,
      kind: proposalKindForOp(op),
      op,
      target: { unitId: null, unitKey },
      baseRev: 0,
      payload,
      payloadHash,
      authorityClass: base.authorityClass,
      validation: base.validation,
      riskClass: 'C',
      adaptationLocus: base.adaptationLocus,
      version: input.previous === null ? 1 : input.previous.version + 1,
      supersedesProposalId: input.previous === null ? null : input.previous.id,
      flags: [...base.flags],
      originKeys,
    };
    return ok(proposal);
  }

  private async loadIncumbent(
    tx: Tx,
    ctx: UseCaseContext,
    unitId: string,
  ): Promise<Result<Incumbent>> {
    const unit = await this.ports.unitReader.getById(tx, ctx.workspaceId, unitId);
    if (!unit.ok) {
      return unit;
    }
    if (unit.value === null) {
      return err(
        appError('conflict', 'the incumbent has no visible revision', {
          reason: 'incumbent_not_visible',
        }),
      );
    }
    const revisions = await this.ports.unitReader.listRevisions(tx, ctx.workspaceId, unitId);
    if (!revisions.ok) {
      return revisions;
    }
    const revision = revisions.value[revisions.value.length - 1];
    if (revision === undefined) {
      return err(
        appError('conflict', 'the incumbent has no visible revision', {
          reason: 'incumbent_not_visible',
        }),
      );
    }
    return ok({ unit: unit.value, rev: revision.rev });
  }

  private async loadChallengers(
    tx: Tx,
    ctx: UseCaseContext,
    row: PendingContestRow,
  ): Promise<Result<readonly StoredProposal[]>> {
    const ids = [
      ...new Set([row.challengerProposalId, ...row.observations.map((item) => item.proposalId)]),
    ].sort();
    const stored: StoredProposal[] = [];
    for (const id of ids) {
      const loaded = await this.ports.proposals.get(tx, ctx.workspaceId, id);
      if (!loaded.ok) {
        return loaded;
      }
      if (loaded.value === null) {
        return err(
          appError('not_found', 'a challenger proposal does not exist', { proposalId: id }),
        );
      }
      stored.push(loaded.value);
    }
    return ok(stored);
  }
}
