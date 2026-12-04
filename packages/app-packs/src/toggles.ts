// SPDX-License-Identifier: Apache-2.0
// Toggle and settings application service from packs and persisted rows.

import type { AppDeps, SettingsReader, ToggleReader, UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import {
  compileValidator,
  isLockedToggle,
  isToggleModeOn,
  LOCKED_POLICY_KEYS,
  SETTING_KEYS,
  SETTINGS,
  TOGGLE_MODES,
  TOGGLES,
  type SettingKey,
  type SettingValue,
  type ToggleKey,
  type ToggleMode,
} from '@ambrosio/schemas';
import type { Layer } from '@ambrosio/schemas';

import type { LayerInput } from '@ambrosio/domain-packs';
import {
  bindingLockPrefixes,
  collectLockedKeys,
  isPathLocked,
  type LockDeclaration,
} from '@ambrosio/domain-packs';
import {
  resolveSettings,
  resolveToggles,
  type SettingViolation,
  type ToggleEntry,
} from '@ambrosio/domain-packs';

import type { PacksPorts } from './ports/packs';
import type { PacksService } from './packs';

export type ToggleListEntry = {
  readonly key: ToggleKey;
  readonly mode: ToggleMode;
  readonly setBy: ToggleEntry['setBy'];
  readonly locked: boolean;
};

export class ToggleService implements ToggleReader, SettingsReader {
  private readonly deps: AppDeps;
  private readonly ports: PacksPorts;
  private readonly packs: PacksService;

  private togglesByKey = new Map<ToggleKey, ToggleMode>();
  private toggleSetBy = new Map<ToggleKey, ToggleEntry['setBy']>();
  private toggleLocked = new Map<ToggleKey, boolean>();
  private settingsSnapshot: { [K in SettingKey]: SettingValue<K> };

  constructor(deps: AppDeps, ports: PacksPorts, packs: PacksService) {
    this.deps = deps;
    this.ports = ports;
    this.packs = packs;
    for (const key of Object.keys(TOGGLES) as ToggleKey[]) {
      this.togglesByKey.set(key, TOGGLES[key].default);
      this.toggleSetBy.set(key, 'default');
      this.toggleLocked.set(key, isLockedToggle(key) || TOGGLES[key].default === 'locked_on');
    }
    this.settingsSnapshot = Object.fromEntries(
      SETTING_KEYS.map((key) => [key, SETTINGS[key].default] as const),
    ) as { [K in SettingKey]: SettingValue<K> };
  }

  mode(key: ToggleKey): ToggleMode {
    return this.togglesByKey.get(key) ?? TOGGLES[key].default;
  }

  isOn(key: ToggleKey): boolean {
    return isToggleModeOn(this.mode(key));
  }

  get<K extends SettingKey>(key: K): SettingValue<K> {
    return this.settingsSnapshot[key];
  }

  async reload(ctx: UseCaseContext): Promise<Result<void, AppError>> {
    const merged = await this.packs.loadLayers(ctx);
    if (!merged.ok) {
      return merged;
    }
    const rows = await this.ports.settings.listForWorkspace(ctx.workspaceId);
    if (!rows.ok) {
      return rows;
    }

    const layerInputs: LayerInput[] = [...merged.value.layerInputs];

    for (const row of rows.value) {
      layerInputs.push(layerInputFromSettingRow(row));
    }

    const toggles = resolveToggles(layerInputs);
    for (const entry of toggles.toggles) {
      this.togglesByKey.set(entry.key, entry.mode);
      this.toggleSetBy.set(entry.key, entry.setBy);
      this.toggleLocked.set(entry.key, entry.locked);
    }
    for (const violation of toggles.violations) {
      this.deps.logger.warn('Ignored toggle value', {
        key: violation.key,
        layer: violation.layer,
        packId: violation.packId,
      });
    }

    const declarations = collectLockedKeys(layerInputs).declarations;
    const unlocked = withoutLockedSettings(layerInputs, declarations);
    const settings = resolveSettings(unlocked.inputs);
    this.settingsSnapshot = settings.settings;
    for (const violation of [...unlocked.violations, ...settings.violations]) {
      this.deps.logger.warn('Ignored setting value', {
        key: violation.key,
        layer: violation.layer,
        packId: violation.packId,
      });
    }

    return ok(undefined);
  }

  /** Checks that one personal change is known, valid, unlocked and effective, without writing. */
  async validateChange(
    ctx: UseCaseContext,
    key: string,
    value: unknown,
  ): Promise<Result<void, AppError>> {
    if ((LOCKED_POLICY_KEYS as readonly string[]).includes(key)) {
      return err(appError('forbidden', 'Configuration path is locked'));
    }

    if (Object.hasOwn(TOGGLES, key)) {
      const toggleKey = key as ToggleKey;
      if (value === 'locked_on') {
        return err(appError('validation_failed', 'Value does not match schema'));
      }
      if (!isToggleModeValue(value)) {
        return err(appError('validation_failed', 'Value does not match schema'));
      }
      const mergedLoad = await this.packs.loadLayers(ctx);
      if (!mergedLoad.ok) {
        return mergedLoad;
      }
      const previewInputs: LayerInput[] = [
        ...mergedLoad.value.layerInputs,
        layerInputFromSettingRow({ key: toggleKey, value, setByLayer: 'personal' }),
      ];
      const preview = resolveToggles(previewInputs);
      if (preview.violations.some((violation) => violation.key === toggleKey)) {
        return err(appError('forbidden', 'Toggle is locked'));
      }
      const resolved = preview.toggles.find((entry) => entry.key === toggleKey);
      if (resolved === undefined || resolved.mode !== value) {
        return err(appError('forbidden', 'Toggle change would not take effect'));
      }
      return ok(undefined);
    }

    if (Object.hasOwn(SETTINGS, key)) {
      const settingKey = key as SettingKey;
      const validator = compileValidator(SETTINGS[settingKey].schema);
      if (!validator.check(value)) {
        return err(appError('validation_failed', 'Value does not match schema'));
      }
      const mergedLoad = await this.packs.loadLayers(ctx);
      if (!mergedLoad.ok) {
        return mergedLoad;
      }
      const declarations = collectLockedKeys(mergedLoad.value.layerInputs).declarations;
      if (isPathLocked(settingKey, bindingLockPrefixes(declarations, 'personal'))) {
        return err(appError('forbidden', 'Setting is locked'));
      }
      return ok(undefined);
    }

    return err(appError('validation_failed', 'Unknown configuration key'));
  }

  async setValue(
    ctx: UseCaseContext,
    key: string,
    value: unknown,
  ): Promise<Result<void, AppError>> {
    const valid = await this.validateChange(ctx, key, value);
    if (!valid.ok) {
      return valid;
    }
    return this.deps.uow.run(async () => {
      const persisted = await this.ports.settings.upsertPersonal(ctx.workspaceId, key, value);
      if (!persisted.ok) {
        return persisted;
      }
      return this.reload(ctx);
    });
  }

  async list(ctx: UseCaseContext): Promise<Result<readonly ToggleListEntry[], AppError>> {
    const reloaded = await this.reload(ctx);
    if (!reloaded.ok) {
      return reloaded;
    }
    const entries: ToggleListEntry[] = (Object.keys(TOGGLES) as ToggleKey[]).map((key) => ({
      key,
      mode: this.mode(key),
      setBy: this.toggleSetBy.get(key) ?? 'default',
      locked: this.toggleLocked.get(key) ?? isLockedToggle(key),
    }));
    entries.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
    return ok(Object.freeze(entries));
  }
}

function layerInputFromSettingRow(row: {
  readonly key: string;
  readonly value: unknown;
  readonly setByLayer: Layer;
}): LayerInput {
  return {
    layer: row.setByLayer,
    packId: 'setting',
    config: { [row.key]: row.value },
  };
}

const SETTING_KEY_SET: ReadonlySet<string> = new Set(SETTING_KEYS);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

/** Drops setting values that a lock declared by an earlier core or org layer forbids changing. */
function withoutLockedSettings(
  inputs: readonly LayerInput[],
  declarations: readonly LockDeclaration[],
): { readonly inputs: readonly LayerInput[]; readonly violations: readonly SettingViolation[] } {
  const violations: SettingViolation[] = [];
  const filtered = inputs.map((input) => {
    const binding = bindingLockPrefixes(declarations, input.layer);
    const config = asRecord(input.config);
    if (binding.length === 0 || config === undefined) {
      return input;
    }
    const nested = asRecord(config.settings);
    const keptTop = Object.create(null) as Record<string, unknown>;
    const keptNested = Object.create(null) as Record<string, unknown>;
    let dropped = false;
    const consider = (key: string, value: unknown, target: Record<string, unknown>): void => {
      if (SETTING_KEY_SET.has(key) && isPathLocked(key, binding)) {
        dropped = true;
        violations.push({
          key: key as SettingKey,
          layer: input.layer,
          packId: input.packId,
          attemptedValue: value,
        });
        return;
      }
      target[key] = value;
    };
    for (const [key, value] of Object.entries(config)) {
      if (key === 'settings' && nested !== undefined) {
        continue;
      }
      consider(key, value, keptTop);
    }
    if (nested !== undefined) {
      for (const [key, value] of Object.entries(nested)) {
        consider(key, value, keptNested);
      }
      keptTop.settings = keptNested;
    }
    return dropped ? { ...input, config: keptTop } : input;
  });
  return { inputs: filtered, violations };
}

const TOGGLE_MODE_SET = new Set<string>(TOGGLE_MODES);

function isToggleModeValue(value: unknown): value is ToggleMode {
  return typeof value === 'string' && TOGGLE_MODE_SET.has(value);
}
