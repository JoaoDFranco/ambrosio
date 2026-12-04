// SPDX-License-Identifier: Apache-2.0
// Verification cockpit: checks atomic claims against live code, a live schema or a source quote.
// A verdict is bound to the revision, the payload hash and the ground truth the reviewer saw.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  appError,
  assertNever,
  err,
  ok,
  sha256Hex,
  type AppError,
  type Result,
} from '@ambrosio/kernel';
import type { VerificationVerdictV2 } from '@ambrosio/schemas';
import { splitSentences } from '@ambrosio/sensor-dsl';

import { isHumanActor } from './human-actor.js';
import type { SensorCompilerService } from './sensor-compiler-service';
import type {
  ClaimAnchor,
  CockpitMaterial,
  CockpitMode,
  GroundTruthSource,
  VerdictAction,
  VerdictWriter,
} from './ports/sensors';

export const COCKPIT_MODES = ['claim_vs_code', 'doc_vs_schema', 'artifact_vs_source'] as const;
export const VERDICT_KEYS = { v: 'verify', d: 'dispute', f: 'dispatch_fixer' } as const;

export type VerdictKey = keyof typeof VERDICT_KEYS;

export type CockpitBadgeKind =
  | 'symbol_exists'
  | 'signature_matches'
  | 'unreferenced_claim'
  | 'column_known'
  | 'type_matches'
  | 'partition_matches'
  | 'grain_matches'
  | 'quote_found';

export type CockpitBadge = { readonly kind: CockpitBadgeKind; readonly passed: boolean };

export type CockpitSpan =
  | { readonly kind: 'lines'; readonly startLine: number; readonly endLine: number }
  | { readonly kind: 'columns'; readonly columns: readonly string[] }
  | { readonly kind: 'quote'; readonly start: number; readonly end: number };

export type CockpitClaim = {
  readonly claimId: string;
  readonly sentenceIndex: number;
  readonly text: string;
  readonly badges: readonly CockpitBadge[];
  readonly span: CockpitSpan | null;
};

export type CockpitView = {
  readonly mode: CockpitMode;
  readonly subjectId: string;
  readonly baseRev: number;
  readonly payloadHash: string;
  readonly groundTruthSha: string;
  readonly claims: readonly CockpitClaim[];
};

export type CockpitVerdictInput = {
  readonly mode: CockpitMode;
  readonly claimId: string;
  readonly key: VerdictKey;
  readonly baseRev: number;
  readonly payloadHash: string;
  readonly renderedGroundTruthSha: string;
  readonly correction?: string;
};

export type CockpitVerdictOutcome = {
  readonly outcome: 'recorded' | 'correction_proposed' | 'fixer_dispatched';
};

export type VerificationCockpitPorts = {
  readonly material: CockpitMaterial;
  readonly truth: GroundTruthSource;
  readonly verdicts: VerdictWriter;
  readonly sensors: SensorCompilerService;
};

const FACTUAL_PREDICATE =
  /\d|`[^`]+`|[\w.-]+\/[\w./-]+|\b(?:is|are|was|were|returns?|has|have|uses?|stores?|contains?|requires?|calls?|reads?|writes?)\b/i;

const VERDICT_BY_ACTION: Readonly<Record<VerdictAction, VerificationVerdictV2['verdict']>> = {
  verify: 'entailed',
  dispute: 'conflict',
  dispatch_fixer: 'partial',
};

const OUTCOME_BY_KEY: Readonly<Record<VerdictKey, CockpitVerdictOutcome['outcome']>> = {
  v: 'recorded',
  d: 'correction_proposed',
  f: 'fixer_dispatched',
};

function backticked(sentence: string): readonly string[] {
  return [...sentence.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? '');
}

function normalise(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function splitClaimId(claimId: string): { subjectId: string; index: number } | null {
  const cut = claimId.lastIndexOf('#');
  if (cut <= 0) {
    return null;
  }
  const index = Number(claimId.slice(cut + 1));
  if (!Number.isInteger(index) || index < 0) {
    return null;
  }
  return { subjectId: claimId.slice(0, cut), index };
}

/** Checks claims deterministically; no model judges a claim here. */
export class VerificationCockpitService {
  private readonly deps: AppDeps;
  private readonly ports: VerificationCockpitPorts;

  constructor(deps: AppDeps, ports: VerificationCockpitPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async render(
    ctx: UseCaseContext,
    input: { mode: CockpitMode; subjectId: string },
  ): Promise<Result<CockpitView, AppError>> {
    const subject = await this.ports.material.subjectClaims(ctx, input);
    if (!subject.ok) {
      return err(subject.error);
    }
    const truth = await this.liveGroundTruth(ctx, input.mode, subject.value.anchors);
    if (!truth.ok) {
      return err(truth.error);
    }
    const claims: CockpitClaim[] = [];
    const sentences = splitSentences(subject.value.text);
    for (const [sentenceIndex, sentence] of sentences.entries()) {
      const anchors = subject.value.anchors.filter(
        (anchor) => anchor.claimSentenceIndex === sentenceIndex,
      );
      if (anchors.length === 0 && !FACTUAL_PREDICATE.test(sentence)) {
        continue;
      }
      const checked = await this.checkClaim(ctx, input.mode, sentence, anchors);
      if (!checked.ok) {
        return err(checked.error);
      }
      claims.push(
        Object.freeze({
          claimId: `${input.subjectId}#${sentenceIndex}`,
          sentenceIndex,
          text: sentence,
          badges: checked.value.badges,
          span: checked.value.span,
        }),
      );
    }
    return ok(
      Object.freeze({
        mode: input.mode,
        subjectId: input.subjectId,
        baseRev: subject.value.baseRev,
        payloadHash: subject.value.payloadHash,
        groundTruthSha: truth.value,
        claims: Object.freeze(claims),
      }),
    );
  }

  async verdict(
    ctx: UseCaseContext,
    input: CockpitVerdictInput,
  ): Promise<Result<CockpitVerdictOutcome, AppError>> {
    if (!isHumanActor(ctx.actor)) {
      return err(appError('forbidden', 'only a human reviewer can record a cockpit verdict'));
    }
    const correction = input.correction?.trim() ?? '';
    if (input.key === 'd' && correction.length === 0) {
      return err(appError('validation_failed', 'a dispute needs a correction'));
    }
    const parsed = splitClaimId(input.claimId);
    if (parsed === null) {
      return err(appError('validation_failed', 'the claim id is malformed'));
    }
    const subject = await this.ports.material.subjectClaims(ctx, {
      mode: input.mode,
      subjectId: parsed.subjectId,
    });
    if (!subject.ok) {
      return err(subject.error);
    }
    if (subject.value.baseRev !== input.baseRev) {
      return err(
        appError('base_revision_changed', 'the subject changed since it was rendered', {
          baseRev: input.baseRev,
          currentRev: subject.value.baseRev,
        }),
      );
    }
    if (subject.value.payloadHash !== input.payloadHash) {
      return err(
        appError('payload_hash_mismatch', 'the subject payload changed since it was rendered'),
      );
    }
    const live = await this.liveGroundTruth(ctx, input.mode, subject.value.anchors);
    if (!live.ok) {
      if (live.error.code === 'not_found') {
        return err(
          appError('ground_truth_changed', 'the live ground truth changed since it was rendered'),
        );
      }
      return err(live.error);
    }
    if (live.value !== input.renderedGroundTruthSha) {
      return err(
        appError('ground_truth_changed', 'the live ground truth changed since it was rendered'),
      );
    }
    if (parsed.index >= splitSentences(subject.value.text).length) {
      return err(appError('not_found', 'claim not found', { claimId: input.claimId }));
    }
    const action = VERDICT_KEYS[input.key];
    const verdict: VerificationVerdictV2 = {
      proposalId: input.claimId,
      verdict: VERDICT_BY_ACTION[action],
      judgeProfile: 'human_cockpit',
      modelFamily: 'human',
      evidenceIds: [],
    };
    const written = await this.deps.uow.run((tx) =>
      this.ports.verdicts.write(ctx, tx, {
        verdict,
        binding: {
          baseRev: input.baseRev,
          payloadHash: input.payloadHash,
          groundTruthSha: input.renderedGroundTruthSha,
        },
        liveGroundTruthSha: live.value,
        claimId: input.claimId,
        action,
        ...(correction.length > 0 ? { correction } : {}),
      }),
    );
    if (!written.ok) {
      return err(written.error);
    }
    return ok({ outcome: OUTCOME_BY_KEY[input.key] });
  }

  private async liveGroundTruth(
    ctx: UseCaseContext,
    mode: CockpitMode,
    anchors: readonly ClaimAnchor[],
  ): Promise<Result<string, AppError>> {
    const shas = new Set<string>();
    for (const anchor of anchors) {
      let sha: Result<string, AppError> | null = null;
      switch (mode) {
        case 'claim_vs_code':
          if (anchor.repo !== undefined && anchor.path !== undefined) {
            sha = await this.ports.truth.codeBlobSha(ctx, {
              repo: anchor.repo,
              path: anchor.path,
              ref: 'HEAD',
            });
          }
          break;
        case 'doc_vs_schema':
          if (anchor.asset !== undefined) {
            sha = await this.ports.truth.schemaDdlSha(ctx, { asset: anchor.asset });
          }
          break;
        case 'artifact_vs_source':
          if (anchor.sourceId !== undefined) {
            sha = await this.ports.truth.sourceSnapshotSha(ctx, { sourceId: anchor.sourceId });
          }
          break;
        default:
          return assertNever(mode);
      }
      if (sha !== null) {
        if (!sha.ok) {
          return err(sha.error);
        }
        shas.add(sha.value);
      }
    }
    if (shas.size === 0) {
      return err(appError('not_found', 'no ground truth anchors for this mode'));
    }
    const sorted = [...shas].sort();
    if (sorted.length === 1) {
      const only = sorted[0];
      return only !== undefined ? ok(only) : err(appError('not_found', 'no ground truth anchors for this mode'));
    }
    return ok(sha256Hex(sorted.join('\n')));
  }

  private async checkClaim(
    ctx: UseCaseContext,
    mode: CockpitMode,
    sentence: string,
    anchors: readonly ClaimAnchor[],
  ): Promise<Result<{ badges: readonly CockpitBadge[]; span: CockpitSpan | null }, AppError>> {
    switch (mode) {
      case 'claim_vs_code':
        return await this.checkAgainstCode(ctx, sentence, anchors);
      case 'doc_vs_schema':
        return await this.checkAgainstSchema(ctx, sentence, anchors);
      case 'artifact_vs_source':
        return await this.checkAgainstSource(ctx, anchors);
      default:
        return assertNever(mode);
    }
  }

  private async checkAgainstCode(
    ctx: UseCaseContext,
    sentence: string,
    anchors: readonly ClaimAnchor[],
  ): Promise<Result<{ badges: readonly CockpitBadge[]; span: CockpitSpan | null }, AppError>> {
    const anchor = anchors.find(
      (candidate) => candidate.repo !== undefined && candidate.path !== undefined,
    );
    if (anchor?.repo === undefined || anchor.path === undefined) {
      return ok({ badges: [{ kind: 'unreferenced_claim', passed: false }], span: null });
    }
    const symbol = backticked(sentence)[0];
    const span = await this.ports.material.codeSpan(ctx, {
      repo: anchor.repo,
      path: anchor.path,
      ...(symbol === undefined ? {} : { symbol }),
    });
    if (!span.ok) {
      return err(span.error);
    }
    const badges: CockpitBadge[] = [];
    if (symbol !== undefined) {
      badges.push({ kind: 'symbol_exists', passed: span.value.symbolExists });
      const signature = span.value.signature;
      badges.push({
        kind: 'signature_matches',
        passed: signature !== null && normalise(sentence).includes(normalise(signature)),
      });
    }
    return ok({
      badges,
      span: { kind: 'lines', startLine: span.value.startLine, endLine: span.value.endLine },
    });
  }

  private async checkAgainstSchema(
    ctx: UseCaseContext,
    sentence: string,
    anchors: readonly ClaimAnchor[],
  ): Promise<Result<{ badges: readonly CockpitBadge[]; span: CockpitSpan | null }, AppError>> {
    const anchor = anchors.find((candidate) => candidate.asset !== undefined);
    if (anchor?.asset === undefined) {
      return ok({ badges: [{ kind: 'unreferenced_claim', passed: false }], span: null });
    }
    const columns = await this.ports.material.schemaColumns(ctx, { asset: anchor.asset });
    if (!columns.ok) {
      return err(columns.error);
    }
    const lowered = normalise(sentence);
    const badges: CockpitBadge[] = [];
    const matched: string[] = [];
    for (const token of backticked(sentence)) {
      const column = columns.value.find(
        (candidate) =>
          token === `${candidate.table}.${candidate.column}` || token === candidate.column,
      );
      badges.push({ kind: 'column_known', passed: column !== undefined });
      if (column === undefined) {
        continue;
      }
      matched.push(`${column.table}.${column.column}`);
      badges.push({ kind: 'type_matches', passed: lowered.includes(column.type.toLowerCase()) });
      if (lowered.includes('partition')) {
        badges.push({ kind: 'partition_matches', passed: column.partition });
      }
      if (lowered.includes('grain')) {
        badges.push({
          kind: 'grain_matches',
          passed: column.grain !== null && lowered.includes(column.grain.toLowerCase()),
        });
      }
    }
    return ok({
      badges,
      span: matched.length === 0 ? null : { kind: 'columns', columns: matched },
    });
  }

  private async checkAgainstSource(
    ctx: UseCaseContext,
    anchors: readonly ClaimAnchor[],
  ): Promise<Result<{ badges: readonly CockpitBadge[]; span: CockpitSpan | null }, AppError>> {
    const anchor = anchors.find(
      (candidate) => candidate.sourceId !== undefined && candidate.quote !== undefined,
    );
    if (anchor?.sourceId === undefined || anchor.quote === undefined) {
      return ok({ badges: [{ kind: 'unreferenced_claim', passed: false }], span: null });
    }
    const found = await this.ports.material.sourceQuote(ctx, {
      sourceId: anchor.sourceId,
      quote: anchor.quote,
    });
    if (!found.ok) {
      return err(found.error);
    }
    return ok({
      badges: [{ kind: 'quote_found', passed: found.value !== null }],
      span:
        found.value === null
          ? null
          : { kind: 'quote', start: found.value.start, end: found.value.end },
    });
  }
}
