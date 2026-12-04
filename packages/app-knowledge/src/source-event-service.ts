// SPDX-License-Identifier: Apache-2.0
// Source events (deletion, correction, reclassification, narrowed access) and the two-step
// privacy purge. Every event and the brain writes it causes commit in one review transaction.

import type { AppDeps, ApprovalGate, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  PURGE_APPROVAL_ACTION,
  authorityWeight,
  canPurge,
  claimTypeForFlavour,
  classifyUpstreamChange,
  isHumanActor,
  looserThan,
  supportScore,
  type KnowledgeUnit,
} from '@ambrosio/domain-knowledge';
import {
  appError,
  createEvent,
  err,
  hashPayload,
  ok,
  toIso,
  type AppError,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import type { ProposalV2 } from '@ambrosio/schemas';

import type { SourceSnapshotV2 } from './ports/ingest';
import type { StoredRevision, UnitProposalPayload } from './ports/knowledge';
import type { BackupLister, SourceEventInput, SourceEventPorts } from './ports/source-events';
import { proposalKindForOp } from './proposals';
import { runOrRollback } from './tx-abort';
import type { ProposalCandidate } from './validated-proposal-pipeline';

/** What a purge leaves behind: stores the purge does not rewrite, listed for the owner to act on. */
export const PURGE_RESIDUAL_STORES = [
  'revision embeddings',
  'accepted revision statements',
  'proposal payloads',
  'eval.answer text',
  'extraction cache entries',
  'retrieval cache',
  'sandbox evidence quotes and corpus files',
  'context handoff packets',
  'git mirror history',
  'OKF bundles',
  'mounted replicas',
  'backups',
] as const;

export const DEFAULT_PURGE_RESUME_LIMIT = 100;

export type RecheckReason = 'source_withdrawn' | 'upstream_withdrawn' | 'outcome_check_failed';

export type RecheckProposalInput = {
  readonly id: string;
  readonly workspaceId: string;
  readonly unit: KnowledgeUnit;
  /** The unit's visible revision, whose content the proposal quotes. */
  readonly revision: StoredRevision;
  readonly reason: RecheckReason;
};

const RECHECK_BLUEPRINT = 'source-event-recheck@1';
const RECHECK_MODEL = 'rule-based';

const RECHECK_FLAGS: Readonly<Record<RecheckReason, string>> = {
  source_withdrawn: '[SOURCE WITHDRAWN]',
  upstream_withdrawn: '[UPSTREAM SUPPORT WITHDRAWN]',
  outcome_check_failed: '[CHECK FAILED]',
};

const RECHECK_RATIONALES: Readonly<Record<RecheckReason, string>> = {
  source_withdrawn:
    'The only live evidence of this unit came from a source that was withdrawn. Find replacement evidence or deprecate the unit.',
  upstream_withdrawn:
    'Every independent origin that supported this unit was withdrawn upstream. Find replacement evidence or deprecate the unit.',
  outcome_check_failed:
    'An independent check failed for a work item that relied on this unit. Re-verify the statement and repair or deprecate it.',
};

/**
 * The one re-verification proposal: a Class B deprecation that quotes the unit's visible revision,
 * so the owner either finds replacement evidence and rejects it or accepts the deprecation.
 */
export function buildRecheckProposal(input: RecheckProposalInput): ProposalCandidate {
  const flag = RECHECK_FLAGS[input.reason];
  const payload: UnitProposalPayload = {
    origin: 'machine',
    schemaId: input.revision.schemaId,
    body: input.revision.body,
    statement: input.revision.statement,
    humanStatement: input.revision.humanStatement,
    machineStatement: input.revision.machineStatement,
    dok: input.unit.dok,
    classification: input.unit.classification,
    halfLife: input.unit.halfLife,
    confidence: input.unit.confidence,
    scope: input.unit.scope,
    flavour: input.unit.flavour,
    rationale: RECHECK_RATIONALES[input.reason],
    blueprintVersion: RECHECK_BLUEPRINT,
    model: RECHECK_MODEL,
  };
  const originKey = `source_event:${input.reason}:${input.unit.id}`;
  const proposal: ProposalV2 = {
    id: input.id,
    workspaceId: input.workspaceId,
    kind: proposalKindForOp('DEPRECATE'),
    op: 'DEPRECATE',
    target: { unitId: input.unit.id, unitKey: input.unit.key },
    baseRev: input.revision.rev,
    payload,
    payloadHash: hashPayload(payload),
    authorityClass: 'synthetic',
    validation: {
      schemaOk: true,
      citationSpansOk: true,
      classificationOk: true,
      scopeOk: true,
      flags: [flag],
    },
    riskClass: 'B',
    adaptationLocus: 'external-state',
    version: 1,
    supersedesProposalId: null,
    flags: [flag],
    originKeys: [originKey],
  };
  return { origin: { key: originKey }, proposal };
}

export type RecordedSourceEvent = {
  readonly eventId: string;
  readonly affectedUnits: number;
  readonly staleUnits: number;
};

function ascending(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function isRecordableKind(kind: string): kind is SourceEventInput['kind'] {
  return (
    kind === 'deleted' ||
    kind === 'corrected' ||
    kind === 'reclassified' ||
    kind === 'access_narrowed'
  );
}

function dependentSetChanged(first: readonly string[], second: readonly string[]): boolean {
  const known = new Set(first);
  return second.some((unitId) => !known.has(unitId));
}

export class SourceEventService {
  private readonly deps: AppDeps;
  private readonly ports: SourceEventPorts;

  constructor(deps: AppDeps, ports: SourceEventPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  /**
   * Records one source event on the review pool. A `conflict` from the transaction (a unit that
   * joined the dependent set after the locks, or a deadlock the pool reports) re-runs it once.
   */
  async record(ctx: UseCaseContext, event: SourceEventInput): Promise<Result<RecordedSourceEvent>> {
    const rejected = this.validateInput(event);
    if (rejected !== null) {
      return err(rejected);
    }
    let result = await runOrRollback(this.deps.uow, (tx) => this.recordInTx(tx, ctx, event));
    if (!result.ok && result.error.code === 'conflict') {
      result = await runOrRollback(this.deps.uow, (tx) => this.recordInTx(tx, ctx, event));
    }
    return result;
  }

  /** The whole event on a caller-owned review-pool transaction; the caller rolls back on failure. */
  async recordInTx(
    tx: Tx,
    ctx: UseCaseContext,
    event: SourceEventInput,
  ): Promise<Result<RecordedSourceEvent>> {
    const snapshot = await this.loadSource(tx, ctx, event.sourceId);
    if (!snapshot.ok) {
      return snapshot;
    }
    const source = snapshot.value;

    const preRead = await this.ports.evidence.dependentsOf(tx, event.sourceId);
    if (!preRead.ok) {
      return preRead;
    }
    const locked = await this.ports.units.lockUnits(tx, ascending(preRead.value));
    if (!locked.ok) {
      return locked;
    }
    const sourceLock = await this.ports.evidence.lockSourcesExclusive(tx, [event.sourceId]);
    if (!sourceLock.ok) {
      return sourceLock;
    }
    const postRead = await this.ports.evidence.dependentsOf(tx, event.sourceId);
    if (!postRead.ok) {
      return postRead;
    }
    if (dependentSetChanged(preRead.value, postRead.value)) {
      return err(
        appError('conflict', 'a unit gained evidence from the source after the locks were taken', {
          reason: 'dependent_set_changed',
        }),
      );
    }
    const dependents = ascending(postRead.value);

    if (event.kind === 'reclassified' || event.kind === 'access_narrowed') {
      const current = await this.ports.events.currentClassification(tx, event.sourceId);
      if (!current.ok) {
        return current;
      }
      if (current.value === null) {
        return err(appError('not_found', 'the source does not exist'));
      }
      if (event.newClassification === null) {
        return err(
          appError('validation_failed', 'the event needs a new classification', {
            reason: 'classification_required',
          }),
        );
      }
      if (looserThan(event.newClassification, current.value)) {
        return err(
          appError('validation_failed', 'a source event may only narrow access', {
            reason: 'reclassification_loosens',
          }),
        );
      }
    }

    const at = toIso(this.deps.clock.now());
    const appended = await this.ports.events.append(tx, {
      sourceId: event.sourceId,
      sourceKey: source.contentHash,
      kind: event.kind,
      actor: event.actor,
      newClassification: event.newClassification,
      reason: event.reason,
      at,
    });
    if (!appended.ok) {
      return appended;
    }

    let staleUnits = 0;
    let dirtyUnits: string[] = [...dependents];
    if (event.kind === 'reclassified' || event.kind === 'access_narrowed') {
      const tightened = await this.ports.units.tighten(tx, dependents);
      if (!tightened.ok) {
        return tightened;
      }
    } else {
      const withdrawn = await this.withdraw(tx, ctx, event.sourceId, dependents, at);
      if (!withdrawn.ok) {
        return withdrawn;
      }
      staleUnits = withdrawn.value.stale.length;
      dirtyUnits = [...dirtyUnits, ...withdrawn.value.flagged];
    }

    const related = await this.ports.evidence.relationDependentsOf(tx, dependents);
    if (!related.ok) {
      return related;
    }
    const dirty = ascending([...dirtyUnits, ...related.value]);
    if (dirty.length > 0) {
      const queued = await this.ports.dirty.add(tx, dirty, 'source_event');
      if (!queued.ok) {
        return queued;
      }
    }

    await this.deps.events.append(tx, [
      createEvent(
        {
          type: 'source.event_recorded',
          aggregate: 'source',
          aggregateId: event.sourceId,
          payload: {
            workspaceId: ctx.workspaceId,
            sourceEventId: appended.value.eventId,
            sourceId: event.sourceId,
            kind: event.kind,
          },
          actor: ctx.actor,
        },
        this.deps.clock,
      ),
    ]);
    return ok({
      eventId: appended.value.eventId,
      affectedUnits: dependents.length,
      staleUnits,
    });
  }

  private validateInput(event: SourceEventInput): AppError | null {
    if (!isRecordableKind(event.kind)) {
      return appError('validation_failed', 'this source event kind cannot be recorded', {
        reason: 'kind_not_recordable',
      });
    }
    if (
      classifyUpstreamChange({
        ownerAction: event.ownerAction,
        retentionExpiry: event.retentionExpiry,
        kind: event.kind,
      }) === 'ignore'
    ) {
      return appError('validation_failed', 'an upstream retention expiry is not a deletion', {
        reason: 'retention_expiry_not_deletion',
      });
    }
    if (event.reason.trim().length === 0) {
      return appError('validation_failed', 'a source event needs a reason');
    }
    if (
      (event.kind === 'reclassified' || event.kind === 'access_narrowed') &&
      event.newClassification === null
    ) {
      return appError('validation_failed', 'the event needs a new classification', {
        reason: 'classification_required',
      });
    }
    return null;
  }

  private async loadSource(
    tx: Tx,
    ctx: UseCaseContext,
    sourceId: string,
  ): Promise<Result<SourceSnapshotV2>> {
    const loaded = await this.ports.sources.get(tx, sourceId);
    if (!loaded.ok) {
      return loaded;
    }
    if (loaded.value === null || loaded.value.workspaceId !== ctx.workspaceId) {
      return err(appError('not_found', 'the source does not exist'));
    }
    return ok(loaded.value);
  }

  private async withdraw(
    tx: Tx,
    ctx: UseCaseContext,
    sourceId: string,
    lockedUnits: readonly string[],
    at: Iso8601,
  ): Promise<Result<{ stale: readonly string[]; flagged: readonly string[] }>> {
    const touchedResult = await this.ports.evidence.withdrawForSource(tx, sourceId, at);
    if (!touchedResult.ok) {
      return touchedResult;
    }
    const touched = ascending(touchedResult.value);
    const lockedSet = new Set(lockedUnits);
    if (touched.some((unitId) => !lockedSet.has(unitId))) {
      return err(
        appError('conflict', 'a withdrawn unit was not locked', { reason: 'unit_not_locked' }),
      );
    }

    const stale: string[] = [];
    const heads = new Map<string, { unit: KnowledgeUnit; revision: StoredRevision }>();
    for (const unitId of touched) {
      const head = await this.loadHead(tx, ctx, unitId);
      if (!head.ok) {
        return head;
      }
      if (head.value === null) {
        continue;
      }
      const inputs = await this.ports.evidence.supportInputs(tx, unitId);
      if (!inputs.ok) {
        return inputs;
      }
      const live = inputs.value
        .filter((item) => !item.withdrawn && item.authorityClass !== 'synthetic')
        .map(({ flavour, ...item }) => ({
          ...item,
          weight: authorityWeight(claimTypeForFlavour(flavour), item.authorityClass) ?? 0,
        }));
      if (supportScore(live).originCount === 0) {
        stale.push(unitId);
        heads.set(unitId, head.value);
      }
    }
    if (stale.length > 0) {
      const marked = await this.ports.units.markStale(tx, stale);
      if (!marked.ok) {
        return marked;
      }
    }
    for (const unitId of stale) {
      const head = heads.get(unitId);
      if (head === undefined) {
        continue;
      }
      const candidate = buildRecheckProposal({
        id: this.deps.ids.next(),
        workspaceId: ctx.workspaceId,
        unit: head.unit,
        revision: head.revision,
        reason: 'source_withdrawn',
      });
      const staged = await this.ports.pipeline.stageDerivedInTx(tx, ctx, {
        proposal: candidate.proposal,
        originKey: candidate.origin.key,
      });
      if (!staged.ok) {
        return staged;
      }
      if (staged.value.status === 'discarded') {
        return err(
          appError('validation_failed', 'the re-verification proposal failed its checks', {
            reason: 'recheck_proposal_discarded',
            unitId,
            reasons: staged.value.reasons,
          }),
        );
      }
    }

    const tightened = await this.ports.units.tighten(tx, touched);
    if (!tightened.ok) {
      return tightened;
    }
    const retracted = await this.ports.retraction.apply(tx, ctx, {
      withdrawnSourceIds: [sourceId],
      seedUnitIds: touched,
      alreadyProposed: stale,
    });
    if (!retracted.ok) {
      return retracted;
    }
    return ok({ stale, flagged: retracted.value.flaggedForReview });
  }

  private async loadHead(
    tx: Tx,
    ctx: UseCaseContext,
    unitId: string,
  ): Promise<Result<{ unit: KnowledgeUnit; revision: StoredRevision } | null>> {
    const unit = await this.ports.unitReader.getById(tx, ctx.workspaceId, unitId);
    if (!unit.ok) {
      return unit;
    }
    if (unit.value === null) {
      return ok(null);
    }
    const revisions = await this.ports.unitReader.listRevisions(tx, ctx.workspaceId, unitId);
    if (!revisions.ok) {
      return revisions;
    }
    const revision = revisions.value[revisions.value.length - 1];
    return ok(revision === undefined ? null : { unit: unit.value, revision });
  }
}

export type PurgeResult = {
  readonly purged: true;
  readonly backupsPredatingPurge: readonly string[];
  readonly residualStores: readonly string[];
};

type PurgeLookup =
  | { readonly kind: 'row'; readonly snapshot: SourceSnapshotV2; readonly inProgress: boolean }
  | { readonly kind: 'gone'; readonly purged: boolean };

export class PrivacyPurgeService {
  private readonly deps: AppDeps;
  private readonly ports: SourceEventPorts & {
    readonly approvals: ApprovalGate;
    readonly backups: BackupLister;
  };
  private readonly events: SourceEventService;

  constructor(
    deps: AppDeps,
    ports: SourceEventPorts & { readonly approvals: ApprovalGate; readonly backups: BackupLister },
  ) {
    this.deps = deps;
    this.ports = ports;
    this.events = new SourceEventService(deps, ports);
  }

  /**
   * Step one withdraws the source and consumes the approval in one review transaction; step two
   * erases the snapshot file and deletes the source row on the privacy pool. A failure after step
   * one leaves the source withdrawn and the purge resumable without a second approval.
   */
  async purge(
    ctx: UseCaseContext,
    input: {
      readonly sourceId: string;
      readonly snapshotSha256: string;
      readonly approvalId: string | undefined;
    },
  ): Promise<Result<PurgeResult>> {
    const lookup = await this.lookup(ctx, input.sourceId, input.snapshotSha256);
    if (!lookup.ok) {
      return lookup;
    }
    if (lookup.value.kind === 'gone') {
      return lookup.value.purged
        ? ok({ purged: true, backupsPredatingPurge: [], residualStores: PURGE_RESIDUAL_STORES })
        : err(appError('not_found', 'the source does not exist'));
    }
    const { snapshot, inProgress } = lookup.value;
    if (snapshot.contentHash !== input.snapshotSha256) {
      return err(
        appError('conflict', 'the snapshot hash does not match the source', {
          reason: 'payload_hash_mismatch',
        }),
      );
    }

    let unitsAffected = 0;
    if (!inProgress) {
      const actor = canPurge(isHumanActor(ctx.actor) ? 'owner' : 'system', {
        action: PURGE_APPROVAL_ACTION,
      });
      if (!actor.ok) {
        return actor;
      }
      let stepOne = await runOrRollback(this.deps.uow, (tx) =>
        this.stepOne(tx, ctx, snapshot, input),
      );
      if (!stepOne.ok && stepOne.error.code === 'conflict') {
        stepOne = await runOrRollback(this.deps.uow, (tx) =>
          this.stepOne(tx, ctx, snapshot, input),
        );
      }
      if (!stepOne.ok) {
        return stepOne;
      }
      unitsAffected = stepOne.value.unitsAffected;
    }

    const stepTwo = await this.stepTwo(input.sourceId);
    if (!stepTwo.ok) {
      return stepTwo;
    }
    await this.announce(ctx, snapshot.contentHash, unitsAffected);
    return ok({
      purged: true,
      backupsPredatingPurge: await this.backupsBefore(toIso(this.deps.clock.now())),
      residualStores: PURGE_RESIDUAL_STORES,
    });
  }

  /** Finishes every purge whose approval was consumed but whose row is still present. */
  async resumePending(
    ctx: UseCaseContext,
    input: { readonly limit?: number },
  ): Promise<Result<{ resumed: number; failed: number }>> {
    const limit = input.limit ?? DEFAULT_PURGE_RESUME_LIMIT;
    const pending = await this.deps.uow.read((tx) => this.ports.purge.listPending(tx, limit));
    if (!pending.ok) {
      return pending;
    }
    let resumed = 0;
    let failed = 0;
    for (const item of pending.value) {
      const done = await this.stepTwo(item.sourceId);
      if (!done.ok) {
        failed += 1;
        this.deps.logger.warn('purge_resume_failed', {
          sourceId: item.sourceId,
          code: done.error.code,
          ...(done.error.details ?? {}),
        });
        continue;
      }
      await this.announce(ctx, item.snapshotSha256, 0);
      resumed += 1;
    }
    return ok({ resumed, failed });
  }

  private lookup(
    ctx: UseCaseContext,
    sourceId: string,
    snapshotSha256: string,
  ): Promise<Result<PurgeLookup>> {
    return this.deps.uow.read(async (tx): Promise<Result<PurgeLookup>> => {
      const loaded = await this.ports.sources.get(tx, sourceId);
      if (!loaded.ok) {
        return loaded;
      }
      if (loaded.value !== null && loaded.value.workspaceId === ctx.workspaceId) {
        const inProgress = await this.ports.events.hasPurgedFor(tx, sourceId);
        if (!inProgress.ok) {
          return inProgress;
        }
        return ok({ kind: 'row', snapshot: loaded.value, inProgress: inProgress.value });
      }
      const purged = await this.ports.events.hasKind(tx, snapshotSha256, 'purged');
      if (!purged.ok) {
        return purged;
      }
      return ok({ kind: 'gone', purged: purged.value });
    });
  }

  private async stepOne(
    tx: Tx,
    ctx: UseCaseContext,
    snapshot: SourceSnapshotV2,
    input: {
      readonly sourceId: string;
      readonly snapshotSha256: string;
      readonly approvalId: string | undefined;
    },
  ): Promise<Result<{ unitsAffected: number }>> {
    const consumed = await this.ports.approvals.consume(tx, {
      approvalId:
        input.approvalId === undefined || input.approvalId.trim().length === 0
          ? undefined
          : input.approvalId,
      action: PURGE_APPROVAL_ACTION,
      payload: { sourceId: input.sourceId, snapshotSha256: input.snapshotSha256 },
    });
    if (!consumed.ok) {
      return consumed;
    }
    const live = await this.ports.evidence.hasLiveEvidence(tx, input.sourceId);
    if (!live.ok) {
      return live;
    }
    let unitsAffected = 0;
    if (live.value) {
      const withdrawn = await this.events.recordInTx(tx, ctx, {
        sourceId: input.sourceId,
        kind: 'deleted',
        actor: 'owner',
        ownerAction: true,
        retentionExpiry: false,
        newClassification: null,
        reason: 'privacy purge',
      });
      if (!withdrawn.ok) {
        return withdrawn;
      }
      unitsAffected = withdrawn.value.affectedUnits;
    }
    const appended = await this.ports.events.append(tx, {
      sourceId: input.sourceId,
      sourceKey: snapshot.contentHash,
      kind: 'purged',
      actor: 'owner',
      newClassification: null,
      reason: 'privacy purge',
      at: toIso(this.deps.clock.now()),
    });
    if (!appended.ok) {
      return appended;
    }
    return ok({ unitsAffected });
  }

  private async stepTwo(sourceId: string): Promise<Result<void>> {
    const erased = await this.ports.files.erase(sourceId);
    if (!erased.ok) {
      const details = erased.error.details ?? {};
      return err(
        appError('external_failed', 'the snapshot file could not be erased', {
          ...details,
          path: typeof details['path'] === 'string' ? details['path'] : sourceId,
          sourceId,
        }),
      );
    }
    return this.ports.privacyUow.run((tx) => this.ports.purge.deleteSource(tx, sourceId));
  }

  private async announce(
    ctx: UseCaseContext,
    sourceKey: string,
    unitsAffected: number,
  ): Promise<void> {
    try {
      await this.deps.uow.run((tx) =>
        this.deps.events.append(tx, [
          createEvent(
            {
              type: 'source.purged',
              aggregate: 'source',
              aggregateId: sourceKey,
              payload: { workspaceId: ctx.workspaceId, sourceKey, unitsAffected },
              actor: ctx.actor,
            },
            this.deps.clock,
          ),
        ]),
      );
    } catch (error) {
      this.deps.logger.warn('purge_announce_failed', {
        reason: error instanceof Error ? error.message : 'unknown',
      });
    }
  }

  private async backupsBefore(purgedAt: string): Promise<readonly string[]> {
    const listed = await this.ports.backups.list();
    if (!listed.ok) {
      this.deps.logger.warn('backup_list_unavailable', { code: listed.error.code });
      return [];
    }
    const purgedMs = Date.parse(purgedAt);
    return listed.value
      .filter((backup) => Date.parse(backup.createdAt) < purgedMs)
      .map((backup) => backup.id)
      .sort();
  }
}
