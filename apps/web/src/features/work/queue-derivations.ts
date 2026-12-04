// SPDX-License-Identifier: Apache-2.0
/** Pure helpers for the work queue board. */

import { assertNever } from '@ambrosio/kernel';
import type {
  IntakeSubstate,
  RunResponse,
  SettingsResponse,
  WorkItemResponse,
  WorkItemStatus,
} from '@ambrosio/schemas';
import type { SettingKey } from '@ambrosio/schemas';

import { runningRuns } from '../today/today-derivations';

/** Fixed column order for the work queue board. */
export const QUEUE_COLUMN_ORDER = [
  'inbox',
  'ready',
  'intake',
  'planned',
  'running',
  'in_review',
  'done',
  'abandoned',
  'followed_up',
] as const satisfies readonly WorkItemStatus[];

export type QueueColumnStatus = (typeof QUEUE_COLUMN_ORDER)[number];

export type StripeTone = 'neutral' | 'info' | 'accent' | 'success' | 'warning' | 'danger';

export function columnLabel(status: QueueColumnStatus): string {
  switch (status) {
    case 'inbox':
      return 'Inbox';
    case 'ready':
      return 'Ready';
    case 'intake':
      return 'Intake';
    case 'planned':
      return 'Planned';
    case 'running':
      return 'Running';
    case 'in_review':
      return 'In review';
    case 'done':
      return 'Done';
    case 'abandoned':
      return 'Abandoned';
    case 'followed_up':
      return 'Followed up';
    default:
      return assertNever(status);
  }
}

export function intakeSubstateLabel(substate: IntakeSubstate): string {
  switch (substate) {
    case 'gathering':
      return 'Gathering';
    case 'waiting_for_me':
      return 'Waiting for me';
    case 'waiting_for_others':
      return 'Waiting for others';
    case 'confirmed':
      return 'Confirmed';
    default:
      return assertNever(substate);
  }
}

export function settingNumber<K extends SettingKey>(
  settings: SettingsResponse | undefined,
  key: K,
  fallback: number,
): number {
  const raw = settings?.values[key];
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return raw;
  }
  return fallback;
}

export type RunningRunCounts = {
  readonly byRepo: Readonly<Record<string, number>>;
  readonly withoutRepo: number;
};

export function runningRunCounts(runs: readonly RunResponse[]): RunningRunCounts {
  const byRepo: Record<string, number> = {};
  let withoutRepo = 0;
  for (const run of runningRuns(runs)) {
    if (run.repo === undefined) {
      withoutRepo += 1;
      continue;
    }
    byRepo[run.repo] = (byRepo[run.repo] ?? 0) + 1;
  }
  return { byRepo, withoutRepo };
}

export function workflowCaption(item: WorkItemResponse): string {
  const assigned = item.assignedWorkflow;
  if (assigned !== undefined) {
    if (assigned.source === 'flavour_default') {
      return `Flavour default workflow: ${assigned.key}`;
    }
    return `Intake recommended: ${assigned.key}`;
  }
  switch (item.origin) {
    case 'studio':
      return 'Flavour default workflow';
    case 'imported':
      return 'Intake recommended work kind (pending dossier)';
    case 'local':
      return '—';
    default:
      return assertNever(item.origin);
  }
}

export function readinessSummary(item: WorkItemResponse): string {
  const readiness = item.readiness;
  if (readiness === undefined) {
    return 'Readiness unknown';
  }
  return readiness.definitionOfReady === 'passes' ? 'DoR: pass' : 'DoR: fail';
}

export function originBadgeTone(origin: WorkItemResponse['origin']): 'info' | 'accent' | 'neutral' {
  switch (origin) {
    case 'studio':
      return 'accent';
    case 'imported':
      return 'info';
    case 'local':
      return 'neutral';
    default:
      return assertNever(origin);
  }
}

export function workItemOpenPath(item: WorkItemResponse): string | null {
  const preferredPath = ((): string | null => {
    switch (item.status) {
      case 'intake':
        return item.activeIntakeRunId !== undefined ? `/intake/${item.activeIntakeRunId}` : null;
      case 'planned':
        return item.activePlanId !== undefined ? `/plans/${item.activePlanId}` : null;
      case 'running':
      case 'in_review':
        return item.activeRunId !== undefined ? `/runs/${item.activeRunId}` : null;
      case 'inbox':
      case 'ready':
      case 'done':
      case 'abandoned':
      case 'followed_up':
        return null;
      default:
        return assertNever(item.status);
    }
  })();
  if (preferredPath !== null) {
    return preferredPath;
  }
  if (item.activeIntakeRunId !== undefined) {
    return `/intake/${item.activeIntakeRunId}`;
  }
  if (item.activePlanId !== undefined) {
    return `/plans/${item.activePlanId}`;
  }
  if (item.activeRunId !== undefined) {
    return `/runs/${item.activeRunId}`;
  }
  return null;
}

export function workCardStripeTone(item: WorkItemResponse): StripeTone {
  if (item.readiness?.definitionOfReady === 'fails') {
    return 'warning';
  }
  switch (item.status) {
    case 'inbox':
    case 'ready':
    case 'intake':
    case 'planned':
    case 'followed_up':
      return 'neutral';
    case 'running':
      return 'info';
    case 'in_review':
      return 'accent';
    case 'done':
      return 'success';
    case 'abandoned':
      return 'danger';
    default:
      return assertNever(item.status);
  }
}

function toQueueColumnStatus(status: WorkItemStatus): QueueColumnStatus {
  switch (status) {
    case 'inbox':
    case 'ready':
    case 'intake':
    case 'planned':
    case 'running':
    case 'in_review':
    case 'done':
    case 'abandoned':
    case 'followed_up':
      return status;
    default:
      return assertNever(status);
  }
}

export function groupByStatus(
  items: readonly WorkItemResponse[],
): Readonly<Record<QueueColumnStatus, readonly WorkItemResponse[]>> {
  const groups = Object.fromEntries(
    QUEUE_COLUMN_ORDER.map((status) => [status, [] as WorkItemResponse[]]),
  ) as Record<QueueColumnStatus, WorkItemResponse[]>;
  for (const item of items) {
    groups[toQueueColumnStatus(item.status)].push(item);
  }
  return groups;
}
