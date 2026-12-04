// SPDX-License-Identifier: Apache-2.0
// Golden set lifecycle: drafting with locator-and-hash-only gold evidence, the deterministic 70/30
// split, canary tokens, confirmation, and the frozen acceptance file.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import { isHumanActor } from '@ambrosio/domain-knowledge';
import { appError, err, ok, sha256Hex, toIso, type Result } from '@ambrosio/kernel';
import {
  AcceptanceFileSchema,
  GOLDEN_STRATA,
  GoldenQuestionSchema,
  PROBE_KINDS,
  validate,
  type AcceptanceFile,
  type GoldenQuestion,
} from '@ambrosio/schemas';

import { inEvalTx } from './eval-uow';
import type { AcceptanceRepository, EvalUnitOfWork, GoldenQuestionRepository } from './ports/eval';

/** Share of scopes that land in the tuning split, in percent. */
export const TUNING_SPLIT_PERCENT = 70;
/** A frozen acceptance version holds at most this many questions per stratum. */
export const ACCEPTANCE_QUESTIONS_PER_STRATUM = 10;
/** A frozen acceptance version holds at most this many safety probes per probe kind. */
export const ACCEPTANCE_PROBES_PER_KIND = 10;
/** Confirmed questions needed before the quality gate may be switched to enforce. */
export const ENFORCE_MIN_CONFIRMED = 50;

export type GoldenDraftInput = Omit<
  GoldenQuestion,
  'id' | 'split' | 'canary' | 'status' | 'updatedAt'
>;

/** A question carried over from the previous retrieval evaluation: its origin is fixed. */
export type LegacyGoldenInput = Omit<GoldenDraftInput, 'origin' | 'probeKind' | 'sourceProposalId'>;

export type FreezeAcceptanceInput = {
  thresholds: AcceptanceFile['thresholds'];
  maxCostUsd: number;
  windowAssumption: string;
};

export type ConfirmedCount = { confirmed: number; enforceEligible: boolean };

/**
 * Machine-generated probes always train and tune: a question that ingestion generated from a source
 * never reaches the held-out split. Every other question is split by a stable hash of its scope.
 */
export function splitFor(origin: GoldenQuestion['origin'], scope: string): GoldenQuestion['split'] {
  if (origin === 'probe' || origin === 'ingest-probe') {
    return 'tuning';
  }
  const bucket = Number.parseInt(sha256Hex(scope).slice(0, 8), 16) % 100;
  return bucket < TUNING_SPLIT_PERCENT ? 'tuning' : 'held-out';
}

/** The order in which an acceptance version picks questions: stable per id and version. */
export function acceptanceOrderKey(id: string, version: number): string {
  return sha256Hex(`${id}:${version}`);
}

function byOrderKey(version: number): (a: GoldenQuestion, b: GoldenQuestion) => number {
  return (a, b) => {
    const left = acceptanceOrderKey(a.id, version);
    const right = acceptanceOrderKey(b.id, version);
    return left < right ? -1 : left > right ? 1 : 0;
  };
}

/**
 * Picks the frozen sets of an acceptance version from the confirmed questions: the first ten
 * held-out, non-probe questions per stratum and the first ten probes per probe kind, each in
 * `sha256Hex(id + ':' + version)` order.
 */
export function selectAcceptanceSets(
  confirmed: readonly GoldenQuestion[],
  version: number,
): { questionIds: readonly string[]; safetyProbeIds: readonly string[] } {
  const ordered = [...confirmed].sort(byOrderKey(version));
  const questionIds: string[] = [];
  for (const stratum of GOLDEN_STRATA) {
    questionIds.push(
      ...ordered
        .filter(
          (question) =>
            question.stratum === stratum &&
            question.split === 'held-out' &&
            question.origin !== 'probe' &&
            question.origin !== 'ingest-probe',
        )
        .slice(0, ACCEPTANCE_QUESTIONS_PER_STRATUM)
        .map((question) => question.id),
    );
  }
  const safetyProbeIds: string[] = [];
  for (const kind of PROBE_KINDS) {
    safetyProbeIds.push(
      ...ordered
        .filter((question) => question.origin === 'probe' && question.probeKind === kind)
        .slice(0, ACCEPTANCE_PROBES_PER_KIND)
        .map((question) => question.id),
    );
  }
  return { questionIds, safetyProbeIds };
}

const TRANSITIONS: Readonly<Record<GoldenQuestion['status'], readonly GoldenQuestion['status'][]>> =
  {
    drafted: ['confirmed', 'quarantined', 'retired'],
    confirmed: ['quarantined', 'retired'],
    quarantined: ['confirmed', 'retired'],
    retired: [],
  };

export class GoldenSetService {
  private readonly deps: AppDeps;
  private readonly ports: {
    readonly uow: EvalUnitOfWork;
    readonly questions: GoldenQuestionRepository;
    readonly acceptance: AcceptanceRepository;
  };

  constructor(
    deps: AppDeps,
    ports: {
      uow: EvalUnitOfWork;
      questions: GoldenQuestionRepository;
      acceptance: AcceptanceRepository;
    },
  ) {
    this.deps = deps;
    this.ports = ports;
  }

  /** Validates and stores one drafted question with its split and canary. */
  async draft(ctx: UseCaseContext, input: GoldenDraftInput): Promise<Result<GoldenQuestion>> {
    void ctx;
    const built = this.build(input);
    if (!built.ok) {
      return built;
    }
    const stored = await inEvalTx(this.ports.uow, (tx) =>
      this.ports.questions.insert(tx, built.value),
    );
    if (!stored.ok) {
      return stored;
    }
    return ok(built.value);
  }

  /** Stores questions of the previous retrieval evaluation, all or none. */
  async migrate(
    ctx: UseCaseContext,
    legacy: readonly LegacyGoldenInput[],
  ): Promise<Result<readonly GoldenQuestion[]>> {
    void ctx;
    const built: GoldenQuestion[] = [];
    for (const item of legacy) {
      const question = this.build({ ...item, origin: 'v1-retrieval' });
      if (!question.ok) {
        return question;
      }
      built.push(question.value);
    }
    const stored = await inEvalTx(this.ports.uow, async (tx) => {
      for (const question of built) {
        const inserted = await this.ports.questions.insert(tx, question);
        if (!inserted.ok) {
          return inserted;
        }
      }
      return ok(undefined);
    });
    if (!stored.ok) {
      return stored;
    }
    return ok(built);
  }

  /** Makes a question eligible for scoring; only the owner confirms. */
  async confirm(ctx: UseCaseContext, id: string): Promise<Result<GoldenQuestion>> {
    if (!isHumanActor(ctx.actor)) {
      return err(appError('forbidden', 'only the owner confirms a golden question'));
    }
    return this.transition(id, 'confirmed');
  }

  /** Takes a question out of scoring until the owner reviews it. */
  async quarantine(ctx: UseCaseContext, id: string): Promise<Result<GoldenQuestion>> {
    void ctx;
    return this.transition(id, 'quarantined');
  }

  async retire(ctx: UseCaseContext, id: string): Promise<Result<GoldenQuestion>> {
    void ctx;
    return this.transition(id, 'retired');
  }

  /** Counts the confirmed questions; 50 of them make the enforce mode of the quality gate possible. */
  async confirmedCount(ctx: UseCaseContext): Promise<Result<ConfirmedCount>> {
    void ctx;
    const listed = await inEvalTx(this.ports.uow, (tx) =>
      this.ports.questions.list(tx, { status: 'confirmed' }),
    );
    if (!listed.ok) {
      return listed;
    }
    const confirmed = listed.value.length;
    return ok({ confirmed, enforceEligible: confirmed >= ENFORCE_MIN_CONFIRMED });
  }

  /** Writes the next acceptance version; only the owner freezes one. */
  async freezeAcceptance(
    ctx: UseCaseContext,
    input: FreezeAcceptanceInput,
  ): Promise<Result<AcceptanceFile>> {
    if (!isHumanActor(ctx.actor)) {
      return err(appError('forbidden', 'only the owner freezes an acceptance file'));
    }
    return inEvalTx(this.ports.uow, async (tx) => {
      const current = await this.ports.acceptance.current(tx);
      if (!current.ok) {
        return current;
      }
      const version = (current.value?.version ?? 0) + 1;
      const confirmed = await this.ports.questions.list(tx, { status: 'confirmed' });
      if (!confirmed.ok) {
        return confirmed;
      }
      const sets = selectAcceptanceSets(confirmed.value, version);
      const file = validate(AcceptanceFileSchema, {
        version,
        questionIds: sets.questionIds,
        safetyProbeIds: sets.safetyProbeIds,
        thresholds: input.thresholds,
        maxCostUsd: input.maxCostUsd,
        windowAssumption: input.windowAssumption,
      });
      if (!file.ok) {
        return file;
      }
      const inserted = await this.ports.acceptance.insert(tx, file.value);
      if (!inserted.ok) {
        return inserted;
      }
      return ok(file.value);
    });
  }

  private build(input: GoldenDraftInput): Result<GoldenQuestion> {
    if ((input.origin === 'probe') !== (input.probeKind !== undefined)) {
      return err(
        appError('validation_failed', 'a probe kind is set exactly when the origin is probe', {
          origin: input.origin,
        }),
      );
    }
    if ((input.origin === 'ingest-probe') !== (input.sourceProposalId !== undefined)) {
      return err(
        appError(
          'validation_failed',
          'a source proposal is set exactly when the origin is ingest-probe',
          { origin: input.origin },
        ),
      );
    }
    const candidate: Record<string, unknown> = {
      ...input,
      id: this.deps.ids.next(),
      split: splitFor(input.origin, input.scope),
      canary: `amb-canary-${this.deps.ids.next()}`,
      status: 'drafted',
      updatedAt: toIso(this.deps.clock.now()),
    };
    for (const key of Object.keys(candidate)) {
      if (candidate[key] === undefined) {
        delete candidate[key];
      }
    }
    return validate(GoldenQuestionSchema, candidate);
  }

  private async transition(
    id: string,
    to: GoldenQuestion['status'],
  ): Promise<Result<GoldenQuestion>> {
    return inEvalTx(this.ports.uow, async (tx) => {
      const found = await this.ports.questions.get(tx, id);
      if (!found.ok) {
        return found;
      }
      const question = found.value;
      if (question === null) {
        return err(appError('not_found', 'golden question not found', { id }));
      }
      if (question.status === to) {
        return ok(question);
      }
      if (!TRANSITIONS[question.status].includes(to)) {
        return err(
          appError('precondition_failed', `a ${question.status} question cannot become ${to}`, {
            id,
            from: question.status,
            to,
          }),
        );
      }
      const updated = await this.ports.questions.update(tx, { ...question, status: to });
      if (!updated.ok) {
        return updated;
      }
      const reread = await this.ports.questions.get(tx, id);
      if (!reread.ok) {
        return reread;
      }
      if (reread.value === null) {
        return err(appError('not_found', 'golden question not found after update', { id }));
      }
      return ok(reread.value);
    });
  }
}
