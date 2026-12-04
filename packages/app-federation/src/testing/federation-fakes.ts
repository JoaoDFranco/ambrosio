// SPDX-License-Identifier: Apache-2.0
// In-memory and scripted fakes for the federation ports.

import type {
  ApprovalConsumeRequest,
  ApprovalGate,
  ApprovalReceipt,
  Tx,
  UseCaseContext,
} from '@ambrosio/app-kit';
import type { OkfBundle, PromotionPayload, ShadowUnit } from '@ambrosio/domain-federation';
import { appError, err, hashPayload, ok, toIso, type Clock, type Result } from '@ambrosio/kernel';
import type { BrainScopeValue, FederatedBrainMount } from '@ambrosio/schemas';

import type {
  BlindReplayPort,
  CorrectionCluster,
  CorrectionSource,
  ExternalSecretScan,
  FailureCase,
  FederationSyncPort,
  FlywheelModels,
  HumanActorPolicy,
  JitterSource,
  LineageReport,
  MountRef,
  MountReplicaRepository,
  OkfDiff,
  ProbeOutcome,
  ProjectBindingReader,
  PromotionLineagePort,
  PromotionScreeningPort,
  RepoRef,
  ReplayOutcome,
  ShadowFiles,
  ShadowUnitSource,
  ShadowWriter,
  SyncDelta,
  TeamOutboxPort,
  TeamOutboxProposal,
  TrackedPolicy,
  TrackedPolicyReader,
  WorktreeCleanlinessProbe,
} from '../ports/federation';

/** Linear congruential sequence so jitter samples are reproducible from a seed. */
export class SeededJitter implements JitterSource {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  nextUnit(): number {
    this.state = (Math.imul(this.state, 1664525) + 1013904223) >>> 0;
    return this.state / 4294967296;
  }
}

/** Replays a fixed list of units, then repeats it. */
export class FixedJitter implements JitterSource {
  private index = 0;
  private readonly values: readonly number[];

  constructor(values: readonly number[]) {
    this.values = values;
  }

  nextUnit(): number {
    const value = this.values[this.index % this.values.length] ?? 0;
    this.index += 1;
    return value;
  }
}

export class ScriptedSyncPort implements FederationSyncPort {
  readonly fetches: { mount: MountRef; etag: string | null }[] = [];
  readonly pushes: { mount: MountRef; bundle: OkfBundle }[] = [];
  next: Result<SyncDelta | 'not_modified'> = ok('not_modified');

  fetchDelta(mount: MountRef, etag: string | null): Promise<Result<SyncDelta | 'not_modified'>> {
    this.fetches.push({ mount, etag });
    return Promise.resolve(this.next);
  }

  pushOutbox(mount: MountRef, bundle: OkfBundle): Promise<Result<{ etag: string }>> {
    this.pushes.push({ mount, bundle });
    return Promise.resolve(ok({ etag: 'pushed' }));
  }
}

export class InMemoryMountReplicas implements MountReplicaRepository {
  readonly applied: { brainId: string; delta: SyncDelta }[] = [];
  private readonly mounts: FederatedBrainMount[];
  private readonly etags = new Map<string, string>();
  private readonly bundles = new Map<string, OkfBundle>();

  constructor(mounts: readonly FederatedBrainMount[] = []) {
    this.mounts = [...mounts];
  }

  setEtag(brainId: string, etag: string): void {
    this.etags.set(brainId, etag);
  }

  setBundle(brainId: string, bundle: OkfBundle): void {
    this.bundles.set(brainId, bundle);
  }

  listMounts(tx: Tx): Promise<Result<readonly FederatedBrainMount[]>> {
    void tx;
    return Promise.resolve(ok([...this.mounts]));
  }

  applyDelta(tx: Tx, brainId: string, delta: SyncDelta): Promise<Result<{ applied: number }>> {
    void tx;
    this.applied.push({ brainId, delta });
    this.etags.set(brainId, delta.etag);
    this.bundles.set(brainId, delta.bundle);
    return Promise.resolve(ok({ applied: delta.bundle.documents.length }));
  }

  lastEtag(tx: Tx, brainId: string): Promise<Result<string | null>> {
    void tx;
    return Promise.resolve(ok(this.etags.get(brainId) ?? null));
  }

  currentBundle(tx: Tx, brainId: string): Promise<Result<OkfBundle>> {
    void tx;
    const bundle = this.bundles.get(brainId);
    if (bundle === undefined) {
      return Promise.resolve(err(appError('not_found', 'no replica bundle', { brainId })));
    }
    return Promise.resolve(ok(bundle));
  }
}

export class StaticProjectBindings implements ProjectBindingReader {
  private readonly byProject: ReadonlyMap<string, readonly BrainScopeValue[]>;

  constructor(byProject: Readonly<Record<string, readonly BrainScopeValue[]>>) {
    this.byProject = new Map(Object.entries(byProject));
  }

  writableTeamBrains(tx: Tx, projectId: string): Promise<Result<readonly BrainScopeValue[]>> {
    void tx;
    return Promise.resolve(ok(this.byProject.get(projectId) ?? []));
  }
}

export class StaticLineage implements PromotionLineagePort {
  private readonly reports: ReadonlyMap<string, LineageReport>;

  constructor(reports: Readonly<Record<string, LineageReport>>) {
    this.reports = new Map(Object.entries(reports));
  }

  ancestry(ctx: UseCaseContext, unitKey: string): Promise<Result<LineageReport>> {
    void ctx;
    const report = this.reports.get(unitKey);
    if (report === undefined) {
      return Promise.resolve(err(appError('not_found', 'unit has no lineage', { unitKey })));
    }
    return Promise.resolve(ok(report));
  }
}

export class StaticScreening implements PromotionScreeningPort {
  terms: readonly string[] = [];
  scan: Result<ExternalSecretScan> = ok({ status: 'clean' });

  sensitiveTerms(ctx: UseCaseContext): Promise<Result<readonly string[]>> {
    void ctx;
    return Promise.resolve(ok(this.terms));
  }

  externalSecretScan(
    ctx: UseCaseContext,
    payload: PromotionPayload,
  ): Promise<Result<ExternalSecretScan>> {
    void ctx;
    void payload;
    return Promise.resolve(this.scan);
  }
}

export class InMemoryTeamOutbox implements TeamOutboxPort {
  readonly rows: TeamOutboxProposal[] = [];

  stage(tx: Tx, proposal: TeamOutboxProposal): Promise<Result<void>> {
    void tx;
    this.rows.push(proposal);
    return Promise.resolve(ok(undefined));
  }
}

/** A person has no scheme prefix; machine actors name their scheme. */
export class PrefixHumanActors implements HumanActorPolicy {
  isHuman(actor: string): boolean {
    return actor.trim() !== '' && !actor.includes(':');
  }
}

/** Single-use approvals bound to an action and a payload hash. */
export class HashBoundApprovals implements ApprovalGate {
  readonly consumed: ApprovalConsumeRequest[] = [];
  private readonly registered = new Map<string, { hash: string; action: string; used: boolean }>();
  private readonly clock: Clock;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  register(approvalId: string, payload: unknown, action = 'brain.promote'): void {
    this.registered.set(approvalId, { hash: hashPayload(payload), action, used: false });
  }

  consume(tx: Tx, request: ApprovalConsumeRequest): Promise<Result<ApprovalReceipt>> {
    void tx;
    if (request.approvalId === undefined) {
      return Promise.resolve(err(appError('approval_required', 'an approval id is required')));
    }
    const row = this.registered.get(request.approvalId);
    if (row === undefined) {
      return Promise.resolve(err(appError('approval_invalid', 'the approval is unknown')));
    }
    if (row.used) {
      return Promise.resolve(err(appError('approval_used', 'the approval was already used')));
    }
    const payloadHash = hashPayload(request.payload);
    if (row.action !== request.action || row.hash !== payloadHash) {
      return Promise.resolve(
        err(appError('approval_invalid', 'the approval is bound to something else')),
      );
    }
    row.used = true;
    this.consumed.push(request);
    return Promise.resolve(
      ok({
        approvalId: request.approvalId,
        payloadHash,
        consumedAt: toIso(this.clock.now()),
      }),
    );
  }
}

export class ScriptedCorrections implements CorrectionSource {
  clusters_: readonly CorrectionCluster[] = [];
  failures: readonly FailureCase[] = [];

  clusters(
    ctx: UseCaseContext,
    brainId: string,
  ): Promise<
    Result<{
      readonly clusters: readonly CorrectionCluster[];
      readonly failures: readonly FailureCase[];
    }>
  > {
    void ctx;
    void brainId;
    return Promise.resolve(ok({ clusters: this.clusters_, failures: this.failures }));
  }
}

export class ScriptedFlywheelModels implements FlywheelModels {
  readonly requests: CorrectionCluster[] = [];
  diff: Result<OkfDiff> = err(appError('unavailable', 'no scripted diff'));

  draftMinimalEdit(ctx: UseCaseContext, cluster: CorrectionCluster): Promise<Result<OkfDiff>> {
    void ctx;
    this.requests.push(cluster);
    return Promise.resolve(this.diff);
  }
}

export class ScriptedBlindReplay implements BlindReplayPort {
  readonly replays: { failure: FailureCase; pack: OkfBundle }[] = [];
  probesRun = 0;
  replayOutcome: Result<ReplayOutcome> = ok({ passed: true, detail: 'fixed' });
  probeOutcome: Result<ProbeOutcome> = ok({ passed: true, failures: [] });

  replay(
    ctx: UseCaseContext,
    failure: FailureCase,
    pack: OkfBundle,
  ): Promise<Result<ReplayOutcome>> {
    void ctx;
    this.replays.push({ failure, pack });
    return Promise.resolve(this.replayOutcome);
  }

  regressionProbes(ctx: UseCaseContext, pack: OkfBundle): Promise<Result<ProbeOutcome>> {
    void ctx;
    void pack;
    this.probesRun += 1;
    return Promise.resolve(this.probeOutcome);
  }
}

export class RecordingShadowWriter implements ShadowWriter {
  readonly writes: { wsSlug: string; repoSlug: string; files: ShadowFiles }[] = [];

  write(wsSlug: string, repoSlug: string, files: ShadowFiles): Promise<Result<void>> {
    this.writes.push({ wsSlug, repoSlug, files });
    return Promise.resolve(ok(undefined));
  }
}

export class InMemoryShadowUnits implements ShadowUnitSource {
  private readonly units: readonly ShadowUnit[];

  constructor(units: readonly ShadowUnit[]) {
    this.units = units;
  }

  anchoredUnits(ctx: UseCaseContext, repo: RepoRef): Promise<Result<readonly ShadowUnit[]>> {
    void ctx;
    return Promise.resolve(ok(this.units.filter((unit) => unit.anchoredRepo === repo.repoSlug)));
  }

  reposAnchoredTo(
    ctx: UseCaseContext,
    unitKeys: readonly string[],
  ): Promise<Result<readonly RepoRef[]>> {
    void ctx;
    const slugs = new Set(
      this.units.filter((unit) => unitKeys.includes(unit.unitKey)).map((unit) => unit.anchoredRepo),
    );
    return Promise.resolve(ok([...slugs].sort().map((repoSlug) => ({ wsSlug: 'main', repoSlug }))));
  }
}

export class ScriptedWorktreeProbe implements WorktreeCleanlinessProbe {
  result: Result<readonly string[]> = ok([]);

  porcelainIgnored(worktreePath: string): Promise<Result<readonly string[]>> {
    void worktreePath;
    return Promise.resolve(this.result);
  }
}

export class StaticTrackedPolicy implements TrackedPolicyReader {
  policy: TrackedPolicy = null;

  read(worktreePath: string): Promise<Result<TrackedPolicy>> {
    void worktreePath;
    return Promise.resolve(ok(this.policy));
  }
}
