// SPDX-License-Identifier: Apache-2.0
import type { SettingKey, SettingValue, ToggleKey, ToggleMode } from '@ambrosio/schemas';

/** Reads capability toggle modes from layered configuration. */
export interface ToggleReader {
  mode(key: ToggleKey): ToggleMode;
  isOn(key: ToggleKey): boolean;
}

/** Reads typed settings with registry defaults. */
export interface SettingsReader {
  get<K extends SettingKey>(key: K): SettingValue<K>;
}
