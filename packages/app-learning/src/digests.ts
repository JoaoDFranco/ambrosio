// SPDX-License-Identifier: Apache-2.0
// Digest service: computed overnight, daily and weekly digests with optional prose and delivery drafts.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  appError,
  assertNever,
  createEvent,
  err,
  hashPayload,
  ok,
  parseIso,
  toIso,
  type AppError,
  type Result,
} from '@ambrosio/kernel';
import {
  DAILY_CARDS_MAX,
  DIGEST_KINDS,
  composeDigest,
  type DailyCardDraft,
  type DigestContent,
  type DigestItem,
  type DigestItemDraft,
  type DigestKind,
  type DigestSection,
} from '@ambrosio/domain-learning';

import type {
  DigestPorts,
  StoredDigest,
  StoredDigestContent,
  StudyItemRequest,
} from './ports/digests';
import type { ProposalDecision } from './ports/learning';
import type { DigestV2Sections } from './ports/lessons';
import { isHumanActorId } from './study';
import { runOrRollback } from './tx-abort';

export { DAILY_CARDS_MAX, DAILY_CARDS_MIN } from '@ambrosio/domain-learning';
export type { DigestPorts, StoredDigest } from './ports/digests';

/** Name of the background job that writes digest prose over the computed items. */
export const DIGEST_WRITER_JOB = 'digest-writer';

export type GenerateDigestInput = {
  readonly kind: DigestKind;
  readonly period: string;
  /** Regenerate and replace the stored digest for the same kind and period. */
  readonly force?: boolean;
};

type Prose = { readonly text: string; readonly citedItemIds: readonly string[] };

type Composed = {
  readonly content: DigestContent;
  readonly restrictedItemIds: ReadonlySet<string>;
  /** Due cards dropped because their due time could not be parsed. */
  readonly droppedMalformedDue?: number;
};

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function parseProse(output: unknown): Prose | null {
  if (typeof output !== 'object' || output === null) {
    return null;
  }
  const record = output as Record<string, unknown>;
  const text = record['prose'];
  const cited = record['citedItemIds'];
  if (typeof text !== 'string' || text.trim().length === 0 || !isStringArray(cited)) {
    return null;
  }
  return { text, citedItemIds: cited };
}

function sectionItems(content: DigestContent): readonly DigestItem[] {
  return content.sections.flatMap((section) => section.items ?? []);
}

/**
 * Plain text of the self-DM draft. Restricted items never appear in it, and a section that
 * loses all its content that way is left out.
 */
function renderDraftText(content: DigestContent, restrictedItemIds: ReadonlySet<string>): string {
  const lines: string[] = [`Digest ${content.kind} ${content.period}`];
  for (const section of content.sections) {
    const items = (section.items ?? []).filter((item) => !restrictedItemIds.has(item.id));
    const statistics = section.statistics ?? [];
    if (items.length === 0 && statistics.length === 0) {
      continue;
    }
    lines.push('', section.key);
    for (const item of items) {
      lines.push(`- ${item.statement}`);
    }
    for (const line of statistics) {
      lines.push(`- ${line.label}: ${line.value}`);
    }
  }
  return lines.join('\n');
}

function citedItem(
  digests: readonly StoredDigest[],
  itemId: string,
): { readonly digest: StoredDigest; readonly item: DigestItem } | null {
  for (const digest of digests) {
    const item = sectionItems(digest.content).find((candidate) => candidate.id === itemId);
    if (item !== undefined) {
      return { digest, item };
    }
  }
  return null;
}

export class DigestService {
  private readonly clock: AppDeps['clock'];
  private readonly ids: AppDeps['ids'];
  private readonly uow: AppDeps['uow'];
  private readonly events: AppDeps['events'];
  private readonly logger: AppDeps['logger'];
  private readonly ports: DigestPorts;

  constructor(deps: AppDeps, ports: DigestPorts) {
    this.clock = deps.clock;
    this.ids = deps.ids;
    this.uow = deps.uow;
    this.events = deps.events;
    this.logger = deps.logger;
    this.ports = ports;
  }

  /**
   * Composes, stores and announces the digest for a kind and period. A second call returns the
   * stored digest unless `force` is set.
   */
  async generate(
    ctx: UseCaseContext,
    input: GenerateDigestInput,
  ): Promise<Result<StoredDigest, AppError>> {
    if (!DIGEST_KINDS.includes(input.kind)) {
      return err(appError('validation_failed', 'digest kind is not recognized'));
    }
    if (input.period.length === 0) {
      return err(appError('validation_failed', 'digest period is required'));
    }
    const force = input.force === true;

    const existing = await this.uow.read((tx) =>
      this.ports.repo.find(tx, ctx.workspaceId, input.kind, input.period),
    );
    if (!existing.ok) {
      return existing;
    }
    if (existing.value !== null && !force) {
      return ok(existing.value);
    }

    const composed = await this.compose(ctx, input.kind, input.period);
    if (!composed.ok) {
      return composed;
    }
    const prose = await this.writeProse(ctx, composed.value);
    const v2Sections = await this.v2Sections(ctx, input.kind, input.period);

    return runOrRollback(this.uow, async (tx): Promise<Result<StoredDigest, AppError>> => {
      const current = await this.ports.repo.find(tx, ctx.workspaceId, input.kind, input.period);
      if (!current.ok) {
        return current;
      }
      if (current.value !== null && !force) {
        return ok(current.value);
      }
      const delivery = await this.ports.sources.deliversToSlackSelfDm(tx, ctx);
      if (!delivery.ok) {
        return delivery;
      }
      const content: StoredDigestContent = {
        ...composed.value.content,
        ...prose,
        ...(v2Sections === null ? {} : { v2Sections }),
      };
      const digest: StoredDigest = {
        id: current.value?.id ?? this.ids.next(),
        workspaceId: ctx.workspaceId,
        kind: input.kind,
        period: input.period,
        content,
        createdAt: toIso(this.clock.now()),
      };
      await this.ports.repo.save(tx, digest);
      await this.events.append(tx, [
        createEvent(
          {
            type: 'digest.created',
            aggregate: 'digest',
            aggregateId: digest.id,
            payload: {
              digestId: digest.id,
              kind: digest.kind,
              period: digest.period,
              itemCount: sectionItems(content).length,
              proseUnavailable: content.proseUnavailable,
            },
            actor: ctx.actor,
          },
          this.clock,
        ),
      ]);
      if (delivery.value) {
        const draft = await this.ports.outbox.createDraft(tx, ctx, {
          destination: { type: 'dm', to: 'self' },
          source: { kind: 'digest', id: digest.id },
          text: renderDraftText(content, composed.value.restrictedItemIds),
        });
        if (!draft.ok) {
          return draft;
        }
      }
      return ok(digest);
    });
  }

  async list(
    ctx: UseCaseContext,
    filter: { readonly kind?: DigestKind } = {},
  ): Promise<Result<readonly StoredDigest[], AppError>> {
    return this.uow.read((tx) => this.ports.repo.list(tx, ctx.workspaceId, filter));
  }

  /** Creates one study item from a digest item, with the item statement as its reason. */
  async researchThis(
    ctx: UseCaseContext,
    itemId: string,
  ): Promise<Result<{ readonly studyItemId: string }, AppError>> {
    return this.uow.run(async (tx) => {
      const found = await this.findItem(tx, ctx, itemId);
      if (!found.ok) {
        return found;
      }
      const request: StudyItemRequest = {
        topic: found.value.item.statement,
        reason: found.value.item.statement,
        source: { digestId: found.value.digest.id, itemId },
      };
      return this.ports.studyItems.add(tx, ctx, request);
    });
  }

  /** Records my decision on the proposal behind a digest item. Only a human actor may decide. */
  async decideProposal(
    ctx: UseCaseContext,
    itemId: string,
    decision: ProposalDecision,
  ): Promise<Result<void, AppError>> {
    if (!isHumanActorId(ctx.actor)) {
      return err(appError('forbidden', 'only a human decides a proposal'));
    }
    return this.uow.run(async (tx) => {
      const found = await this.findItem(tx, ctx, itemId);
      if (!found.ok) {
        return found;
      }
      const proposalId = found.value.item.proposalId;
      if (proposalId === undefined) {
        return err(appError('validation_failed', 'digest item has no proposal'));
      }
      return this.ports.proposals.decide(tx, ctx, { proposalId, decision });
    });
  }

  /** The extra overnight and daily sections; a failure leaves them out and never blocks the digest. */
  private async v2Sections(
    ctx: UseCaseContext,
    kind: DigestKind,
    period: string,
  ): Promise<DigestV2Sections | null> {
    const provider = this.ports.v2Sections;
    if (provider === undefined || kind === 'weekly') {
      return null;
    }
    const sections = await provider.buildDigestSections(ctx, period);
    if (!sections.ok) {
      this.logger.warn('digest v2 sections unavailable', { code: sections.error.code });
      return null;
    }
    return sections.value;
  }

  private async findItem(
    tx: Tx,
    ctx: UseCaseContext,
    itemId: string,
  ): Promise<Result<{ readonly digest: StoredDigest; readonly item: DigestItem }, AppError>> {
    const digests = await this.ports.repo.list(tx, ctx.workspaceId, {});
    if (!digests.ok) {
      return digests;
    }
    const found = citedItem(digests.value, itemId);
    if (found === null) {
      return err(appError('not_found', 'digest item not found'));
    }
    return ok(found);
  }

  private async compose(
    ctx: UseCaseContext,
    kind: DigestKind,
    period: string,
  ): Promise<Result<Composed, AppError>> {
    switch (kind) {
      case 'overnight':
        return this.composeOvernight(ctx, period);
      case 'daily':
        return this.composeDaily(ctx, period);
      case 'weekly':
        return this.composeWeekly(ctx, period);
      default:
        return assertNever(kind);
    }
  }

  private async composeOvernight(
    ctx: UseCaseContext,
    period: string,
  ): Promise<Result<Composed, AppError>> {
    const data = await this.uow.read((tx) => this.ports.sources.overnight(tx, ctx, period));
    if (!data.ok) {
      return data;
    }
    const { restrictedItemIds, ...input } = data.value;
    const proposals = input.dream.proposals.filter((proposal) => {
      if (proposal.units.length > 0) {
        return true;
      }
      this.logger.warn('digest item dropped: no reference', { itemId: proposal.id });
      return false;
    });
    const composed = composeDigest(
      'overnight',
      {
        ...input,
        dream: { ...input.dream, proposals },
        ambrosioHealth: this.referenced(input.ambrosioHealth),
        codeDrift: this.referenced(input.codeDrift),
        conflictsAwaitingMe: this.referenced(input.conflictsAwaitingMe),
        preparationForToday: this.referenced(input.preparationForToday),
      },
      period,
    );
    return composed.ok
      ? ok({ content: composed.value, restrictedItemIds: new Set(restrictedItemIds) })
      : composed;
  }

  private async composeDaily(
    ctx: UseCaseContext,
    period: string,
  ): Promise<Result<Composed, AppError>> {
    const data = await this.uow.read((tx) => this.ports.sources.daily(tx, ctx, period));
    if (!data.ok) {
      return data;
    }
    const due = await this.ports.cards.due(ctx, { limit: DAILY_CARDS_MAX });
    if (!due.ok) {
      return due;
    }
    const references = await this.uow.read((tx) =>
      this.ports.sources.resolveUnitReferences(
        tx,
        ctx,
        due.value.map((card) => card.unitId),
      ),
    );
    if (!references.ok) {
      return references;
    }
    const byUnit = new Map(references.value.map((reference) => [reference.unitId, reference]));
    const restricted = new Set(data.value.restrictedItemIds);
    const cards: DailyCardDraft[] = [];
    let droppedMalformedDue = 0;
    for (const card of due.value) {
      const reference = byUnit.get(card.unitId);
      const id = `card:${card.id}`;
      if (reference === undefined || reference.ref.length === 0) {
        this.logger.warn('digest item dropped: no reference', { itemId: id });
        continue;
      }
      const dueAt = parseIso(card.dueAt);
      if (!dueAt.ok) {
        droppedMalformedDue += 1;
        this.logger.warn('digest item dropped: malformed dueAt', {
          itemId: id,
          droppedMalformedDue,
        });
        continue;
      }
      if (dueAt.value.getTime() > data.value.asOf.getTime()) {
        continue;
      }
      if (reference.restricted) {
        restricted.add(id);
      }
      cards.push({
        id,
        statement: `Review: ${reference.title}`,
        references: [{ kind: 'unit', ref: reference.ref }],
        dueAt: card.dueAt,
      });
    }
    const { restrictedItemIds: ignored, ...input } = data.value;
    void ignored;
    const composed = composeDigest(
      'daily',
      {
        ...input,
        mergedPrsInWatchedAreas: this.referenced(input.mergedPrsInWatchedAreas),
        prGraph: this.referenced(input.prGraph),
        myRunsAndReviews: this.referenced(input.myRunsAndReviews),
        ticketChangesOnMyTickets: this.referenced(input.ticketChangesOnMyTickets),
        notesIngested: this.referenced(input.notesIngested),
        dueLearningCards: cards,
        suggestedResearchQuestions: this.referenced(input.suggestedResearchQuestions),
      },
      period,
    );
    return composed.ok
      ? ok({ content: composed.value, restrictedItemIds: restricted, droppedMalformedDue })
      : composed;
  }

  private async composeWeekly(
    ctx: UseCaseContext,
    period: string,
  ): Promise<Result<Composed, AppError>> {
    const data = await this.uow.read((tx) => this.ports.sources.weekly(tx, ctx, period));
    if (!data.ok) {
      return data;
    }
    const { restrictedItemIds, ...input } = data.value;
    const composed = composeDigest(
      'weekly',
      {
        ...input,
        themesOfTheWeek: this.referenced(input.themesOfTheWeek),
        acceptedAndRejectedProposals: this.referenced(input.acceptedAndRejectedProposals),
        mostStaleAreas: this.referenced(input.mostStaleAreas),
        learningProgress: this.referenced(input.learningProgress),
        recommendedReading: this.referenced(input.recommendedReading),
        retrospectivePatterns: this.referenced(input.retrospectivePatterns),
      },
      period,
    );
    return composed.ok
      ? ok({ content: composed.value, restrictedItemIds: new Set(restrictedItemIds) })
      : composed;
  }

  /** Drops and logs every item that cites nothing; an unreferenced item is never published. */
  private referenced<T extends DigestItemDraft>(drafts: readonly T[]): readonly T[] {
    return drafts.filter((draft) => {
      if (draft.references.length > 0) {
        return true;
      }
      this.logger.warn('digest item dropped: no reference', { itemId: draft.id });
      return false;
    });
  }

  /**
   * Asks the digest writer for prose over the computed items. Restricted items are withheld from
   * the request. Failed or invalid output leaves the digest without prose.
   */
  private async writeProse(
    ctx: UseCaseContext,
    composed: Composed,
  ): Promise<{ readonly prose: string | null; readonly proseUnavailable: boolean }> {
    const allowed = sectionItems(composed.content).filter(
      (item) => !composed.restrictedItemIds.has(item.id),
    );
    if (allowed.length === 0) {
      return { prose: null, proseUnavailable: false };
    }
    const allowedIds = new Set(allowed.map((item) => item.id));
    const sections = composed.content.sections.map((section): DigestSection => {
      const items = (section.items ?? []).filter((item) => allowedIds.has(item.id));
      return {
        key: section.key,
        ...(items.length > 0 ? { items } : {}),
        ...(section.statistics === undefined ? {} : { statistics: section.statistics }),
      };
    });
    const request = {
      kind: composed.content.kind,
      period: composed.content.period,
      sections,
    };
    const result = await this.ports.modelJobs.run(ctx, {
      job: DIGEST_WRITER_JOB,
      input: request,
      inputHash: hashPayload(request),
    });
    if (!result.ok) {
      this.logger.warn('digest prose unavailable', { code: result.error.code });
      return { prose: null, proseUnavailable: true };
    }
    const prose = parseProse(result.value);
    if (prose === null) {
      this.logger.warn('digest prose rejected: invalid output');
      return { prose: null, proseUnavailable: true };
    }
    const unknown = prose.citedItemIds.filter((id) => !allowedIds.has(id));
    if (unknown.length > 0) {
      this.logger.warn('digest prose rejected: cites items outside the digest', { unknown });
      return { prose: null, proseUnavailable: true };
    }
    return { prose: prose.text, proseUnavailable: false };
  }
}
