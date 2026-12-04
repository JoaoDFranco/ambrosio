// SPDX-License-Identifier: Apache-2.0
// Declared failure policy for every ingestion and Dream step.

import { appError, assertNever, err, ok, type Result } from '@ambrosio/kernel';

export type StepErrorPolicy =
  | { readonly mode: 'fail' }
  | {
      readonly mode: 'retry';
      readonly maxAttempts: 1 | 2 | 3 | 4 | 5;
      readonly backoffMs: number;
    }
  | { readonly mode: 'skip_and_report' };

export type StepRegistry = Readonly<Record<string, StepErrorPolicy>>;

export const MAX_BACKOFF_MS = 600_000;

export const INGEST_STEPS = [
  'snapshot',
  'classify',
  'convert',
  'segment',
  'extract',
  'link',
  'validate',
  'propose',
] as const;
export type IngestStep = (typeof INGEST_STEPS)[number];

export const DREAM_STEPS = [
  'snapshot',
  'graph_lint_cluster',
  'independent_recurrence',
  'candidate_extraction_merge',
  'update_classification',
  'held_out_replay_summary',
  'morning_triage',
] as const;
export type DreamStep = (typeof DREAM_STEPS)[number];

/** Validates every retry backoff and returns the registry unchanged. */
export function defineStepRegistry<const K extends string>(
  policies: Readonly<Record<K, StepErrorPolicy>>,
): Result<Readonly<Record<K, StepErrorPolicy>>> {
  for (const [step, policy] of Object.entries<StepErrorPolicy>(policies)) {
    if (
      policy.mode === 'retry' &&
      (!Number.isInteger(policy.backoffMs) ||
        policy.backoffMs < 0 ||
        policy.backoffMs > MAX_BACKOFF_MS)
    ) {
      return err(
        appError(
          'validation_failed',
          `backoff for step ${step} must be an integer between 0 and ${MAX_BACKOFF_MS}`,
          { step },
        ),
      );
    }
  }
  return ok(policies);
}

/** Every step a pipeline runs must have a declared policy. */
export function assertAllStepsDeclared(
  registry: StepRegistry,
  steps: readonly string[],
): Result<void> {
  const missing = steps.filter((step) => !Object.hasOwn(registry, step));
  if (missing.length === 0) {
    return ok(undefined);
  }
  return err(
    appError('invariant_violated', `steps without an error policy: ${missing.join(', ')}`, {
      missing,
    }),
  );
}

export type StepFailureAction =
  | { readonly kind: 'fail' }
  | { readonly kind: 'retry'; readonly delayMs: number; readonly attempt: number }
  | {
      readonly kind: 'skip';
      readonly digestEntry: { readonly step: string; readonly reason: string };
    };

/**
 * Decides what happens after attempt number `attempt` (starting at 1) of a step failed. Once the
 * attempts are used up the step fails; ingestion callers then move the item to the dead-letter queue.
 */
export function onStepFailure(
  policy: StepErrorPolicy,
  step: string,
  attempt: number,
  reason: string,
): StepFailureAction {
  switch (policy.mode) {
    case 'fail':
      return { kind: 'fail' };
    case 'skip_and_report':
      return { kind: 'skip', digestEntry: { step, reason } };
    case 'retry':
      if (attempt >= policy.maxAttempts) {
        return { kind: 'fail' };
      }
      return {
        kind: 'retry',
        delayMs: policy.backoffMs * 2 ** (Math.max(1, attempt) - 1),
        attempt: attempt + 1,
      };
    default:
      return assertNever(policy);
  }
}

const RETRY_THREE: StepErrorPolicy = { mode: 'retry', maxAttempts: 3, backoffMs: 1000 };

const INGEST_REGISTRY = defineStepRegistry<IngestStep>({
  snapshot: RETRY_THREE,
  classify: { mode: 'fail' },
  convert: RETRY_THREE,
  segment: { mode: 'fail' },
  extract: RETRY_THREE,
  link: RETRY_THREE,
  validate: { mode: 'fail' },
  propose: RETRY_THREE,
});

const DREAM_REGISTRY = defineStepRegistry<DreamStep>({
  snapshot: RETRY_THREE,
  graph_lint_cluster: { mode: 'fail' },
  independent_recurrence: RETRY_THREE,
  candidate_extraction_merge: RETRY_THREE,
  update_classification: { mode: 'fail' },
  held_out_replay_summary: RETRY_THREE,
  morning_triage: { mode: 'skip_and_report' },
});

function unwrapRegistry<K extends string>(
  registry: Result<Readonly<Record<K, StepErrorPolicy>>>,
): Readonly<Record<K, StepErrorPolicy>> {
  if (!registry.ok) {
    throw new Error(registry.error.message);
  }
  return registry.value;
}

export const INGEST_STEP_POLICIES: Readonly<Record<IngestStep, StepErrorPolicy>> =
  unwrapRegistry(INGEST_REGISTRY);
export const DREAM_STEP_POLICIES: Readonly<Record<DreamStep, StepErrorPolicy>> =
  unwrapRegistry(DREAM_REGISTRY);
