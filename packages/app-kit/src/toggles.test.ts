// SPDX-License-Identifier: Apache-2.0
import { describe, expectTypeOf, it } from 'vitest';

import type { SettingKey, SettingValue, ToggleKey, ToggleMode } from '@ambrosio/schemas';

import type { SettingsReader, ToggleReader } from './toggles';

describe('ToggleReader and SettingsReader', () => {
  it('expose toggle and settings lookup shapes', () => {
    expectTypeOf<ToggleReader>().toEqualTypeOf<{
      mode(key: ToggleKey): ToggleMode;
      isOn(key: ToggleKey): boolean;
    }>();
    expectTypeOf<SettingsReader>().toEqualTypeOf<{
      get<K extends SettingKey>(key: K): SettingValue<K>;
    }>();
  });
});
