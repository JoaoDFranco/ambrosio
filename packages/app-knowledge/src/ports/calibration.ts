// SPDX-License-Identifier: Apache-2.0
// Ports of the calibration and half-life jobs. Inputs carry timestamps, paths, bands and outcomes
// only, so no person is ever counted.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { Iso8601, Result } from '@ambrosio/kernel';
import type { Confidence } from '@ambrosio/schemas';

export type Band = Confidence;

export type CheckLogRow = {
  readonly unitId: string;
  readonly flavour: string;
  readonly band: Band;
  /** Probability the band predicted when the check ran. */
  readonly p: number;
  /** 1 when the claim held under the independent check. */
  readonly y: 0 | 1;
};

export interface CheckLogReader {
  checksSince(tx: Tx, sinceIso: Iso8601): Promise<Result<readonly CheckLogRow[]>>;
}

/** Commit counts for a set of anchored paths. The request has no author field by design. */
export interface PathActivityReader {
  commits28d(input: {
    readonly repo: string;
    readonly paths: readonly string[];
    readonly sinceIso: Iso8601;
  }): Promise<
    Result<{ readonly repoMedianCommits28d: number; readonly anchoredPathCommits28d: number }>
  >;
}

export type HalfLifeObservationRow = {
  readonly flavour: string;
  readonly pathGroup: string;
  readonly passedAt: Iso8601;
  readonly firstFailedAt: Iso8601;
  /** Configured half-life of the flavour in days. */
  readonly configuredDays: number;
};

export interface HalfLifeObservationReader {
  observations(tx: Tx, sinceIso: Iso8601): Promise<Result<readonly HalfLifeObservationRow[]>>;
}

export type RecheckCandidate = {
  readonly unitId: string;
  readonly p: number;
  readonly impactWeight: number;
};

export interface RecheckCandidateReader {
  candidates(tx: Tx, ctx: UseCaseContext): Promise<Result<readonly RecheckCandidate[]>>;
}

/** The calibration version row currently in force. */
export type CalibrationVersionRow = {
  readonly version: number;
  readonly bands: Readonly<Record<Band, number>>;
};

export interface CalibrationVersionReader {
  current(tx: Tx): Promise<Result<CalibrationVersionRow>>;
}

/**
 * Stages advice for the owner: a calibration version bump or an empirical half-life change.
 * `key` makes a repeated job run for the same period a no-op.
 */
export type CalibrationAdvice =
  | {
      readonly kind: 'calibration_version';
      readonly key: string;
      readonly flavour: string;
      readonly band: Band;
      readonly newP: number;
      readonly nextVersion: number;
      readonly observationCount: number;
    }
  | {
      readonly kind: 'empirical_half_life';
      readonly key: string;
      readonly flavour: string;
      readonly pathGroup: string;
      readonly proposedDays: number;
      readonly medianDays: number;
      readonly observationCount: number;
    };

export interface CalibrationProposalSink {
  stage(
    tx: Tx,
    ctx: UseCaseContext,
    advice: CalibrationAdvice,
  ): Promise<Result<{ readonly staged: boolean }>>;
}

export type CalibrationReliabilityRecord = {
  readonly period: string;
  readonly brier: number;
  readonly buckets: readonly {
    readonly lower: number;
    readonly upper: number;
    readonly meanP: number;
    readonly meanY: number;
    readonly n: number;
  }[];
};

export interface ReliabilityTableWriter {
  save(tx: Tx, ctx: UseCaseContext, record: CalibrationReliabilityRecord): Promise<Result<void>>;
}

export type CalibrationPorts = {
  readonly checks: CheckLogReader;
  readonly activity: PathActivityReader;
  readonly observations: HalfLifeObservationReader;
  readonly recheck: RecheckCandidateReader;
  readonly versions: CalibrationVersionReader;
  readonly proposals: CalibrationProposalSink;
  readonly reliability: ReliabilityTableWriter;
};
