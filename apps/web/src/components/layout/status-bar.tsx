// SPDX-License-Identifier: Apache-2.0
import type { ReactNode } from 'react';

export type ConnectionState = 'connected' | 'reconnecting' | 'offline';

export type StatusBarProps = {
  awaitingReviewCount: number;
  reviewCapacityLimit?: number;
  runningCount: number;
  maxConcurrent?: number;
  connectionState: ConnectionState;
  accessory?: ReactNode;
};

const DEFAULT_REVIEW_CAPACITY = 3;
const DEFAULT_MAX_CONCURRENT = 2;

function connectionLabel(state: ConnectionState): string {
  switch (state) {
    case 'connected':
      return 'Connected';
    case 'reconnecting':
      return 'Reconnecting';
    case 'offline':
      return 'Offline';
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

export function StatusBar({
  awaitingReviewCount,
  reviewCapacityLimit = DEFAULT_REVIEW_CAPACITY,
  runningCount,
  maxConcurrent = DEFAULT_MAX_CONCURRENT,
  connectionState,
  accessory,
}: StatusBarProps): React.JSX.Element {
  const atLimit = awaitingReviewCount > reviewCapacityLimit;
  const capacityText = `${awaitingReviewCount} / ${reviewCapacityLimit} agent PRs awaiting review`;
  const runningText = `${runningCount} / ${maxConcurrent} runs active`;
  const liveMessage = atLimit
    ? `${capacityText}. Holding new implementation runs.`
    : `${capacityText}. ${runningText}. ${connectionLabel(connectionState)}.`;

  return (
    <footer className="status-bar" role="contentinfo" data-testid="status-bar">
      <div data-testid="review-capacity" data-state={atLimit ? 'at-limit' : 'ok'}>
        {capacityText}
        {atLimit ? ' — holding new implementation runs' : null}
      </div>
      <div data-testid="running-count">{runningText}</div>
      <div data-testid="connection-state" data-state={connectionState}>
        {connectionLabel(connectionState)}
      </div>
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {liveMessage}
      </div>
      {accessory}
    </footer>
  );
}
