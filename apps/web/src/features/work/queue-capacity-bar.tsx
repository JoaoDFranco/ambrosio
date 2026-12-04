// SPDX-License-Identifier: Apache-2.0
/** Capacity summary for the work queue board. */

type CapacityBarProps = {
  readonly runningTotal: number;
  readonly maxConcurrent: number;
  readonly limitsUnknown: boolean;
  readonly maxPerRepo: number;
  readonly runningByRepo: Readonly<Record<string, number>>;
  readonly runningWithoutRepo: number;
  readonly reviewCount: number | null;
  readonly reviewLimit: number;
  readonly runsUnknown: boolean;
  readonly prsUnknown: boolean;
  readonly reviewHoldUnevaluated: boolean;
};

export function CapacityBar({
  runningTotal,
  maxConcurrent,
  limitsUnknown,
  maxPerRepo,
  runningByRepo,
  runningWithoutRepo,
  reviewCount,
  reviewLimit,
  runsUnknown,
  prsUnknown,
  reviewHoldUnevaluated,
}: CapacityBarProps): React.JSX.Element {
  const repoEntries = Object.entries(runningByRepo);
  const runningLabel = runsUnknown ? 'unknown' : String(runningTotal);
  const maxConcurrentLabel = limitsUnknown ? 'unknown' : String(maxConcurrent);
  const maxPerRepoLabel = limitsUnknown ? 'unknown' : String(maxPerRepo);
  const reviewLimitLabel = limitsUnknown ? 'unknown' : String(reviewLimit);
  const reviewLine =
    reviewCount === null || prsUnknown ? 'unknown' : `${reviewCount} / ${reviewLimitLabel}`;
  return (
    <section
      data-testid="capacity-bar"
      className="stripe"
      data-tone="neutral"
      aria-label="Capacity"
    >
      <h2 className="muted">Capacity</h2>
      {runsUnknown ? (
        <p role="status" className="muted">
          Running run counts may be incomplete while more pages load.
        </p>
      ) : null}
      {reviewHoldUnevaluated ? (
        <p role="status" className="muted">
          Review-capacity hold cannot be evaluated until agent PR counts are available.
        </p>
      ) : null}
      <ul className="stack" data-gap="1">
        <li>
          Running runs: {runningLabel} / {maxConcurrentLabel}
        </li>
        <li>Per repository limit: {maxPerRepoLabel} concurrent</li>
        {repoEntries.length === 0 ? (
          <li className="muted">No repositories with running work</li>
        ) : (
          repoEntries.map(([repo, count]) => (
            <li key={repo}>
              {repo}: {runsUnknown ? 'unknown' : `${count} / ${maxPerRepoLabel}`}
            </li>
          ))
        )}
        {runningWithoutRepo > 0 ? (
          <li>Runs without a repository: {runsUnknown ? 'unknown' : runningWithoutRepo}</li>
        ) : null}
        <li>Agent PRs awaiting review: {reviewLine}</li>
      </ul>
    </section>
  );
}
