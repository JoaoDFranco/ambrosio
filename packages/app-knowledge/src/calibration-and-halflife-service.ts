// SPDX-License-Identifier: Apache-2.0
// Calibration and half-life jobs. All numbers come from the pure domain functions; the service
// never changes a band value or a half-life. It only stages advice that an owner reviews.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  brierScore,
  calibrationProposal,
  effectiveHalfLifeDays,
  empiricalHalfLifeProposal,
  halfLifeTrace,
  recheckPriority,
  reliabilityBuckets,
  type EmpiricalObservation,
  type Obs,
} from '@ambrosio/domain-knowledge';
import { appError, err, ok, parseIso, toIso, type Iso8601, type Result } from '@ambrosio/kernel';

import type { Band, CalibrationPorts, CheckLogRow } from './ports/calibration';
import { runOrRollback } from './tx-abort';

const MS_PER_DAY = 86_400_000;

/** Checks and observations older than this many days do not count toward calibration. */
export const CALIBRATION_WINDOW_DAYS = 90;
export const HALF_LIFE_OBSERVATION_WINDOW_DAYS = 365;
export const ACTIVITY_LOOKBACK_DAYS = 28;
export const MAX_RECHECK_QUEUE_LIMIT = 500;

export type RecheckQueueEntry = { readonly unitId: string; readonly priority: number };

export type EffectiveHalfLife = {
  readonly days: number | null;
  readonly activityFactor: number;
  readonly anchoredCommitCount28d: number;
};

export type EffectiveHalfLifeUnit = {
  readonly flavourHalfLifeDays: number | null;
  readonly repo?: string;
  readonly anchoredPaths: readonly string[];
};

function sinceIso(now: Date, days: number): Iso8601 {
  return toIso(new Date(now.getTime() - days * MS_PER_DAY));
}

function finiteOrZero(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

function groupBy<T>(
  rows: readonly T[],
  keyOf: (row: T) => string,
): ReadonlyMap<string, readonly T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const existing = groups.get(key);
    if (existing === undefined) {
      groups.set(key, [row]);
    } else {
      existing.push(row);
    }
  }
  return groups;
}

function sortedEntries<T>(
  groups: ReadonlyMap<string, readonly T[]>,
): readonly (readonly [string, readonly T[]])[] {
  return [...groups.entries()].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
}

function toObs(rows: readonly CheckLogRow[]): readonly Obs[] {
  return rows.map((row) => ({ p: row.p, y: row.y }));
}

export class CalibrationAndHalfLifeService {
  private readonly deps: AppDeps;
  private readonly ports: CalibrationPorts;

  constructor(deps: AppDeps, ports: CalibrationPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  /**
   * Nightly job: stores the Brier score and reliability table of the window and stages one
   * calibration version proposal per flavour and band that has enough evidence and a clear gap.
   * Staging is idempotent per flavour, band and day.
   */
  async recomputeBands(
    ctx: UseCaseContext,
    nowIso: Iso8601,
  ): Promise<Result<{ brier: number; proposals: number }>> {
    const parsed = parseIso(nowIso);
    if (!parsed.ok) {
      return parsed;
    }
    const period = nowIso.slice(0, 10);
    return runOrRollback(this.deps.uow, async (tx) => {
      const checks = await this.ports.checks.checksSince(
        tx,
        sinceIso(parsed.value, CALIBRATION_WINDOW_DAYS),
      );
      if (!checks.ok) {
        return checks;
      }
      if (checks.value.length === 0) {
        return ok({ brier: 0, proposals: 0 });
      }
      const current = await this.ports.versions.current(tx);
      if (!current.ok) {
        return current;
      }
      const all = toObs(checks.value);
      const brier = brierScore(all);
      const saved = await this.ports.reliability.save(tx, ctx, {
        period,
        brier,
        buckets: reliabilityBuckets(all),
      });
      if (!saved.ok) {
        return saved;
      }
      let proposals = 0;
      const byFlavour = groupBy(checks.value, (row) => row.flavour);
      for (const [flavour, flavourRows] of sortedEntries(byFlavour)) {
        for (const [band, bandRows] of sortedEntries(groupBy(flavourRows, (row) => row.band))) {
          const obs = toObs(bandRows);
          const advice = calibrationProposal({
            flavour,
            band: band as Band,
            obs,
            current: current.value,
          });
          if (!advice.propose) {
            continue;
          }
          const staged = await this.ports.proposals.stage(tx, ctx, {
            kind: 'calibration_version',
            key: `calibration:${period}:${flavour}:${band}`,
            flavour,
            band: band as Band,
            newP: advice.newP,
            nextVersion: advice.nextVersion,
            observationCount: obs.length,
          });
          if (!staged.ok) {
            return staged;
          }
          if (staged.value.staged) {
            proposals += 1;
          }
        }
      }
      return ok({ brier, proposals });
    });
  }

  /** Units ordered by expected error times impact, highest first. */
  async rankRecheckQueue(
    ctx: UseCaseContext,
    limit: number,
  ): Promise<Result<readonly RecheckQueueEntry[]>> {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RECHECK_QUEUE_LIMIT) {
      return err(
        appError(
          'validation_failed',
          `limit must be an integer from 1 to ${MAX_RECHECK_QUEUE_LIMIT}`,
        ),
      );
    }
    const candidates = await this.deps.uow.read((tx) => this.ports.recheck.candidates(tx, ctx));
    if (!candidates.ok) {
      return candidates;
    }
    return ok(
      recheckPriority(candidates.value)
        .slice(0, limit)
        .map((entry) => ({ unitId: entry.unitId, priority: entry.expectedError })),
    );
  }

  /**
   * Half-life of one unit scaled by commit activity on its anchored paths. A unit without
   * anchored paths keeps a factor of 1 and never asks for activity.
   */
  async effectiveHalfLife(
    _ctx: UseCaseContext,
    unit: EffectiveHalfLifeUnit,
    nowIso: Iso8601,
  ): Promise<Result<EffectiveHalfLife>> {
    const parsed = parseIso(nowIso);
    if (!parsed.ok) {
      return parsed;
    }
    if (unit.repo === undefined || unit.anchoredPaths.length === 0) {
      return ok({
        days: effectiveHalfLifeDays(unit.flavourHalfLifeDays, 1),
        activityFactor: 1,
        anchoredCommitCount28d: 0,
      });
    }
    const counts = await this.ports.activity.commits28d({
      repo: unit.repo,
      paths: unit.anchoredPaths,
      sinceIso: sinceIso(parsed.value, ACTIVITY_LOOKBACK_DAYS),
    });
    if (!counts.ok) {
      return counts;
    }
    const trace = halfLifeTrace({
      repoMedianCommits28d: finiteOrZero(counts.value.repoMedianCommits28d),
      anchoredPathCommits28d: finiteOrZero(counts.value.anchoredPathCommits28d),
      anchoredPathCount: unit.anchoredPaths.length,
    });
    return ok({
      days: effectiveHalfLifeDays(unit.flavourHalfLifeDays, trace.activityFactor),
      activityFactor: trace.activityFactor,
      anchoredCommitCount28d: trace.anchoredCommitCount28d,
    });
  }

  /** Monthly job: stages a half-life proposal where measured pass-to-failure time drifts far from the configured one. */
  async proposeEmpiricalHalfLives(
    ctx: UseCaseContext,
    nowIso: Iso8601,
  ): Promise<Result<{ proposals: number }>> {
    const parsed = parseIso(nowIso);
    if (!parsed.ok) {
      return parsed;
    }
    const month = nowIso.slice(0, 7);
    return runOrRollback(this.deps.uow, async (tx) => {
      const rows = await this.ports.observations.observations(
        tx,
        sinceIso(parsed.value, HALF_LIFE_OBSERVATION_WINDOW_DAYS),
      );
      if (!rows.ok) {
        return rows;
      }
      let proposals = 0;
      const groups = groupBy(rows.value, (row) => `${row.flavour}\u0000${row.pathGroup}`);
      for (const [, members] of sortedEntries(groups)) {
        const first = members[0];
        if (first === undefined) {
          continue;
        }
        const observations: EmpiricalObservation[] = [];
        for (const member of members) {
          const passedAt = parseIso(member.passedAt);
          const firstFailedAt = parseIso(member.firstFailedAt);
          if (!passedAt.ok || !firstFailedAt.ok) {
            this.deps.logger.warn('half-life observation dropped: malformed timestamp', {
              flavour: member.flavour,
            });
            continue;
          }
          observations.push({ passedAt: passedAt.value, firstFailedAt: firstFailedAt.value });
        }
        const advice = empiricalHalfLifeProposal(observations, first.configuredDays);
        if (!advice.propose) {
          continue;
        }
        const staged = await this.ports.proposals.stage(tx, ctx, {
          kind: 'empirical_half_life',
          key: `half-life:${month}:${first.flavour}:${first.pathGroup}`,
          flavour: first.flavour,
          pathGroup: first.pathGroup,
          proposedDays: advice.proposedDays,
          medianDays: advice.medianDays,
          observationCount: advice.observationCount,
        });
        if (!staged.ok) {
          return staged;
        }
        if (staged.value.staged) {
          proposals += 1;
        }
      }
      return ok({ proposals });
    });
  }
}
