// SPDX-License-Identifier: Apache-2.0
// Revision-bound learning cards: cards follow unit revisions and never touch brain state.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { LearningCardV2 } from '@ambrosio/schemas';
import { CARD_RATINGS, reviewCard, type CardRating } from '@ambrosio/domain-learning';
import {
  activeRecallFront,
  onUnitLifecycleChange,
} from '@ambrosio/domain-learning';

import type { CardFront, LearningCardV2Ports, StoredCardV2 } from './ports/learning-cards';

export const DEFAULT_DUE_CARD_LIMIT = 50;

export type UnitLifecycleSuccessor = {
  readonly unitId: string;
  readonly unitRevisionId: string;
  readonly studyProjectId: string | null;
  readonly assertion: string;
  readonly target: string;
};

export type UnitLifecycleEvent = {
  readonly unitId: string;
  readonly status: 'superseded' | 'deprecated' | 'disputed' | 'accepted';
  readonly successor: UnitLifecycleSuccessor | null;
};

export type DueCardOptions = {
  readonly studyProjectSlug?: string;
  readonly limit?: number;
};

function isCardRating(value: string): value is CardRating {
  return (CARD_RATINGS as readonly string[]).includes(value);
}

function toDomainCard(stored: StoredCardV2): LearningCardV2 {
  return {
    id: stored.id,
    unitKey: stored.unitKey,
    revision: stored.rev,
    unitRevisionId: stored.unitRevisionId,
    studyProjectSlug: null,
    front: stored.front.prompt,
    back: stored.front.answer,
    fsrsState: stored.fsrsState,
    dueAt: stored.dueAt,
    suspendedAt: stored.suspendedAt,
    successorOf: null,
  };
}

export class LearningCardV2Service {
  private readonly clock: AppDeps['clock'];
  private readonly ids: AppDeps['ids'];
  private readonly uow: AppDeps['uow'];
  private readonly ports: LearningCardV2Ports;

  constructor(deps: AppDeps, ports: LearningCardV2Ports) {
    this.clock = deps.clock;
    this.ids = deps.ids;
    this.uow = deps.uow;
    this.ports = ports;
  }

  /** Ensures one active-recall card per eligible unit and returns the cards for those units. */
  async ensureCards(ctx: UseCaseContext): Promise<Result<readonly StoredCardV2[], AppError>> {
    return this.uow.run(async (tx) => {
      const loaded = await this.ports.sources.loadCardUnits(tx, ctx);
      if (!loaded.ok) {
        return loaded;
      }
      const units = [...loaded.value].sort((left, right) =>
        left.unitId < right.unitId ? -1 : left.unitId > right.unitId ? 1 : 0,
      );
      const cards: StoredCardV2[] = [];
      for (const unit of units) {
        const prompt = activeRecallFront({
          scope: unit.scope,
          assertion: unit.assertion,
          target: unit.target,
        });
        if (!prompt.ok) {
          return prompt;
        }
        const front: CardFront = {
          mode: 'active-recall',
          prompt: prompt.value,
          answer: unit.target,
        };
        const ensured = await this.ports.repo.ensureCard(tx, {
          workspaceId: ctx.workspaceId,
          unitId: unit.unitId,
          unitRevisionId: unit.unitRevisionId,
          unitKey: unit.unitKey,
          rev: unit.revision,
          studyProjectId: unit.studyProjectId,
          front,
        });
        if (!ensured.ok) {
          return ensured;
        }
        cards.push(ensured.value);
      }
      return ok(cards);
    });
  }

  /** Cards due now, never including suspended ones. */
  async due(
    ctx: UseCaseContext,
    options: DueCardOptions = {},
  ): Promise<Result<readonly StoredCardV2[], AppError>> {
    const limit = options.limit ?? DEFAULT_DUE_CARD_LIMIT;
    if (!Number.isInteger(limit) || limit < 0) {
      return err(appError('validation_failed', 'limit must be a non-negative integer'));
    }
    const now = this.clock.now();
    return this.uow.read(async (tx) => {
      let projectId: string | undefined;
      if (options.studyProjectSlug !== undefined) {
        const resolved = await this.ports.sources.resolveStudyProjectId(
          tx,
          ctx,
          options.studyProjectSlug,
        );
        if (!resolved.ok) {
          return resolved;
        }
        if (resolved.value === null) {
          return err(appError('not_found', 'study project not found'));
        }
        projectId = resolved.value;
      }
      const due = await this.ports.repo.due(tx, ctx.workspaceId, now, limit, projectId);
      if (!due.ok) {
        return due;
      }
      return ok(due.value.filter((card) => card.suspendedAt === null));
    });
  }

  /** Applies a self-rating; only scheduling columns change. */
  async review(
    ctx: UseCaseContext,
    cardId: string,
    rating: string,
  ): Promise<Result<StoredCardV2, AppError>> {
    if (!isCardRating(rating)) {
      return err(appError('validation_failed', 'rating must be again, hard, good or easy'));
    }
    return this.uow.run(async (tx) => {
      const loaded = await this.ports.repo.get(tx, cardId);
      if (!loaded.ok) {
        return loaded;
      }
      const stored = loaded.value;
      if (stored === null || stored.workspaceId !== ctx.workspaceId) {
        return err(appError('not_found', 'learning card not found'));
      }
      if (stored.suspendedAt !== null) {
        return err(appError('precondition_failed', 'suspended learning cards cannot be reviewed'));
      }
      const next = reviewCard(
        { unitId: stored.unitKey, fsrsState: stored.fsrsState, dueAt: stored.dueAt },
        rating,
        this.clock.now(),
      );
      if (!next.ok) {
        return next;
      }
      const saved = await this.ports.repo.review(
        tx,
        stored.id,
        next.value.fsrsState,
        new Date(next.value.dueAt),
      );
      if (!saved.ok) {
        return saved;
      }
      return ok({ ...stored, fsrsState: next.value.fsrsState, dueAt: next.value.dueAt });
    });
  }

  /**
   * Suspends the unit's cards when it is superseded, deprecated or disputed. An accepted
   * successor gets a fresh card that inherits the earlier scheduling state.
   */
  async onUnitLifecycle(
    ctx: UseCaseContext,
    event: UnitLifecycleEvent,
  ): Promise<Result<readonly StoredCardV2[], AppError>> {
    if (event.status === 'accepted') {
      return ok([]);
    }
    return this.uow.run(async (tx) => {
      const now = this.clock.now();
      const suspendedIds = await this.ports.repo.suspendForUnit(
        tx,
        event.unitId,
        now.toISOString(),
      );
      if (!suspendedIds.ok) {
        return suspendedIds;
      }
      const successors: StoredCardV2[] = [];
      const successor = event.successor;
      if (successor === null) {
        return ok(successors);
      }
      for (const id of suspendedIds.value) {
        const loaded = await this.ports.repo.get(tx, id);
        if (!loaded.ok) {
          return loaded;
        }
        const stored = loaded.value;
        if (stored === null || stored.workspaceId !== ctx.workspaceId) {
          continue;
        }
        const outcome = onUnitLifecycleChange(toDomainCard(stored), {
          status: event.status,
          successor: {
            revision: stored.rev + 1,
            unitRevisionId: successor.unitRevisionId,
            assertion: successor.assertion,
            target: successor.target,
          },
          now,
          newId: this.ids.next(),
        });
        const draft = outcome.successorDraft;
        if (draft === null) {
          continue;
        }
        const ensured = await this.ports.repo.ensureCard(tx, {
          workspaceId: ctx.workspaceId,
          unitId: successor.unitId,
          unitRevisionId: draft.unitRevisionId,
          unitKey: draft.unitKey,
          rev: draft.revision,
          studyProjectId: successor.studyProjectId ?? stored.studyProjectId,
          front: { mode: 'active-recall', prompt: draft.front, answer: draft.back },
        });
        if (!ensured.ok) {
          return ensured;
        }
        const carried = await this.ports.repo.review(
          tx,
          ensured.value.id,
          draft.fsrsState,
          new Date(draft.dueAt),
        );
        if (!carried.ok) {
          return carried;
        }
        successors.push({ ...ensured.value, fsrsState: draft.fsrsState, dueAt: draft.dueAt });
      }
      return ok(successors);
    });
  }
}
