// SPDX-License-Identifier: Apache-2.0
// Staged changesets: the regression gate, publish, revert, abandon and the mirror catch-up.

import type { AppDeps, ApprovalGate, SettingsReader, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  canPublish as canPublishVerdict,
  evaluateGate,
  isHumanActor,
  type Classification,
} from '@ambrosio/domain-knowledge';
import {
  appError,
  createEvent,
  err,
  ok,
  toIso,
  type AppError,
  type IdGenerator,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';

import type { MirrorPublisher } from './mirror';
import type { ReviewWritePort } from './ports/accept';
import type {
  AcceptanceFileSource,
  ChangesetProposalOp,
  ChangesetRepository,
  GateScope,
  GateVerdictName,
  ModelProfileAvailability,
  ProbeRunner,
} from './ports/changesets';
import type {
  ProposalRepository,
  StoredEvidence,
  StoredRevision,
  UnitRepository,
} from './ports/knowledge';
import { runOrRollback } from './tx-abort';

/** One lease covers ten minutes of probing; the runner renews it while it makes progress. */
export const GATE_LEASE_MS = 600_000;
/** A single model or judge call that exceeds this counts as a failed call. */
export const GATE_CALL_TIMEOUT_MS = 120_000;
/** The oldest staged changeset older than this raises the backlog warning. */
export const GATE_BACKLOG_MS = 24 * 60 * 60 * 1000;
/** An override reason longer than this is refused. */
export const OVERRIDE_REASON_MAX_CHARS = 2000;

export type ChangesetPorts = {
  readonly changesets: ChangesetRepository;
  readonly review: ReviewWritePort;
  readonly units: UnitRepository;
  readonly proposals: Pick<ProposalRepository, 'reopenForChangeset'>;
  readonly probes: ProbeRunner;
  readonly acceptance: AcceptanceFileSource;
  readonly settings: SettingsReader;
  readonly approvals: ApprovalGate;
  readonly mirror: Pick<MirrorPublisher, 'publish'>;
  readonly profiles: ModelProfileAvailability;
};

export type GateOutcome = {
  readonly verdict: GateVerdictName | 'skipped_lease_held';
  readonly reasons: readonly string[];
  readonly warnings: readonly string[];
};

export type GateAndPublishOutcome = {
  readonly verdict: GateVerdictName | 'skipped_lease_held';
  readonly watermark: number | null;
  readonly warnings: readonly string[];
};

export type PublishOverride = { readonly approvalId: string; readonly reason: string };

export type RevertOutcome = {
  readonly restored: readonly { readonly unitId: string; readonly rev: number }[];
  readonly warnings: readonly string[];
  readonly unsupportedUnitIds: readonly string[];
};

export type MirrorPendingOutcome = {
  readonly written: number;
  readonly failed: number;
  readonly writtenWatermark: number;
  readonly currentWatermark: number;
};

export const RESTORE_DEPRECATED_WARNING = 'restore_deprecated_unsupported';

export type RestoringRevisionInput = {
  readonly id: string;
  readonly ids: IdGenerator;
  readonly changesetId: string;
  /** The revision the changeset wrote. */
  readonly reverted: StoredRevision;
  /** The published revision the reverted one was written on top of; null for the first revision. */
  readonly parent: StoredRevision | null;
  readonly parentEvidence: readonly StoredEvidence[];
  readonly revertedEvidence: readonly StoredEvidence[];
  readonly rev: number;
  readonly parentRevisionId: string | null;
  readonly owner: string;
  readonly at: Iso8601;
};

/**
 * Builds the revision that returns a unit to the state before a changeset. Content, state and the
 * live evidence rows come from the parent of the reverted revision; a first revision has no parent,
 * so its own content is copied with the deprecated status. The actor and the reviewer are the
 * reverting owner, so the reviewer rule holds whatever origin the content has.
 */
export function buildRestoringRevision(input: RestoringRevisionInput): {
  readonly revision: StoredRevision;
  readonly evidence: readonly StoredEvidence[];
} {
  const source = input.parent ?? input.reverted;
  const sourceEvidence = input.parent === null ? input.revertedEvidence : input.parentEvidence;
  const revision: StoredRevision = Object.freeze({
    id: input.id,
    unitId: input.reverted.unitId,
    rev: input.rev,
    schemaId: source.schemaId,
    body: source.body,
    statement: source.statement,
    humanStatement: source.humanStatement,
    machineStatement: source.machineStatement,
    origin: source.origin,
    actor: input.owner,
    runId: null,
    blueprintVersion: null,
    model: null,
    changeKind: 'restore' as const,
    changeReason: `revert of changeset ${input.changesetId}`,
    parentRevId: input.parentRevisionId,
    reviewStatus: 'accepted' as const,
    reviewedBy: input.owner,
    reviewedAt: input.at,
    createdAt: input.at,
    changesetId: null,
    restoresChangesetId: input.changesetId,
    unitStatus: input.parent === null ? ('deprecated' as const) : source.unitStatus,
    supersededBy: input.parent === null ? null : source.supersededBy,
    humanConfirmed: source.humanConfirmed,
    validFrom: source.validFrom,
    validTo: source.validTo,
    validFromPrecision: source.validFromPrecision,
    validToPrecision: source.validToPrecision,
  });
  const evidence = sourceEvidence
    .filter((row) => row.withdrawnAt === null)
    .map((row) =>
      Object.freeze({
        ...row,
        id: input.ids.next(),
        revisionId: revision.id,
      }),
    );
  return { revision, evidence };
}

function followUpDeprecation(
  restoring: StoredRevision,
  evidence: readonly StoredEvidence[],
  ids: IdGenerator,
  id: string,
  at: Iso8601,
): { readonly revision: StoredRevision; readonly evidence: readonly StoredEvidence[] } {
  const revision: StoredRevision = Object.freeze({
    ...restoring,
    id,
    rev: restoring.rev + 1,
    changeKind: 'deprecate' as const,
    changeReason: 'restored content has no live support',
    parentRevId: restoring.id,
    createdAt: at,
    reviewedAt: at,
    unitStatus: 'deprecated' as const,
    supersededBy: null,
  });
  return {
    revision,
    evidence: evidence.map((row) =>
      Object.freeze({ ...row, id: ids.next(), revisionId: revision.id }),
    ),
  };
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function isCorroborateOnly(ops: readonly ChangesetProposalOp[]): boolean {
  return ops.length > 0 && ops.every((op) => op === 'CORROBORATE');
}

export class ChangesetService {
  private readonly deps: AppDeps;
  private readonly ports: ChangesetPorts;

  constructor(deps: AppDeps, ports: ChangesetPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async stageAccepted(
    tx: Tx,
    input: {
      readonly batchHash: string;
      readonly proposalIds: readonly string[];
      readonly actor: string;
    },
  ): Promise<Result<{ readonly changesetId: string }>> {
    const id = this.deps.ids.next();
    const created = await this.ports.changesets.createStaged(tx, {
      id,
      batchHash: input.batchHash,
      proposalIds: [...input.proposalIds],
      stagedAt: toIso(this.deps.clock.now()),
      stagedBy: input.actor,
    });
    if (!created.ok) {
      return created;
    }
    return ok({ changesetId: id });
  }

  async gate(ctx: UseCaseContext, changesetId: string): Promise<Result<GateOutcome>> {
    const qualityMode = this.ports.settings.get('gate.qualityMode');
    const netRegressionLimit = this.ports.settings.get('gate.netRegressionLimit');
    if (!Number.isInteger(netRegressionLimit) || netRegressionLimit >= 0) {
      return err(
        appError('validation_failed', 'the net regression limit must be a negative integer', {
          setting: 'gate.netRegressionLimit',
        }),
      );
    }
    const now = this.deps.clock.now();
    const inspected = await this.deps.uow.read(async (tx) => {
      const row = await this.ports.changesets.get(tx, changesetId);
      if (!row.ok) {
        return row;
      }
      if (row.value === null) {
        return err(appError('not_found', 'changeset not found'));
      }
      const ops = await this.ports.changesets.proposalOps(tx, changesetId);
      if (!ops.ok) {
        return ops;
      }
      const watermark = await this.ports.changesets.currentWatermark(tx);
      if (!watermark.ok) {
        return watermark;
      }
      const pending = await this.ports.changesets.listPendingPublish(tx, 1);
      if (!pending.ok) {
        return pending;
      }
      let oldestStagedAt: Iso8601 | null = null;
      const oldestId = pending.value[0];
      if (oldestId !== undefined) {
        const oldest = await this.ports.changesets.get(tx, oldestId);
        if (!oldest.ok) {
          return oldest;
        }
        oldestStagedAt = oldest.value?.stagedAt ?? null;
      }
      return ok({
        row: row.value,
        ops: ops.value,
        watermark: watermark.value,
        oldestStagedAt,
      });
    });
    if (!inspected.ok) {
      return inspected;
    }
    const { row, ops, watermark, oldestStagedAt } = inspected.value;
    if (row.gateVerdict !== null) {
      return ok({ verdict: row.gateVerdict, reasons: [], warnings: [] });
    }
    if (row.status !== 'staged') {
      return err(
        appError('conflict', 'only a staged changeset can be gated', {
          reason: 'changeset_not_staged',
          status: row.status,
        }),
      );
    }

    const warnings: string[] = [];
    if (
      oldestStagedAt !== null &&
      now.getTime() - new Date(oldestStagedAt).getTime() > GATE_BACKLOG_MS
    ) {
      warnings.push('gate_backlog');
    }

    const acceptance = await this.ports.acceptance.current();
    if (!acceptance.ok) {
      return acceptance;
    }
    const profile = await this.ports.profiles.check();
    if (!profile.ok) {
      return profile;
    }
    const decision = this.chooseScope({
      qualityMode,
      probeSetPresent: acceptance.value !== null,
      usable: profile.value.usable,
      allLocal: profile.value.allLocal,
      corroborateOnly: isCorroborateOnly(ops),
    });
    warnings.push(...decision.warnings);
    if (decision.scope === 'unavailable') {
      return err(
        appError('unavailable', 'the gate cannot run and the changeset stays staged', {
          warnings,
        }),
      );
    }
    const scope = decision.scope;

    const lease = await runOrRollback(this.deps.uow, (tx) =>
      this.ports.changesets.claimGate(tx, changesetId, {
        until: toIso(new Date(now.getTime() + GATE_LEASE_MS)),
        now: toIso(now),
      }),
    );
    if (!lease.ok) {
      return lease;
    }
    if (lease.value === null) {
      return ok({ verdict: 'skipped_lease_held', reasons: [], warnings });
    }
    const token = lease.value.token;

    const run = await this.ports.probes.run(ctx, {
      changesetId,
      acceptanceFileVersion: acceptance.value?.version ?? null,
      scope,
      repeats: scope === 'full' ? 3 : 1,
      profileId: scope === 'static' ? null : profile.value.profileId,
      watermark,
      warnings,
      lease: {
        leaseMs: GATE_LEASE_MS,
        callTimeoutMs: GATE_CALL_TIMEOUT_MS,
        renew: () => this.renewLease(changesetId, token),
      },
    });
    if (!run.ok) {
      if (run.error.code === 'unavailable') {
        return run;
      }
      return err(
        appError('unavailable', 'the gate probes failed and the changeset stays staged', {
          cause: run.error.code,
          warnings,
        }),
      );
    }

    const evaluated = evaluateGate(run.value.report, qualityMode, netRegressionLimit);
    warnings.push(...evaluated.shadowWarnings);
    const recorded = await runOrRollback(this.deps.uow, (tx) =>
      this.ports.changesets.recordGate(tx, changesetId, {
        token,
        gateRunId: run.value.runId,
        verdict: evaluated.verdict,
        jevMinConf: run.value.judgeMinConfidence,
      }),
    );
    if (!recorded.ok) {
      return recorded;
    }
    return ok({ verdict: evaluated.verdict, reasons: evaluated.reasons, warnings });
  }

  async gateAndPublish(
    ctx: UseCaseContext,
    changesetId: string,
  ): Promise<Result<GateAndPublishOutcome>> {
    const gated = await this.gate(ctx, changesetId);
    if (!gated.ok) {
      return gated;
    }
    const { verdict, warnings } = gated.value;
    if (verdict !== 'pass') {
      return ok({ verdict, watermark: null, warnings });
    }
    const published = await this.publish(ctx, { changesetId });
    if (!published.ok) {
      return published;
    }
    return ok({ verdict, watermark: published.value.watermark, warnings });
  }

  async gatePending(
    ctx: UseCaseContext,
    input: { readonly limit: number },
  ): Promise<Result<{ readonly attempted: number; readonly published: number }>> {
    const listed = await this.deps.uow.read((tx) =>
      this.ports.changesets.listPendingPublish(tx, input.limit),
    );
    if (!listed.ok) {
      return listed;
    }
    let attempted = 0;
    let published = 0;
    for (const changesetId of listed.value) {
      attempted += 1;
      const outcome = await this.gateAndPublish(ctx, changesetId);
      if (!outcome.ok) {
        this.deps.logger.warn('changeset gate attempt failed', {
          changesetId,
          code: outcome.error.code,
        });
        continue;
      }
      if (outcome.value.watermark !== null) {
        published += 1;
      }
    }
    return ok({ attempted, published });
  }

  async abandon(
    ctx: UseCaseContext,
    input: { readonly changesetId: string; readonly reason: string },
  ): Promise<Result<void>> {
    if (!isHumanActor(ctx.actor)) {
      return err(appError('forbidden', 'abandoning a changeset requires a human actor'));
    }
    if (input.reason.trim().length === 0) {
      return err(appError('validation_failed', 'an abandon reason is required'));
    }
    return runOrRollback(this.deps.uow, async (tx) => {
      const abandoned = await this.ports.changesets.abandon(tx, input.changesetId, {
        at: toIso(this.deps.clock.now()),
        reason: input.reason,
      });
      if (!abandoned.ok) {
        return abandoned;
      }
      return this.ports.proposals.reopenForChangeset(tx, input.changesetId);
    });
  }

  async canPublish(
    ctx: UseCaseContext,
    input: { readonly changesetId: string; readonly override?: PublishOverride },
  ): Promise<Result<void>> {
    void ctx;
    const row = await this.deps.uow.read((tx) => this.ports.changesets.get(tx, input.changesetId));
    if (!row.ok) {
      return row;
    }
    if (row.value === null) {
      return err(appError('not_found', 'changeset not found'));
    }
    if (row.value.gateVerdict === null) {
      return err(
        appError('precondition_failed', 'the changeset has not been gated', {
          reason: 'gate_pending',
        }),
      );
    }
    return this.checkVerdict(row.value.gateVerdict, input.override);
  }

  async publish(
    ctx: UseCaseContext,
    input: { readonly changesetId: string; readonly override?: PublishOverride },
  ): Promise<Result<{ readonly watermark: number }>> {
    if (input.override !== undefined && !isHumanActor(ctx.actor)) {
      return err(appError('forbidden', 'a quality override requires a human actor'));
    }
    let row = await this.deps.uow.read((tx) => this.ports.changesets.get(tx, input.changesetId));
    if (!row.ok) {
      return row;
    }
    if (row.value === null) {
      return err(appError('not_found', 'changeset not found'));
    }
    if (row.value.gateVerdict === null) {
      const gated = await this.gate(ctx, input.changesetId);
      if (!gated.ok) {
        return gated;
      }
      if (gated.value.verdict === 'skipped_lease_held') {
        return err(
          appError('conflict', 'another caller is gating the changeset', {
            reason: 'gate_lease_held',
          }),
        );
      }
      row = await this.deps.uow.read((tx) => this.ports.changesets.get(tx, input.changesetId));
      if (!row.ok) {
        return row;
      }
      if (row.value === null) {
        return err(appError('not_found', 'changeset not found'));
      }
    }
    const verdict = row.value.gateVerdict;
    if (verdict === null) {
      return err(appError('precondition_failed', 'the changeset has not been gated'));
    }
    if (row.value.status !== 'staged' && row.value.status !== 'blocked') {
      return err(
        appError('conflict', 'only a staged or blocked changeset can be published', {
          reason: 'changeset_not_publishable',
          status: row.value.status,
        }),
      );
    }
    const allowed = this.checkVerdict(verdict, input.override);
    if (!allowed.ok) {
      return allowed;
    }

    const published = await runOrRollback(this.deps.uow, (tx) =>
      this.publishInTx(tx, ctx, input.changesetId, input.override),
    );
    if (!published.ok) {
      const code = publishErrorCode(published.error);
      if (code !== null) {
        const recorded = await runOrRollback(this.deps.uow, (tx) =>
          this.ports.changesets.recordPublishError(tx, input.changesetId, code),
        );
        if (!recorded.ok) {
          return recorded;
        }
      }
      return published;
    }
    return published;
  }

  async revert(ctx: UseCaseContext, changesetId: string): Promise<Result<RevertOutcome>> {
    if (!isHumanActor(ctx.actor)) {
      return err(appError('forbidden', 'reverting a changeset requires a human actor'));
    }
    return runOrRollback(this.deps.uow, (tx) => this.revertInTx(tx, ctx, changesetId));
  }

  async raiseUnitClassification(
    ctx: UseCaseContext,
    input: {
      readonly unitId: string;
      readonly classification: Classification;
      readonly reason: string;
    },
  ): Promise<Result<{ readonly effectiveClassification: Classification }>> {
    if (!isHumanActor(ctx.actor)) {
      return err(appError('forbidden', 'raising a classification requires a human actor'));
    }
    if (input.reason.trim().length === 0) {
      return err(appError('validation_failed', 'a reason is required'));
    }
    return runOrRollback(this.deps.uow, async (tx) => {
      const locked = await this.ports.review.lockUnitForUpdate(tx, input.unitId);
      if (!locked.ok) {
        return locked;
      }
      if (locked.value === null) {
        return err(appError('not_found', 'unit not found'));
      }
      const before = locked.value.identity.classification;
      const raised = await this.ports.review.raiseUnitClassification(
        tx,
        input.unitId,
        input.classification,
      );
      if (!raised.ok) {
        return raised;
      }
      await this.deps.events.append(tx, [
        createEvent(
          {
            type: 'unit.classification_raised',
            aggregate: 'knowledge_unit',
            aggregateId: input.unitId,
            payload: {
              workspaceId: ctx.workspaceId,
              unitKey: locked.value.key,
              from: toEventClassification(before),
              to: input.classification,
              reason: input.reason,
            },
            actor: ctx.actor,
          },
          this.deps.clock,
        ),
      ]);
      return ok({ effectiveClassification: input.classification });
    });
  }

  async mirrorPending(ctx: UseCaseContext, limit: number): Promise<Result<MirrorPendingOutcome>> {
    const backlog = await this.deps.uow.read((tx) =>
      this.ports.changesets.mirrorBacklog(tx, { limit }),
    );
    if (!backlog.ok) {
      return backlog;
    }
    let written = 0;
    let failed = 0;
    for (const entry of backlog.value) {
      const revisionIds = await this.deps.uow.read((tx) =>
        this.revisionIdsForMirror(tx, ctx, entry.changesetId, entry.kind),
      );
      if (!revisionIds.ok) {
        return revisionIds;
      }
      const mirrored = await this.ports.mirror.publish(ctx, revisionIds.value, {
        watermark: entry.watermark,
        kind: entry.kind,
      });
      if (!mirrored.ok) {
        failed += 1;
        break;
      }
      const advanced = await runOrRollback(this.deps.uow, (tx) =>
        this.ports.changesets.setWrittenWatermark(tx, entry.watermark),
      );
      if (!advanced.ok) {
        return advanced;
      }
      written += 1;
    }
    const marks = await this.deps.uow.read(async (tx) => {
      const writtenWatermark = await this.ports.changesets.writtenWatermark(tx);
      if (!writtenWatermark.ok) {
        return writtenWatermark;
      }
      const currentWatermark = await this.ports.changesets.currentWatermark(tx);
      if (!currentWatermark.ok) {
        return currentWatermark;
      }
      return ok({
        writtenWatermark: writtenWatermark.value,
        currentWatermark: currentWatermark.value,
      });
    });
    if (!marks.ok) {
      return marks;
    }
    return ok({ written, failed, ...marks.value });
  }

  async currentWatermark(ctx: UseCaseContext): Promise<Result<number>> {
    void ctx;
    return this.deps.uow.read((tx) => this.ports.changesets.currentWatermark(tx));
  }

  private chooseScope(input: {
    readonly qualityMode: 'shadow' | 'enforce';
    readonly probeSetPresent: boolean;
    readonly usable: boolean;
    readonly allLocal: boolean;
    readonly corroborateOnly: boolean;
  }): { readonly scope: GateScope | 'unavailable'; readonly warnings: readonly string[] } {
    if (!input.probeSetPresent) {
      if (input.qualityMode === 'enforce') {
        return { scope: 'unavailable', warnings: ['no_probe_set'] };
      }
      return { scope: 'static', warnings: ['no_probe_set'] };
    }
    if (!input.usable) {
      if (input.qualityMode === 'enforce') {
        return { scope: 'unavailable', warnings: ['gate_profile_unavailable'] };
      }
      return { scope: 'static', warnings: ['gate_profile_unavailable'] };
    }
    if (input.qualityMode === 'shadow') {
      if (!input.allLocal) {
        return { scope: 'static', warnings: ['gate_remote_profiles_skipped'] };
      }
      return { scope: input.corroborateOnly ? 'static' : 'safety', warnings: [] };
    }
    return { scope: input.corroborateOnly ? 'safety' : 'full', warnings: [] };
  }

  private async renewLease(changesetId: string, token: string): Promise<Result<boolean>> {
    const now = this.deps.clock.now();
    return runOrRollback(this.deps.uow, (tx) =>
      this.ports.changesets.renewGate(tx, changesetId, {
        token,
        until: toIso(new Date(now.getTime() + GATE_LEASE_MS)),
        now: toIso(now),
      }),
    );
  }

  private checkVerdict(
    verdict: GateVerdictName,
    override: PublishOverride | undefined,
  ): Result<void> {
    const allowed = canPublishVerdict(
      verdict,
      override === undefined ? null : { approvalConsumed: true, reason: override.reason },
    );
    if (!allowed.ok) {
      return allowed;
    }
    if (override !== undefined && override.reason.trim().length > OVERRIDE_REASON_MAX_CHARS) {
      return err(
        appError('validation_failed', 'the override reason is too long', {
          maxChars: OVERRIDE_REASON_MAX_CHARS,
        }),
      );
    }
    return ok(undefined);
  }

  private async lockChangesetUnits(
    tx: Tx,
    ctx: UseCaseContext,
    unitIds: readonly string[],
    revisionIds: readonly string[],
  ): Promise<Result<void>> {
    for (const unitId of unitIds) {
      const locked = await this.ports.review.lockUnitForUpdate(tx, unitId);
      if (!locked.ok) {
        return locked;
      }
      if (locked.value === null) {
        return err(appError('not_found', 'a unit of the changeset no longer exists', { unitId }));
      }
    }
    const sourceIds: string[] = [];
    for (const revisionId of revisionIds) {
      const evidence = await this.ports.units.listEvidenceForRevision(
        tx,
        ctx.workspaceId,
        revisionId,
        { includeWithdrawn: true },
      );
      if (!evidence.ok) {
        return evidence;
      }
      sourceIds.push(...evidence.value.map((row) => row.sourceId));
    }
    return this.ports.review.lockSourcesShared(tx, sortedUnique(sourceIds));
  }

  private async publishInTx(
    tx: Tx,
    ctx: UseCaseContext,
    changesetId: string,
    override: PublishOverride | undefined,
  ): Promise<Result<{ readonly watermark: number }>> {
    const { changesets, units } = this.ports;
    const lockedOrder = await changesets.lockPublishOrder(tx);
    if (!lockedOrder.ok) {
      return lockedOrder;
    }
    const row = await changesets.get(tx, changesetId);
    if (!row.ok) {
      return row;
    }
    if (row.value === null) {
      return err(appError('not_found', 'changeset not found'));
    }
    const verdict = row.value.gateVerdict;
    const from = row.value.status;
    if ((from !== 'staged' && from !== 'blocked') || verdict === null) {
      return err(
        appError('conflict', 'only a staged or blocked changeset with a verdict can be published', {
          reason: 'changeset_not_publishable',
          status: from,
        }),
      );
    }
    const refs = await changesets.revisionsOf(tx, changesetId);
    if (!refs.ok) {
      return refs;
    }
    const unitIds = sortedUnique(refs.value.map((ref) => ref.unitId));
    const locks = await this.lockChangesetUnits(
      tx,
      ctx,
      unitIds,
      refs.value.map((ref) => ref.revisionId),
    );
    if (!locks.ok) {
      return locks;
    }
    for (const ref of refs.value) {
      const latest = await changesets.latestVisibleRevisionId(tx, ref.unitId);
      if (!latest.ok) {
        return latest;
      }
      if (latest.value !== ref.parentRevisionId) {
        return err(
          appError('base_revision_changed', 'a unit changed after the changeset was staged', {
            unitId: ref.unitId,
            expected: ref.parentRevisionId,
            actual: latest.value,
          }),
        );
      }
    }
    const unsupported = await changesets.revisionsWithoutLiveSupport(tx, changesetId);
    if (!unsupported.ok) {
      return unsupported;
    }
    if (unsupported.value.length > 0) {
      return err(
        appError('conflict', 'the support of a staged revision was withdrawn', {
          reason: 'support_withdrawn',
          revisionIds: unsupported.value,
        }),
      );
    }
    const overriding = override !== undefined && verdict === 'quality_block';
    if (overriding) {
      const consumed = await this.ports.approvals.consume(tx, {
        approvalId: override.approvalId,
        action: 'changeset.override_quality',
        payload: { changesetId, batchHash: row.value.batchHash, reason: override.reason },
      });
      if (!consumed.ok) {
        return consumed;
      }
      const allowed = canPublishVerdict(verdict, {
        approvalConsumed: true,
        reason: override.reason,
      });
      if (!allowed.ok) {
        return allowed;
      }
    }
    const result = await changesets.publish(tx, changesetId, from, {
      at: toIso(this.deps.clock.now()),
      ...(overriding
        ? { overrideReason: override.reason, overrideApprovalId: override.approvalId }
        : {}),
    });
    if (!result.ok) {
      return result;
    }
    const synced = await changesets.syncUnitState(tx, unitIds);
    if (!synced.ok) {
      return synced;
    }
    const events = [];
    for (const ref of refs.value) {
      const unit = await units.getById(tx, ctx.workspaceId, ref.unitId);
      if (!unit.ok) {
        return unit;
      }
      events.push(
        createEvent(
          {
            type: 'ku.revised',
            aggregate: 'knowledge_unit',
            aggregateId: ref.unitId,
            payload: {
              workspaceId: ctx.workspaceId,
              unitId: ref.unitId,
              unitKey: unit.value?.key ?? '',
              rev: ref.rev,
              revisionId: ref.revisionId,
              scope: unit.value?.scope ?? null,
              classification: unit.value?.classification ?? null,
            },
            actor: ctx.actor,
          },
          this.deps.clock,
        ),
      );
    }
    events.push(
      createEvent(
        {
          type: 'changeset.published',
          aggregate: 'changeset',
          aggregateId: changesetId,
          payload: {
            workspaceId: ctx.workspaceId,
            changesetId,
            watermark: result.value.watermark,
            batchHash: row.value.batchHash,
            overridden: overriding,
          },
          actor: ctx.actor,
        },
        this.deps.clock,
      ),
    );
    await this.deps.events.append(tx, events);
    return ok({ watermark: result.value.watermark });
  }

  private async revertInTx(
    tx: Tx,
    ctx: UseCaseContext,
    changesetId: string,
  ): Promise<Result<RevertOutcome>> {
    const { changesets, units } = this.ports;
    const lockedOrder = await changesets.lockPublishOrder(tx);
    if (!lockedOrder.ok) {
      return lockedOrder;
    }
    const row = await changesets.get(tx, changesetId);
    if (!row.ok) {
      return row;
    }
    if (row.value === null) {
      return err(appError('not_found', 'changeset not found'));
    }
    if (row.value.status !== 'published') {
      return err(
        appError('conflict', 'only a published changeset can be reverted', {
          reason: 'changeset_not_published',
          status: row.value.status,
        }),
      );
    }
    const later = await changesets.laterPublishedChangesetTouching(tx, changesetId);
    if (!later.ok) {
      return later;
    }
    if (later.value.length > 0) {
      return err(
        appError('conflict', 'later changesets touch the same units', {
          reason: 'later_changes_exist',
          changesetIds: later.value,
        }),
      );
    }
    const refs = await changesets.revisionsOf(tx, changesetId);
    if (!refs.ok) {
      return refs;
    }
    const ordered = [...refs.value].sort((a, b) =>
      a.unitId < b.unitId ? -1 : a.unitId > b.unitId ? 1 : a.rev - b.rev,
    );
    const unitIds = sortedUnique(ordered.map((ref) => ref.unitId));
    const staged = await changesets.unitsWithStagedRevision(tx, unitIds);
    if (!staged.ok) {
      return staged;
    }
    if (staged.value.length > 0) {
      return err(
        appError('changeset_pending', 'a unit of the changeset has a staged revision', {
          unitIds: staged.value,
        }),
      );
    }

    const copySources: string[] = [];
    for (const ref of ordered) {
      copySources.push(ref.parentRevisionId ?? ref.revisionId);
    }
    const locks = await this.lockChangesetUnits(tx, ctx, unitIds, copySources);
    if (!locks.ok) {
      return locks;
    }

    const owner = ctx.actor;
    const at = toIso(this.deps.clock.now());
    const inserted: StoredRevision[] = [];
    const restoringIds = new Set<string>();
    const evidenceByRevision = new Map<string, readonly StoredEvidence[]>();
    for (const ref of ordered) {
      const reverted = await units.getRevisionById(tx, ctx.workspaceId, ref.revisionId);
      if (!reverted.ok) {
        return reverted;
      }
      if (reverted.value === null) {
        return err(appError('invariant_violated', 'a revision of the changeset is missing'));
      }
      let parent: StoredRevision | null = null;
      let parentEvidence: readonly StoredEvidence[] = [];
      if (ref.parentRevisionId !== null) {
        const loaded = await units.getRevisionById(tx, ctx.workspaceId, ref.parentRevisionId);
        if (!loaded.ok) {
          return loaded;
        }
        parent = loaded.value;
        if (parent === null) {
          return err(appError('invariant_violated', 'the parent revision is missing'));
        }
        const rows = await this.liveEvidence(tx, ctx, parent.id);
        if (!rows.ok) {
          return rows;
        }
        parentEvidence = rows.value;
      }
      const revertedEvidence = await this.liveEvidence(tx, ctx, reverted.value.id);
      if (!revertedEvidence.ok) {
        return revertedEvidence;
      }
      const highest = await units.maxRev(tx, ref.unitId);
      if (!highest.ok) {
        return highest;
      }
      const latest = await changesets.latestVisibleRevisionId(tx, ref.unitId);
      if (!latest.ok) {
        return latest;
      }
      const built = buildRestoringRevision({
        id: this.deps.ids.next(),
        ids: this.deps.ids,
        changesetId,
        reverted: reverted.value,
        parent,
        parentEvidence,
        revertedEvidence: revertedEvidence.value,
        rev: highest.value + 1,
        parentRevisionId: latest.value,
        owner,
        at,
      });
      await units.insertRevision(tx, built.revision);
      for (const evidence of built.evidence) {
        await units.insertEvidence(tx, evidence);
      }
      inserted.push(built.revision);
      restoringIds.add(built.revision.id);
      evidenceByRevision.set(built.revision.id, built.evidence);
    }

    const unsupported = await changesets.revisionsWithoutLiveSupport(tx, changesetId);
    if (!unsupported.ok) {
      return unsupported;
    }
    const flagged = new Set(unsupported.value.filter((id) => restoringIds.has(id)));
    const finalRevs = new Map<string, number>();
    const unsupportedUnitIds: string[] = [];
    for (const revision of [...inserted]) {
      let last = revision;
      if (flagged.has(revision.id)) {
        const followUp = followUpDeprecation(
          revision,
          evidenceByRevision.get(revision.id) ?? [],
          this.deps.ids,
          this.deps.ids.next(),
          at,
        );
        await units.insertRevision(tx, followUp.revision);
        for (const evidence of followUp.evidence) {
          await units.insertEvidence(tx, evidence);
        }
        inserted.push(followUp.revision);
        unsupportedUnitIds.push(revision.unitId);
        last = followUp.revision;
      }
      finalRevs.set(revision.unitId, last.rev);
    }

    const reverted = await changesets.markReverted(tx, changesetId, at);
    if (!reverted.ok) {
      return reverted;
    }
    const synced = await changesets.syncUnitState(tx, unitIds);
    if (!synced.ok) {
      return synced;
    }

    const events = [];
    for (const revision of inserted) {
      const unit = await units.getById(tx, ctx.workspaceId, revision.unitId);
      if (!unit.ok) {
        return unit;
      }
      events.push(
        createEvent(
          {
            type: 'ku.revised',
            aggregate: 'knowledge_unit',
            aggregateId: revision.unitId,
            payload: {
              workspaceId: ctx.workspaceId,
              unitId: revision.unitId,
              unitKey: unit.value?.key ?? '',
              rev: revision.rev,
              revisionId: revision.id,
              scope: unit.value?.scope ?? null,
              classification: unit.value?.classification ?? null,
            },
            actor: ctx.actor,
          },
          this.deps.clock,
        ),
      );
    }
    events.push(
      createEvent(
        {
          type: 'changeset.reverted',
          aggregate: 'changeset',
          aggregateId: changesetId,
          payload: {
            workspaceId: ctx.workspaceId,
            changesetId,
            revertWatermark: reverted.value.revertWatermark,
          },
          actor: ctx.actor,
        },
        this.deps.clock,
      ),
    );
    await this.deps.events.append(tx, events);
    return ok({
      restored: unitIds.map((unitId) => ({ unitId, rev: finalRevs.get(unitId) ?? 0 })),
      warnings: unsupportedUnitIds.length > 0 ? [RESTORE_DEPRECATED_WARNING] : [],
      unsupportedUnitIds: sortedUnique(unsupportedUnitIds),
    });
  }

  private async liveEvidence(
    tx: Tx,
    ctx: UseCaseContext,
    revisionId: string,
  ): Promise<Result<readonly StoredEvidence[]>> {
    const rows = await this.ports.units.listEvidenceForRevision(tx, ctx.workspaceId, revisionId);
    if (!rows.ok) {
      return rows;
    }
    return ok(rows.value.filter((row) => row.withdrawnAt === null));
  }

  private async revisionIdsForMirror(
    tx: Tx,
    ctx: UseCaseContext,
    changesetId: string,
    kind: 'publish' | 'revert',
  ): Promise<Result<readonly string[]>> {
    const refs = await this.ports.changesets.revisionsOf(tx, changesetId);
    if (!refs.ok) {
      return refs;
    }
    if (kind === 'publish') {
      return ok(refs.value.map((ref) => ref.revisionId));
    }
    const ids: string[] = [];
    for (const unitId of sortedUnique(refs.value.map((ref) => ref.unitId))) {
      const revisions = await this.ports.units.listRevisions(tx, ctx.workspaceId, unitId);
      if (!revisions.ok) {
        return revisions;
      }
      for (const revision of revisions.value) {
        if (revision.restoresChangesetId === changesetId) {
          ids.push(revision.id);
        }
      }
    }
    return ok(ids);
  }
}

function publishErrorCode(error: AppError): 'base_revision_changed' | 'support_withdrawn' | null {
  if (error.code === 'base_revision_changed') {
    return 'base_revision_changed';
  }
  if (
    error.code === 'conflict' &&
    typeof error.details === 'object' &&
    error.details !== null &&
    (error.details as Record<string, unknown>).reason === 'support_withdrawn'
  ) {
    return 'support_withdrawn';
  }
  return null;
}

function toEventClassification(value: string): Classification {
  switch (value) {
    case 'public':
    case 'internal':
    case 'confidential':
    case 'restricted':
      return value;
    default:
      return 'restricted';
  }
}
