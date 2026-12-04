// SPDX-License-Identifier: Apache-2.0
// Weekly and on-demand improver orchestration.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  ON_DEMAND_SIGNAL_THRESHOLD,
  VERSIONED_IMPROVER_DELTA_KINDS,
  clusterSignals,
  defaultImproverCandidate,
  planImprovement,
  shouldRunOnDemand,
  toProposal,
  validateImproverDeltaSafety,
  type BagReferenceDelta,
  type ImproverContext,
  type ImproverDelta,
  type ImproverSignalKind,
  type PolicyRuleIntent,
  type SignalCluster,
  type VersionedImproverDelta,
  type VersionedImproverDeltaKind,
} from '@ambrosio/domain-learning';
import { appError, err, hashPayload, ok, type AppError, type Result } from '@ambrosio/kernel';

import { ImproverV2Service } from './improver-v2-service';
import type { ImproverPorts, ImproverRuntimeDefaults } from './ports/dream';

export { ON_DEMAND_SIGNAL_THRESHOLD as IMPROVER_MIN_NEW_SIGNALS };

const BAG_ACTIONS: readonly BagReferenceDelta['action'][] = ['add', 'reweight', 'retire'];

const METHOD_FAULT_SIGNAL_KINDS: ReadonlySet<ImproverSignalKind> = new Set([
  'ci_failure',
  'revert',
]);

type CuratedClusterDelta = Pick<
  ImproverContext,
  'candidateText' | 'rationale' | 'bagReferenceKey' | 'diff' | 'bagAction' | 'methodFaultKind'
>;

/**
 * Normative intent the improver never writes itself; the owner decides whether to turn it into a
 * policy rule.
 */
export type ImproverPolicyIntent = {
  readonly agentKey: string;
  readonly causeKey: string;
  readonly statement: string;
  readonly evidenceRefs: readonly string[];
};

export type ImproverRefusal = {
  readonly agentKey: string;
  readonly causeKey: string;
  readonly code: AppError['code'];
  readonly reason: string;
};

export type ImproverRunSummary = {
  readonly bagProposalIds: readonly string[];
  readonly versionProposalIds: readonly string[];
  readonly policyIntents: readonly ImproverPolicyIntent[];
  readonly refusals: readonly ImproverRefusal[];
  readonly rejectedInvariant: number;
  readonly skippedRegressions: number;
};

type SubmittableImproverDelta = Exclude<ImproverDelta, PolicyRuleIntent>;

export class ImproverService {
  private readonly toggles: AppDeps['toggles'];
  private readonly logger: AppDeps['logger'];
  private readonly uow: AppDeps['uow'];
  private readonly ports: ImproverPorts;
  private readonly candidateEvaluator: ImproverV2Service;

  constructor(deps: AppDeps, ports: ImproverPorts) {
    this.candidateEvaluator = new ImproverV2Service(deps, ports.improverV2);
    this.toggles = deps.toggles;
    this.logger = deps.logger;
    this.uow = deps.uow;
    this.ports = ports;
  }

  async runWeekly(ctx: UseCaseContext): Promise<Result<ImproverRunSummary, AppError>> {
    const enabled = this.toggles.isOn('improver.enabled');
    if (!enabled) {
      return err(appError('toggle_off', 'improver is disabled'));
    }
    return this.runImprover(ctx);
  }

  async runOnDemand(ctx: UseCaseContext): Promise<Result<ImproverRunSummary, AppError>> {
    const enabled = this.toggles.isOn('improver.enabled');
    if (!enabled) {
      return err(appError('toggle_off', 'improver is disabled'));
    }
    const signalCount = await this.uow.read(async (tx) =>
      this.ports.sources.countNewSignalsSinceLastRun(tx, ctx.workspaceId),
    );
    if (!signalCount.ok) {
      return signalCount;
    }
    if (!shouldRunOnDemand(signalCount.value)) {
      return err(
        appError(
          'precondition_failed',
          `need at least ${String(ON_DEMAND_SIGNAL_THRESHOLD)} new signals for on-demand improver`,
        ),
      );
    }
    return this.runImprover(ctx);
  }

  private async runImprover(ctx: UseCaseContext): Promise<Result<ImproverRunSummary, AppError>> {
    const prep = await this.uow.read(async (tx) => {
      const watermark = await this.ports.sources.lastCompletedWatermark(tx, ctx.workspaceId);
      if (!watermark.ok) {
        return watermark;
      }
      const signals = await this.ports.sources.loadSignals(tx, ctx, watermark.value);
      if (!signals.ok) {
        return signals;
      }
      const improverContext = await this.ports.sources.loadContext(tx, ctx);
      if (!improverContext.ok) {
        return improverContext;
      }
      return ok({
        signals: signals.value,
        contextDefaults: improverContext.value,
      });
    });
    if (!prep.ok) {
      return prep;
    }
    const clusters = clusterSignals(prep.value.signals);
    return this.persistClusters(ctx, clusters, prep.value.contextDefaults);
  }

  private async persistClusters(
    ctx: UseCaseContext,
    clusters: readonly SignalCluster[],
    prep: ImproverRuntimeDefaults,
  ): Promise<Result<ImproverRunSummary, AppError>> {
    const bagProposalIds: string[] = [];
    const versionProposalIds: string[] = [];
    const policyIntents: ImproverPolicyIntent[] = [];
    const refusals: ImproverRefusal[] = [];
    let skippedRegressions = 0;
    const refuse = (cluster: SignalCluster, error: AppError): void => {
      this.logger.warn('improver proposal refused', {
        agentKey: cluster.agentKey,
        causeKey: cluster.causeKey,
        code: error.code,
        reason: error.message,
      });
      refusals.push({
        agentKey: cluster.agentKey,
        causeKey: cluster.causeKey,
        code: error.code,
        reason: error.message,
      });
    };

    for (const cluster of clusters) {
      const curated = await this.curateCluster(ctx, cluster);
      if (!curated.ok) {
        return curated;
      }
      if (curated.value === null) {
        this.logger.warn('improver curate output rejected', {
          agentKey: cluster.agentKey,
          causeKey: cluster.causeKey,
        });
        continue;
      }
      const context: ImproverContext = {
        improverEnabled: true,
        candidate: defaultImproverCandidate(cluster.agentKey),
        lockedPolicyKeys: [...prep.lockedPolicyKeys],
        currentVersions: { ...prep.currentVersions },
        ...curated.value,
      };
      const planned = planImprovement(cluster, context);
      if (!planned.ok) {
        if (planned.error.code === 'invariant_violated') {
          refuse(cluster, planned.error);
          continue;
        }
        return planned;
      }
      const delta = planned.value;
      const safety = validateImproverDeltaSafety(delta, context);
      if (!safety.ok) {
        if (safety.error.code === 'invariant_violated') {
          refuse(cluster, safety.error);
          continue;
        }
        return safety;
      }
      if (delta.kind === 'policy_rule_proposal') {
        this.logger.warn('improver normative intent left for the owner', {
          agentKey: cluster.agentKey,
          causeKey: cluster.causeKey,
        });
        policyIntents.push({
          agentKey: delta.agentKey,
          causeKey: cluster.causeKey,
          statement: delta.statement,
          evidenceRefs: delta.evidence.flatMap((entry) => entry.refs),
        });
        continue;
      }
      if (delta.kind === 'bag_reference') {
        const verdict = await this.candidateEvaluator.evaluateCandidate(ctx, context.candidate);
        if (!verdict.ok) {
          if (verdict.error.code === 'invariant_violated') {
            refuse(cluster, verdict.error);
            continue;
          }
          return verdict;
        }
        if (verdict.value.decision.kind !== 'propose') {
          refuse(
            cluster,
            appError(
              'precondition_failed',
              verdict.value.decision.kind === 'block'
                ? verdict.value.decision.reason
                : 'equal-token setting preferred over the candidate',
            ),
          );
          continue;
        }
      }
      const submitted = await this.submitDelta(ctx, delta, context);
      if (!submitted.ok) {
        if (submitted.error.code === 'invariant_violated') {
          refuse(cluster, submitted.error);
          continue;
        }
        return submitted;
      }
      if (submitted.value.kind === 'bag') {
        bagProposalIds.push(submitted.value.proposalId);
      } else if (submitted.value.kind === 'version') {
        if (!submitted.value.publishable) {
          skippedRegressions += 1;
        }
        versionProposalIds.push(submitted.value.proposalId);
      }
    }

    return ok({
      bagProposalIds,
      versionProposalIds,
      policyIntents,
      refusals,
      rejectedInvariant: refusals.length,
      skippedRegressions,
    });
  }

  /** Reflect and Curate for one cluster: the model drafts the delta for this cluster only. */
  private async curateCluster(
    ctx: UseCaseContext,
    cluster: SignalCluster,
  ): Promise<Result<CuratedClusterDelta | null, AppError>> {
    const signals = cluster.signals.map((signal) => ({
      id: signal.id,
      kind: signal.kind,
      refs: [...signal.refs],
    }));
    const model = await this.ports.modelJobs.run(ctx, {
      job: 'improver-curate',
      input: { agentKey: cluster.agentKey, causeKey: cluster.causeKey, signals },
      inputHash: hashPayload({
        job: 'improver-curate',
        agentKey: cluster.agentKey,
        causeKey: cluster.causeKey,
        signalIds: signals.map((signal) => signal.id),
      }),
    });
    if (!model.ok) {
      return model;
    }
    return ok(parseCurateOutput(model.value, cluster));
  }

  private async submitDelta(
    ctx: UseCaseContext,
    delta: SubmittableImproverDelta,
    context: ImproverContext,
  ): Promise<
    Result<
      | { readonly kind: 'bag'; readonly proposalId: string }
      | { readonly kind: 'version'; readonly proposalId: string; readonly publishable: boolean },
      AppError
    >
  > {
    if (delta.kind === 'bag_reference') {
      return this.uow.run(async (tx) => {
        const submitted = await this.ports.proposals.submitBagDelta(tx, ctx, {
          agentKey: delta.agentKey,
          statement: delta.statement,
          evidenceRefs: delta.evidence.flatMap((entry) => entry.refs),
        });
        if (!submitted.ok) {
          return submitted;
        }
        return ok({ kind: 'bag', proposalId: submitted.value.proposalId });
      });
    }
    return this.submitVersionedDelta(ctx, delta, context);
  }

  private async submitVersionedDelta(
    ctx: UseCaseContext,
    delta: VersionedImproverDelta,
    context: ImproverContext,
  ): Promise<
    Result<
      { readonly kind: 'version'; readonly proposalId: string; readonly publishable: boolean },
      AppError
    >
  > {
    const evalInput = {
      blueprintTarget: delta.target.split('@')[0] ?? delta.target,
      currentVersion: delta.previousVersion,
      candidateVersion: delta.proposedVersion,
    };
    const evaluation = await this.ports.evalRunner.runBlueprintEval(ctx, evalInput);
    if (!evaluation.ok) {
      return evaluation;
    }
    const evalResult = {
      before: evaluation.value.before,
      after: evaluation.value.after,
      regressions: evaluation.value.regressions,
    };
    this.logger.info('improver evaluation completed', {
      target: delta.target,
      regressions: evalResult.regressions,
      before: evalResult.before,
      after: evalResult.after,
    });
    const outcome = toProposal(delta, evalResult, {
      lockedPolicyKeys: context.lockedPolicyKeys,
    });
    if (!outcome.ok) {
      return outcome;
    }
    const publishable =
      evalResult.regressions === 0 &&
      Number.isFinite(evalResult.after) &&
      evalResult.after >= evalResult.before;
    const proposal = {
      ...outcome.value.proposal,
      eval: evalResult,
    };
    return this.uow.run(async (tx) => {
      const submitted = await this.ports.proposals.submitVersionProposal(tx, ctx, {
        proposal,
        changelog: delta.changelog,
        publishable,
        failingCases: [...evaluation.value.failingCases],
      });
      if (!submitted.ok) {
        return submitted;
      }
      return ok({
        kind: 'version',
        proposalId: submitted.value.proposalId,
        publishable,
      });
    });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalText(value: unknown): string | undefined | null {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.trim().length === 0) {
    return null;
  }
  return value;
}

function isMethodFaultCluster(cluster: SignalCluster): boolean {
  return cluster.signals.some((signal) => METHOD_FAULT_SIGNAL_KINDS.has(signal.kind));
}

/**
 * Reads the model's curated delta for one cluster. The method-fault decision comes from the
 * cluster's own signals, so the model can only pick which versioned artefact a method fault
 * changes and never turns a knowledge cluster into a version. Returns null for unusable output.
 */
function parseCurateOutput(value: unknown, cluster: SignalCluster): CuratedClusterDelta | null {
  if (!isRecord(value)) {
    return null;
  }
  const candidateText = optionalText(value.candidateText);
  const rationale = optionalText(value.rationale);
  const bagReferenceKey = optionalText(value.bagReferenceKey);
  const diff = optionalText(value.diff);
  if (
    candidateText === undefined ||
    candidateText === null ||
    rationale === null ||
    bagReferenceKey === null ||
    diff === null
  ) {
    return null;
  }
  const bagAction = value.bagAction ?? 'add';
  if (!isBagAction(bagAction)) {
    return null;
  }
  let methodFaultKind: VersionedImproverDeltaKind | undefined;
  if (isMethodFaultCluster(cluster)) {
    const versionKind = value.versionKind ?? 'skill_delta';
    if (!isVersionedDeltaKind(versionKind)) {
      return null;
    }
    methodFaultKind = versionKind;
  }
  return { candidateText, rationale, bagReferenceKey, diff, bagAction, methodFaultKind };
}

function isBagAction(value: unknown): value is BagReferenceDelta['action'] {
  return BAG_ACTIONS.some((action) => action === value);
}

function isVersionedDeltaKind(value: unknown): value is VersionedImproverDeltaKind {
  return VERSIONED_IMPROVER_DELTA_KINDS.some((kind) => kind === value);
}
