// SPDX-License-Identifier: Apache-2.0
// Activity-scaled half-life: busy code areas age faster than quiet ones. Inputs carry commit
// times and paths only, so people are never counted.

export const ACTIVITY_CLAMP = { min: 0.25, max: 2.0 } as const;

export const ACTIVITY_WINDOW_DAYS = 28;
export const EMPIRICAL_MIN_OBSERVATIONS = 20;
export const EMPIRICAL_DEVIATION_THRESHOLD = 0.5;

const MS_PER_DAY = 86_400_000;

/** One commit as seen by activity measurement; deliberately has no author fields. */
export type CommitActivity = {
  readonly committedAt: Date;
  readonly paths: readonly string[];
};

export type ActivityInput = {
  readonly repoMedianCommits28d: number;
  readonly anchoredPathCommits28d: number;
  readonly anchoredPathCount: number;
};

export type HalfLifeTrace = {
  readonly activityFactor: number;
  readonly anchoredCommitCount28d: number;
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Ratio of the repository median commit rate to the anchored paths' rate, clamped. */
export function activityFactor(input: ActivityInput): number {
  if (input.anchoredPathCount === 0) {
    return 1;
  }
  return clamp(
    input.repoMedianCommits28d / Math.max(1, input.anchoredPathCommits28d),
    ACTIVITY_CLAMP.min,
    ACTIVITY_CLAMP.max,
  );
}

/** Scales a flavour half-life by the activity factor; immutable flavours stay null. */
export function effectiveHalfLifeDays(
  flavourHalfLifeDays: number | null,
  factor: number,
): number | null {
  if (flavourHalfLifeDays === null) {
    return null;
  }
  return flavourHalfLifeDays * factor;
}

/** Values recorded on a score trace so the half-life can be explained later. */
export function halfLifeTrace(input: ActivityInput): HalfLifeTrace {
  return {
    activityFactor: activityFactor(input),
    anchoredCommitCount28d: input.anchoredPathCommits28d,
  };
}

function pathIsAnchored(path: string, anchoredPath: string): boolean {
  const anchor = anchoredPath.endsWith('/') ? anchoredPath.slice(0, -1) : anchoredPath;
  return path === anchor || path.startsWith(`${anchor}/`);
}

/** Counts commits inside the window that touch at least one anchored path. */
export function countAnchoredCommits(
  commits: readonly CommitActivity[],
  anchoredPaths: readonly string[],
  now: Date,
  windowDays: number = ACTIVITY_WINDOW_DAYS,
): number {
  const earliest = now.getTime() - windowDays * MS_PER_DAY;
  let count = 0;
  for (const commit of commits) {
    const at = commit.committedAt.getTime();
    if (at < earliest || at > now.getTime()) {
      continue;
    }
    const touches = commit.paths.some((path) =>
      anchoredPaths.some((anchored) => pathIsAnchored(path, anchored)),
    );
    if (touches) {
      count += 1;
    }
  }
  return count;
}

export type EmpiricalObservation = {
  readonly passedAt: Date;
  readonly firstFailedAt: Date;
};

export type EmpiricalHalfLifeProposal =
  | { readonly propose: false }
  | {
      readonly propose: true;
      readonly medianDays: number;
      readonly proposedDays: number;
      readonly observationCount: number;
    };

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] ?? 0;
  if (sorted.length % 2 === 1) {
    return upper;
  }
  const lower = sorted[middle - 1] ?? upper;
  return (lower + upper) / 2;
}

/** Proposes a new half-life when measured pass-to-failure times differ strongly from the config. */
export function empiricalHalfLifeProposal(
  obs: readonly EmpiricalObservation[],
  configuredDays: number,
): EmpiricalHalfLifeProposal {
  if (obs.length < EMPIRICAL_MIN_OBSERVATIONS || !(configuredDays > 0)) {
    return { propose: false };
  }
  const medianDays = median(
    obs.map((entry) => (entry.firstFailedAt.getTime() - entry.passedAt.getTime()) / MS_PER_DAY),
  );
  if (Math.abs(medianDays - configuredDays) / configuredDays <= EMPIRICAL_DEVIATION_THRESHOLD) {
    return { propose: false };
  }
  return {
    propose: true,
    medianDays,
    proposedDays: Math.max(1, Math.round(medianDays)),
    observationCount: obs.length,
  };
}
