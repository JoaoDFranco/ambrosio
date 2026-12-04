// SPDX-License-Identifier: Apache-2.0
// Deterministic application dependencies for tests.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import type { Clock, IdGenerator } from '@ambrosio/kernel';

/** Clock whose time only moves when a test advances it. */
export class TestClock implements Clock {
  private current: Date;

  constructor(start: string = '2026-01-15T12:00:00.000Z') {
    this.current = new Date(start);
  }

  now(): Date {
    return new Date(this.current.getTime());
  }

  advanceMinutes(minutes: number): void {
    this.current = new Date(this.current.getTime() + minutes * 60_000);
  }
}

/** Ids of the form 00000000-0000-4000-8000-000000000001, counting up from one. */
export class CountingIds implements IdGenerator {
  private counter = 0;

  next(): string {
    this.counter += 1;
    return `00000000-0000-4000-8000-${this.counter.toString(16).padStart(12, '0')}`;
  }
}

export type TestDeps = {
  readonly deps: AppDeps;
  readonly clock: TestClock;
  readonly uow: InMemoryUnitOfWork;
  readonly events: RecordingEventSink;
};

export const TEST_CTX: UseCaseContext = {
  actor: 'user',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

/** Builds application dependencies; toggle and setting overrides use the app-kit fakes. */
export function createTestDeps(
  toggles: ConstructorParameters<typeof StaticToggles>[0] = {},
  settings: ConstructorParameters<typeof StaticSettings>[0] = {},
): TestDeps {
  const clock = new TestClock();
  const uow = new InMemoryUnitOfWork();
  const events = new RecordingEventSink();
  const deps: AppDeps = {
    clock,
    ids: new CountingIds(),
    uow,
    events,
    toggles: new StaticToggles(toggles),
    settings: new StaticSettings(settings),
    logger: newRecordingLogger(),
  };
  return { deps, clock, uow, events };
}
