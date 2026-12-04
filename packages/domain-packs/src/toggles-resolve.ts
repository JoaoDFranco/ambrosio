// SPDX-License-Identifier: Apache-2.0
// Capability toggle and typed settings resolution from pack layers.

import {
  compileValidator,
  LOCKED_POLICY_KEYS,
  SETTINGS,
  SETTING_KEYS,
  TOGGLES,
  TOGGLE_KEYS,
  TOGGLE_MODES,
  settingDefault,
  type Layer,
  type LockedPolicyKey,
  type SettingKey,
  type SettingValue,
  type ToggleKey,
  type ToggleMode,
} from '@ambrosio/schemas';

import { bindingLockPrefixes, collectLockedKeys, isPathLocked } from './locked';
import { layerRank, LOCKING_LAYERS, type LayerInput } from './layers';
import { mergeLayers } from './merge';

/** One pack layer contribution for toggle and settings resolution. */
export type ToggleLayerInput = LayerInput;

export type ToggleViolation = {
  readonly key: string;
  readonly layer: Layer;
  readonly packId: string;
  readonly attemptedMode: unknown;
};

export type ToggleEntry = {
  readonly key: ToggleKey;
  readonly mode: ToggleMode;
  readonly setBy: Layer | 'default';
  readonly locked: boolean;
};

export type ToggleResolution = {
  readonly toggles: readonly ToggleEntry[];
  readonly violations: readonly ToggleViolation[];
};

export type SettingViolation = {
  readonly key: SettingKey;
  readonly layer: Layer;
  readonly packId: string;
  readonly attemptedValue: unknown;
};

export type SettingsResolution = {
  readonly settings: Readonly<{ [K in SettingKey]: SettingValue<K> }>;
  readonly violations: readonly SettingViolation[];
};

export type PolicyViolation = {
  readonly path: string;
  readonly layer: Layer;
  readonly packId: string;
  readonly attemptedValue: unknown;
};

export type PolicyResolution = {
  readonly policies: Readonly<Record<LockedPolicyKey, boolean>>;
  readonly violations: readonly PolicyViolation[];
};

const TOGGLE_MODE_SET: ReadonlySet<string> = new Set(TOGGLE_MODES);
const LOCKING_LAYER_SET: ReadonlySet<Layer> = new Set(LOCKING_LAYERS);

function isToggleMode(value: unknown): value is ToggleMode {
  return typeof value === 'string' && TOGGLE_MODE_SET.has(value);
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function readToggleOverrides(config: unknown): Readonly<Record<string, unknown>> {
  const record = readRecord(config);
  if (record === undefined) {
    return {};
  }
  const nested = readRecord(record.toggles);
  const merged: Record<string, unknown> = nested !== undefined ? { ...nested } : {};
  for (const key of TOGGLE_KEYS) {
    if (Object.hasOwn(record, key)) {
      merged[key] = record[key];
    }
  }
  return merged;
}

function readSettingOverrides(config: unknown): Readonly<Record<string, unknown>> {
  const record = readRecord(config);
  if (record === undefined) {
    return {};
  }
  const nested = readRecord(record.settings);
  const merged: Record<string, unknown> = nested !== undefined ? { ...nested } : {};
  for (const key of SETTING_KEYS) {
    if (Object.hasOwn(record, key)) {
      merged[key] = record[key];
    }
  }
  return merged;
}

function acceptsSettingValue<K extends SettingKey>(
  key: K,
  value: unknown,
): value is SettingValue<K> {
  return compileValidator(SETTINGS[key].schema).check(value);
}

function registryLockedOn(key: ToggleKey): boolean {
  const entry = TOGGLES[key];
  return entry.locked || (entry.default as ToggleMode) === 'locked_on';
}

function orderedLayers(layers: readonly ToggleLayerInput[]): readonly ToggleLayerInput[] {
  return [...layers].sort((left, right) => {
    const rankDelta = layerRank(left.layer) - layerRank(right.layer);
    if (rankDelta !== 0) {
      return rankDelta;
    }
    return 0;
  });
}

/** True when the mode counts as enabled for ToggleReader.isOn. */
export function isToggleOn(mode: ToggleMode): boolean {
  return mode === 'on' || mode === 'locked_on';
}

/** Resolves effective toggle modes with locked_on and org lock enforcement. */
export function resolveToggles(layers: readonly ToggleLayerInput[]): ToggleResolution {
  const violations: ToggleViolation[] = [];
  const collected = collectLockedKeys(layers);
  const modes = new Map<ToggleKey, ToggleMode>();
  const setBy = new Map<ToggleKey, Layer | 'default'>();
  const locked = new Map<ToggleKey, boolean>();

  for (const key of TOGGLE_KEYS) {
    modes.set(key, TOGGLES[key].default);
    setBy.set(key, 'default');
    locked.set(key, registryLockedOn(key));
  }

  for (const input of orderedLayers(layers)) {
    const binding = bindingLockPrefixes(collected.declarations, input.layer);
    const overrides = readToggleOverrides(input.config);
    for (const [rawKey, rawMode] of Object.entries(overrides)) {
      if (!Object.hasOwn(TOGGLES, rawKey)) {
        violations.push({
          key: rawKey,
          layer: input.layer,
          packId: input.packId,
          attemptedMode: rawMode,
        });
        continue;
      }
      const key = rawKey as ToggleKey;
      if (!isToggleMode(rawMode)) {
        violations.push({
          key: rawKey,
          layer: input.layer,
          packId: input.packId,
          attemptedMode: rawMode,
        });
        continue;
      }
      const attemptedMode = rawMode;
      const currentMode = modes.get(key) ?? TOGGLES[key].default;

      if (registryLockedOn(key) && attemptedMode !== 'locked_on') {
        violations.push({
          key: rawKey,
          layer: input.layer,
          packId: input.packId,
          attemptedMode,
        });
        continue;
      }

      if (isPathLocked(key, binding)) {
        violations.push({
          key: rawKey,
          layer: input.layer,
          packId: input.packId,
          attemptedMode,
        });
        continue;
      }

      if (attemptedMode === 'locked_on' && !LOCKING_LAYER_SET.has(input.layer)) {
        violations.push({
          key: rawKey,
          layer: input.layer,
          packId: input.packId,
          attemptedMode,
        });
        continue;
      }

      if (attemptedMode === 'locked_on') {
        locked.set(key, true);
      }

      if (
        locked.get(key) === true &&
        attemptedMode !== 'locked_on' &&
        attemptedMode !== currentMode
      ) {
        violations.push({
          key: rawKey,
          layer: input.layer,
          packId: input.packId,
          attemptedMode,
        });
        continue;
      }

      modes.set(key, attemptedMode);
      setBy.set(key, input.layer);
    }
  }

  const toggles = TOGGLE_KEYS.map((key) => {
    const packLocked = collected.declarations.some((declaration) => declaration.path === key);
    return Object.freeze({
      key,
      mode: modes.get(key) ?? TOGGLES[key].default,
      setBy: setBy.get(key) ?? 'default',
      locked: (locked.get(key) ?? registryLockedOn(key)) || packLocked,
    });
  });

  return {
    toggles: Object.freeze(toggles),
    violations: Object.freeze(violations),
  };
}

/** Resolves typed settings with registry defaults and range validation. */
export function resolveSettings(layers: readonly ToggleLayerInput[]): SettingsResolution {
  const violations: SettingViolation[] = [];
  const values = {} as Record<SettingKey, SettingValue<SettingKey>>;

  for (const key of SETTING_KEYS) {
    values[key] = settingDefault(key);
  }

  for (const input of orderedLayers(layers)) {
    const overrides = readSettingOverrides(input.config);
    for (const key of SETTING_KEYS) {
      if (!Object.hasOwn(overrides, key)) {
        continue;
      }
      const candidate = overrides[key];
      if (!acceptsSettingValue(key, candidate)) {
        violations.push({
          key,
          layer: input.layer,
          packId: input.packId,
          attemptedValue: candidate,
        });
        continue;
      }
      values[key] = candidate;
    }
  }

  return {
    settings: values as { [K in SettingKey]: SettingValue<K> },
    violations: Object.freeze(violations),
  };
}

/** Resolves org-locked policy switches; they stay true and cannot be weakened downstream. */
export function resolvePolicies(layers: readonly ToggleLayerInput[]): PolicyResolution {
  const merged = mergeLayers(layers);
  const violations: PolicyViolation[] = [];
  if (merged.ok) {
    for (const violation of merged.value.violations) {
      if ((LOCKED_POLICY_KEYS as readonly string[]).includes(violation.path)) {
        violations.push({
          path: violation.path,
          layer: violation.layer,
          packId: violation.packId,
          attemptedValue: violation.attemptedValue,
        });
      }
    }
  }
  const policies = Object.freeze(
    Object.fromEntries(LOCKED_POLICY_KEYS.map((key) => [key, true as const])) as Record<
      LockedPolicyKey,
      boolean
    >,
  );
  return {
    policies,
    violations: Object.freeze(violations),
  };
}
