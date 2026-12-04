// SPDX-License-Identifier: Apache-2.0
import type { Clock, IdGenerator } from '@ambrosio/kernel';

import type { EventSink } from './events';
import type { Logger } from './logger';
import type { SettingsReader, ToggleReader } from './toggles';
import type { UnitOfWork } from './unit-of-work';

/** Shared dependencies for every application service constructor. */
export interface AppDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly uow: UnitOfWork;
  readonly events: EventSink;
  readonly toggles: ToggleReader;
  readonly settings: SettingsReader;
  readonly logger: Logger;
}
