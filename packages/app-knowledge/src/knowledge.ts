// SPDX-License-Identifier: Apache-2.0
// Knowledge application service: units, history and the proposal inbox.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  canonicalOrigin,
  isMachineUnconfirmed,
  type KnowledgeUnit,
  type KuRevision,
  type RevisionOrigin,
  type UnitStatus,
} from '@ambrosio/domain-knowledge';
import {
  appError,
  assertNever,
  clampLimit,
  createEvent,
  decodeCursor,
  err,
  ok,
  toIso,
  type AppError,
  type Page,
  type Result,
} from '@ambrosio/kernel';

import type { ExactAcceptService } from './exact-accept-service';
import type { ProposalRejector } from './ports/accept';
import type {
  KnowledgePorts,
  ProposalListFilter,
  StoredProposal,
  UnitSearchQuery,
} from './ports/knowledge';
import {
  fromStoredProposal,
  isMachineActorId,
  isUnitProposalKind,
  parseUnitPayload,
  validateMachineProposalPayload,
  type DecisionOutcome,
  type ProposalDecision,
  type ProposalId,
} from './proposals';
import { runOrRollback } from './tx-abort';
import type { ProposalCandidate, ValidatedProposalPipeline } from './validated-proposal-pipeline';

/** The ports of the knowledge service: storage plus the services that write proposals and decisions. */
export type KnowledgeServicePorts = KnowledgePorts & {
  readonly accept: Pick<ExactAcceptService, 'accept'>;
  readonly submitter: Pick<ValidatedProposalPipeline, 'submit'>;
  readonly rejector: ProposalRejector;
};

export type UnitHit = {
  readonly key: string;
  readonly flavour: string;
  readonly status: UnitStatus;
  readonly statement: string | null;
  readonly machineOnly: boolean;
  readonly track: 'fact';
};

export type UnitView = UnitHit & {
  readonly rev: number;
  readonly origin: RevisionOrigin | null;
  readonly classification: KnowledgeUnit['classification'];
  readonly dok: KnowledgeUnit['dok'];
  readonly scope: KnowledgeUnit['scope'];
};

export type RevisionEntry = {
  readonly rev: number;
  readonly origin: RevisionOrigin;
  readonly actor: string;
  readonly runId: string | null;
  readonly changeKind: KuRevision['changeKind'];
  readonly changeReason: string;
  readonly reviewStatus: KuRevision['reviewStatus'];
  readonly reviewedBy: string | null;
  readonly reviewedAt: string | null;
  readonly mixed?: true;
};

export type UnitHistory = {
  readonly unitKey: string;
  readonly lanes: {
    readonly human: readonly RevisionEntry[];
    readonly machine: readonly RevisionEntry[];
  };
};

export type ProposalView = {
  readonly id: string;
  readonly kind: StoredProposal['kind'];
  readonly target: string;
  readonly status: StoredProposal['status'];
  readonly rationale: string;
  readonly producedBy: string;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
};

export type ProposalFilter = ProposalListFilter;

function machineOnlyUnit(unit: KnowledgeUnit, revisions: readonly KuRevision[]): boolean {
  if (unit.humanConfirmed) {
    return false;
  }
  if (revisions.length === 0) {
    return false;
  }
  return revisions.every((rev) => rev.origin === 'machine');
}

function toRevisionEntry(revision: KuRevision): RevisionEntry {
  const base: RevisionEntry = {
    rev: revision.rev,
    origin: revision.origin,
    actor: revision.actor,
    runId: revision.runId,
    changeKind: revision.changeKind,
    changeReason: revision.changeReason,
    reviewStatus: revision.reviewStatus,
    reviewedBy: revision.reviewedBy,
    reviewedAt: revision.reviewedAt,
  };
  if (revision.origin === 'mixed') {
    return { ...base, mixed: true };
  }
  return base;
}

function payloadOrigin(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return null;
  }
  const origin = (payload as Record<string, unknown>)['origin'];
  return typeof origin === 'string' ? origin : null;
}

export class KnowledgeService {
  private readonly deps: AppDeps;
  private readonly ports: KnowledgeServicePorts;

  constructor(deps: AppDeps, ports: KnowledgeServicePorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async search(
    ctx: UseCaseContext,
    query: UnitSearchQuery,
  ): Promise<Result<Page<UnitHit>, AppError>> {
    const bounded: UnitSearchQuery = { ...query, limit: clampLimit(query.limit) };
    if (query.cursor !== undefined) {
      const decoded = decodeCursor(query.cursor);
      if (!decoded.ok) {
        return decoded;
      }
    }
    return this.deps.uow.run(async (tx) => {
      const page = await this.ports.units.search(tx, ctx.workspaceId, bounded);
      if (!page.ok) {
        return page;
      }
      const hits: UnitHit[] = [];
      for (const unit of page.value.items) {
        const revisions = await this.ports.units.listRevisions(tx, ctx.workspaceId, unit.id);
        if (!revisions.ok) {
          return revisions;
        }
        const statement = this.currentStatement(unit, revisions.value);
        hits.push({
          key: unit.key,
          flavour: unit.flavour,
          status: unit.status,
          statement,
          machineOnly: machineOnlyUnit(unit, revisions.value),
          track: 'fact',
        });
      }
      return ok({ items: hits, nextCursor: page.value.nextCursor });
    });
  }

  async getUnit(
    ctx: UseCaseContext,
    key: string,
    rev?: number,
  ): Promise<Result<UnitView, AppError>> {
    return this.deps.uow.run(async (tx) => {
      const loaded = await this.ports.units.getByKey(tx, ctx.workspaceId, key);
      if (!loaded.ok) {
        return loaded;
      }
      if (loaded.value === null) {
        return err(appError('not_found', 'unit not found'));
      }
      const unit = loaded.value;
      const revisions = await this.ports.units.listRevisions(tx, ctx.workspaceId, unit.id);
      if (!revisions.ok) {
        return revisions;
      }
      const revision = this.pickRevision(revisions.value, rev, unit);
      if (revision === null) {
        return err(appError('not_found', 'revision not found'));
      }
      const machineOnly = machineOnlyUnit(unit, revisions.value);
      return ok({
        key: unit.key,
        flavour: unit.flavour,
        status: unit.status,
        statement: revision.statement,
        machineOnly,
        track: 'fact',
        rev: revision.rev,
        origin: canonicalOrigin(revision) ?? revision.origin,
        classification: unit.classification,
        dok: unit.dok,
        scope: unit.scope,
      });
    });
  }

  async history(ctx: UseCaseContext, key: string): Promise<Result<UnitHistory, AppError>> {
    return this.deps.uow.run(async (tx) => {
      const loaded = await this.ports.units.getByKey(tx, ctx.workspaceId, key);
      if (!loaded.ok) {
        return loaded;
      }
      if (loaded.value === null) {
        return err(appError('not_found', 'unit not found'));
      }
      const revisions = await this.ports.units.listRevisions(tx, ctx.workspaceId, loaded.value.id);
      if (!revisions.ok) {
        return revisions;
      }
      const ordered = [...revisions.value].sort((a, b) => a.rev - b.rev);
      const human: RevisionEntry[] = [];
      const machine: RevisionEntry[] = [];
      for (const revision of ordered) {
        const entry = toRevisionEntry(revision);
        if (revision.origin === 'human' || revision.origin === 'mixed') {
          human.push(entry);
        }
        if (revision.origin === 'machine' || revision.origin === 'mixed') {
          machine.push(entry);
        }
      }
      return ok({
        unitKey: key,
        lanes: { human, machine },
      });
    });
  }

  async listProposals(
    ctx: UseCaseContext,
    filter: ProposalFilter,
  ): Promise<Result<Page<ProposalView>, AppError>> {
    return this.deps.uow.run(async (tx) => {
      const page = await this.ports.proposals.list(tx, ctx.workspaceId, filter);
      if (!page.ok) {
        return page;
      }
      const items = page.value.items.map((row) => toProposalView(row));
      return ok({ items, nextCursor: page.value.nextCursor });
    });
  }

  async propose(
    ctx: UseCaseContext,
    candidate: ProposalCandidate,
  ): Promise<Result<ProposalId, AppError>> {
    const payload = candidate.proposal.payload;
    const unit =
      isUnitProposalKind(candidate.proposal.kind) && candidate.proposal.op !== 'LINK'
        ? parseUnitPayload(payload)
        : null;
    if (unit !== null && unit.ok && unit.value.classification === 'restricted') {
      return err(appError('forbidden', 'restricted content cannot be proposed'));
    }
    if (isMachineActorId(ctx.actor)) {
      const machineOrigin =
        unit !== null && unit.ok
          ? unit.value.origin === 'machine' && unit.value.humanStatement === null
          : payloadOrigin(payload) === 'machine';
      if (!machineOrigin) {
        return err(
          appError('forbidden', 'machine actors can only propose machine-origin payloads'),
        );
      }
    }
    if (unit !== null && unit.ok) {
      const machinePayload = validateMachineProposalPayload(unit.value);
      if (!machinePayload.ok) {
        return machinePayload;
      }
    }
    const submitted = await this.ports.submitter.submit(ctx, candidate);
    if (!submitted.ok) {
      return submitted;
    }
    switch (submitted.value.status) {
      case 'staged':
        return ok(submitted.value.proposalId);
      case 'discarded':
        return err(
          appError('validation_failed', 'the proposal failed validation and was discarded', {
            reason: 'proposal_discarded',
            reasons: submitted.value.reasons,
          }),
        );
      case 'noop':
        return err(
          appError('conflict', 'the proposal changes nothing that is already known', {
            reason: 'proposal_noop',
          }),
        );
      default:
        return assertNever(submitted.value);
    }
  }

  async decideProposal(
    ctx: UseCaseContext,
    id: string,
    decision: ProposalDecision,
  ): Promise<Result<DecisionOutcome, AppError>> {
    if (isMachineActorId(ctx.actor)) {
      return err(appError('forbidden', 'proposal decisions require a human actor'));
    }
    switch (decision.kind) {
      case 'edit':
      case 'merge':
        return err(
          appError(
            'validation_failed',
            'an edited or merged proposal is saved as a new proposal version',
            { reason: 'edit_requires_new_proposal' },
          ),
        );
      case 'reject':
        return this.rejectProposal(ctx, id, decision.reason ?? 'rejected');
      case 'accept':
        return this.acceptProposal(ctx, id, decision.approvalId);
      default:
        return assertNever(decision);
    }
  }

  private async acceptProposal(
    ctx: UseCaseContext,
    id: string,
    approvalId: string | undefined,
  ): Promise<Result<DecisionOutcome, AppError>> {
    const loaded = await this.deps.uow.read((tx) =>
      this.ports.proposals.get(tx, ctx.workspaceId, id),
    );
    if (!loaded.ok) {
      return loaded;
    }
    const stored = loaded.value;
    if (stored === null) {
      return err(appError('not_found', 'proposal not found'));
    }
    if (stored.status !== 'open') {
      return err(appError('conflict', 'proposal is not open', { reason: 'proposal_not_open' }));
    }
    if (stored.supersededBy !== null) {
      return err(
        appError('conflict', 'a newer version supersedes the proposal', {
          reason: 'proposal_superseded',
          supersededBy: stored.supersededBy,
        }),
      );
    }
    const unitKey = stored.targetRef ?? '';
    if (stored.kind === 'eval_case') {
      return runOrRollback(this.deps.uow, async (tx) => {
        await this.ports.proposals.updateStatus(
          tx,
          stored,
          'accepted',
          ctx.actor,
          toIso(this.deps.clock.now()),
          null,
        );
        await this.appendDecided(tx, ctx, stored.id, 'accepted', null);
        return ok({
          proposalId: stored.id,
          status: 'accepted' as const,
          revisionId: null,
          unitKey,
          changesetId: null,
        });
      });
    }
    const accepted = await this.ports.accept.accept(ctx, {
      target: { kind: 'proposal', proposal: fromStoredProposal(stored) },
      approvalId,
    });
    if (!accepted.ok) {
      return accepted;
    }
    return ok({
      proposalId: stored.id,
      status: 'accepted',
      revisionId: accepted.value.revisions[0]?.revisionId ?? null,
      unitKey,
      changesetId: accepted.value.changesetId,
    });
  }

  private rejectProposal(
    ctx: UseCaseContext,
    id: string,
    reason: string,
  ): Promise<Result<DecisionOutcome, AppError>> {
    return runOrRollback(this.deps.uow, async (tx) => {
      const loaded = await this.ports.proposals.get(tx, ctx.workspaceId, id);
      if (!loaded.ok) {
        return loaded;
      }
      if (loaded.value === null) {
        return err(appError('not_found', 'proposal not found'));
      }
      const rejected = await this.ports.rejector.reject(tx, ctx, { proposalId: id, reason });
      if (!rejected.ok) {
        return rejected;
      }
      await this.appendDecided(tx, ctx, id, 'rejected', null);
      return ok({
        proposalId: id,
        status: 'rejected' as const,
        revisionId: null,
        unitKey: loaded.value.targetRef ?? '',
        changesetId: null,
      });
    });
  }

  private async appendDecided(
    tx: Tx,
    ctx: UseCaseContext,
    proposalId: string,
    status: 'accepted' | 'rejected',
    changesetId: string | null,
  ): Promise<void> {
    await this.deps.events.append(tx, [
      createEvent(
        {
          type: 'proposal.decided',
          aggregate: 'proposal',
          aggregateId: proposalId,
          payload: { workspaceId: ctx.workspaceId, proposalId, status, changesetId },
          actor: ctx.actor,
        },
        this.deps.clock,
      ),
    ]);
  }

  private pickRevision(
    revisions: readonly KuRevision[],
    rev: number | undefined,
    unit: KnowledgeUnit,
  ): KuRevision | null {
    if (rev === undefined) {
      const current = revisions.find((row) => row.id === unit.currentRevisionId);
      return current ?? revisions[revisions.length - 1] ?? null;
    }
    return revisions.find((row) => row.rev === rev) ?? null;
  }

  private latestAccepted(revisions: readonly KuRevision[]): KuRevision | null {
    const accepted = revisions.filter((row) => row.reviewStatus === 'accepted');
    return accepted[accepted.length - 1] ?? null;
  }

  private currentStatement(unit: KnowledgeUnit, revisions: readonly KuRevision[]): string | null {
    const current = revisions.find((row) => row.id === unit.currentRevisionId);
    if (current !== undefined) {
      return current.statement;
    }
    const accepted = this.latestAccepted(revisions);
    return accepted?.statement ?? null;
  }
}

function toProposalView(row: StoredProposal): ProposalView {
  return {
    id: row.id,
    kind: row.kind,
    target: row.targetRef ?? '',
    status: row.status,
    rationale: row.rationale,
    producedBy: row.producedBy,
    decidedBy: row.decidedBy,
    decidedAt: row.decidedAt,
  };
}

export { isMachineUnconfirmed };
