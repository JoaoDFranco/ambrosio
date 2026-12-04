// SPDX-License-Identifier: Apache-2.0
// Learning card service: eligible units become FSRS-scheduled cards that I rate on review.
// The revision-bound card service owns the behaviour; this class keeps the original public
// methods and adapts the original card persistence to it.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import { createCard, isCardEligible, type FsrsState } from '@ambrosio/domain-learning';

import { LearningCardV2Service } from './learning-card-v2-service';
import type { CardPorts, StoredLearningCard } from './ports/digests';
import type {
  CardUnitInput,
  EnsureCardInput,
  LearningCardV2Repository,
  LearningCardV2Sources,
  StoredCardV2,
} from './ports/learning-cards';

export type { CardRating } from '@ambrosio/domain-learning';
export type { CardPorts, StoredLearningCard } from './ports/digests';

function compareDue(left: StoredLearningCard, right: StoredLearningCard): number {
  const dueDifference = new Date(left.dueAt).getTime() - new Date(right.dueAt).getTime();
  if (dueDifference !== 0) {
    return dueDifference;
  }
  if (left.id === right.id) {
    return 0;
  }
  return left.id < right.id ? -1 : 1;
}

function toStoredV2(card: StoredLearningCard, front: StoredCardV2['front']): StoredCardV2 {
  return {
    id: card.id,
    workspaceId: card.workspaceId,
    unitId: card.unitId,
    unitRevisionId: card.unitId,
    unitKey: card.unitId,
    rev: 1,
    studyProjectId: null,
    front,
    fsrsState: card.fsrsState,
    dueAt: card.dueAt,
    suspendedAt: null,
  };
}

function toStoredLegacy(card: StoredCardV2): StoredLearningCard {
  return {
    id: card.id,
    workspaceId: card.workspaceId,
    unitId: card.unitId,
    fsrsState: card.fsrsState,
    dueAt: card.dueAt,
  };
}

const EMPTY_FRONT: StoredCardV2['front'] = { mode: 'active-recall', prompt: '', answer: '' };

/** Presents the original card persistence as the revision-bound card repository. */
class OriginalCardRepositoryAdapter implements LearningCardV2Repository {
  readonly created: StoredLearningCard[] = [];
  private readonly cards: CardPorts['repo'];
  private readonly deps: Pick<AppDeps, 'clock' | 'ids'>;
  private readonly workspaceId: string;

  constructor(cards: CardPorts['repo'], deps: Pick<AppDeps, 'clock' | 'ids'>, workspaceId: string) {
    this.cards = cards;
    this.deps = deps;
    this.workspaceId = workspaceId;
  }

  async ensureCard(tx: Tx, c: EnsureCardInput): Promise<Result<StoredCardV2, AppError>> {
    const existing = await this.cards.list(tx, this.workspaceId);
    if (!existing.ok) {
      return existing;
    }
    const found = existing.value.find((card) => card.unitId === c.unitId);
    if (found !== undefined) {
      return ok(toStoredV2(found, c.front));
    }
    const fresh = createCard(c.unitId, this.deps.clock.now());
    if (!fresh.ok) {
      return fresh;
    }
    const card: StoredLearningCard = {
      id: this.deps.ids.next(),
      workspaceId: this.workspaceId,
      unitId: c.unitId,
      fsrsState: fresh.value.fsrsState,
      dueAt: fresh.value.dueAt,
    };
    await this.cards.insert(tx, card);
    this.created.push(card);
    return ok(toStoredV2(card, c.front));
  }

  suspendForUnit(): Promise<Result<readonly string[], AppError>> {
    return Promise.resolve(ok([]));
  }

  async due(
    tx: Tx,
    workspaceId: string,
    now: Date,
    limit: number,
  ): Promise<Result<readonly StoredCardV2[], AppError>> {
    const cards = await this.cards.list(tx, workspaceId);
    if (!cards.ok) {
      return cards;
    }
    const due = cards.value
      .filter((card) => new Date(card.dueAt).getTime() <= now.getTime())
      .sort(compareDue)
      .slice(0, limit);
    return ok(due.map((card) => toStoredV2(card, EMPTY_FRONT)));
  }

  async review(
    tx: Tx,
    id: string,
    fsrsState: FsrsState,
    dueAt: Date,
  ): Promise<Result<void, AppError>> {
    const loaded = await this.cards.get(tx, this.workspaceId, id);
    if (!loaded.ok) {
      return loaded;
    }
    if (loaded.value === null) {
      return err(appError('not_found', 'learning card not found'));
    }
    await this.cards.save(tx, { ...loaded.value, fsrsState, dueAt: dueAt.toISOString() });
    return ok(undefined);
  }

  async get(tx: Tx, id: string): Promise<Result<StoredCardV2 | null, AppError>> {
    const loaded = await this.cards.get(tx, this.workspaceId, id);
    if (!loaded.ok) {
      return loaded;
    }
    return ok(loaded.value === null ? null : toStoredV2(loaded.value, EMPTY_FRONT));
  }
}

/** Presents the original candidate units as units that need recall cards. */
class OriginalCardSourcesAdapter implements LearningCardV2Sources {
  private readonly sources: CardPorts['sources'];

  constructor(sources: CardPorts['sources']) {
    this.sources = sources;
  }

  async loadCardUnits(
    tx: Tx,
    ctx: UseCaseContext,
  ): Promise<Result<readonly CardUnitInput[], AppError>> {
    const candidates = await this.sources.loadCandidateUnits(tx, ctx);
    if (!candidates.ok) {
      return candidates;
    }
    const { units, activeDomainKeys } = candidates.value;
    return ok(
      units
        .filter((unit) => isCardEligible(unit, activeDomainKeys))
        .map((unit) => ({
          unitId: unit.unitId,
          unitRevisionId: unit.unitId,
          unitKey: unit.unitId,
          revision: 1,
          studyProjectId: null,
          scope: unit.domainKey,
          assertion: `Recall ${unit.unitId}`,
          target: unit.unitId,
        })),
    );
  }

  resolveStudyProjectId(): Promise<Result<string | null, AppError>> {
    return Promise.resolve(ok(null));
  }
}

export class LearningCardService {
  private readonly deps: AppDeps;
  private readonly ports: CardPorts;

  constructor(deps: AppDeps, ports: CardPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  private delegate(ctx: UseCaseContext): {
    readonly service: LearningCardV2Service;
    readonly repo: OriginalCardRepositoryAdapter;
  } {
    const repo = new OriginalCardRepositoryAdapter(this.ports.repo, this.deps, ctx.workspaceId);
    const service = new LearningCardV2Service(this.deps, {
      repo,
      sources: new OriginalCardSourcesAdapter(this.ports.sources),
    });
    return { service, repo };
  }

  /** Creates at most one card per eligible unit and returns the cards created by this call. */
  async ensureCards(ctx: UseCaseContext): Promise<Result<readonly StoredLearningCard[], AppError>> {
    const { service, repo } = this.delegate(ctx);
    const ensured = await service.ensureCards(ctx);
    if (!ensured.ok) {
      return ensured;
    }
    return ok([...repo.created]);
  }

  /** Cards due now, ordered by due date and then id. */
  async due(
    ctx: UseCaseContext,
    options: { readonly limit: number },
  ): Promise<Result<readonly StoredLearningCard[], AppError>> {
    const due = await this.delegate(ctx).service.due(ctx, { limit: options.limit });
    if (!due.ok) {
      return due;
    }
    return ok(due.value.map(toStoredLegacy));
  }

  /** Applies a self-rating and reschedules the card from the injected clock. */
  async review(
    ctx: UseCaseContext,
    cardId: string,
    rating: string,
  ): Promise<Result<StoredLearningCard, AppError>> {
    const reviewed = await this.delegate(ctx).service.review(ctx, cardId, rating);
    if (!reviewed.ok) {
      return reviewed;
    }
    return ok(toStoredLegacy(reviewed.value));
  }
}
