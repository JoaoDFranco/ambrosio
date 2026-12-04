// SPDX-License-Identifier: Apache-2.0
// Deterministic application dependencies for evaluation tests.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import type { Clock, IdGenerator } from '@ambrosio/kernel';

/** Clock whose time only moves when a test advances or sets it. */
export class TestClock implements Clock {
  private current: Date;

  constructor(start: string = '2026-01-15T12:00:00.000Z') {
    this.current = new Date(start);
  }

  now(): Date {
    return new Date(this.current.getTime());
  }

  advanceMs(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }

  advanceMinutes(minutes: number): void {
    this.advanceMs(minutes * 60_000);
  }

  advanceDays(days: number): void {
    this.advanceMs(days * 86_400_000);
  }

  set(iso: string): void {
    this.current = new Date(iso);
  }
}

/** Ids of the form 00000000-0000-4000-8000-000000000001, counting up from one. */
export class CountingIds implements IdGenerator {
  private counter: number;

  constructor(start: number = 0) {
    this.counter = start;
  }

  next(): string {
    this.counter += 1;
    return uuidFor(this.counter);
  }
}

/** The uuid that {@link CountingIds} produces for a counter value. */
export function uuidFor(counter: number): string {
  return `00000000-0000-4000-8000-${counter.toString(16).padStart(12, '0')}`;
}

export type EvalTestDeps = {
  readonly deps: AppDeps;
  readonly clock: TestClock;
  readonly ids: CountingIds;
};

export const EVAL_TEST_CTX: UseCaseContext = {
  actor: 'user',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

export const EVAL_MACHINE_CTX: UseCaseContext = {
  actor: 'job:eval',
  workspaceId: EVAL_TEST_CTX.workspaceId,
  requestId: EVAL_TEST_CTX.requestId,
};

/** Application dependencies on a fixed clock and counting ids; overrides use the app-kit fakes. */
export function createEvalTestDeps(
  toggles: ConstructorParameters<typeof StaticToggles>[0] = {},
  settings: ConstructorParameters<typeof StaticSettings>[0] = {},
  idStart: number = 0,
): EvalTestDeps {
  const clock = new TestClock();
  const ids = new CountingIds(idStart);
  const deps: AppDeps = {
    clock,
    ids,
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    toggles: new StaticToggles(toggles),
    settings: new StaticSettings(settings),
    logger: newRecordingLogger(),
  };
  return { deps, clock, ids };
}
