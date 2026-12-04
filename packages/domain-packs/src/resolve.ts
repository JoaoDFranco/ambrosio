// SPDX-License-Identifier: Apache-2.0
// Configuration chain: core, org, mounted brains in binding order, project, personal, then run.
// Core and org locks win over every later layer.

import { appError, err, type AppError, type Result } from '@ambrosio/kernel';

import { compareLayerInputs, type LayerInput } from './layers';
import { mergeLayers, type MergeResult } from './merge';

/** One pack contribution without its layer; the chain assigns the layer. */
export type PackContribution = Omit<LayerInput, 'layer' | 'order' | 'brainKey'>;

/** A mounted brain contribution with the brain key and its binding order. */
export type BrainContribution = PackContribution & {
  readonly brainKey: string;
  readonly order: number;
};

/** Contributions for one project, from the lowest to the highest precedence layer. */
export type ConfigurationChainInput = {
  readonly core: PackContribution;
  readonly org?: PackContribution;
  readonly brains: readonly BrainContribution[];
  readonly project?: PackContribution;
  readonly personal?: PackContribution;
  readonly run?: PackContribution;
};

/** Merges the configuration chain; a duplicate binding order is a validation failure. */
export function resolveConfigurationChain(
  input: ConfigurationChainInput,
): Result<MergeResult, AppError> {
  const seenOrders = new Map<number, string>();
  const seenBrainKeys = new Map<string, number>();
  for (const brain of input.brains) {
    const order = brain.order;
    if (!Number.isInteger(order) || order < 0) {
      return err(
        appError('validation_failed', 'Brain binding order must be a non-negative integer', {
          brainKey: brain.brainKey,
          order,
        }),
      );
    }
    const existing = seenOrders.get(order);
    if (existing !== undefined) {
      return err(
        appError('validation_failed', 'Mounted brains share a binding order', {
          order,
          brainKeys: Object.freeze([existing, brain.brainKey].sort()),
        }),
      );
    }
    if (seenBrainKeys.has(brain.brainKey)) {
      return err(
        appError('validation_failed', 'Mounted brains share a brain key', {
          brainKey: brain.brainKey,
        }),
      );
    }
    seenOrders.set(order, brain.brainKey);
    seenBrainKeys.set(brain.brainKey, order);
  }

  const inputs: LayerInput[] = [{ ...input.core, layer: 'core' }];
  if (input.org !== undefined) {
    inputs.push({ ...input.org, layer: 'org' });
  }
  for (const brain of input.brains) {
    inputs.push({
      layer: 'brain',
      order: brain.order,
      brainKey: brain.brainKey,
      packId: brain.packId,
      config: brain.config,
      ...(brain.file === undefined ? {} : { file: brain.file }),
      ...(brain.lockedKeys === undefined ? {} : { lockedKeys: brain.lockedKeys }),
    });
  }
  if (input.project !== undefined) {
    inputs.push({ ...input.project, layer: 'project' });
  }
  if (input.personal !== undefined) {
    inputs.push({ ...input.personal, layer: 'personal' });
  }
  if (input.run !== undefined) {
    inputs.push({ ...input.run, layer: 'run' });
  }
  inputs.sort(compareLayerInputs);
  return mergeLayers(inputs);
}
