// SPDX-License-Identifier: Apache-2.0
// LoRA adapter governance: permitted mechanical jobs, owner evidence, bake-off gate and export block.

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import type { Iso8601, LoraAdapterManifest } from '@ambrosio/schemas';

import { checkLocalLicense } from './local-llm-catalog-and-cascade';

export const LORA_PERMITTED_JOBS = [
  'claim-triplet-extraction',
  'update-routing-decision',
  'ste100-extractive-summary',
] as const;
export const LORA_FORBIDDEN_ROLES = ['writer', 'reviewer', 'judge', 'qa-knowledge'] as const;
export const LORA_MIN_OWNER_DECISIONS = 300;

export interface BakeoffScores {
  readonly precision: number;
  readonly f1: number;
  readonly hallucinatedQuotes: number;
  readonly p95LatencyMs: number;
}

function includes(list: readonly string[], value: string): boolean {
  return list.includes(value);
}

/** Fine-tuning needs local models: the toggle pair is rejected when finetune is on and local is off. */
export function checkFinetuneToggle(t: {
  modelsLocal: 'on' | 'off';
  modelsFinetune: 'on' | 'off';
}): Result<void> {
  if (t.modelsFinetune === 'on' && t.modelsLocal === 'off') {
    return err(
      appError('precondition_failed', 'Fine-tuning requires local models to be enabled.', {
        modelsLocal: t.modelsLocal,
        modelsFinetune: t.modelsFinetune,
      }),
    );
  }
  return ok(undefined);
}

/** Only a human owner registers an adapter, and only for a permitted mechanical job. */
export function validateLoraRegistration(input: {
  caller: 'human_owner' | 'improver' | 'job';
  job: string;
  role?: string;
  datasetKind: 'mechanical_labels' | 'domain_facts' | 'unit_statement_qa';
  ownerDecisionCount: number;
  license: string;
  manifest: LoraAdapterManifest;
}): Result<void> {
  if (input.caller !== 'human_owner') {
    return err(appError('forbidden', 'Only a human owner may register a LoRA adapter.'));
  }
  if (input.role !== undefined && includes(LORA_FORBIDDEN_ROLES, input.role)) {
    return err(
      appError('invariant_violated', 'This model role is never adapted.', { role: input.role }),
    );
  }
  if (!includes(LORA_PERMITTED_JOBS, input.job)) {
    return err(
      appError('invariant_violated', 'This job is not a permitted adapter job.', {
        job: input.job,
        permitted: [...LORA_PERMITTED_JOBS],
      }),
    );
  }
  if (
    !includes(LORA_PERMITTED_JOBS, input.manifest.permittedJob) ||
    input.manifest.permittedJob !== input.job
  ) {
    return err(
      appError('invariant_violated', 'Manifest job must match the permitted registration job.', {
        job: input.job,
        manifestJob: input.manifest.permittedJob,
      }),
    );
  }
  if (input.datasetKind !== 'mechanical_labels') {
    return err(
      appError('invariant_violated', 'Adapters never train on domain facts.', {
        datasetKind: input.datasetKind,
      }),
    );
  }
  if (input.ownerDecisionCount < LORA_MIN_OWNER_DECISIONS) {
    return err(
      appError('precondition_failed', 'Not enough owner review decisions to train an adapter.', {
        ownerDecisionCount: input.ownerDecisionCount,
        required: LORA_MIN_OWNER_DECISIONS,
      }),
    );
  }
  const license = checkLocalLicense(input.license);
  if (!license.ok) {
    return license;
  }
  const manifestLicense = checkLocalLicense(input.manifest.osiLicense);
  if (!manifestLicense.ok) {
    return manifestLicense;
  }
  const classification: string = input.manifest.classification;
  if (classification !== 'confidential') {
    return err(appError('validation_failed', 'An adapter manifest must be confidential.'));
  }
  return ok(undefined);
}

/** Training data must predate the cutoff, held-out data must follow it, and the adapter must win. */
export function verifyChronologicalBakeoff(input: {
  cutoffAt: Iso8601;
  trainingTimestamps: readonly Iso8601[];
  heldOutTimestamps: readonly Iso8601[];
  base: BakeoffScores;
  adapted: BakeoffScores;
  latencyBudgetMs: number;
}): Result<void> {
  const cutoffMs = Date.parse(input.cutoffAt);
  const leaksTraining = input.trainingTimestamps.some((value) => Date.parse(value) >= cutoffMs);
  const leaksHeldOut = input.heldOutTimestamps.some((value) => Date.parse(value) <= cutoffMs);
  if (leaksTraining || leaksHeldOut) {
    return err(
      appError('invariant_violated', 'Training and held-out data overlap the cutoff.', {
        reason: 'chronological_leakage',
      }),
    );
  }
  const { base, adapted } = input;
  const failures: string[] = [];
  if (!(adapted.precision > base.precision)) {
    failures.push('precision_not_improved');
  }
  if (!(adapted.f1 > base.f1)) {
    failures.push('f1_not_improved');
  }
  if (adapted.hallucinatedQuotes > base.hallucinatedQuotes) {
    failures.push('hallucinated_quotes_increased');
  }
  if (adapted.p95LatencyMs > input.latencyBudgetMs) {
    failures.push('latency_budget_exceeded');
  }
  if (failures.length > 0) {
    return err(
      appError('precondition_failed', 'The adapted model did not pass the bake-off gate.', {
        failures,
      }),
    );
  }
  return ok(undefined);
}

/** Adapters stay on the machine that trained them. */
export function assertLoraExportBlocked(target: 'local' | 'federated' | 'external'): Result<void> {
  if (target === 'local') {
    return ok(undefined);
  }
  return err(
    appError('forbidden', 'LoRA adapters are confidential and cannot leave the local machine.', {
      target,
    }),
  );
}
