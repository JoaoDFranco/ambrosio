// SPDX-License-Identifier: Apache-2.0
import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { Result } from '@ambrosio/kernel';
import type { CascadeTier, Classification, ModelProfiles } from '@ambrosio/schemas';

import type { BudgetSpend, PackModelClassMapping } from '@ambrosio/domain-platform';

export type RouteProviderKind = 'cursor' | 'local' | 'api' | 'decision';

export type ProviderOutput = {
  readonly output: unknown;
  readonly tokens: number;
  readonly cost: number;
  readonly outputClassification: Classification;
};

export type ModelRunRecord = {
  readonly job: string;
  readonly provider: RouteProviderKind;
  readonly tier: CascadeTier;
  readonly model: string;
  readonly inputHash: string;
  readonly tokens: number;
  readonly cost: number;
  readonly latencyMs: number;
  readonly cacheHit: boolean;
};

export type CachedModelOutput = {
  readonly output: unknown;
  readonly classification: Classification;
};

export type ProfileEvalResult = {
  readonly passed: boolean;
};

export interface ModelProfilesBundle {
  readonly profiles: ModelProfiles;
  readonly modelClassMapping: PackModelClassMapping;
}

export interface ModelProfilesSource {
  load(ctx: UseCaseContext): Promise<Result<ModelProfilesBundle>>;
}

export interface ModelProviders {
  call(
    provider: RouteProviderKind,
    model: string,
    params: Record<string, unknown> | undefined,
    input: unknown,
  ): Promise<Result<ProviderOutput>>;
}

export interface ModelRunRepository {
  record(tx: Tx, row: ModelRunRecord): Promise<Result<void>>;
  spentInWindow(tx: Tx, jobType: string, window: string): Promise<Result<BudgetSpend>>;
}

export interface ModelOutputCache {
  get(tx: Tx, inputHash: string): Promise<Result<CachedModelOutput | null>>;
  put(
    tx: Tx,
    entry: {
      readonly job: string;
      readonly provider: RouteProviderKind;
      readonly model: string;
      readonly inputHash: string;
      readonly output: unknown;
      readonly classification: Classification;
      readonly expiresAt: Date | null;
    },
  ): Promise<Result<void>>;
}

export interface ModelEvalResults {
  forCandidate(candidateId: string): ProfileEvalResult | undefined;
}
