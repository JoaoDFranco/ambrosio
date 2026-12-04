// SPDX-License-Identifier: Apache-2.0
// Sub-worker, map and synthesizer plan for project digests, with layered, cited output.

import { Type } from '@sinclair/typebox';

import { appError, err, ok, type Result } from '@ambrosio/kernel';

import {
  checkSemanticOutput,
  countDigestWords,
  resolveHandles,
  verifyExtractiveNumbers,
  type CapabilityState,
  type SemanticPrimitive,
} from '../capability-state-and-primitives';

export const DIGEST_L0_MAX_WORDS = 18;
export const DIGEST_L1_MAX_WORDS = 120;

export interface DigestFact {
  readonly factId: string;
  readonly projectId: string;
  readonly scope: string;
  /** Opaque citation handle such as `REF_3`; never the citation itself. */
  readonly handle: string;
}

export interface DigestWorkerNode {
  readonly kind: 'sub_worker';
  readonly id: string;
  readonly projectId: string;
  readonly scope: string;
  readonly factIds: readonly string[];
  readonly handles: readonly string[];
}

export interface DigestDag {
  readonly workers: readonly DigestWorkerNode[];
  readonly map: {
    readonly kind: 'map';
    readonly id: 'digest-map';
    readonly inputs: readonly string[];
  };
  readonly synthesizer: {
    readonly kind: 'synthesizer';
    readonly id: 'digest-synthesizer';
    readonly inputs: readonly ['digest-map'];
  };
}

export interface DigestWorkerOutput {
  readonly headline: string;
  readonly summary: string;
  readonly body: string;
}

export interface LayeredDigest {
  readonly L0: string;
  readonly L1: string;
  readonly L2: string;
}

export const DIGEST_WORKER_PRIMITIVE: SemanticPrimitive<DigestFact, DigestWorkerOutput> = {
  id: 'digest-sub-worker',
  inputSchema: Type.Object({
    factId: Type.String(),
    projectId: Type.String(),
    scope: Type.String(),
    handle: Type.String(),
  }),
  outputSchema: Type.Object(
    { headline: Type.String(), summary: Type.String(), body: Type.String() },
    { additionalProperties: false },
  ),
  maxWords: 180,
};

function compareText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** Groups facts by project and scope; one worker per group, then a single map and synthesizer. */
export function planDigestDag(facts: readonly DigestFact[]): DigestDag {
  const groups = new Map<string, { projectId: string; scope: string; facts: DigestFact[] }>();
  for (const fact of facts) {
    const key = JSON.stringify([fact.projectId, fact.scope]);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, { projectId: fact.projectId, scope: fact.scope, facts: [fact] });
    } else {
      group.facts.push(fact);
    }
  }
  const workers = [...groups.values()]
    .sort((a, b) => compareText(a.projectId, b.projectId) || compareText(a.scope, b.scope))
    .map((group): DigestWorkerNode => {
      const sorted = [...group.facts].sort((a, b) => compareText(a.factId, b.factId));
      return {
        kind: 'sub_worker',
        id: `worker:${group.projectId}:${group.scope}`,
        projectId: group.projectId,
        scope: group.scope,
        factIds: sorted.map((fact) => fact.factId),
        handles: sorted.map((fact) => fact.handle),
      };
    });
  return {
    workers,
    map: { kind: 'map', id: 'digest-map', inputs: workers.map((worker) => worker.id) },
    synthesizer: { kind: 'synthesizer', id: 'digest-synthesizer', inputs: ['digest-map'] },
  };
}

function wordCapExceeded(layer: 'L0' | 'L1', count: number, max: number): Result<never> {
  return err(
    appError('validation_failed', `Digest layer ${layer} exceeds its word cap.`, {
      reason: 'word_cap_exceeded',
      layer,
      count,
      max,
    }),
  );
}

/** Validates each worker output and merges them into three layers in worker order. */
export function assembleDigest(
  dag: DigestDag,
  workerOutputs: Readonly<Record<string, unknown>>,
  state: CapabilityState,
): Result<LayeredDigest> {
  const known = new Set(dag.workers.map((worker) => worker.id));
  for (const id of Object.keys(workerOutputs)) {
    if (!known.has(id)) {
      return err(
        appError('validation_failed', `Output names unknown worker ${id}.`, {
          reason: 'unknown_worker_output',
          workerId: id,
        }),
      );
    }
  }
  const rawHeadlines: string[] = [];
  const rawSummaries: string[] = [];
  const resolvedHeadlines: string[] = [];
  const resolvedSummaries: string[] = [];
  const bodies: string[] = [];
  for (const worker of dag.workers) {
    if (!Object.hasOwn(workerOutputs, worker.id)) {
      return err(
        appError('precondition_failed', `Worker ${worker.id} produced no output.`, {
          reason: 'missing_worker_output',
          workerId: worker.id,
        }),
      );
    }
    const checked = checkSemanticOutput(workerOutputs[worker.id], DIGEST_WORKER_PRIMITIVE);
    if (!checked.ok) return checked;
    rawHeadlines.push(checked.value.headline);
    rawSummaries.push(checked.value.summary);
    for (const text of [checked.value.headline, checked.value.summary, checked.value.body]) {
      const numbers = verifyExtractiveNumbers(text, state);
      if (!numbers.ok) return numbers;
    }
    const headline = resolveHandles(checked.value.headline, state);
    if (!headline.ok) return headline;
    const summary = resolveHandles(checked.value.summary, state);
    if (!summary.ok) return summary;
    const body = resolveHandles(checked.value.body, state);
    if (!body.ok) return body;
    resolvedHeadlines.push(headline.value);
    resolvedSummaries.push(summary.value);
    bodies.push(body.value);
  }
  const joinedHeadlines = rawHeadlines.join('; ');
  const joinedSummaries = rawSummaries.join(' ');
  const l0Words = countDigestWords(joinedHeadlines);
  const l1Words = countDigestWords(joinedSummaries);
  if (l0Words > DIGEST_L0_MAX_WORDS) {
    return wordCapExceeded('L0', l0Words, DIGEST_L0_MAX_WORDS);
  }
  if (l1Words > DIGEST_L1_MAX_WORDS) {
    return wordCapExceeded('L1', l1Words, DIGEST_L1_MAX_WORDS);
  }
  const L0 = resolvedHeadlines.join('; ');
  const L1 = resolvedSummaries.join(' ');
  const L2 = bodies.join('\n\n');
  return ok({ L0, L1, L2 });
}
