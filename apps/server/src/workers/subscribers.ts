// SPDX-License-Identifier: Apache-2.0
// Event subscribers for one workspace. Each subscriber reads the event log in id order from its
// own persisted cursor, handles an event at most once, and never writes to the brain: accepted
// revisions are written by the accept path alone.

import type { Logger, UseCaseContext } from '@ambrosio/app-kit';
import { isHumanActor, type EventRecord } from '@ambrosio/app-platform';
import { ok, type DomainEvent, type IdGenerator, type Result } from '@ambrosio/kernel';
import type { EventType } from '@ambrosio/schemas';

export const SUBSCRIBER_NAMES = [
  'knowledge-cache',
  'changeset-effects',
  'proposal-follow-ups',
  'dossier-staleness',
] as const;
export type SubscriberName = (typeof SUBSCRIBER_NAMES)[number];

/** Reads the event log in id order and stores one cursor per subscriber. */
export interface SubscriberLog {
  /** Id of the newest event, or null while the log is empty. */
  head(): Promise<Result<string | null>>;
  /** Events after the given id, oldest first; from the start of the log when the id is null. */
  after(afterId: string | null, limit: number): Promise<Result<readonly EventRecord[]>>;
  /** The stored cursor, or null for a subscriber that has never run. */
  cursor(subscriber: SubscriberName): Promise<Result<SubscriberCursor | null>>;
  saveCursor(subscriber: SubscriberName, cursor: SubscriberCursor): Promise<Result<void>>;
}

/** Position of one subscriber; a null event id means it started while the log was empty. */
export type SubscriberCursor = { readonly eventId: string | null };

export type ChangesetNotice = { readonly changesetId: string; readonly watermark: number };

export type ProposalDecisionNotice = {
  readonly proposalId: string;
  readonly status: string;
  readonly changesetId: string | null;
};

/** Tells the person about brain changes; it only notifies and never stages anything. */
export interface SubscriberNotices {
  watermarkAdvanced(ctx: UseCaseContext, notice: ChangesetNotice): Promise<Result<unknown>>;
  /** Notifies the decider's follow-ups: the proposal notification and open dossier questions. */
  proposalDecided(ctx: UseCaseContext, notice: ProposalDecisionNotice): Promise<Result<unknown>>;
}

export type TicketKeyRef = { readonly provider: string; readonly externalKey: string };

export interface SubscriberDeps {
  readonly workspaceId: string;
  readonly ids: Pick<IdGenerator, 'next'>;
  readonly retrieval: {
    onUnitRevised(event: DomainEvent<'ku.revised'>): Promise<void>;
    onChangesetPublished(event: DomainEvent<'changeset.published'>): Promise<void>;
  };
  readonly cards: {
    onUnitLifecycle(
      ctx: UseCaseContext,
      event: { readonly unitId: string; readonly status: 'superseded'; readonly successor: null },
    ): Promise<Result<unknown>>;
  };
  readonly contests: {
    closeResolved(
      ctx: UseCaseContext,
      input: { readonly changesetId: string },
    ): Promise<Result<unknown>>;
  };
  readonly notices: SubscriberNotices;
  readonly intake: {
    checkStaleness(
      ctx: UseCaseContext,
      intakeRunId: string,
      input: { readonly trigger: 'step_boundary' },
    ): Promise<Result<unknown>>;
  };
  /** Intake runs that were started from a ticket. */
  readonly intakeRuns: {
    forTicket(ctx: UseCaseContext, ticket: TicketKeyRef): Promise<Result<readonly string[]>>;
  };
  readonly plans: {
    onDossierStale(
      ctx: UseCaseContext,
      event: { readonly intakeRunId: string },
    ): Promise<Result<unknown>>;
  };
}

export interface EventSubscriber {
  readonly name: SubscriberName;
  handles(type: EventType): boolean;
  handle(event: EventRecord): Promise<Result<void>>;
}

function narrow<T extends EventType>(record: EventRecord, type: T): DomainEvent<T> {
  return {
    type,
    aggregate: record.aggregate,
    aggregateId: record.aggregateId,
    payload: record.payload,
    actor: record.actor,
    occurredAt: record.occurredAt,
  };
}

function field(payload: unknown, name: string): unknown {
  if (typeof payload !== 'object' || payload === null) {
    return undefined;
  }
  return Object.entries(payload).find(([key]) => key === name)?.[1];
}

function textField(payload: unknown, name: string): string | null {
  const value = field(payload, name);
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function numberField(payload: unknown, name: string): number | null {
  const value = field(payload, name);
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function skipped(): Promise<Result<void>> {
  return Promise.resolve(ok(undefined));
}

async function inOrder(steps: readonly (() => Promise<Result<unknown>>)[]): Promise<Result<void>> {
  for (const step of steps) {
    const outcome = await step();
    if (!outcome.ok) {
      return outcome;
    }
  }
  return ok(undefined);
}

/** The subscribers of one workspace; the contexts they use name that workspace only. */
export function createEventSubscribers(deps: SubscriberDeps): readonly EventSubscriber[] {
  const contextFor = (record: EventRecord): UseCaseContext => ({
    actor: 'job.subscriber',
    workspaceId: deps.workspaceId,
    requestId: `${record.id}:${deps.ids.next()}`,
  });

  const knowledgeCache: EventSubscriber = {
    name: 'knowledge-cache',
    handles: (type) => type === 'ku.revised',
    handle: async (record) => {
      if (record.type !== 'ku.revised') {
        return skipped();
      }
      const unitId = textField(record.payload, 'unitId');
      await deps.retrieval.onUnitRevised(narrow(record, 'ku.revised'));
      if (unitId === null) {
        return ok(undefined);
      }
      return inOrder([
        () =>
          deps.cards.onUnitLifecycle(contextFor(record), {
            unitId,
            status: 'superseded',
            successor: null,
          }),
      ]);
    },
  };

  const changesetEffects: EventSubscriber = {
    name: 'changeset-effects',
    handles: (type) => type === 'changeset.published',
    handle: async (record) => {
      if (record.type !== 'changeset.published') {
        return skipped();
      }
      const changesetId = textField(record.payload, 'changesetId');
      const watermark = numberField(record.payload, 'watermark');
      await deps.retrieval.onChangesetPublished(narrow(record, 'changeset.published'));
      if (changesetId === null) {
        return ok(undefined);
      }
      const ctx = contextFor(record);
      return inOrder([
        () =>
          watermark === null
            ? Promise.resolve(ok(undefined))
            : deps.notices.watermarkAdvanced(ctx, { changesetId, watermark }),
        () => deps.contests.closeResolved(ctx, { changesetId }),
      ]);
    },
  };

  const proposalFollowUps: EventSubscriber = {
    name: 'proposal-follow-ups',
    handles: (type) => type === 'proposal.decided',
    handle: (record) => {
      if (record.type !== 'proposal.decided' || !isHumanActor(record.actor)) {
        return skipped();
      }
      const proposalId = textField(record.payload, 'proposalId');
      const status = textField(record.payload, 'status');
      if (proposalId === null || status === null) {
        return skipped();
      }
      return inOrder([
        () =>
          deps.notices.proposalDecided(contextFor(record), {
            proposalId,
            status,
            changesetId: textField(record.payload, 'changesetId'),
          }),
      ]);
    },
  };

  const dossierStaleness: EventSubscriber = {
    name: 'dossier-staleness',
    handles: (type) =>
      type === 'ticket.drifted' ||
      type === 'ticket.published' ||
      type === 'intake.answered' ||
      type === 'dossier.stale',
    handle: async (record) => {
      const ctx = contextFor(record);
      if (record.type === 'dossier.stale') {
        const intakeRunId = textField(record.payload, 'intakeRunId');
        return intakeRunId === null
          ? skipped()
          : inOrder([() => deps.plans.onDossierStale(ctx, { intakeRunId })]);
      }
      if (record.type === 'intake.answered') {
        const intakeRunId = textField(record.payload, 'intakeRunId');
        return intakeRunId === null
          ? skipped()
          : inOrder([
              () => deps.intake.checkStaleness(ctx, intakeRunId, { trigger: 'step_boundary' }),
            ]);
      }
      if (record.type === 'ticket.drifted' || record.type === 'ticket.published') {
        const provider = textField(record.payload, 'provider');
        const externalKey = textField(record.payload, 'externalKey');
        if (provider === null || externalKey === null) {
          return skipped();
        }
        const runs = await deps.intakeRuns.forTicket(ctx, { provider, externalKey });
        if (!runs.ok) {
          return runs;
        }
        return inOrder(
          runs.value.map(
            (intakeRunId) => () =>
              deps.intake.checkStaleness(ctx, intakeRunId, { trigger: 'step_boundary' }),
          ),
        );
      }
      return skipped();
    },
  };

  return [knowledgeCache, changesetEffects, proposalFollowUps, dossierStaleness];
}

// Default chosen: a hundred events per subscriber per tick keeps one tick short while a backlog
// after downtime still clears within a few ticks.
export const SUBSCRIBER_BATCH_SIZE = 100;

// Default chosen: remembering the last thousand handled ids per subscriber covers any
// redelivery after a failed cursor write without growing without bound.
export const SUBSCRIBER_SEEN_LIMIT = 1_000;

export type SubscriberRunOutcome = {
  readonly subscriber: SubscriberName;
  readonly handled: number;
  readonly failed: boolean;
};

export interface SubscriberRunnerDeps {
  readonly log: SubscriberLog;
  readonly subscribers: readonly EventSubscriber[];
  readonly logger: Pick<Logger, 'warn'>;
}

/** Drives every subscriber from its cursor; a failing subscriber never holds back the others. */
export class SubscriberRunner {
  private readonly deps: SubscriberRunnerDeps;
  private readonly seen = new Map<SubscriberName, Set<string>>();

  constructor(deps: SubscriberRunnerDeps) {
    this.deps = deps;
  }

  async runOnce(): Promise<readonly SubscriberRunOutcome[]> {
    const outcomes: SubscriberRunOutcome[] = [];
    for (const subscriber of this.deps.subscribers) {
      outcomes.push(await this.runSubscriber(subscriber));
    }
    return outcomes;
  }

  private seenBy(name: SubscriberName): Set<string> {
    const existing = this.seen.get(name);
    if (existing !== undefined) {
      return existing;
    }
    const created = new Set<string>();
    this.seen.set(name, created);
    return created;
  }

  private remember(name: SubscriberName, eventId: string): void {
    const ids = this.seenBy(name);
    ids.add(eventId);
    if (ids.size > SUBSCRIBER_SEEN_LIMIT) {
      const oldest = ids.values().next();
      if (oldest.done !== true) {
        ids.delete(oldest.value);
      }
    }
  }

  private fail(subscriber: SubscriberName, handled: number, reason: string): SubscriberRunOutcome {
    this.deps.logger.warn('event subscriber stopped before the end of its batch', {
      subscriber,
      reason,
    });
    return { subscriber, handled, failed: true };
  }

  private async runSubscriber(subscriber: EventSubscriber): Promise<SubscriberRunOutcome> {
    const { log } = this.deps;
    const name = subscriber.name;
    const stored = await log.cursor(name);
    if (!stored.ok) {
      return this.fail(name, 0, stored.error.code);
    }
    if (stored.value === null) {
      const head = await log.head();
      if (!head.ok) {
        return this.fail(name, 0, head.error.code);
      }
      const started = await log.saveCursor(name, { eventId: head.value });
      return started.ok
        ? { subscriber: name, handled: 0, failed: false }
        : this.fail(name, 0, started.error.code);
    }
    const batch = await log.after(stored.value.eventId, SUBSCRIBER_BATCH_SIZE);
    if (!batch.ok) {
      return this.fail(name, 0, batch.error.code);
    }
    let handled = 0;
    let unsaved: string | null = null;
    const flush = async (): Promise<Result<void>> => {
      if (unsaved === null) {
        return ok(undefined);
      }
      const saved = await log.saveCursor(name, { eventId: unsaved });
      if (saved.ok) {
        unsaved = null;
      }
      return saved;
    };
    for (const event of batch.value) {
      const relevant = subscriber.handles(event.type);
      if (relevant && !this.seenBy(name).has(event.id)) {
        let outcome: Result<void>;
        try {
          outcome = await subscriber.handle(event);
        } catch {
          await flush();
          return this.fail(name, handled, 'threw');
        }
        if (!outcome.ok) {
          await flush();
          return this.fail(name, handled, outcome.error.code);
        }
        handled += 1;
        this.remember(name, event.id);
      }
      unsaved = event.id;
      if (relevant) {
        const saved = await flush();
        if (!saved.ok) {
          return this.fail(name, handled, saved.error.code);
        }
      }
    }
    const saved = await flush();
    if (!saved.ok) {
      return this.fail(name, handled, saved.error.code);
    }
    return { subscriber: name, handled, failed: false };
  }
}
