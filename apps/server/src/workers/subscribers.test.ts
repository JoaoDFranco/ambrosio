// SPDX-License-Identifier: Apache-2.0
import type { UseCaseContext } from '@ambrosio/app-kit';
import type { EventRecord } from '@ambrosio/app-platform';
import { appError, err, ok, type DomainEvent, type Result } from '@ambrosio/kernel';
import type { EventType } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import {
  SubscriberRunner,
  createEventSubscribers,
  type ChangesetNotice,
  type ProposalDecisionNotice,
  type SubscriberCursor,
  type SubscriberDeps,
  type SubscriberLog,
  type SubscriberName,
} from './subscribers.js';

const WORKSPACE = 'acme';

function record(id: string, type: EventType, payload: unknown, actor = 'ada'): EventRecord {
  return {
    id,
    type,
    aggregate: 'test',
    aggregateId: `${type}-${id}`,
    payload,
    actor,
    occurredAt: '2026-03-02T12:00:00.000Z',
  };
}

class MemoryLog implements SubscriberLog {
  readonly events: EventRecord[] = [];
  readonly cursors = new Map<SubscriberName, SubscriberCursor>();
  failSaves = false;
  duplicateDelivery = false;

  head(): Promise<Result<string | null>> {
    return Promise.resolve(ok(this.events.at(-1)?.id ?? null));
  }

  after(afterId: string | null, limit: number): Promise<Result<readonly EventRecord[]>> {
    const start = afterId === null ? 0 : this.events.findIndex((event) => event.id === afterId) + 1;
    const page = this.events.slice(start, start + limit);
    return Promise.resolve(
      ok(this.duplicateDelivery ? page.flatMap((event) => [event, event]) : page),
    );
  }

  cursor(subscriber: SubscriberName): Promise<Result<SubscriberCursor | null>> {
    return Promise.resolve(ok(this.cursors.get(subscriber) ?? null));
  }

  saveCursor(subscriber: SubscriberName, cursor: SubscriberCursor): Promise<Result<void>> {
    if (this.failSaves) {
      return Promise.resolve(err(appError('unavailable', 'cursor store is down')));
    }
    this.cursors.set(subscriber, cursor);
    return Promise.resolve(ok(undefined));
  }
}

type Harness = {
  readonly log: MemoryLog;
  readonly runner: SubscriberRunner;
  readonly trace: string[];
  readonly contexts: UseCaseContext[];
  readonly warnings: string[];
  readonly failing: Set<string>;
  readonly staged: string[];
  readonly contests: { id: string; resolutionChangesetId: string; status: 'open' | 'resolved' }[];
  readonly notices: { watermarks: ChangesetNotice[]; decisions: ProposalDecisionNotice[] };
  readonly ticketRuns: Map<string, readonly string[]>;
};

function buildHarness(): Harness {
  const log = new MemoryLog();
  const trace: string[] = [];
  const contexts: UseCaseContext[] = [];
  const warnings: string[] = [];
  const failing = new Set<string>();
  const staged: string[] = [];
  const contests: Harness['contests'] = [
    { id: 'contest-1', resolutionChangesetId: 'cs-1', status: 'open' },
  ];
  const notices: Harness['notices'] = { watermarks: [], decisions: [] };
  const ticketRuns = new Map<string, readonly string[]>();
  let counter = 0;
  const step = (name: string, ctx?: UseCaseContext): Promise<Result<unknown>> => {
    trace.push(name);
    if (ctx !== undefined) {
      contexts.push(ctx);
    }
    return Promise.resolve(
      failing.has(name) ? err(appError('unavailable', `${name} failed`)) : ok(undefined),
    );
  };
  const deps: SubscriberDeps = {
    workspaceId: WORKSPACE,
    ids: { next: () => `id-${(counter += 1)}` },
    retrieval: {
      onUnitRevised: (event: DomainEvent<'ku.revised'>) => {
        trace.push(`retrieval.revised:${String(Reflect.get(event.payload as object, 'unitId'))}`);
        return Promise.resolve();
      },
      onChangesetPublished: (event: DomainEvent<'changeset.published'>) => {
        trace.push(
          `retrieval.published:${String(Reflect.get(event.payload as object, 'changesetId'))}`,
        );
        return Promise.resolve();
      },
    },
    cards: {
      onUnitLifecycle: (ctx, event) => step(`cards.suspend:${event.unitId}`, ctx),
    },
    contests: {
      closeResolved: (ctx, input) => {
        for (const contest of contests) {
          if (contest.resolutionChangesetId === input.changesetId) {
            contest.status = 'resolved';
          }
        }
        return step(`contests.closeResolved:${input.changesetId}`, ctx);
      },
    },
    notices: {
      watermarkAdvanced: (ctx, notice) => {
        notices.watermarks.push(notice);
        return step('notices.watermark', ctx);
      },
      proposalDecided: (ctx, notice) => {
        notices.decisions.push(notice);
        return step(`notices.decided:${notice.proposalId}`, ctx);
      },
    },
    intake: {
      checkStaleness: (ctx, id) => step(`intake.checkStaleness:${id}`, ctx),
    },
    intakeRuns: {
      forTicket: (_ctx, ticket) =>
        Promise.resolve(ok(ticketRuns.get(`${ticket.provider}:${ticket.externalKey}`) ?? [])),
    },
    plans: {
      onDossierStale: (ctx, event) => step(`plans.stale:${event.intakeRunId}`, ctx),
    },
  };
  const runner = new SubscriberRunner({
    log,
    subscribers: createEventSubscribers(deps),
    logger: { warn: (message) => void warnings.push(message) },
  });
  return { log, runner, trace, contexts, warnings, failing, staged, contests, notices, ticketRuns };
}

async function primed(harness: Harness): Promise<void> {
  await harness.runner.runOnce();
  harness.trace.length = 0;
}

describe('event subscribers', () => {
  it('starts at the end of the log instead of replaying history', async () => {
    const harness = buildHarness();
    harness.log.events.push(record('e1', 'ku.revised', { unitId: 'u-old' }));

    await harness.runner.runOnce();

    expect(harness.trace).toEqual([]);
    expect(harness.log.cursors.get('knowledge-cache')).toEqual({ eventId: 'e1' });
  });

  it('handles events in event-id order', async () => {
    const harness = buildHarness();
    await primed(harness);
    harness.log.events.push(
      record('e1', 'ku.revised', { unitId: 'u-1' }),
      record('e2', 'ku.revised', { unitId: 'u-2' }),
      record('e3', 'ku.revised', { unitId: 'u-3' }),
    );

    await harness.runner.runOnce();

    expect(harness.trace).toEqual([
      'retrieval.revised:u-1',
      'cards.suspend:u-1',
      'retrieval.revised:u-2',
      'cards.suspend:u-2',
      'retrieval.revised:u-3',
      'cards.suspend:u-3',
    ]);
    expect(harness.log.cursors.get('knowledge-cache')).toEqual({ eventId: 'e3' });
  });

  it('handles an event id once even when the log delivers it again or a cursor write failed', async () => {
    const harness = buildHarness();
    await primed(harness);
    harness.log.events.push(record('e1', 'ku.revised', { unitId: 'u-1' }));
    harness.log.duplicateDelivery = true;
    await harness.runner.runOnce();
    harness.log.duplicateDelivery = false;
    harness.log.cursors.delete('knowledge-cache');
    harness.log.failSaves = true;

    const second = await harness.runner.runOnce();

    expect(harness.trace.filter((entry) => entry === 'retrieval.revised:u-1')).toHaveLength(1);
    expect(second.every((outcome) => outcome.handled === 0)).toBe(true);
  });

  it('keeps the cursor of a failing subscriber and does not block the others', async () => {
    const harness = buildHarness();
    await primed(harness);
    harness.log.events.push(
      record('e1', 'ku.revised', { unitId: 'u-1' }),
      record('e2', 'ku.revised', { unitId: 'u-2' }),
      record('e3', 'changeset.published', { changesetId: 'cs-9', watermark: 4 }),
    );
    harness.failing.add('cards.suspend:u-2');

    const outcomes = await harness.runner.runOnce();

    expect(harness.log.cursors.get('knowledge-cache')).toEqual({ eventId: 'e1' });
    expect(harness.log.cursors.get('changeset-effects')).toEqual({ eventId: 'e3' });
    expect(outcomes.find((outcome) => outcome.subscriber === 'knowledge-cache')?.failed).toBe(true);
    expect(outcomes.find((outcome) => outcome.subscriber === 'changeset-effects')?.failed).toBe(
      false,
    );
    expect(harness.trace).toContain('contests.closeResolved:cs-9');
    expect(harness.warnings).toHaveLength(1);

    harness.failing.clear();
    harness.trace.length = 0;
    await harness.runner.runOnce();

    expect(harness.trace).toContain('cards.suspend:u-2');
    expect(harness.log.cursors.get('knowledge-cache')).toEqual({ eventId: 'e3' });
  });

  it('ignores a decision by a non-human actor and notifies once for a person, staging nothing itself', async () => {
    const harness = buildHarness();
    await primed(harness);
    harness.staged.push('changeset-from-accept-path');
    harness.log.events.push(
      record(
        'e1',
        'proposal.decided',
        { proposalId: 'p-1', status: 'accepted', changesetId: 'cs-1' },
        'job.dream',
      ),
      record(
        'e2',
        'proposal.decided',
        { proposalId: 'p-2', status: 'accepted', changesetId: 'cs-2' },
        'ada',
      ),
    );

    await harness.runner.runOnce();

    expect(harness.notices.decisions).toEqual([
      { proposalId: 'p-2', status: 'accepted', changesetId: 'cs-2' },
    ]);
    expect(harness.staged).toEqual(['changeset-from-accept-path']);
  });

  it('closes a contest only when its resolution changeset is published', async () => {
    const harness = buildHarness();
    await primed(harness);
    harness.log.events.push(
      record('e1', 'changeset.published', { changesetId: 'cs-9', watermark: 5 }),
    );

    await harness.runner.runOnce();

    expect(harness.contests[0]?.status).toBe('open');

    harness.log.events.push(
      record('e2', 'changeset.published', { changesetId: 'cs-1', watermark: 6 }),
    );
    harness.trace.length = 0;
    await harness.runner.runOnce();

    expect(harness.trace.filter((entry) => entry.startsWith('contests.closeResolved'))).toEqual([
      'contests.closeResolved:cs-1',
    ]);
    expect(harness.contests[0]?.status).toBe('resolved');
    expect(harness.notices.watermarks.at(-1)).toEqual({ changesetId: 'cs-1', watermark: 6 });
  });

  it('marks dossiers stale after a drifted ticket or an answer, and plans stale after a stale dossier', async () => {
    const harness = buildHarness();
    harness.ticketRuns.set('tickets:ABC-1', ['intake-1', 'intake-2']);
    await primed(harness);
    harness.log.events.push(
      record('e1', 'ticket.drifted', { provider: 'tickets', externalKey: 'ABC-1', fields: ['title'] }),
      record('e2', 'intake.answered', {
        intakeRunId: 'intake-3',
        questionId: 'q-1',
        status: 'answered',
      }),
      record('e3', 'dossier.stale', { intakeRunId: 'intake-1', reasons: ['ticket'] }),
    );

    await harness.runner.runOnce();

    expect(harness.trace).toEqual([
      'intake.checkStaleness:intake-1',
      'intake.checkStaleness:intake-2',
      'intake.checkStaleness:intake-3',
      'plans.stale:intake-1',
    ]);
  });

  it('rechecks every intake run of a ticket when a new ticket snapshot is published', async () => {
    const harness = buildHarness();
    harness.ticketRuns.set('tickets:ABC-2', ['intake-7']);
    await primed(harness);
    harness.log.events.push(
      record('e1', 'ticket.published', { provider: 'tickets', externalKey: 'ABC-2' }),
      record('e2', 'ticket.published', { provider: 'tickets' }),
    );

    await harness.runner.runOnce();

    expect(harness.trace).toEqual(['intake.checkStaleness:intake-7']);
  });

  it('gives every service call the subscriber workspace and a machine actor', async () => {
    const harness = buildHarness();
    await primed(harness);
    harness.log.events.push(record('e1', 'ku.revised', { unitId: 'u-1' }));

    await harness.runner.runOnce();

    expect(harness.contexts).toHaveLength(1);
    expect(harness.contexts[0]?.workspaceId).toBe(WORKSPACE);
    expect(harness.contexts[0]?.actor).toBe('job.subscriber');
  });
});
