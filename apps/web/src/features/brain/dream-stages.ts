// SPDX-License-Identifier: Apache-2.0
/** Folds Dream stream events over a status snapshot into one state per stage. */

import { assertNever } from '@ambrosio/kernel';
import type { DreamStatusResponse } from '@ambrosio/schemas';

import type { DreamStreamEvent } from '../../api/hooks/knowledge';

export const DREAM_STAGE_NUMBERS = [1, 2, 3, 4, 5, 6, 7] as const;
export type DreamStageNumber = (typeof DREAM_STAGE_NUMBERS)[number];

export type DreamStageState = 'pending' | 'running' | 'done' | 'skipped' | 'failed';

function eventStage(event: DreamStreamEvent): DreamStageNumber | undefined {
  if (typeof event.data !== 'object' || event.data === null) {
    return undefined;
  }
  const stage = (event.data as Readonly<Record<string, unknown>>)['stage'];
  return typeof stage === 'number' && DREAM_STAGE_NUMBERS.some((n) => n === stage)
    ? (stage as DreamStageNumber)
    : undefined;
}

function seedFromStatus(
  status: DreamStatusResponse | undefined,
): Map<DreamStageNumber, DreamStageState> {
  const states = new Map<DreamStageNumber, DreamStageState>();
  for (const stage of DREAM_STAGE_NUMBERS) {
    states.set(stage, 'pending');
  }
  if (status === undefined || status.state === 'idle' || status.stage === null) {
    return states;
  }
  for (const stage of DREAM_STAGE_NUMBERS) {
    if (stage < status.stage) {
      states.set(stage, 'done');
    } else if (stage === status.stage) {
      states.set(stage, status.state === 'running' ? 'running' : 'pending');
    }
  }
  return states;
}

/** Folds stream events over the status snapshot into one state per stage. */
export function computeStageStates(
  status: DreamStatusResponse | undefined,
  events: readonly DreamStreamEvent[],
): ReadonlyMap<DreamStageNumber, DreamStageState> {
  const states = seedFromStatus(status);
  let current: DreamStageNumber | undefined =
    status?.state === 'running'
      ? ((status.stage as DreamStageNumber | null) ?? undefined)
      : undefined;
  for (const event of events) {
    const stage = eventStage(event);
    switch (event.type) {
      case 'stage_started':
        if (stage !== undefined) {
          states.set(stage, 'running');
          current = stage;
        }
        break;
      case 'stage_committed':
        if (stage !== undefined) {
          states.set(stage, 'done');
          if (current === stage) {
            current = undefined;
          }
        }
        break;
      case 'paused':
        break;
      case 'failed': {
        const failed = stage ?? current;
        if (failed !== undefined) {
          states.set(failed, 'failed');
        }
        current = undefined;
        break;
      }
      case 'completed':
        for (const [number, state] of states) {
          if (state === 'running') {
            states.set(number, 'done');
          } else if (state === 'pending') {
            states.set(number, 'skipped');
          }
        }
        current = undefined;
        break;
      default:
        assertNever(event.type);
    }
  }
  return states;
}
