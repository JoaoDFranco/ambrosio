// SPDX-License-Identifier: Apache-2.0
// Work kind registry merged from pack layers; keys are open data defined in packs.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

import { compareLayerInputs, type Layer, type LayerInput } from './layers';

export type WorkKindDef = {
  readonly key: string;
  readonly workflow: string;
  readonly description?: string;
};

export type WorkKindRegistry = Readonly<Record<string, WorkKindDef>>;

export type FlavourResolution = {
  readonly known: readonly string[];
  readonly unknown: readonly string[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readWorkKindEntries(
  layer: Layer,
  config: unknown,
): Result<readonly WorkKindDef[], AppError> {
  if (!isRecord(config)) {
    return ok([]);
  }
  const raw = config['workKinds'];
  if (raw === undefined) {
    return ok([]);
  }
  if (!Array.isArray(raw)) {
    return err(
      appError('validation_failed', 'workKinds must be an array', {
        layer,
      }),
    );
  }
  const entries: WorkKindDef[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const item: unknown = raw[index];
    if (!isRecord(item)) {
      return err(
        appError('validation_failed', 'Malformed work kind entry', {
          layer,
          index,
        }),
      );
    }
    const key = item['key'];
    const workflow = item['workflow'];
    if (typeof key !== 'string' || key.length === 0) {
      return err(
        appError('validation_failed', 'Work kind entry requires a non-empty key', {
          layer,
          index,
        }),
      );
    }
    if (typeof workflow !== 'string' || workflow.length === 0) {
      return err(
        appError('validation_failed', 'Work kind entry requires a non-empty workflow', {
          layer,
          index,
        }),
      );
    }
    const description = item['description'];
    if (description !== undefined && typeof description !== 'string') {
      return err(
        appError('validation_failed', 'Work kind description must be a string when present', {
          layer,
          index,
        }),
      );
    }
    entries.push(description === undefined ? { key, workflow } : { key, workflow, description });
  }
  return ok(entries);
}

function collectWorkflowKeys(layers: readonly LayerInput[]): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const layer of layers) {
    if (!isRecord(layer.config)) {
      continue;
    }
    const workflows = layer.config['workflows'];
    if (!Array.isArray(workflows)) {
      continue;
    }
    for (const item of workflows) {
      if (!isRecord(item)) {
        continue;
      }
      const key = item['key'];
      if (typeof key === 'string' && key.length > 0) {
        keys.add(key);
      }
    }
  }
  return keys;
}

/** Merges work kind definitions from pack layers; later layers override the same key. */
export function buildWorkKindRegistry(
  layers: readonly LayerInput[],
): Result<WorkKindRegistry, AppError> {
  const sortedLayers = [...layers].sort(compareLayerInputs);
  const workflowKeys = collectWorkflowKeys(sortedLayers);
  const merged: Record<string, WorkKindDef> = Object.create(null) as Record<string, WorkKindDef>;

  for (const layer of sortedLayers) {
    const parsed = readWorkKindEntries(layer.layer, layer.config);
    if (!parsed.ok) {
      return parsed;
    }
    for (const def of parsed.value) {
      if (!workflowKeys.has(def.workflow)) {
        return err(
          appError('validation_failed', 'Work kind references an unknown workflow', {
            kind: def.key,
            workflow: def.workflow,
          }),
        );
      }
      merged[def.key] = def;
    }
  }

  return ok(Object.freeze(merged));
}

/** Maps a work kind to its workflow when the project or brain configuration offers that kind. */
export function workflowForWorkKind(
  registry: WorkKindRegistry,
  offeredKinds: readonly string[],
  kind: string,
): Result<string, AppError> {
  const def = registry[kind];
  if (def === undefined) {
    return err(appError('not_found', 'Work kind is not registered', { kind }));
  }
  if (!offeredKinds.includes(kind)) {
    return err(appError('forbidden', 'Configuration does not offer this work kind', { kind }));
  }
  return ok(def.workflow);
}

/** Lists offered flavours in declared order and reports requested keys that are not offered. */
export function listOfferedFlavours(
  offeredFlavours: readonly string[],
  flavourKeys: readonly string[],
): FlavourResolution {
  const requested = new Set(flavourKeys);
  const known: string[] = [];
  for (const flavour of offeredFlavours) {
    if (requested.has(flavour)) {
      known.push(flavour);
    }
  }
  const unknown: string[] = [];
  for (const key of flavourKeys) {
    if (!offeredFlavours.includes(key)) {
      unknown.push(key);
    }
  }
  return { known: Object.freeze(known), unknown: Object.freeze(unknown) };
}
