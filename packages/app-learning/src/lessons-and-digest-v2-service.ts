// SPDX-License-Identifier: Apache-2.0
// Lessons and the extra digest sections. Reflections are synthetic observations; a lesson is only
// proposed with two distinct positive work items or a held-out pass, and only with primary evidence.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  LESSON_EXPIRY_DAYS,
  addObservation,
  archiveIfExpired,
  extractRunCorrectionProposals,
  isPromotionEligible,
} from '@ambrosio/domain-learning';
import { appError, err, ok, parseIso, toIso, type Iso8601, type Result } from '@ambrosio/kernel';
import { LessonCandidateV2Schema, validate, type LessonCandidateV2 } from '@ambrosio/schemas';

import type {
  DigestGapQuestion,
  DigestV2Item,
  DigestV2Sections,
  ColleagueQuestionDraft,
  LessonCandidateInput,
  LessonsPorts,
  RunQueryStep,
  ScopeAnswerRateReport,
} from './ports/lessons';
import { runOrRollback } from './tx-abort';

export const DIGEST_QUESTIONS_PER_SCOPE = 3;
export const DIGEST_QUESTIONS_PER_DAY = 10;
export const LESSON_ARCHIVE_DAYS = LESSON_EXPIRY_DAYS;

export type RefusedPromotion = {
  readonly candidateId: string;
  readonly reason: 'no_primary_evidence';
};

function byCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function union(existing: readonly string[], added: readonly string[]): string[] {
  return [...new Set([...existing, ...added])];
}

/** Keeps at most the per-scope and per-day quota, ordering by scope then question id. */
export function capGapQuestions(
  questions: readonly DigestGapQuestion[],
): readonly DigestGapQuestion[] {
  const ordered = [...questions].sort(
    (left, right) => byCodeUnits(left.scope, right.scope) || byCodeUnits(left.id, right.id),
  );
  const perScope = new Map<string, number>();
  const kept: DigestGapQuestion[] = [];
  for (const question of ordered) {
    if (kept.length >= DIGEST_QUESTIONS_PER_DAY) {
      break;
    }
    const used = perScope.get(question.scope) ?? 0;
    if (used >= DIGEST_QUESTIONS_PER_SCOPE) {
      continue;
    }
    perScope.set(question.scope, used + 1);
    kept.push(question);
  }
  return kept;
}

function sortItems(items: readonly DigestV2Item[]): readonly DigestV2Item[] {
  return [...items].sort((left, right) => byCodeUnits(left.id, right.id));
}

export class LessonsAndDigestV2Service {
  private readonly deps: AppDeps;
  private readonly ports: LessonsPorts;

  constructor(deps: AppDeps, ports: LessonsPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  /**
   * Records one reflection as a synthetic candidate. Repeating a work item never raises the
   * distinct count, so a retry cannot make a lesson eligible.
   */
  async recordReflection(
    ctx: UseCaseContext,
    input: LessonCandidateInput,
  ): Promise<Result<{ candidateId: string; eligible: boolean }>> {
    return runOrRollback(this.deps.uow, async (tx) => {
      const existing = await this.ports.candidates.findByIdentity(tx, ctx, {
        trigger: input.trigger,
        action: input.action,
      });
      if (!existing.ok) {
        return existing;
      }
      const base: LessonCandidateV2 = existing.value ?? {
        id: this.deps.ids.next(),
        trigger: input.trigger,
        action: input.action,
        observedOutcome: input.observedOutcome,
        limits: input.limits,
        signalType: input.signalType,
        authorityClass: 'synthetic',
        workItemIds: [],
        positiveWorkItemIds: [],
        episodeIds: [],
        fromRetry: false,
        passedHeldOutEval: false,
        status: 'open',
        createdAt: toIso(this.deps.clock.now()),
      };
      const observed = addObservation(base, {
        workItemId: input.workItemId,
        positive: input.positive,
        fromRetry: input.fromRetry,
      });
      const candidate: LessonCandidateV2 = {
        ...observed,
        episodeIds: union(observed.episodeIds, input.episodeIds),
        passedHeldOutEval: observed.passedHeldOutEval || input.passedHeldOutEval === true,
      };
      const valid = validate(LessonCandidateV2Schema, candidate);
      if (!valid.ok) {
        return valid;
      }
      const saved = await this.ports.candidates.save(tx, ctx, valid.value);
      if (!saved.ok) {
        return saved;
      }
      return ok({ candidateId: valid.value.id, eligible: isPromotionEligible(valid.value) });
    });
  }

  /**
   * Stages one proposal per eligible candidate whose evidence links to a run or diff record. A
   * candidate with no such record is refused, so synthetic prose never stands alone.
   */
  async promoteEligible(
    ctx: UseCaseContext,
  ): Promise<Result<{ proposals: number; refused: readonly RefusedPromotion[] }>> {
    return runOrRollback(this.deps.uow, async (tx) => {
      const open = await this.ports.candidates.listOpen(tx, ctx);
      if (!open.ok) {
        return open;
      }
      const refused: RefusedPromotion[] = [];
      let proposals = 0;
      const eligible = open.value
        .filter((candidate) => isPromotionEligible(candidate))
        .sort((left, right) => byCodeUnits(left.id, right.id));
      for (const candidate of eligible) {
        if (candidate.episodeIds.length === 0) {
          refused.push({ candidateId: candidate.id, reason: 'no_primary_evidence' });
          continue;
        }
        const submitted = await this.ports.proposals.submitPromotion(tx, ctx, {
          candidateId: candidate.id,
          trigger: candidate.trigger,
          action: candidate.action,
          observedOutcome: candidate.observedOutcome,
          limits: candidate.limits,
          evidence: {
            episodeIds: [...candidate.episodeIds].sort(byCodeUnits),
            workItemIds: [...candidate.positiveWorkItemIds].sort(byCodeUnits),
          },
        });
        if (!submitted.ok) {
          return submitted;
        }
        const saved = await this.ports.candidates.save(tx, ctx, {
          ...candidate,
          status: 'promoted',
        });
        if (!saved.ok) {
          return saved;
        }
        proposals += 1;
      }
      return ok({ proposals, refused });
    });
  }

  /** Archives every open candidate older than {@link LESSON_ARCHIVE_DAYS}; counts are kept. */
  async archiveStale(ctx: UseCaseContext, nowIso: Iso8601): Promise<Result<{ archived: number }>> {
    const parsed = parseIso(nowIso);
    if (!parsed.ok) {
      return parsed;
    }
    return runOrRollback(this.deps.uow, async (tx) => {
      const open = await this.ports.candidates.listOpen(tx, ctx);
      if (!open.ok) {
        return open;
      }
      let archived = 0;
      for (const candidate of open.value) {
        const next = archiveIfExpired(candidate, parsed.value);
        if (next.status === candidate.status) {
          continue;
        }
        const saved = await this.ports.candidates.save(tx, ctx, next);
        if (!saved.ok) {
          return saved;
        }
        archived += 1;
      }
      return ok({ archived });
    });
  }

  /**
   * Stages a query example and a pitfall for a failed or rejected query that a later,
   * independently checked query corrected. Both cite the run and carry no author.
   */
  async extractRunCorrections(
    ctx: UseCaseContext,
    input: {
      readonly workItemId: string;
      readonly runId: string;
      readonly steps: readonly RunQueryStep[];
    },
  ): Promise<Result<{ proposals: readonly string[] }>> {
    if (input.runId.length === 0 || input.workItemId.length === 0) {
      return err(appError('validation_failed', 'a run correction needs a run and a work item'));
    }
    const corrections = extractRunCorrectionProposals({
      runId: input.runId,
      workItemId: input.workItemId,
      steps: input.steps,
    });
    if (corrections.length === 0) {
      return ok({ proposals: [] });
    }
    return runOrRollback(this.deps.uow, async (tx) => {
      const ids: string[] = [];
      for (const correction of corrections) {
        const submitted = await this.ports.proposals.submitRunCorrection(tx, ctx, correction);
        if (!submitted.ok) {
          return submitted;
        }
        ids.push(submitted.value.proposalId);
      }
      return ok({ proposals: ids });
    });
  }

  /**
   * The extra digest sections. Questions are capped per scope and per day; colleague-scope
   * questions come back as unsent drafts that need the owner's approval; answer rates are per scope.
   */
  async buildDigestSections(
    ctx: UseCaseContext,
    period: string,
  ): Promise<Result<DigestV2Sections>> {
    if (period.length === 0) {
      return err(appError('validation_failed', 'digest period is required'));
    }
    return this.deps.uow.read(async (tx): Promise<Result<DigestV2Sections>> => {
      const source = this.ports.digest;
      const questions = await source.gapQuestions(tx, ctx, period);
      if (!questions.ok) {
        return questions;
      }
      const challenges = await source.principleChallenges(tx, ctx, period);
      if (!challenges.ok) {
        return challenges;
      }
      const choices = await source.principleChoices(tx, ctx, period);
      if (!choices.ok) {
        return choices;
      }
      const verdicts = await source.changesetVerdicts(tx, ctx, period);
      if (!verdicts.ok) {
        return verdicts;
      }
      const contests = await source.openContests(tx, ctx, period);
      if (!contests.ok) {
        return contests;
      }
      const rates = await source.answerRates(tx, ctx, period);
      if (!rates.ok) {
        return rates;
      }
      const lessons = await this.ports.candidates.listPromoted(tx, ctx, period);
      if (!lessons.ok) {
        return lessons;
      }
      const ownerPool = questions.value.filter((question) => question.audience === 'owner');
      const colleaguePool = questions.value.filter((question) => question.audience === 'colleague');
      const cappedOwner = capGapQuestions(ownerPool);
      const colleagueDrafts: ColleagueQuestionDraft[] = colleaguePool
        .map((question) => ({
          id: question.id,
          scope: question.scope,
          text: question.text,
          sent: false,
          requiresOwnerApproval: true,
        }));
      const answerRates: ScopeAnswerRateReport[] = [...rates.value]
        .sort((left, right) => byCodeUnits(left.scope, right.scope))
        .map((rate) => ({
          ...rate,
          rate: rate.asked === 0 ? 0 : rate.answered / rate.asked,
        }));
      return ok({
        period,
        gapQuestions: cappedOwner,
        principleChallenges: sortItems(challenges.value),
        principleChoices: sortItems(choices.value),
        promotedLessons: sortItems(
          lessons.value.map((lesson) => ({
            id: lesson.id,
            statement: `${lesson.trigger}: ${lesson.action}`,
          })),
        ),
        changesetVerdicts: sortItems(verdicts.value),
        openContests: sortItems(contests.value),
        colleagueQuestionDrafts: colleagueDrafts,
        answerRates,
      });
    });
  }
}
