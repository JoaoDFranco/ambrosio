// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { transitionApproval } from '@ambrosio/domain-platform';
import { addMinutes, hashPayload } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { ApprovalService } from './approvals';
import type { ApprovalPreview, PersistedApprovalToken } from './ports/approvals';
import { InMemoryApprovalRepository } from './testing/approvals-fakes';

const ACTOR = 'test.actor';
const WORKSPACE = '22222222-2222-4222-8222-222222222222';
const REQUEST = '33333333-3333-4333-8333-333333333333';
const TX = { __brand: 'Tx' } as Tx;

const ctx: UseCaseContext = {
  actor: ACTOR,
  workspaceId: WORKSPACE,
  requestId: REQUEST,
};

function mutableClock(startIso: string): { clock: AppDeps['clock']; set: (date: Date) => void } {
  let current = new Date(startIso);
  return {
    clock: { now: () => new Date(current.getTime()) },
    set: (date: Date) => {
      current = date;
    },
  };
}

function sequentialIds(): AppDeps['ids'] {
  let counter = 0;
  return {
    next: () => {
      counter += 1;
      return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
    },
  };
}

function buildDeps(
  clock: AppDeps['clock'],
  settings?: StaticSettings,
  events: RecordingEventSink = new RecordingEventSink(),
  uow: InMemoryUnitOfWork = new InMemoryUnitOfWork(),
): AppDeps {
  return {
    clock,
    ids: sequentialIds(),
    uow,
    events,
    settings: settings ?? new StaticSettings(),
    toggles: new StaticToggles(),
    logger: newRecordingLogger(),
  };
}

describe('ApprovalService consume payload binding', () => {
  it('returns approval_invalid for a mismatched payload and leaves the token issued', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const approvals = new InMemoryApprovalRepository();
    const deps = buildDeps(clock);
    const service = new ApprovalService(deps, { approvals });
    const issued = await service.issue(ctx, {
      action: 'slack.post',
      payload: { text: 'hello' },
      binding: { destination: '#general' },
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) {
      return;
    }
    const consumed = await deps.uow.run((tx) =>
      service.consume(tx, {
        approvalId: issued.value.id,
        action: 'slack.post',
        payload: { text: 'goodbye' },
        binding: { destination: '#general' },
      }),
    );
    expect(consumed.ok).toBe(false);
    if (consumed.ok) {
      return;
    }
    expect(consumed.error.code).toBe('approval_invalid');
    const view = await service.get(ctx, issued.value.id);
    expect(view.ok).toBe(true);
    if (!view.ok) {
      return;
    }
    expect(view.value.status).toBe('issued');
  });

  it('returns approval_used on a second consume', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const approvals = new InMemoryApprovalRepository();
    const deps = buildDeps(clock);
    const service = new ApprovalService(deps, { approvals });
    const issued = await service.issue(ctx, {
      action: 'slack.post',
      payload: { text: 'hello' },
      binding: { destination: '#general' },
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) {
      return;
    }
    const request = {
      approvalId: issued.value.id,
      action: 'slack.post' as const,
      payload: { text: 'hello' },
      binding: { destination: '#general' },
    };
    const first = await deps.uow.run((tx) => service.consume(tx, request));
    expect(first.ok).toBe(true);
    const second = await deps.uow.run((tx) => service.consume(tx, request));
    expect(second.ok).toBe(false);
    if (second.ok) {
      return;
    }
    expect(second.error.code).toBe('approval_used');
  });

  it('returns approval_required when no approval id is supplied', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const deps = buildDeps(clock);
    const service = new ApprovalService(deps, { approvals: new InMemoryApprovalRepository() });
    const consumed = await deps.uow.run((tx) =>
      service.consume(tx, {
        approvalId: undefined,
        action: 'slack.post',
        payload: { text: 'hello' },
        binding: { destination: '#general' },
      }),
    );
    expect(consumed.ok).toBe(false);
    if (consumed.ok) {
      return;
    }
    expect(consumed.error.code).toBe('approval_required');
  });

  it('allows exactly one receipt when two consumes run concurrently', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const approvals = new InMemoryApprovalRepository();
    const sink = new RecordingEventSink();
    const deps = buildDeps(clock, undefined, sink);
    const service = new ApprovalService(deps, { approvals });
    const issued = await service.issue(ctx, {
      action: 'slack.post',
      payload: { text: 'parallel' },
      binding: { destination: '#general' },
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) {
      return;
    }
    const request = {
      approvalId: issued.value.id,
      action: 'slack.post' as const,
      payload: { text: 'parallel' },
      binding: { destination: '#general' },
    };
    const parallel = await Promise.all([
      deps.uow.run((tx) => service.consume(tx, request)),
      deps.uow.run((tx) => service.consume(tx, request)),
    ]);
    const winners = parallel.filter((result) => result.ok);
    expect(winners).toHaveLength(1);
    const losers = parallel.filter((result) => !result.ok);
    expect(losers).toHaveLength(1);
    const [loser] = losers;
    if (loser === undefined || loser.ok) {
      return;
    }
    expect(loser.error.code).toBe('approval_used');
    expect(sink.events.filter((event) => event.type === 'approval.consumed')).toHaveLength(1);
  });
});

describe('ApprovalService receipts for resumed operations', () => {
  it('returns no receipt before consumption and the stored receipt afterwards', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const deps = buildDeps(clock);
    const service = new ApprovalService(deps, { approvals: new InMemoryApprovalRepository() });
    const issued = await service.issue(ctx, {
      action: 'slack.post',
      payload: { text: 'hello' },
      binding: { destination: '#general' },
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) {
      return;
    }
    const approvalId = issued.value.id;

    const before = await deps.uow.read((tx) => service.receiptFor(tx, approvalId));
    expect(before).toEqual({ ok: true, value: null });

    const consumed = await deps.uow.run((tx) =>
      service.consume(tx, {
        approvalId,
        action: 'slack.post',
        payload: { text: 'hello' },
        binding: { destination: '#general' },
      }),
    );
    expect(consumed.ok).toBe(true);
    if (!consumed.ok) {
      return;
    }

    const after = await deps.uow.read((tx) => service.receiptFor(tx, approvalId));
    expect(after).toEqual({ ok: true, value: consumed.value });
    expect(consumed.value).toEqual({
      approvalId,
      payloadHash: hashPayload({ text: 'hello' }),
      consumedAt: '2026-01-01T12:00:00.000Z',
    });
  });
});

describe('ApprovalService preview', () => {
  it('rejects a preview payload that hashes differently from the payload', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const service = new ApprovalService(buildDeps(clock), {
      approvals: new InMemoryApprovalRepository(),
    });
    const previews = [
      { payload: { text: 'other' } },
      { payload: null, rendered: 'hello' },
      { payload: undefined, rendered: 'hello' },
    ];
    for (const preview of previews) {
      const issued = await service.issue(ctx, {
        action: 'slack.post',
        payload: { text: 'hello' },
        preview,
        binding: { destination: '#general' },
      });
      expect(issued.ok).toBe(false);
      if (issued.ok) {
        return;
      }
      expect(issued.error.code).toBe('validation_failed');
    }
  });

  it('stores the rendered form next to the hashed payload but keeps it out of the hash and event', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const sink = new RecordingEventSink();
    const deps = buildDeps(clock, undefined, sink);
    const service = new ApprovalService(deps, { approvals: new InMemoryApprovalRepository() });
    const payload = { text: 'hello' };
    const issued = await service.issue(ctx, {
      action: 'slack.post',
      payload,
      preview: { payload: { text: 'hello' }, rendered: '*hello* in #general' },
      binding: { destination: '#general' },
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) {
      return;
    }
    expect(issued.value.payloadHash).toBe(hashPayload(payload));

    const view = await service.get(ctx, issued.value.id);
    expect(view.ok).toBe(true);
    if (!view.ok) {
      return;
    }
    expect(view.value.preview).toEqual({ payload, rendered: '*hello* in #general' });

    const issuedEvent = sink.events.find((event) => event.type === 'approval.issued');
    expect(JSON.stringify(issuedEvent?.payload)).not.toContain('hello');
  });

  it('stores only the payload when no preview is supplied', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const service = new ApprovalService(buildDeps(clock), {
      approvals: new InMemoryApprovalRepository(),
    });
    const issued = await service.issue(ctx, {
      action: 'slack.post',
      payload: { text: 'hello' },
      binding: { destination: '#general' },
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) {
      return;
    }
    expect(issued.value.preview).toEqual({ payload: { text: 'hello' } });
  });
});

describe('ApprovalService transactional events', () => {
  it('emits approval.issued and approval.consumed with only their documented keys', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const sink = new RecordingEventSink();
    const deps = buildDeps(clock, undefined, sink);
    const service = new ApprovalService(deps, { approvals: new InMemoryApprovalRepository() });
    const issued = await service.issue(ctx, {
      action: 'slack.post',
      payload: { text: 'secret body' },
      preview: { payload: { text: 'secret body' }, rendered: 'secret body' },
      binding: { destination: '#general' },
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) {
      return;
    }
    await deps.uow.run((tx) =>
      service.consume(tx, {
        approvalId: issued.value.id,
        action: 'slack.post',
        payload: { text: 'secret body' },
        binding: { destination: '#general' },
      }),
    );

    const issuedEvent = sink.events.find((event) => event.type === 'approval.issued');
    expect(issuedEvent?.payload).toEqual({
      approvalId: issued.value.id,
      action: 'slack.post',
      payloadHash: issued.value.payloadHash,
      destination: '#general',
      expiresAt: issued.value.expiresAt,
    });
    const consumedEvent = sink.events.find((event) => event.type === 'approval.consumed');
    expect(consumedEvent?.payload).toEqual({
      approvalId: issued.value.id,
      action: 'slack.post',
      payloadHash: issued.value.payloadHash,
    });
  });

  it('records no approval.issued event when storing the approval fails', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const sink = new RecordingEventSink();
    const uow = new InMemoryUnitOfWork();
    const deps = buildDeps(clock, undefined, sink, uow);

    class FailingInsertRepository extends InMemoryApprovalRepository {
      override insert(
        tx: Tx,
        token: PersistedApprovalToken,
        preview: ApprovalPreview,
      ): Promise<void> {
        void tx;
        void token;
        void preview;
        return Promise.reject(new Error('insert failed'));
      }
    }

    const service = new ApprovalService(deps, { approvals: new FailingInsertRepository() });
    await expect(
      service.issue(ctx, {
        action: 'slack.post',
        payload: { text: 'hello' },
        binding: { destination: '#general' },
      }),
    ).rejects.toThrow('insert failed');
    expect(sink.events.filter((event) => event.type === 'approval.issued')).toHaveLength(0);
    expect(uow.rollbacks).toBe(1);
    expect(uow.commits).toBe(0);
  });

  it('drops approval.consumed when the caller transaction rolls back', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const sink = new RecordingEventSink();
    const uow = new InMemoryUnitOfWork();
    const deps = buildDeps(clock, undefined, sink, uow);
    const service = new ApprovalService(deps, { approvals: new InMemoryApprovalRepository() });
    const issued = await service.issue(ctx, {
      action: 'slack.post',
      payload: { text: 'hello' },
      binding: { destination: '#general' },
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) {
      return;
    }

    await expect(
      uow.run(async (tx) => {
        const consumed = await service.consume(tx, {
          approvalId: issued.value.id,
          action: 'slack.post',
          payload: { text: 'hello' },
          binding: { destination: '#general' },
        });
        expect(consumed.ok).toBe(true);
        throw new Error('external write failed');
      }),
    ).rejects.toThrow('external write failed');
    expect(sink.events.filter((event) => event.type === 'approval.consumed')).toHaveLength(0);
    expect(uow.rollbacks).toBe(1);
  });
});

describe('ApprovalService GitHub head SHA binding', () => {
  it('rejects a colleague review approval without a head SHA', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const service = new ApprovalService(buildDeps(clock), {
      approvals: new InMemoryApprovalRepository(),
    });
    const issued = await service.issue(ctx, {
      action: 'github.review.colleague',
      payload: { body: 'looks good' },
    });
    expect(issued.ok).toBe(false);
    if (issued.ok) {
      return;
    }
    expect(issued.error.code).toBe('validation_failed');
  });

  it('returns stale when the head SHA changed before consumption', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const deps = buildDeps(clock);
    const service = new ApprovalService(deps, { approvals: new InMemoryApprovalRepository() });
    const issued = await service.issue(ctx, {
      action: 'github.review.colleague',
      payload: { body: 'looks good' },
      binding: { headSha: 'aaaaaaa' },
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) {
      return;
    }
    const consumed = await deps.uow.run((tx) =>
      service.consume(tx, {
        approvalId: issued.value.id,
        action: 'github.review.colleague',
        payload: { body: 'looks good' },
        binding: { headSha: 'bbbbbbb' },
      }),
    );
    expect(consumed.ok).toBe(false);
    if (consumed.ok) {
      return;
    }
    expect(consumed.error.code).toBe('stale');
  });
});

describe('ApprovalService TTL from settings', () => {
  it('treats a token as valid at fourteen minutes and stale at fifteen minutes', async () => {
    const issuedAt = new Date('2026-01-01T12:00:00.000Z');
    const time = mutableClock(issuedAt.toISOString());
    const approvals = new InMemoryApprovalRepository();
    const deps = buildDeps(time.clock, new StaticSettings({ 'approvals.ttlMinutes': 15 }));
    const service = new ApprovalService(deps, { approvals });
    const issued = await service.issue(ctx, {
      action: 'slack.post',
      payload: { text: 'hello' },
      binding: { destination: '#general' },
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) {
      return;
    }
    const request = {
      approvalId: issued.value.id,
      action: 'slack.post' as const,
      payload: { text: 'hello' },
      binding: { destination: '#general' },
    };
    time.set(addMinutes(issuedAt, 14));
    const atFourteen = await deps.uow.run((tx) => service.consume(tx, request));
    expect(atFourteen.ok).toBe(true);

    time.set(issuedAt);
    const staleIssue = await service.issue(ctx, {
      action: 'slack.post',
      payload: { text: 'stale' },
      binding: { destination: '#general' },
    });
    expect(staleIssue.ok).toBe(true);
    if (!staleIssue.ok) {
      return;
    }
    time.set(addMinutes(issuedAt, 15));
    const atFifteen = await deps.uow.run((tx) =>
      service.consume(tx, {
        approvalId: staleIssue.value.id,
        action: 'slack.post',
        payload: { text: 'stale' },
        binding: { destination: '#general' },
      }),
    );
    expect(atFifteen.ok).toBe(false);
    if (atFifteen.ok) {
      return;
    }
    expect(atFifteen.error.code).toBe('stale');
  });

  it('uses a non-default TTL from settings for expiry and the view', async () => {
    const issuedAt = new Date('2026-01-01T12:00:00.000Z');
    const time = mutableClock(issuedAt.toISOString());
    const deps = buildDeps(time.clock, new StaticSettings({ 'approvals.ttlMinutes': 5 }));
    const service = new ApprovalService(deps, { approvals: new InMemoryApprovalRepository() });
    const issueFor = async (text: string): Promise<string> => {
      time.set(issuedAt);
      const issued = await service.issue(ctx, {
        action: 'slack.post',
        payload: { text },
        binding: { destination: '#general' },
      });
      expect(issued.ok).toBe(true);
      if (!issued.ok) {
        return '';
      }
      expect(issued.value.expiresAt).toBe('2026-01-01T12:05:00.000Z');
      return issued.value.id;
    };
    const consumeAt = (approvalId: string, text: string, minutes: number) => {
      time.set(addMinutes(issuedAt, minutes));
      return deps.uow.run((tx) =>
        service.consume(tx, {
          approvalId,
          action: 'slack.post',
          payload: { text },
          binding: { destination: '#general' },
        }),
      );
    };

    const valid = await consumeAt(await issueFor('four'), 'four', 4);
    expect(valid.ok).toBe(true);

    const stale = await consumeAt(await issueFor('five'), 'five', 5);
    expect(stale.ok).toBe(false);
    if (stale.ok) {
      return;
    }
    expect(stale.error.code).toBe('stale');
  });
});

describe('ApprovalService Slack destination binding', () => {
  it('rejects slack.post without a destination and mismatched destinations on consume', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const approvals = new InMemoryApprovalRepository();
    const sink = new RecordingEventSink();
    const deps = buildDeps(clock, undefined, sink);
    const service = new ApprovalService(deps, { approvals });

    const missingDestination = await service.issue(ctx, {
      action: 'slack.post',
      payload: { text: 'hello' },
    });
    expect(missingDestination.ok).toBe(false);
    if (missingDestination.ok) {
      return;
    }
    expect(missingDestination.error.code).toBe('validation_failed');

    const issued = await service.issue(ctx, {
      action: 'slack.post',
      payload: { text: 'hello' },
      binding: { destination: '#general' },
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) {
      return;
    }
    expect(sink.events.some((event) => event.type === 'approval.issued')).toBe(true);

    const mismatch = await deps.uow.run((tx) =>
      service.consume(tx, {
        approvalId: issued.value.id,
        action: 'slack.post',
        payload: { text: 'hello' },
        binding: { destination: '#random' },
      }),
    );
    expect(mismatch.ok).toBe(false);
    if (mismatch.ok) {
      return;
    }
    expect(mismatch.error.code).toBe('approval_invalid');

    const consumed = await deps.uow.run((tx) =>
      service.consume(tx, {
        approvalId: issued.value.id,
        action: 'slack.post',
        payload: { text: 'hello' },
        binding: { destination: '#general' },
      }),
    );
    expect(consumed.ok).toBe(true);
    expect(sink.events.some((event) => event.type === 'approval.consumed')).toBe(true);
  });
});

describe('ApprovalService ticket destination and lifecycle status', () => {
  it('requires a destination for every ticket action', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const service = new ApprovalService(buildDeps(clock), {
      approvals: new InMemoryApprovalRepository(),
    });

    for (const action of [
      'ticket.comment.create',
      'ticket.issue.update',
      'ticket.issue.create',
      'ticket.issue.transition',
    ] as const) {
      const missing = await service.issue(ctx, {
        action,
        payload: { body: 'hello' },
      });
      expect(missing.ok).toBe(false);
      if (missing.ok) {
        return;
      }
      expect(missing.error.code).toBe('validation_failed');
    }
  });

  it('returns approval_invalid when a ticket consume names a different destination', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const deps = buildDeps(clock);
    const service = new ApprovalService(deps, { approvals: new InMemoryApprovalRepository() });
    const issued = await service.issue(ctx, {
      action: 'ticket.comment.create',
      payload: { body: 'note' },
      binding: { destination: 'tracker:PROJ-1' },
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) {
      return;
    }
    const consumed = await deps.uow.run((tx) =>
      service.consume(tx, {
        approvalId: issued.value.id,
        action: 'ticket.comment.create',
        payload: { body: 'note' },
        binding: { destination: 'tracker:PROJ-2' },
      }),
    );
    expect(consumed.ok).toBe(false);
    if (consumed.ok) {
      return;
    }
    expect(consumed.error.code).toBe('approval_invalid');
  });

  it('maps consumed, expired, and revoked statuses for API views', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const approvals = new InMemoryApprovalRepository();
    const deps = buildDeps(clock);
    const service = new ApprovalService(deps, { approvals });

    const issued = await service.issue(ctx, {
      action: 'ticket.comment.create',
      payload: { body: 'note' },
      binding: { destination: 'tracker:proj-alpha' },
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) {
      return;
    }

    await deps.uow.run((tx) =>
      service.consume(tx, {
        approvalId: issued.value.id,
        action: 'ticket.comment.create',
        payload: { body: 'note' },
        binding: { destination: 'tracker:proj-alpha' },
      }),
    );
    const consumedView = await service.get(ctx, issued.value.id);
    expect(consumedView.ok).toBe(true);
    if (!consumedView.ok) {
      return;
    }
    expect(consumedView.value.status).toBe('consumed');

    const revokedIssue = await service.issue(ctx, {
      action: 'ticket.comment.create',
      payload: { body: 'revoke me' },
      binding: { destination: 'tracker:proj-beta' },
    });
    expect(revokedIssue.ok).toBe(true);
    if (!revokedIssue.ok) {
      return;
    }
    const revokedRow = await approvals.findById(TX, revokedIssue.value.id);
    expect(revokedRow).not.toBeNull();
    if (revokedRow === null) {
      return;
    }
    const revokedToken = transitionApproval(revokedRow.token, 'revoked', clock.now());
    expect(revokedToken.ok).toBe(true);
    if (!revokedToken.ok) {
      return;
    }
    await approvals.insert(TX, revokedToken.value, revokedRow.preview);
    const revokedView = await service.get(ctx, revokedIssue.value.id);
    expect(revokedView.ok).toBe(true);
    if (!revokedView.ok) {
      return;
    }
    expect(revokedView.value.status).toBe('revoked');

    const expiredIssue = await service.issue(ctx, {
      action: 'ticket.comment.create',
      payload: { body: 'expire me' },
      binding: { destination: 'tracker:proj-gamma' },
    });
    expect(expiredIssue.ok).toBe(true);
    if (!expiredIssue.ok) {
      return;
    }
    const time = mutableClock('2026-02-01T12:00:00.000Z');
    time.set(addMinutes(new Date('2026-02-01T12:00:00.000Z'), 16));
    const expiredService = new ApprovalService({ ...deps, clock: time.clock }, { approvals });
    const expiredView = await expiredService.get(ctx, expiredIssue.value.id);
    expect(expiredView.ok).toBe(true);
    if (!expiredView.ok) {
      return;
    }
    expect(expiredView.value.status).toBe('expired');
  });
});

describe('ApprovalService actions bound only by the payload hash', () => {
  const payload = { unitKey: 'org/area/topic', baseRev: 3 };

  async function issueKnowledgeAccept(): Promise<{
    readonly deps: AppDeps;
    readonly service: ApprovalService;
    readonly approvalId: string;
  }> {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const deps = buildDeps(clock);
    const service = new ApprovalService(deps, { approvals: new InMemoryApprovalRepository() });
    const issued = await service.issue(ctx, { action: 'knowledge.accept', payload });
    if (!issued.ok) {
      throw new Error('expected an issued approval');
    }
    return { deps, service, approvalId: issued.value.id };
  }

  it('issues knowledge.accept, changeset.override_quality and brain.promote without a binding', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const service = new ApprovalService(buildDeps(clock), {
      approvals: new InMemoryApprovalRepository(),
    });
    for (const action of [
      'knowledge.accept',
      'changeset.override_quality',
      'brain.promote',
    ] as const) {
      const issued = await service.issue(ctx, { action, payload });
      expect(issued.ok).toBe(true);
    }
  });

  it('returns approval_invalid when the payload differs in one baseRev', async () => {
    const { deps, service, approvalId } = await issueKnowledgeAccept();
    const consumed = await deps.uow.run((tx) =>
      service.consume(tx, {
        approvalId,
        action: 'knowledge.accept',
        payload: { ...payload, baseRev: 4 },
      }),
    );
    expect(consumed.ok).toBe(false);
    if (consumed.ok) {
      return;
    }
    expect(consumed.error.code).toBe('approval_invalid');
  });

  it('consumes the token once and returns approval_used on the second attempt', async () => {
    const { deps, service, approvalId } = await issueKnowledgeAccept();
    const request = { approvalId, action: 'knowledge.accept' as const, payload };
    const first = await deps.uow.run((tx) => service.consume(tx, request));
    expect(first.ok).toBe(true);
    const second = await deps.uow.run((tx) => service.consume(tx, request));
    expect(second.ok).toBe(false);
    if (second.ok) {
      return;
    }
    expect(second.error.code).toBe('approval_used');
  });
});
