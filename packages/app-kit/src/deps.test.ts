// SPDX-License-Identifier: Apache-2.0
import { describe, expectTypeOf, it } from 'vitest';

import type { Clock, IdGenerator } from '@ambrosio/kernel';

import type { AppDeps } from './deps';
import type { EventSink } from './events';
import type { Logger } from './logger';
import type { SettingsReader, ToggleReader } from './toggles';
import type { UnitOfWork } from './unit-of-work';

describe('AppDeps', () => {
  it('lists exactly the shared application ports', () => {
    expectTypeOf<AppDeps>().toEqualTypeOf<{
      readonly clock: Clock;
      readonly ids: IdGenerator;
      readonly uow: UnitOfWork;
      readonly events: EventSink;
      readonly toggles: ToggleReader;
      readonly settings: SettingsReader;
      readonly logger: Logger;
    }>();
  });

  it('rejects extra dependency fields', () => {
    type ExtraDeps = AppDeps & { readonly cache: unknown };
    expectTypeOf<ExtraDeps>().not.toEqualTypeOf<AppDeps>();
    type Exact = AppDeps extends ExtraDeps ? (ExtraDeps extends AppDeps ? true : false) : false;
    expectTypeOf<Exact>().toEqualTypeOf<false>();
  });
});
