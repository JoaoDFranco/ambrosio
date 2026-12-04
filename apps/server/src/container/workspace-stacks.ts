// SPDX-License-Identifier: Apache-2.0
// Assembles the model, evaluation and knowledge stacks of one workspace and records every port
// binding in one ledger. The stacks are built in dependency order: models first, then the
// evaluation services that read through them, then the knowledge services that consume both.

import type { ApprovalService } from '@ambrosio/app-platform';
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import type { SecretStore } from '@ambrosio/adapters/secrets';
import type { Clock, Result } from '@ambrosio/kernel';
import type { WorkspaceSlug } from '@ambrosio/schemas';

import type { LoadedConfig } from '../config.js';

import { buildEvalServices, type EvaluationServices } from './eval-services.js';
import { buildKnowledgeServices, loadFlavours, type KnowledgeServices } from './knowledge-services.js';
import { BindingLedger } from './ledger.js';
import { buildModelStack, type ModelStack } from './model-stack.js';
import type { PlatformServices } from './platform.js';
import type { WorkspacePools } from './pools.js';
import type { AdapterSlots } from './slots.js';

export type CapabilityStatus =
  | { readonly state: 'wired' }
  | { readonly state: 'unavailable'; readonly reason: string };

export type WorkspaceStacks = {
  readonly models: ModelStack;
  readonly evaluation: EvaluationServices;
  readonly knowledge: KnowledgeServices;
  readonly bindings: BindingLedger;
  /** Capabilities of the stacks that stay unavailable, each with the reason. */
  readonly gaps: Readonly<Record<string, CapabilityStatus>>;
};

export type StacksInput = {
  readonly slug: WorkspaceSlug;
  readonly root: string;
  readonly config: LoadedConfig;
  readonly slots: AdapterSlots;
  readonly secrets: SecretStore;
  readonly pools: WorkspacePools;
  readonly platform: PlatformServices;
  readonly clock: Clock;
  readonly localRuntime: object;
  readonly systemActor: string;
};

/** Turns a record of capability names and reasons into the unavailable capability statuses. */
export function unavailableGaps(
  gaps: Readonly<Record<string, string>>,
): Record<string, CapabilityStatus> {
  return Object.fromEntries(
    Object.entries(gaps).map(([name, reason]): [string, CapabilityStatus] => [
      name,
      { state: 'unavailable', reason },
    ]),
  );
}

export async function buildWorkspaceStacks(input: StacksInput): Promise<Result<WorkspaceStacks>> {
  const { platform, pools, clock } = input;
  const deps: AppDeps = platform.deps;
  const ctx: UseCaseContext = platform.ctx;
  const approvals: ApprovalService = platform.reviewApprovals;

  const flavours = await loadFlavours(platform.packSource, ctx);
  if (!flavours.ok) {
    return flavours;
  }

  const ledger = new BindingLedger(pools);
  ledger.bind('LocalRuntimeAdmission', input.localRuntime, null);
  const models = buildModelStack({ deps, ctx });
  const evaluation = buildEvalServices({
    slug: input.slug,
    root: input.root,
    deps,
    ctx,
    clock,
    pools,
    models,
    ledger,
  });
  const knowledge = buildKnowledgeServices(
    {
      slug: input.slug,
      root: input.root,
      config: input.config,
      slots: input.slots,
      secrets: input.secrets,
      deps,
      reviewDeps: platform.reviewDeps,
      ctx,
      clock,
      pools,
      reviewApprovals: approvals,
      packSource: platform.packSource,
      models,
      evaluation,
      ledger,
      systemActor: input.systemActor,
    },
    flavours.value,
  );
  return {
    ok: true,
    value: {
      models,
      evaluation,
      knowledge,
      bindings: ledger,
      gaps: unavailableGaps({ ...models.gaps, ...evaluation.gaps, ...knowledge.gaps }),
    },
  };
}
