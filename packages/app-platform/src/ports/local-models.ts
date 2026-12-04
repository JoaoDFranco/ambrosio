// SPDX-License-Identifier: Apache-2.0
// Ports for local model providers, profiles, bake-off fixtures, adapters and frontier families.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { Iso8601, Result } from '@ambrosio/kernel';
import type {
  Classification,
  LocalModelBakeoffResult,
  LocalModelProfile,
  LocalRuntime,
  LoraAdapterManifest,
  ModelFamilyRef,
} from '@ambrosio/schemas';

export type StorageScope = 'brain' | 'external_sidecar' | 'ephemeral';

export type LocalChatMessage = {
  readonly role: 'system' | 'user' | 'assistant';
  readonly content: string;
};

export type LocalGenerateRequest = {
  readonly profileId: string;
  readonly messages: readonly LocalChatMessage[];
  readonly jsonSchema?: unknown;
  readonly grammar?: string;
  readonly maxTokens: number;
  readonly temperature: number;
  readonly storageScope: StorageScope;
  readonly classification: Classification;
};

export type LocalGenerateResult = {
  readonly content: string;
  readonly parsed?: unknown;
  readonly latencyMs: number;
  readonly peakRamBytes: number | null;
};

/** Runtime adapter for one local inference engine; `unload` may report `unsupported`. */
export interface LocalModelProviderPort {
  readonly runtime: LocalRuntime;
  health(profile: LocalModelProfile): Promise<Result<{ reachable: boolean; loaded: boolean }>>;
  generate(
    profile: LocalModelProfile,
    request: LocalGenerateRequest,
  ): Promise<Result<LocalGenerateResult>>;
  unload(profile: LocalModelProfile): Promise<Result<void>>;
}

export type BakeoffResultRow = LocalModelBakeoffResult & {
  readonly id: string;
  readonly at: Iso8601;
};

export interface LocalModelProfiles {
  list(tx: Tx): Promise<Result<readonly LocalModelProfile[]>>;
  get(tx: Tx, id: string): Promise<Result<LocalModelProfile | null>>;
  /** A null `verifiedAt` leaves the stored verification time untouched. */
  setEligibility(
    tx: Tx,
    id: string,
    input: { eligibleToClose: boolean; verifiedAt: Iso8601 | null },
  ): Promise<Result<void>>;
  saveBakeoff(tx: Tx, row: BakeoffResultRow): Promise<Result<void>>;
}

export type BakeoffCase = {
  readonly id: string;
  readonly request: LocalGenerateRequest;
  readonly expectedSchema: unknown;
  readonly citedSpans: readonly string[];
};

export interface BakeoffFixtures {
  forJob(job: string): Promise<Result<readonly BakeoffCase[]>>;
}

/** Owner-labelled precision per hundred blinded labels; null until 100 labels exist. */
export interface OwnerPrecisionGate {
  precisionPer100(
    ctx: UseCaseContext,
    input: { profileId: string; job: string },
  ): Promise<Result<number | null>>;
}

export type LoraAdapterRow = {
  readonly id: string;
  readonly manifest: LoraAdapterManifest;
  readonly job: string;
  readonly classification: 'confidential';
  readonly active: boolean;
  readonly createdAt: Iso8601;
};

export interface LoraAdapterRepository {
  insert(tx: Tx, row: LoraAdapterRow): Promise<Result<void>>;
  get(tx: Tx, id: string): Promise<Result<LoraAdapterRow | null>>;
  setActive(tx: Tx, id: string, active: boolean): Promise<Result<void>>;
  list(tx: Tx): Promise<Result<readonly LoraAdapterRow[]>>;
}

export interface OwnerDecisionCounter {
  count(tx: Tx): Promise<Result<number>>;
}

export interface FrontierFamilies {
  configured(ctx: UseCaseContext): Promise<Result<readonly ModelFamilyRef[]>>;
}
