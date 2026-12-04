// SPDX-License-Identifier: Apache-2.0
// Exact accept: a human approval bound to the exact proposal bytes stages a changeset.

import type { AppDeps, ApprovalGate, ApprovalReceipt, Tx, UseCaseContext } from '@ambrosio/app-kit';
import { isHumanActor } from '@ambrosio/domain-knowledge';
import { batchHash, verifyExactApprovalBinding } from '@ambrosio/domain-platform';
import {
  appError,
  canonicalJson,
  createEvent,
  err,
  hashPayload,
  ok,
  toIso,
  type AppError,
  type Result,
} from '@ambrosio/kernel';
import { ProposalV2Schema, validate, type ProposalV2 } from '@ambrosio/schemas';

import type { ChangesetService } from './changeset-service';
import type { ContestResolution } from './contest-resolution';
import { assertNoContestInBatch } from './contest-service';
import type {
  AcceptLockedUnit,
  ApprovalEntry,
  ProposalDeterministicCheck,
  ReviewWritePort,
} from './ports/accept';
import type {
  ProposalRepository,
  StoredProposal,
  UnitProposalPayload,
  UnitRepository,
} from './ports/knowledge';
import {
  applyAcceptedProposal,
  fromStoredProposal,
  isUnitProposalKind,
  parseLinkPayload,
  parseUnitPayload,
  unitIdentityFromPayload,
  type AcceptEnv,
  type AcceptWriteTarget,
  type LinkProposalPayload,
} from './proposals';
import { runOrRollback } from './tx-abort';

export type AcceptTarget =
  | { readonly kind: 'proposal'; readonly proposal: ProposalV2 }
  | {
      readonly kind: 'batch';
      readonly proposals: readonly ProposalV2[];
      readonly batchHash: string;
    };

export type AcceptInput = {
  readonly target: AcceptTarget;
  /** A missing approval fails closed with `approval_required`. */
  readonly approvalId: string | undefined;
};

export type AcceptResult = {
  readonly status: 'accepted';
  readonly revisions: readonly {
    readonly unitId: string;
    readonly rev: number;
    readonly revisionId: string;
  }[];
  readonly changesetId: string | null;
  readonly approval: ApprovalReceipt;
};

export type AcceptPorts = {
  readonly review: ReviewWritePort;
  readonly approvals: ApprovalGate;
  readonly changesets: Pick<ChangesetService, 'stageAccepted'>;
  readonly units: UnitRepository;
  readonly proposals: ProposalRepository;
  readonly validate: ProposalDeterministicCheck;
};

type Plan = {
  readonly proposal: ProposalV2;
  readonly stored: StoredProposal;
  readonly unit: UnitProposalPayload | null;
  readonly link: LinkProposalPayload | null;
  readonly mergeAwayIds: readonly string[];
};

function refusal(reason: string, message: string, extra: Record<string, unknown> = {}): AppError {
  return appError('validation_failed', message, { reason, ...extra });
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

export class ExactAcceptService {
  private readonly deps: AppDeps;
  private readonly ports: AcceptPorts;

  constructor(deps: AppDeps, ports: AcceptPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  accept(ctx: UseCaseContext, input: AcceptInput): Promise<Result<AcceptResult>> {
    return runOrRollback(this.deps.uow, (tx) => this.acceptInTx(tx, ctx, input));
  }

  /**
   * The whole accept on a caller-owned review-pool transaction. The caller must run it through
   * `runOrRollback`, so a failure after the approval was consumed rolls the consumption back.
   */
  async acceptInTx(
    tx: Tx,
    ctx: UseCaseContext,
    input: AcceptInput & { readonly resolution?: ContestResolution },
  ): Promise<Result<AcceptResult>> {
    if (!isHumanActor(ctx.actor)) {
      return err(appError('forbidden', 'proposal decisions require a human actor'));
    }
    const proposals =
      input.target.kind === 'proposal' ? [input.target.proposal] : input.target.proposals;
    if (proposals.length === 0) {
      return err(refusal('empty_batch', 'a batch needs at least one proposal'));
    }
    if (input.target.kind === 'batch') {
      const batchable = assertNoContestInBatch(proposals);
      if (!batchable.ok) {
        return batchable;
      }
    }
    for (const proposal of proposals) {
      const checked = validate(ProposalV2Schema, proposal);
      if (!checked.ok) {
        return checked;
      }
    }
    if (new Set(proposals.map((proposal) => proposal.id)).size !== proposals.length) {
      return err(refusal('duplicate_proposal_in_batch', 'a proposal appears twice in the batch'));
    }
    const computedBatchHash = batchHash(proposals.map((proposal) => proposal.payloadHash));
    if (input.target.kind === 'batch' && computedBatchHash !== input.target.batchHash) {
      return err(
        appError('payload_hash_mismatch', 'the batch differs from the approved batch', {
          reason: 'batch_hash',
        }),
      );
    }

    const planned = await this.plan(tx, ctx, proposals, input.resolution);
    if (!planned.ok) {
      return planned;
    }
    const plans = planned.value;

    const locked = await this.lockUnits(tx, ctx, plans);
    if (!locked.ok) {
      return locked;
    }
    const { byId, byProposalKey } = locked.value;

    const bound = await this.verifyBindings(tx, plans, byId, byProposalKey);
    if (!bound.ok) {
      return bound;
    }

    for (const plan of plans) {
      const rechecked = await this.ports.validate.check(tx, plan.proposal);
      if (!rechecked.ok) {
        return rechecked;
      }
    }

    const entries: ApprovalEntry[] = [...plans]
      .sort((a, b) => (a.proposal.id < b.proposal.id ? -1 : a.proposal.id > b.proposal.id ? 1 : 0))
      .map((plan) => ({
        proposalId: plan.proposal.id,
        baseRev: plan.proposal.baseRev,
        payloadHash: plan.proposal.payloadHash,
        ...(plan.proposal.groundTruthSha !== undefined
          ? { groundTruthSha: plan.proposal.groundTruthSha }
          : {}),
      }));
    const approval = await this.ports.approvals.consume(tx, {
      approvalId: input.approvalId,
      action: 'knowledge.accept',
      payload: { entries },
    });
    if (!approval.ok) {
      return approval;
    }

    const staged = await this.ports.changesets.stageAccepted(tx, {
      batchHash: computedBatchHash,
      proposalIds: plans.map((plan) => plan.proposal.id),
      actor: ctx.actor,
    });
    if (!staged.ok) {
      return staged;
    }
    const changesetId = staged.value.changesetId;

    const env: AcceptEnv = {
      deps: this.deps,
      units: this.ports.units,
      review: this.ports.review,
      ctx,
    };
    const revisions: { unitId: string; rev: number; revisionId: string }[] = [];
    const now = toIso(this.deps.clock.now());
    for (const plan of plans) {
      const target = this.writeTarget(plan, changesetId, byId, byProposalKey);
      const applied = await applyAcceptedProposal(env, tx, plan.stored, target);
      if (!applied.ok) {
        return applied;
      }
      for (const written of applied.value.revisions) {
        revisions.push({
          unitId: written.unitId,
          rev: written.rev,
          revisionId: written.revisionId,
        });
      }
      await this.ports.proposals.updateStatus(
        tx,
        plan.stored,
        'accepted',
        ctx.actor,
        now,
        changesetId,
      );
    }

    await this.deps.events.append(tx, [
      ...plans.map((plan) =>
        createEvent(
          {
            type: 'proposal.decided',
            aggregate: 'proposal',
            aggregateId: plan.proposal.id,
            payload: {
              workspaceId: ctx.workspaceId,
              proposalId: plan.proposal.id,
              status: 'accepted',
              changesetId,
            },
            actor: ctx.actor,
          },
          this.deps.clock,
        ),
      ),
      createEvent(
        {
          type: 'changeset.staged',
          aggregate: 'changeset',
          aggregateId: changesetId,
          payload: {
            workspaceId: ctx.workspaceId,
            changesetId,
            batchHash: computedBatchHash,
            proposalIds: plans.map((plan) => plan.proposal.id),
          },
          actor: ctx.actor,
        },
        this.deps.clock,
      ),
    ]);

    return ok({ status: 'accepted', revisions, changesetId, approval: approval.value });
  }

  private async plan(
    tx: Tx,
    ctx: UseCaseContext,
    proposals: readonly ProposalV2[],
    resolution: ContestResolution | undefined,
  ): Promise<Result<readonly Plan[]>> {
    const plans: Plan[] = [];
    for (const proposal of proposals) {
      const loaded = await this.ports.proposals.get(tx, ctx.workspaceId, proposal.id);
      if (!loaded.ok) {
        return loaded;
      }
      const stored = loaded.value;
      if (stored === null) {
        return err(appError('not_found', 'proposal not found', { proposalId: proposal.id }));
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
      if (canonicalJson(fromStoredProposal(stored)) !== canonicalJson(proposal)) {
        return err(
          appError('payload_hash_mismatch', 'the stored proposal differs from the approved one', {
            reason: 'stored_proposal_differs',
            proposalId: proposal.id,
          }),
        );
      }
      if (!isUnitProposalKind(stored.kind)) {
        return err(
          refusal('not_a_unit_proposal', 'only unit proposals can be accepted into a changeset', {
            kind: stored.kind,
          }),
        );
      }
      const op = stored.op;
      if (op === 'SPLIT' || op === 'MOVE' || op === 'NOOP') {
        return err(
          refusal('op_not_supported', 'the operation is not supported by exact accept', { op }),
        );
      }
      if (op === 'LINK') {
        const link = parseLinkPayload(stored.payload);
        if (!link.ok) {
          return link;
        }
        if (resolution !== undefined) {
          return err(
            refusal(
              'proposal_not_part_of_resolution',
              'a link is not part of a contest resolution',
            ),
          );
        }
        plans.push({ proposal, stored, unit: null, link: link.value, mergeAwayIds: [] });
        continue;
      }
      const unit = parseUnitPayload(stored.payload);
      if (!unit.ok) {
        return unit;
      }
      if (unit.value.classification === 'restricted') {
        return err(appError('forbidden', 'restricted proposals cannot be accepted'));
      }
      const contested = unit.value.resolvesContest !== undefined;
      if (resolution === undefined) {
        if (op === 'CONTEST' || contested) {
          return err(
            refusal(
              'contest_requires_resolution',
              'a contest is resolved through its own service, not accepted directly',
            ),
          );
        }
      } else if (
        unit.value.resolvesContest !== resolution.contestId ||
        unit.value.decision !== resolution.decision
      ) {
        return err(
          refusal(
            'proposal_not_part_of_resolution',
            'the proposal does not belong to this contest resolution',
          ),
        );
      } else if (op === 'CONTEST') {
        return err(
          refusal('contest_requires_resolution', 'a contest proposal cannot resolve itself'),
        );
      }
      const mergeAwayIds: string[] = [];
      if (op === 'MERGE') {
        for (const key of unit.value.mergeAwayKeys ?? []) {
          const away = await this.ports.units.getByKey(tx, ctx.workspaceId, key);
          if (!away.ok) {
            return away;
          }
          if (away.value === null) {
            return err(appError('not_found', `merge-away unit not found: ${key}`));
          }
          mergeAwayIds.push(away.value.id);
        }
      }
      plans.push({ proposal, stored, unit: unit.value, link: null, mergeAwayIds });
    }
    return ok(plans);
  }

  private async lockUnits(
    tx: Tx,
    ctx: UseCaseContext,
    plans: readonly Plan[],
  ): Promise<
    Result<{
      readonly byId: ReadonlyMap<string, AcceptLockedUnit>;
      readonly byProposalKey: ReadonlyMap<string, AcceptLockedUnit | null>;
    }>
  > {
    const idLocks = new Set<string>();
    for (const plan of plans) {
      const op = plan.stored.op;
      const targetId = plan.proposal.target.unitId;
      switch (op) {
        case 'ADD':
          if (plan.unit?.refinesUnitId !== undefined) {
            idLocks.add(plan.unit.refinesUnitId);
          }
          break;
        case 'SUPERSEDE': {
          const incumbent = plan.unit?.supersedesUnitId;
          if (incumbent === undefined) {
            return err(refusal('target_unit_required', 'a supersede proposal names its incumbent'));
          }
          idLocks.add(incumbent);
          break;
        }
        case 'UPDATE':
        case 'CORROBORATE':
        case 'DEPRECATE':
        case 'MERGE':
        case 'LINK':
          if (targetId === null) {
            return err(refusal('target_unit_required', 'the proposal names no target unit'));
          }
          idLocks.add(targetId);
          for (const awayId of plan.mergeAwayIds) {
            idLocks.add(awayId);
          }
          if (plan.link !== null) {
            idLocks.add(plan.link.toUnitId);
          }
          break;
        case 'NOOP':
        case 'SPLIT':
        case 'MOVE':
        case 'CONTEST':
          return err(
            refusal('op_not_supported', 'the operation is not supported by exact accept', { op }),
          );
        default:
          return err(appError('invariant_violated', 'unknown proposal operation'));
      }
    }

    const byId = new Map<string, AcceptLockedUnit>();
    for (const unitId of [...idLocks].sort()) {
      const locked = await this.ports.review.lockUnitForUpdate(tx, unitId);
      if (!locked.ok) {
        return locked;
      }
      if (locked.value === null) {
        return err(appError('not_found', 'a target unit no longer exists', { unitId }));
      }
      byId.set(unitId, locked.value);
    }

    const keyed = plans
      .filter((plan) => plan.stored.op === 'ADD' || plan.stored.op === 'SUPERSEDE')
      .map((plan) => ({ plan, key: plan.proposal.target.unitKey }))
      .sort((a, b) => ((a.key ?? '') < (b.key ?? '') ? -1 : (a.key ?? '') > (b.key ?? '') ? 1 : 0));
    const byProposalKey = new Map<string, AcceptLockedUnit | null>();
    for (const { plan, key } of keyed) {
      if (key === null || plan.unit === null) {
        return err(refusal('unit_key_required', 'the proposal names no unit key'));
      }
      const locked = await this.ports.review.lockUnitByKey(
        tx,
        ctx.workspaceId,
        key,
        unitIdentityFromPayload(plan.unit),
      );
      if (!locked.ok) {
        return locked;
      }
      if (plan.proposal.baseRev !== 0) {
        return err(
          appError('conflict', 'a new unit starts at base revision zero', {
            reason: 'add_requires_base_rev_zero',
            key,
          }),
        );
      }
      if (locked.value !== null && locked.value.visibleRev !== 0) {
        return err(
          appError('conflict', 'the unit key is already taken', {
            reason: 'unit_key_taken',
            key,
          }),
        );
      }
      byProposalKey.set(plan.proposal.id, locked.value);
    }

    const claimed = new Map<string, string>();
    const claim = (reference: string, proposalId: string): boolean => {
      const holder = claimed.get(reference);
      if (holder !== undefined && holder !== proposalId) {
        return false;
      }
      claimed.set(reference, proposalId);
      return true;
    };
    const written: string[] = [];
    for (const plan of plans) {
      const writtenIds = this.writtenUnitIds(plan, byProposalKey.get(plan.proposal.id) ?? null);
      for (const reference of writtenIds) {
        if (!claim(reference, plan.proposal.id)) {
          return err(refusal('duplicate_unit_in_batch', 'two proposals write the same unit'));
        }
        if (reference.startsWith('unit:')) {
          written.push(reference.slice('unit:'.length));
        }
      }
    }
    const staged = sortedUnique(written).filter((unitId) => {
      const view = byId.get(unitId);
      if (view !== undefined) {
        return view.hasStagedRevision;
      }
      for (const candidate of byProposalKey.values()) {
        if (candidate !== null && candidate.unitId === unitId) {
          return candidate.hasStagedRevision;
        }
      }
      return false;
    });
    if (staged.length > 0) {
      return err(
        appError('changeset_pending', 'a unit already has a staged revision', {
          unitIds: staged,
        }),
      );
    }
    return ok({ byId, byProposalKey });
  }

  /** References of the units a proposal gives a revision to; relations change no unit. */
  private writtenUnitIds(plan: Plan, keyed: AcceptLockedUnit | null): readonly string[] {
    const targetId = plan.proposal.target.unitId;
    const keyedRef =
      keyed !== null ? `unit:${keyed.unitId}` : `key:${plan.proposal.target.unitKey ?? ''}`;
    switch (plan.stored.op) {
      case 'ADD':
        return [keyedRef];
      case 'SUPERSEDE':
        return [
          keyedRef,
          ...(plan.unit?.supersedesUnitId !== undefined
            ? [`unit:${plan.unit.supersedesUnitId}`]
            : []),
        ];
      case 'UPDATE':
      case 'CORROBORATE':
      case 'DEPRECATE':
        return targetId === null ? [] : [`unit:${targetId}`];
      case 'MERGE':
        return [
          ...(targetId === null ? [] : [`unit:${targetId}`]),
          ...plan.mergeAwayIds.map((id) => `unit:${id}`),
        ];
      case 'LINK':
      case 'NOOP':
      case 'SPLIT':
      case 'MOVE':
      case 'CONTEST':
        return [];
      default:
        return [];
    }
  }

  private async verifyBindings(
    tx: Tx,
    plans: readonly Plan[],
    byId: ReadonlyMap<string, AcceptLockedUnit>,
    byProposalKey: ReadonlyMap<string, AcceptLockedUnit | null>,
  ): Promise<Result<void>> {
    for (const plan of plans) {
      const { proposal } = plan;
      const op = plan.stored.op;
      const targetView =
        proposal.target.unitId === null ? undefined : byId.get(proposal.target.unitId);
      let currentRev = 0;
      if (op === 'ADD' || op === 'SUPERSEDE') {
        currentRev = byProposalKey.get(proposal.id)?.visibleRev ?? 0;
      } else if (targetView !== undefined) {
        currentRev = targetView.visibleRev;
      }
      let liveGroundTruthSha: string | undefined;
      if (proposal.groundTruthSha !== undefined) {
        const locator = plan.unit?.groundTruthSourceId;
        if (locator === undefined) {
          return err(
            appError('ground_truth_changed', 'ground truth source is missing for the proposal'),
          );
        }
        const live = await this.ports.review.currentGroundTruthSha(tx, locator);
        if (!live.ok) {
          return live;
        }
        if (live.value === null) {
          return err(
            appError('ground_truth_changed', 'ground truth source is no longer available'),
          );
        }
        liveGroundTruthSha = live.value;
      }
      let rehashed: string;
      try {
        rehashed = hashPayload(plan.stored.payload);
      } catch {
        return err(
          appError('payload_hash_mismatch', 'the stored payload cannot be hashed for comparison'),
        );
      }
      if (rehashed !== plan.proposal.payloadHash) {
        return err(
          appError('payload_hash_mismatch', 'the stored payload differs from the approved payload'),
        );
      }
      const verified = verifyExactApprovalBinding({
        currentRev,
        baseRev: proposal.baseRev,
        payload: proposal.payload,
        payloadHash: proposal.payloadHash,
        ...(proposal.groundTruthSha !== undefined
          ? { groundTruthSha: proposal.groundTruthSha }
          : {}),
        ...(liveGroundTruthSha !== undefined ? { liveGroundTruthSha } : {}),
      });
      if (!verified.ok) {
        return verified;
      }
      if (op === 'SUPERSEDE') {
        const incumbent =
          plan.unit?.supersedesUnitId === undefined
            ? undefined
            : byId.get(plan.unit.supersedesUnitId);
        if (incumbent === undefined || plan.unit?.supersedesBaseRev === undefined) {
          return err(refusal('target_unit_required', 'a supersede proposal names its incumbent'));
        }
        if (incumbent.visibleRev !== plan.unit.supersedesBaseRev) {
          return err(
            appError('base_revision_changed', 'the superseded unit changed since the proposal', {
              baseRev: plan.unit.supersedesBaseRev,
              currentRev: incumbent.visibleRev,
            }),
          );
        }
        if (incumbent.visibleUnitStatus !== 'accepted') {
          return err(
            appError('conflict', 'only an accepted unit can be superseded', {
              reason: 'incumbent_not_accepted',
              status: incumbent.visibleUnitStatus,
            }),
          );
        }
      }
      if (op === 'ADD' && plan.unit?.refinesUnitId !== undefined) {
        const refined = byId.get(plan.unit.refinesUnitId);
        if (refined === undefined || refined.visibleUnitStatus !== 'accepted') {
          return err(
            appError('conflict', 'a refined unit must be accepted', {
              reason: 'refined_unit_not_accepted',
              unitId: plan.unit.refinesUnitId,
            }),
          );
        }
      }
    }
    return ok(undefined);
  }

  private writeTarget(
    plan: Plan,
    changesetId: string,
    byId: ReadonlyMap<string, AcceptLockedUnit>,
    byProposalKey: ReadonlyMap<string, AcceptLockedUnit | null>,
  ): AcceptWriteTarget {
    const locked = new Map(byId);
    for (const view of byProposalKey.values()) {
      if (view !== null) {
        locked.set(view.unitId, view);
      }
    }
    const op = plan.stored.op;
    const keyed = byProposalKey.get(plan.proposal.id) ?? null;
    const primary =
      op === 'ADD' || op === 'SUPERSEDE'
        ? keyed
        : plan.proposal.target.unitId === null
          ? null
          : (byId.get(plan.proposal.target.unitId) ?? null);
    if (op === 'ADD' || op === 'SUPERSEDE') {
      return {
        changesetId,
        rev: primary === null ? 1 : primary.maxRev + 1,
        parentRevisionId: null,
        primary,
        locked,
      };
    }
    return {
      changesetId,
      rev: primary === null ? 1 : primary.maxRev + 1,
      parentRevisionId: primary === null ? null : primary.visibleRevisionId,
      primary,
      locked,
    };
  }
}
