// SPDX-License-Identifier: Apache-2.0
// Mounted brain sync with jitter and replica fallback, human-approved promotion and the
// four-phase flywheel that proposes minimal pack edits.

import type { AppDeps, ApprovalGate, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  brainProvenanceLabel,
  evaluatePromotion,
  parseBrainScope,
  promotionPayloadHash,
  resolveFederatedReads,
  type FederatedReadResolution,
  type FederatedUnitView,
  type OkfBundle,
  type OkfDocument,
  type PromotionBlockReason,
  type PromotionPayload,
} from '@ambrosio/domain-federation';
import {
  appError,
  createEvent,
  err,
  ok,
  toIso,
  type AppError,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import type { BrainScopeValue, FederatedBrainMount } from '@ambrosio/schemas';

import type {
  BlindReplayPort,
  CorrectionSource,
  FederationSyncPort,
  FlywheelModels,
  HumanActorPolicy,
  JitterSource,
  MountReplicaRepository,
  ProjectBindingReader,
  PromotionLineagePort,
  PromotionScreeningPort,
  TeamOutboxPort,
  TeamOutboxProposal,
} from './ports/federation';
import { runOrRollback } from './tx-result';

/** Sync start is spread over this many seconds so mounted workspaces do not hit a host together. */
export const SYNC_JITTER_WINDOW_SECONDS = 900;

export type FederationPorts = {
  readonly sync: FederationSyncPort;
  readonly replicas: MountReplicaRepository;
  readonly bindings: ProjectBindingReader;
  readonly lineage: PromotionLineagePort;
  readonly screening: PromotionScreeningPort;
  readonly outbox: TeamOutboxPort;
  readonly approvals: ApprovalGate;
  readonly jitter: JitterSource;
  readonly actors: HumanActorPolicy;
  readonly corrections: CorrectionSource;
  readonly models: FlywheelModels;
  readonly replay: BlindReplayPort;
};

export type SyncSchedule = {
  readonly delaySeconds: number;
  readonly nextRunAt: Iso8601;
};

export type SyncOutcome = SyncSchedule & {
  readonly status: 'not_modified' | 'applied';
  readonly applied: number;
};

export type PromoteInput = {
  readonly projectId: string;
  readonly unitKey: string;
  readonly targetBrainId: BrainScopeValue;
  readonly baseRev: number;
  readonly payload: PromotionPayload;
  readonly approvalId: string;
};

export type PromoteOutcome = {
  readonly outboxId: string;
  readonly payloadHash: string;
};

export type FlywheelPhase = 'diagnose' | 'compile' | 'replay' | 'probes';

export type FlywheelOutcome =
  | { readonly status: 'staged'; readonly outboxId: string; readonly payloadHash: string }
  | {
      readonly status: 'stopped';
      readonly phase: FlywheelPhase;
      readonly reason: string;
    };

export type LabelledUnit = {
  readonly unit: FederatedUnitView;
  readonly provenanceLabel: string;
  readonly standing: 'only' | 'peer' | 'winner' | 'overridden' | 'shadowed' | 'contested';
};

export type LabelledFederatedRead = {
  readonly subjectKey: string;
  readonly kind: FederatedReadResolution['kind'];
  readonly units: readonly LabelledUnit[];
  readonly conflictLabel: string | null;
};

function promotionFailure(
  code: string,
  reason: PromotionBlockReason,
  details: Readonly<Record<string, unknown>>,
  kind: 'forbidden' | 'unavailable' = 'forbidden',
): AppError {
  return appError(kind, `promotion blocked: ${reason}`, { code, reason, ...details });
}

function mapBlockedVerdict(
  reason: PromotionBlockReason,
  details: Readonly<Record<string, unknown>>,
  suggestedPayload: PromotionPayload | undefined,
): AppError {
  switch (reason) {
    case 'auto_promotion_forbidden':
      return promotionFailure('auto_promotion_forbidden', reason, details);
    case 'invalid_target':
      return promotionFailure('promotion_target_invalid', reason, details);
    case 'lineage_restricted':
    case 'lineage_private':
    case 'lineage_sidecar':
    case 'lineage_unverifiable':
      return promotionFailure('promotion_lineage_blocked', reason, details);
    case 'secret_detected':
    case 'pii_detected':
      return promotionFailure('promotion_secret_or_pii', reason, details);
    case 'secret_scan_unavailable':
      return promotionFailure('promotion_scan_unavailable', reason, details, 'unavailable');
    case 'path_not_generalized':
      return promotionFailure(
        'promotion_path_unsafe',
        reason,
        suggestedPayload === undefined ? details : { ...details, suggestedPayload },
      );
    case 'approval_missing':
      return appError('approval_required', 'promotion needs an approval', { code: reason });
    case 'approval_action_mismatch':
      return appError('approval_invalid', 'approval was issued for another action', {
        code: reason,
        ...details,
      });
    case 'base_revision_changed':
      return appError('conflict', 'base revision changed since review', {
        code: 'base_revision_changed',
        ...details,
      });
    case 'payload_hash_mismatch':
      return appError('conflict', 'payload changed since review', {
        code: 'payload_hash_mismatch',
      });
  }
}

function currentUnitRev(bundle: OkfBundle, unitKey: string): number {
  const found = bundle.documents.find((doc) => doc.frontmatter.unitKey === unitKey);
  return found === undefined ? 0 : found.frontmatter.rev;
}

function applyEdit(bundle: OkfBundle, document: OkfDocument): OkfBundle {
  const rest = bundle.documents.filter(
    (doc) => doc.frontmatter.unitKey !== document.frontmatter.unitKey,
  );
  return { ...bundle, documents: [...rest, document] };
}

export class FederationSyncAndFlywheelService {
  private readonly deps: AppDeps;
  private readonly ports: FederationPorts;

  constructor(deps: AppDeps, ports: FederationPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  /** The job runner starts the next sync at the returned time; this never sleeps. */
  scheduleSync(): SyncSchedule {
    const unit = this.ports.jitter.nextUnit();
    const delaySeconds = Math.floor(unit * SYNC_JITTER_WINDOW_SECONDS);
    const at = new Date(this.deps.clock.now().getTime() + delaySeconds * 1000);
    return { delaySeconds, nextRunAt: toIso(at) };
  }

  async syncMount(ctx: UseCaseContext, brainId: string): Promise<Result<SyncOutcome>> {
    void ctx;
    if (!this.deps.toggles.isOn('brain.federation.enabled')) {
      return err(
        appError('toggle_off', 'brain federation is off', { toggle: 'brain.federation.enabled' }),
      );
    }
    const prepared = await this.deps.uow.read(async (tx) => {
      const mount = await this.findMount(tx, brainId);
      if (!mount.ok) {
        return mount;
      }
      const etag = await this.ports.replicas.lastEtag(tx, brainId);
      if (!etag.ok) {
        return etag;
      }
      return ok({ mount: mount.value, etag: etag.value });
    });
    if (!prepared.ok) {
      return prepared;
    }
    const schedule = this.scheduleSync();
    const fetched = await this.ports.sync.fetchDelta(
      { brainId: prepared.value.mount.brainId, accessMode: prepared.value.mount.accessMode },
      prepared.value.etag,
    );
    if (!fetched.ok) {
      return err(
        appError('unavailable', 'sync failed and the local replica keeps serving', {
          ...schedule,
          replicaServing: true,
          brainId,
          cause: fetched.error.code,
        }),
      );
    }
    if (fetched.value === 'not_modified') {
      return ok({ ...schedule, status: 'not_modified', applied: 0 });
    }
    const delta = fetched.value;
    const applied = await runOrRollback(this.deps.uow, (tx) =>
      this.ports.replicas.applyDelta(tx, brainId, delta),
    );
    if (!applied.ok) {
      return applied;
    }
    return ok({ ...schedule, status: 'applied', applied: applied.value.applied });
  }

  async promote(ctx: UseCaseContext, input: PromoteInput): Promise<Result<PromoteOutcome>> {
    if (!this.deps.toggles.isOn('brain.federation.enabled')) {
      return err(
        appError('toggle_off', 'brain federation is off', { toggle: 'brain.federation.enabled' }),
      );
    }
    const humanActor = this.ports.actors.isHuman(ctx.actor);
    if (!humanActor) {
      return err(
        appError('forbidden', 'promotion needs a human action', {
          code: 'auto_promotion_forbidden',
        }),
      );
    }
    const target = parseBrainScope(input.targetBrainId);
    if (!target.ok) {
      return target;
    }
    const eligible = await this.deps.uow.read(async (tx) => {
      const mount = await this.findMount(tx, input.targetBrainId);
      if (!mount.ok) {
        return mount;
      }
      if (mount.value.accessMode !== 'read_write' || input.targetBrainId === 'personal') {
        return err(
          appError('forbidden', 'target brain is not writable', {
            code: 'promotion_target_invalid',
            targetBrainId: input.targetBrainId,
          }),
        );
      }
      const writable = await this.ports.bindings.writableTeamBrains(tx, input.projectId);
      if (!writable.ok) {
        return writable;
      }
      if (!writable.value.includes(input.targetBrainId)) {
        return err(
          appError('forbidden', 'target brain is not bound to the project', {
            code: 'promotion_target_invalid',
            targetBrainId: input.targetBrainId,
          }),
        );
      }
      return ok(undefined);
    });
    if (!eligible.ok) {
      return eligible;
    }
    const lineage = await this.ports.lineage.ancestry(ctx, input.unitKey);
    if (!lineage.ok) {
      return lineage;
    }
    const source = parseBrainScope(lineage.value.sourceBrain);
    if (!source.ok) {
      return source;
    }
    const terms = await this.ports.screening.sensitiveTerms(ctx);
    if (!terms.ok) {
      return terms;
    }
    const scan = await this.ports.screening.externalSecretScan(ctx, input.payload);
    if (!scan.ok) {
      return err(
        appError('unavailable', 'the secret scan could not run', {
          code: 'promotion_scan_unavailable',
        }),
      );
    }
    const payloadHash = promotionPayloadHash(input.payload);
    const verdict = evaluatePromotion({
      sourceBrain: source.value,
      targetBrain: target.value,
      unitKey: input.unitKey,
      baseRev: input.baseRev,
      payload: input.payload,
      rootLineageIds: lineage.value.rootLineageIds,
      lineage: lineage.value.nodes,
      trigger: 'human',
      actorIsHuman: humanActor,
      sensitiveTerms: terms.value,
      externalSecretScan: scan.value,
      approval: { action: 'brain.promote', baseRev: input.baseRev, payloadHash },
    });
    if (verdict.kind === 'blocked') {
      return err(mapBlockedVerdict(verdict.reason, verdict.details, verdict.suggestedPayload));
    }
    const approvalPayload = {
      entries: [
        {
          unitKey: input.unitKey,
          fromScope: lineage.value.sourceBrain,
          toScope: input.targetBrainId,
          baseRev: input.baseRev,
          payloadHash: verdict.payloadHash,
        },
      ],
    };
    const staged = await runOrRollback(this.deps.uow, async (tx) => {
      const replica = await this.ports.replicas.currentBundle(tx, input.targetBrainId);
      if (!replica.ok && replica.error.code !== 'not_found') {
        return replica;
      }
      const currentRev = replica.ok ? currentUnitRev(replica.value, input.unitKey) : 0;
      if (currentRev !== input.baseRev) {
        return err(
          appError('conflict', 'base revision changed since review', {
            code: 'base_revision_changed',
            approvedBaseRev: input.baseRev,
            currentBaseRev: currentRev,
          }),
        );
      }
      const receipt = await this.ports.approvals.consume(tx, {
        approvalId: input.approvalId,
        action: 'brain.promote',
        payload: approvalPayload,
        binding: {},
      });
      if (!receipt.ok) {
        return receipt;
      }
      const proposal: TeamOutboxProposal = {
        id: this.deps.ids.next(),
        sourceBrainId: lineage.value.sourceBrain,
        targetBrainId: input.targetBrainId,
        unitKey: input.unitKey,
        baseRev: input.baseRev,
        payload: input.payload,
        payloadHash: verdict.payloadHash,
        status: 'staged',
        approvalId: receipt.value.approvalId,
        stagedAt: toIso(this.deps.clock.now()),
        stagedBy: ctx.actor,
      };
      const written = await this.ports.outbox.stage(tx, proposal);
      if (!written.ok) {
        return written;
      }
      await this.deps.events.append(tx, [
        createEvent(
          {
            type: 'brain.promoted',
            aggregate: 'brain',
            aggregateId: input.targetBrainId,
            payload: {
              workspaceId: ctx.workspaceId,
              unitKey: input.unitKey,
              fromScope: lineage.value.sourceBrain,
              toScope: input.targetBrainId,
              approvalId: receipt.value.approvalId,
            },
            actor: ctx.actor,
          },
          this.deps.clock,
        ),
      ]);
      return ok({ outboxId: proposal.id, payloadHash: verdict.payloadHash });
    });
    return staged;
  }

  /** Diagnose, compile a minimal edit, replay blind and probe; stages for sign-off only. */
  async runFlywheel(ctx: UseCaseContext, mountId: string): Promise<Result<FlywheelOutcome>> {
    if (!this.deps.toggles.isOn('brain.federation.enabled')) {
      return err(
        appError('toggle_off', 'brain federation is off', { toggle: 'brain.federation.enabled' }),
      );
    }
    const loaded = await this.deps.uow.read(async (tx) => {
      const mount = await this.findMount(tx, mountId);
      if (!mount.ok) {
        return mount;
      }
      if (mount.value.accessMode !== 'read_write' || mountId === 'personal') {
        return err(
          appError('forbidden', 'the flywheel needs a writable shared brain', { mountId }),
        );
      }
      return this.ports.replicas.currentBundle(tx, mountId);
    });
    if (!loaded.ok) {
      return loaded;
    }
    const pack = loaded.value;

    const diagnosis = await this.ports.corrections.clusters(ctx, mountId);
    if (!diagnosis.ok) {
      return diagnosis;
    }
    const [cluster] = diagnosis.value.clusters;
    if (cluster === undefined) {
      return this.stop('diagnose', 'no_corrections_to_cluster', mountId);
    }

    const drafted = await this.ports.models.draftMinimalEdit(ctx, cluster);
    if (!drafted.ok) {
      return this.stop('compile', drafted.error.code, mountId);
    }
    const replicaRev = currentUnitRev(pack, drafted.value.document.frontmatter.unitKey);
    if (
      pack.documents.some(
        (doc) => doc.frontmatter.unitKey === drafted.value.document.frontmatter.unitKey,
      ) &&
      drafted.value.document.frontmatter.rev !== replicaRev
    ) {
      return this.stop('compile', 'base_revision_mismatch', mountId);
    }
    const candidatePack = applyEdit(pack, drafted.value.document);

    for (const failure of diagnosis.value.failures) {
      const replayed = await this.ports.replay.replay(ctx, failure, candidatePack);
      if (!replayed.ok) {
        return this.stop('replay', replayed.error.code, mountId);
      }
      if (!replayed.value.passed) {
        return this.stop('replay', `failure_${failure.id}_still_reproduces`, mountId);
      }
    }
    const probes = await this.ports.replay.regressionProbes(ctx, candidatePack);
    if (!probes.ok) {
      return this.stop('probes', probes.error.code, mountId);
    }
    if (!probes.value.passed) {
      return this.stop('probes', 'regression_probe_failed', mountId);
    }

    const document = drafted.value.document;
    const payload: PromotionPayload = {
      statement: document.frontmatter.description,
      body: document.body,
      tags: document.frontmatter.tags,
    };
    const payloadHash = promotionPayloadHash(payload);
    const staged = await runOrRollback(this.deps.uow, async (tx) => {
      const proposal: TeamOutboxProposal = {
        id: this.deps.ids.next(),
        sourceBrainId: mountId,
        targetBrainId: mountId,
        unitKey: document.frontmatter.unitKey,
        baseRev: replicaRev,
        payload,
        payloadHash,
        status: 'staged',
        approvalId: null,
        stagedAt: toIso(this.deps.clock.now()),
        stagedBy: ctx.actor,
      };
      const written = await this.ports.outbox.stage(tx, proposal);
      if (!written.ok) {
        return written;
      }
      return ok({ outboxId: proposal.id });
    });
    if (!staged.ok) {
      return staged;
    }
    return ok({ status: 'staged', outboxId: staged.value.outboxId, payloadHash });
  }

  /** Applies the domain precedence; disagreeing units are labelled, never dropped. */
  labelFederatedUnits(units: readonly FederatedUnitView[]): readonly LabelledFederatedRead[] {
    const out: LabelledFederatedRead[] = [];
    for (const [subjectKey, resolution] of resolveFederatedReads(units)) {
      out.push(labelResolution(subjectKey, resolution));
    }
    return out;
  }

  private stop(phase: FlywheelPhase, reason: string, mountId: string): Result<FlywheelOutcome> {
    this.deps.logger.info('flywheel stopped', { mountId, phase, reason });
    return ok({ status: 'stopped', phase, reason });
  }

  private async findMount(tx: Tx, brainId: string): Promise<Result<FederatedBrainMount>> {
    const mounts = await this.ports.replicas.listMounts(tx);
    if (!mounts.ok) {
      return mounts;
    }
    const mount = mounts.value.find((candidate) => candidate.brainId === brainId);
    if (mount === undefined) {
      return err(appError('not_found', 'brain is not mounted', { brainId }));
    }
    return ok(mount);
  }
}

function labelled(unit: FederatedUnitView, standing: LabelledUnit['standing']): LabelledUnit {
  return { unit, provenanceLabel: brainProvenanceLabel(unit.brainId), standing };
}

function labelResolution(
  subjectKey: string,
  resolution: FederatedReadResolution,
): LabelledFederatedRead {
  switch (resolution.kind) {
    case 'single':
      return {
        subjectKey,
        kind: resolution.kind,
        units: [labelled(resolution.unit, 'only')],
        conflictLabel: null,
      };
    case 'agreement':
      return {
        subjectKey,
        kind: resolution.kind,
        units: resolution.units.map((unit) => labelled(unit, 'peer')),
        conflictLabel: null,
      };
    case 'locked_precedence':
      return {
        subjectKey,
        kind: resolution.kind,
        units: [
          labelled(resolution.winner, 'winner'),
          ...resolution.overridden.map((unit) => labelled(unit, 'overridden')),
        ],
        conflictLabel: resolution.conflictLabel,
      };
    case 'personal_override':
      return {
        subjectKey,
        kind: resolution.kind,
        units: [
          labelled(resolution.winner, 'winner'),
          ...resolution.shadowed.map((unit) => labelled(unit, 'shadowed')),
        ],
        conflictLabel: resolution.conflictLabel,
      };
    case 'conflict':
      return {
        subjectKey,
        kind: resolution.kind,
        units: resolution.units.map((unit) => labelled(unit, 'contested')),
        conflictLabel: resolution.conflictLabel,
      };
  }
}
