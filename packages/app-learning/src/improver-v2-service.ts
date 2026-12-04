// SPDX-License-Identifier: Apache-2.0
// Improver protocol service: evaluates candidates against baseline, equal-token and no-bag arms,
// and tunes the frozen capability library on tuning data before one held-out check.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

import {
  assertAdaptationLocus,
  breakRate,
  decideImprover,
  freezeHarnessLibrary,
  type ArmScores,
  type ImproverDecision,
} from '@ambrosio/domain-learning';
import type {
  BenchmarkArm,
  BenchmarkResult,
  CapabilityManifest,
  ImproverCandidate,
  ImproverV2Ports,
  ImproverVerdict,
} from './ports/learning';

export const IMPROVER_MAX_BREAK_RATE = 0.05;
export const IMPROVER_BENCHMARK_REPEATS = 3;

export type TuneCapabilityLibraryInput = {
  readonly capabilityId: string;
  readonly candidates: readonly CapabilityManifest[];
};

export type TuneCapabilityLibraryResult = {
  readonly frozen: CapabilityManifest | null;
  readonly proposalId: string | null;
  readonly tuningEvaluations: number;
  readonly heldOutEvaluations: number;
};

type ProfileOutcome = {
  readonly profile: string;
  readonly scores: ArmScores;
  readonly decision: ImproverDecision;
  readonly result: BenchmarkResult;
  readonly breakRate: number;
};

const ARM_ORDER: readonly BenchmarkArm[] = ['baseline', 'equal_token', 'no_bag'];

function mean(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function digestHex(manifestSha256: string): string {
  return manifestSha256.startsWith('sha256:')
    ? manifestSha256.slice('sha256:'.length)
    : manifestSha256;
}

export class ImproverV2Service {
  private readonly deps: AppDeps;
  private readonly ports: ImproverV2Ports;

  constructor(deps: AppDeps, ports: ImproverV2Ports) {
    this.deps = deps;
    this.ports = ports;
  }

  async evaluateCandidate(
    ctx: UseCaseContext,
    candidate: ImproverCandidate,
  ): Promise<Result<ImproverVerdict, AppError>> {
    void ctx;
    const locus = assertAdaptationLocus(candidate);
    if (!locus.ok) {
      return locus;
    }
    const profiles = await this.profilesFor(candidate);
    if (!profiles.ok) {
      return profiles;
    }
    if (profiles.value.length === 0) {
      return ok(this.blocked(candidate, 'team reference has no consuming agent'));
    }
    const evaluated: ImproverCandidate = {
      ...candidate,
      consumingAgentProfiles:
        candidate.layer === 'team' ? profiles.value : candidate.consumingAgentProfiles,
    };
    const outcomes: ProfileOutcome[] = [];
    for (const profile of profiles.value) {
      const outcome = await this.evaluateProfile(evaluated, profile, profiles.value);
      if (!outcome.ok) {
        return outcome;
      }
      outcomes.push(outcome.value);
    }
    return ok(this.combine(profiles.value, outcomes));
  }

  async tuneCapabilityLibrary(
    ctx: UseCaseContext,
    input: TuneCapabilityLibraryInput,
  ): Promise<Result<TuneCapabilityLibraryResult, AppError>> {
    for (const manifest of input.candidates) {
      if (manifest.id !== input.capabilityId) {
        return err(
          appError('validation_failed', 'candidate manifest belongs to another capability'),
        );
      }
      const verified = this.ports.capabilityVerifier.verify(manifest);
      if (!verified.ok) {
        return verified;
      }
    }
    let tuningEvaluations = 0;
    let best: { readonly manifest: CapabilityManifest; readonly accuracy: number } | null = null;
    for (const manifest of input.candidates) {
      const evaluation = await this.ports.capabilityBenchmarks.evaluate({
        capabilityId: input.capabilityId,
        manifest,
        split: 'tuning',
      });
      tuningEvaluations += 1;
      if (!evaluation.ok) {
        return evaluation;
      }
      if (evaluation.value.safetyRegressions !== 0) {
        continue;
      }
      if (best === null || evaluation.value.accuracy > best.accuracy) {
        best = { manifest, accuracy: evaluation.value.accuracy };
      }
    }
    if (best === null) {
      return ok({ frozen: null, proposalId: null, tuningEvaluations, heldOutEvaluations: 0 });
    }
    const before = await this.ports.capabilityBenchmarks.evaluate({
      capabilityId: input.capabilityId,
      manifest: null,
      split: 'held-out',
    });
    if (!before.ok) {
      return before;
    }
    const after = await this.ports.capabilityBenchmarks.evaluate({
      capabilityId: input.capabilityId,
      manifest: best.manifest,
      split: 'held-out',
    });
    if (!after.ok) {
      return after;
    }
    const frozen = freezeHarnessLibrary({
      split: 'held-out',
      accuracyBefore: before.value.accuracy,
      accuracyAfter: after.value.accuracy,
      safetyRegressions: after.value.safetyRegressions,
      sha256: digestHex(best.manifest.manifestSha256),
    });
    if (!frozen.ok) {
      if (frozen.error.code === 'validation_failed') {
        return frozen;
      }
      return ok({ frozen: null, proposalId: null, tuningEvaluations, heldOutEvaluations: 2 });
    }
    const proposal = await this.ports.capabilityProposals.propose(ctx, {
      capabilityId: input.capabilityId,
      manifest: best.manifest,
      accuracyBefore: before.value.accuracy,
      accuracyAfter: after.value.accuracy,
    });
    if (!proposal.ok) {
      return proposal;
    }
    this.deps.logger.info('capability library proposal written', {
      capabilityId: input.capabilityId,
      version: frozen.value.version,
    });
    return ok({
      frozen: best.manifest,
      proposalId: proposal.value.proposalId,
      tuningEvaluations,
      heldOutEvaluations: 2,
    });
  }

  private async profilesFor(
    candidate: ImproverCandidate,
  ): Promise<Result<readonly string[], AppError>> {
    if (candidate.layer === 'team') {
      if (candidate.referenceId === undefined) {
        return err(appError('validation_failed', 'team candidates must name their reference'));
      }
      return this.ports.agents.consumersOf(candidate.referenceId);
    }
    return ok(
      candidate.consumingAgentProfiles.length > 0
        ? candidate.consumingAgentProfiles
        : [candidate.id],
    );
  }

  private async evaluateProfile(
    candidate: ImproverCandidate,
    profile: string,
    evaluatedProfiles: readonly string[],
  ): Promise<Result<ProfileOutcome, AppError>> {
    const results = new Map<BenchmarkArm, BenchmarkResult>();
    for (const arm of ARM_ORDER) {
      const run = await this.ports.benchmarks.run(null, {
        arm,
        candidate,
        repeats: IMPROVER_BENCHMARK_REPEATS,
        agentProfile: profile,
      });
      if (!run.ok) {
        return run;
      }
      results.set(arm, run.value);
    }
    const base = results.get('baseline');
    const equalToken = results.get('equal_token');
    const noBag = results.get('no_bag');
    if (base === undefined || equalToken === undefined || noBag === undefined) {
      return err(appError('invariant_violated', 'benchmark arm result missing'));
    }
    const scores: ArmScores = {
      baseline: base.score,
      equalToken: equalToken.score,
      noBag: noBag.score,
      candidate: base.candidateScore,
    };
    const rate = breakRate(base.previouslyPassing);
    const decision = decideImprover({
      candidate,
      scores,
      report: {
        targetFailuresFixedShare: base.targetFailuresFixedShare,
        breakRate: rate,
        collapseMetrics: {
          tokensBefore: base.tokens,
          tokensAfter: base.candidateTokens,
          referenceCoverageBefore: base.referenceCoverage,
          referenceCoverageAfter: base.candidateReferenceCoverage,
        },
      },
      maxBreakRate: IMPROVER_MAX_BREAK_RATE,
      safetyRegression: base.safetyRegression,
      evaluatedProfiles,
    });
    return ok({ profile, scores, decision, result: base, breakRate: rate });
  }

  private combine(
    profiles: readonly string[],
    outcomes: readonly ProfileOutcome[],
  ): ImproverVerdict {
    const blocked = outcomes.find((o) => o.decision.kind === 'block');
    const suppressed = outcomes.find((o) => o.decision.kind === 'suppress_prefer_equal_token');
    const decision: ImproverDecision = blocked?.decision ??
      suppressed?.decision ?? { kind: 'propose' };
    return {
      decision,
      proposeEqualTokenSetting: decision.kind === 'suppress_prefer_equal_token',
      evaluatedProfiles: profiles,
      scores: {
        baseline: mean(outcomes.map((o) => o.scores.baseline)),
        equalToken: mean(outcomes.map((o) => o.scores.equalToken)),
        noBag: mean(outcomes.map((o) => o.scores.noBag)),
        candidate: mean(outcomes.map((o) => o.scores.candidate)),
      },
      targetFailuresFixedShare: mean(outcomes.map((o) => o.result.targetFailuresFixedShare)),
      breakRate: Math.max(...outcomes.map((o) => o.breakRate)),
      collapseMetrics: {
        tokensBefore: mean(outcomes.map((o) => o.result.tokens)),
        tokensAfter: mean(outcomes.map((o) => o.result.candidateTokens)),
        referenceCoverageBefore: mean(outcomes.map((o) => o.result.referenceCoverage)),
        referenceCoverageAfter: mean(outcomes.map((o) => o.result.candidateReferenceCoverage)),
      },
    };
  }

  private blocked(candidate: ImproverCandidate, reason: string): ImproverVerdict {
    void candidate;
    return {
      decision: { kind: 'block', reason },
      proposeEqualTokenSetting: false,
      evaluatedProfiles: [],
      scores: { baseline: 0, equalToken: 0, noBag: 0, candidate: 0 },
      targetFailuresFixedShare: 0,
      breakRate: 0,
      collapseMetrics: {
        tokensBefore: 0,
        tokensAfter: 0,
        referenceCoverageBefore: 0,
        referenceCoverageAfter: 0,
      },
    };
  }
}
