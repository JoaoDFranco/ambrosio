// SPDX-License-Identifier: Apache-2.0
// Signal-driven updates to knowledge-bag references.

import { appError, assertNever, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { KnowledgeReference, ReferencePointer } from '@ambrosio/schemas';

import {
  bumpReferenceRevision,
  createReference,
  transitionReference,
  type CreateReferenceInput,
} from './reference';

export type ReferenceSignalKind = 'note' | 'verdict' | 'run_outcome' | 'merged_code' | 'sweep';

export const VERDICT_FALSE_POSITIVE_WEIGHT_DELTA = -0.15;
export const RUN_OUTCOME_SAME_POINT_COMMENT_DELTA = -0.1;
export const RUN_OUTCOME_MERGED_WITHOUT_COMMENT_DELTA = 0.08;
export const SIGNAL_WEIGHT_DELTAS = {
  verdictFalsePositive: VERDICT_FALSE_POSITIVE_WEIGHT_DELTA,
  runOutcomeSamePointComment: RUN_OUTCOME_SAME_POINT_COMMENT_DELTA,
  runOutcomeMergedWithoutComment: RUN_OUTCOME_MERGED_WITHOUT_COMMENT_DELTA,
} as const;

export type ReferenceSignal =
  | { readonly kind: 'note' }
  | { readonly kind: 'verdict'; readonly falsePositive: boolean }
  | {
      readonly kind: 'run_outcome';
      readonly cited: boolean;
      readonly prMerged: boolean;
      readonly commentOnSamePoint: boolean;
      readonly injectedDelta?: number;
      readonly citedDelta?: number;
    }
  | {
      readonly kind: 'merged_code';
      readonly agentKey: string;
      readonly layer: CreateReferenceInput['layer'];
      readonly body: string;
      readonly pointers: readonly ReferencePointer[];
      readonly appliesWhen: CreateReferenceInput['appliesWhen'];
      readonly prMerged: boolean;
      readonly authoredByMe: boolean;
      readonly mergedSha: string;
      readonly candidateKey: string;
    }
  | {
      readonly kind: 'sweep';
      readonly snippetHash: string;
      readonly observedSnippetHash: string | null;
      readonly verifiedSha: string;
    };

export type ApplySignalOptions = {
  readonly fromColleagueCode?: boolean;
};

export type ApplySignalResult = {
  readonly reference: KnowledgeReference;
  readonly exemplarCandidate?: KnowledgeReference;
  readonly reanchored?: boolean;
};

function clampWeight(weight: number): number {
  if (weight < 0) {
    return 0;
  }
  if (weight > 1) {
    return 1;
  }
  return weight;
}

function applyUsageDelta(
  reference: KnowledgeReference,
  injectedDelta: number,
  citedDelta: number,
): KnowledgeReference {
  return {
    ...reference,
    usage: {
      ...reference.usage,
      injected: reference.usage.injected + Math.max(0, injectedDelta),
      cited: reference.usage.cited + Math.max(0, citedDelta),
    },
  };
}

/** Applies one reference signal and returns the updated reference plus optional side effects. */
export function applySignal(
  reference: KnowledgeReference,
  signal: ReferenceSignal,
  options: ApplySignalOptions = {},
): Result<ApplySignalResult, AppError> {
  switch (signal.kind) {
    case 'note': {
      return ok({ reference });
    }
    case 'verdict': {
      if (!signal.falsePositive) {
        return ok({ reference });
      }
      const nextWeight = clampWeight(reference.weight + VERDICT_FALSE_POSITIVE_WEIGHT_DELTA);
      return ok({
        reference: {
          ...reference,
          weight: nextWeight,
          key: bumpReferenceRevision(reference.key),
        },
      });
    }
    case 'run_outcome': {
      let next = reference;
      const injectedDelta = signal.injectedDelta ?? 0;
      const citedDelta = signal.citedDelta ?? 0;
      if (injectedDelta > 0 || citedDelta > 0) {
        next = applyUsageDelta(next, injectedDelta, citedDelta);
      }
      if (signal.cited && signal.prMerged && !signal.commentOnSamePoint) {
        next = {
          ...next,
          weight: clampWeight(next.weight + RUN_OUTCOME_MERGED_WITHOUT_COMMENT_DELTA),
          key: bumpReferenceRevision(next.key),
        };
      }
      if (signal.cited && signal.commentOnSamePoint) {
        next = {
          ...next,
          weight: clampWeight(next.weight + RUN_OUTCOME_SAME_POINT_COMMENT_DELTA),
          key: bumpReferenceRevision(next.key),
        };
      }
      return ok({ reference: next });
    }
    case 'merged_code': {
      if (options.fromColleagueCode !== true) {
        return ok({ reference });
      }
      const pinned = signal.pointers.some(
        (pointer) => pointer.kind === 'pr' && pointer.mergedSha === signal.mergedSha,
      );
      if (!pinned) {
        return err(
          appError(
            'validation_failed',
            'merged_code signals need a pull request pointer carrying the merge sha',
          ),
        );
      }
      const created = createReference({
        key: signal.candidateKey,
        agents: [signal.agentKey],
        layer: signal.layer,
        kind: 'exemplar',
        body: signal.body,
        pointers: signal.pointers,
        appliesWhen: signal.appliesWhen,
        origin: 'machine',
        source: { kind: 'merged_code' },
        lastVerifiedSha: signal.mergedSha,
        mergedCodeRules: {
          prMerged: signal.prMerged,
          authoredByMe: signal.authoredByMe,
        },
      });
      if (!created.ok) {
        return err(created.error);
      }
      return ok({ reference, exemplarCandidate: created.value });
    }
    case 'sweep': {
      if (
        signal.observedSnippetHash !== null &&
        signal.observedSnippetHash === signal.snippetHash
      ) {
        return ok({
          reference: {
            ...reference,
            lastVerifiedSha: signal.verifiedSha,
            key: bumpReferenceRevision(reference.key),
          },
          reanchored: true,
        });
      }
      const staleTransition = transitionReference(reference, 'stale');
      if (!staleTransition.ok) {
        return ok({ reference });
      }
      return ok({ reference: staleTransition.value });
    }
    default:
      assertNever(signal);
  }
}
