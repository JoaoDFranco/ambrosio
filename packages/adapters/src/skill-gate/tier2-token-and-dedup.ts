// SPDX-License-Identifier: Apache-2.0
// Second scan tier: instruction size budget and near-duplicate detection against the installed
// workspace packages, using trigram overlap and, when available, local embeddings.

import type { Tier2Gate } from '@ambrosio/app-blueprints';
import { appError, err, estimateTokens, ok, type AppError, type Result } from '@ambrosio/kernel';

export const TIER2_MAX_INSTRUCTION_TOKENS = 800;
export const TIER2_DUPLICATE_THRESHOLD = 0.85;
export const TIER2_TIMEOUT_MS = 3_000;
/** At or above this similarity the proposal is a merge; below it a flavour overlay. */
export const TIER2_MERGE_SIMILARITY = 0.95;
const DIFF_LINE_CAP = 50;

export type InstalledInstructions = { readonly key: string; readonly body: string };

export interface InstructionEmbedder {
  embed(text: string): Promise<Result<readonly number[], AppError>>;
}

export type Tier2Input = {
  readonly key: string;
  readonly instructions: string;
  readonly installed: readonly InstalledInstructions[];
  readonly embedder?: InstructionEmbedder;
  readonly maxTokens?: number;
  readonly duplicateThreshold?: number;
  readonly timeoutMs?: number;
  readonly now?: () => number;
};

export type MergeProposal = {
  readonly duplicateOf: string;
  readonly similarity: number;
  readonly suggestion: 'merge' | 'flavour_overlay';
  readonly diff: {
    readonly onlyInCandidate: readonly string[];
    readonly onlyInExisting: readonly string[];
  };
};

export type Tier2Report = {
  readonly status: 'passed' | 'blocked';
  readonly instructionTokens: number;
  readonly overBudget: boolean;
  readonly nearest: { readonly key: string; readonly similarity: number } | null;
  readonly proposal: MergeProposal | null;
};

function trigrams(text: string): Set<string> {
  const normalised = text.toLowerCase().replace(/\s+/g, ' ').trim();
  const grams = new Set<string>();
  for (let index = 0; index + 3 <= normalised.length; index += 1) {
    grams.add(normalised.slice(index, index + 3));
  }
  return grams;
}

export function trigramJaccard(left: string, right: string): number {
  const a = trigrams(left);
  const b = trigrams(right);
  if (a.size === 0 && b.size === 0) {
    return 1;
  }
  let shared = 0;
  for (const gram of a) {
    if (b.has(gram)) {
      shared += 1;
    }
  }
  return shared / (a.size + b.size - shared);
}

export function cosineSimilarity(left: readonly number[], right: readonly number[]): number {
  if (left.length !== right.length || left.length === 0) {
    return 0;
  }
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (leftNorm === 0 || rightNorm === 0) {
    return 0;
  }
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}

function lineDiff(candidate: string, existing: string): MergeProposal['diff'] {
  const clean = (text: string): string[] =>
    text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  const candidateLines = clean(candidate);
  const existingLines = clean(existing);
  const existingSet = new Set(existingLines);
  const candidateSet = new Set(candidateLines);
  return {
    onlyInCandidate: candidateLines
      .filter((line) => !existingSet.has(line))
      .slice(0, DIFF_LINE_CAP),
    onlyInExisting: existingLines.filter((line) => !candidateSet.has(line)).slice(0, DIFF_LINE_CAP),
  };
}

/** Evaluates size and duplication; any failure to compare is an error, never a pass. */
export async function evaluateTier2(input: Tier2Input): Promise<Result<Tier2Report, AppError>> {
  const now = input.now ?? Date.now;
  const started = now();
  const timeoutMs = input.timeoutMs ?? TIER2_TIMEOUT_MS;
  const maxTokens = input.maxTokens ?? TIER2_MAX_INSTRUCTION_TOKENS;
  const threshold = input.duplicateThreshold ?? TIER2_DUPLICATE_THRESHOLD;
  const instructionTokens = estimateTokens(input.instructions);

  let candidateVector: readonly number[] | null = null;
  if (input.embedder !== undefined) {
    const embedded = await input.embedder.embed(input.instructions);
    if (!embedded.ok) {
      return err(embedded.error);
    }
    candidateVector = embedded.value;
  }

  let nearest: { key: string; similarity: number; body: string } | null = null;
  for (const other of input.installed) {
    if (other.key === input.key) {
      continue;
    }
    if (now() - started > timeoutMs) {
      return err(appError('timeout', 'Duplicate check exceeded its time budget'));
    }
    let similarity = trigramJaccard(input.instructions, other.body);
    if (input.embedder !== undefined && candidateVector !== null) {
      const embedded = await input.embedder.embed(other.body);
      if (!embedded.ok) {
        return err(embedded.error);
      }
      similarity = Math.max(similarity, cosineSimilarity(candidateVector, embedded.value));
    }
    if (nearest === null || similarity > nearest.similarity) {
      nearest = { key: other.key, similarity, body: other.body };
    }
  }

  const overBudget = instructionTokens > maxTokens;
  const duplicate = nearest !== null && nearest.similarity >= threshold;
  const proposal: MergeProposal | null =
    duplicate && nearest !== null
      ? {
          duplicateOf: nearest.key,
          similarity: nearest.similarity,
          suggestion: nearest.similarity >= TIER2_MERGE_SIMILARITY ? 'merge' : 'flavour_overlay',
          diff: lineDiff(input.instructions, nearest.body),
        }
      : null;
  return ok({
    status: overBudget || duplicate ? 'blocked' : 'passed',
    instructionTokens,
    overBudget,
    nearest: nearest === null ? null : { key: nearest.key, similarity: nearest.similarity },
    proposal,
  });
}

export type Tier2Sources = {
  loadInstructions(input: {
    packageKey: string;
    version: string;
  }): Promise<Result<string, AppError>>;
  listInstalled(input: {
    packageKey: string;
  }): Promise<Result<readonly InstalledInstructions[], AppError>>;
};

/** Adapts {@link evaluateTier2} to the gate port. */
export class TokenAndDedupTier2Gate implements Tier2Gate {
  readonly #sources: Tier2Sources;
  readonly #options: Pick<
    Tier2Input,
    'embedder' | 'maxTokens' | 'duplicateThreshold' | 'timeoutMs' | 'now'
  >;

  constructor(
    sources: Tier2Sources,
    options: Pick<
      Tier2Input,
      'embedder' | 'maxTokens' | 'duplicateThreshold' | 'timeoutMs' | 'now'
    > = {},
  ) {
    this.#sources = sources;
    this.#options = options;
  }

  async evaluate(input: {
    packageKey: string;
    version: string;
  }): Promise<Result<Tier2Report, AppError>> {
    const instructions = await this.#sources.loadInstructions(input);
    if (!instructions.ok) {
      return instructions;
    }
    const installed = await this.#sources.listInstalled({ packageKey: input.packageKey });
    if (!installed.ok) {
      return installed;
    }
    return evaluateTier2({
      key: input.packageKey,
      instructions: instructions.value,
      installed: installed.value,
      ...this.#options,
    });
  }

  async check(input: { packageKey: string; version: string }): ReturnType<Tier2Gate['check']> {
    const report = await this.evaluate(input);
    if (!report.ok) {
      return err(report.error);
    }
    return ok({ instructionTokens: report.value.instructionTokens, nearest: report.value.nearest });
  }
}
