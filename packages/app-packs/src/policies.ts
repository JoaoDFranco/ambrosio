// SPDX-License-Identifier: Apache-2.0
// Policy bundle compilation and writer-reviewer parity for runs.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { PolicyBundle as PolicyBundleType } from '@ambrosio/schemas';

import {
  checkPolicyParity,
  compilePolicyBundle,
  type ParityInput,
} from '@ambrosio/domain-packs';

import type { PolicyPorts } from './ports/packs';

export type PolicyBundleForInput = {
  /** Bundle keys from the resolved project configuration. */
  readonly bundleKeys: readonly string[];
  readonly repo?: string;
  readonly flavourKey?: string;
  readonly touchedPaths: readonly string[];
  readonly labels: readonly string[];
};

export type PolicyParityParticipant = {
  readonly bundleHash?: string;
  readonly brainWatermark?: string | number;
  readonly lockedPrinciples?: readonly string[];
};

export class PolicyService {
  private readonly ports: PolicyPorts;

  constructor(_deps: AppDeps, ports: PolicyPorts) {
    this.ports = ports;
  }

  async bundleFor(
    ctx: UseCaseContext,
    input: PolicyBundleForInput,
  ): Promise<Result<PolicyBundleType, AppError>> {
    const context = await this.ports.policies.loadCompilationContext(ctx);
    if (!context.ok) {
      return context;
    }

    const repoBundles =
      input.repo === undefined
        ? ok(Object.freeze([] as readonly string[]))
        : await this.ports.policies.repoPolicyBundles(ctx, input.repo);
    if (!repoBundles.ok) {
      return repoBundles;
    }

    const flavourBundles =
      input.flavourKey === undefined
        ? ok(Object.freeze([] as readonly string[]))
        : await this.ports.policies.flavourPolicyBundles(ctx, input.flavourKey);
    if (!flavourBundles.ok) {
      return flavourBundles;
    }

    return compilePolicyBundle({
      bundleKeys: uniqueSorted([
        ...input.bundleKeys,
        ...repoBundles.value,
        ...flavourBundles.value,
      ]),
      touchedPaths: input.touchedPaths,
      labels: input.labels,
      rules: context.value.rules,
      bundleDefs: context.value.bundleDefs,
      brainlifts: context.value.brainlifts,
      conventions: context.value.conventions,
      lockedPrinciples: context.value.lockedPrinciples,
    });
  }

  async getBundle(ctx: UseCaseContext, key: string): Promise<Result<PolicyBundleType, AppError>> {
    const context = await this.ports.policies.loadCompilationContext(ctx);
    if (!context.ok) {
      return context;
    }
    if (!Object.hasOwn(context.value.bundleDefs, key)) {
      return err(appError('not_found', 'Policy bundle definition is not installed', { key }));
    }
    return compilePolicyBundle({
      bundleKeys: [key],
      touchedPaths: [],
      labels: [],
      rules: context.value.rules,
      bundleDefs: context.value.bundleDefs,
      brainlifts: context.value.brainlifts,
      conventions: context.value.conventions,
      lockedPrinciples: context.value.lockedPrinciples,
    });
  }

  checkParity(
    _ctx: UseCaseContext,
    writer: PolicyParityParticipant,
    reviewer: PolicyParityParticipant,
  ): Promise<Result<void, AppError>> {
    const writerInput: ParityInput = {
      bundleHash: writer.bundleHash,
      brainWatermark: writer.brainWatermark,
      lockedPrinciples: writer.lockedPrinciples,
    };
    const reviewerInput: ParityInput = {
      bundleHash: reviewer.bundleHash,
      brainWatermark: reviewer.brainWatermark,
      lockedPrinciples: reviewer.lockedPrinciples,
    };
    return Promise.resolve(checkPolicyParity(writerInput, reviewerInput));
  }
}

function uniqueSorted(values: readonly string[]): readonly string[] {
  return Object.freeze([...new Set(values)].sort());
}
