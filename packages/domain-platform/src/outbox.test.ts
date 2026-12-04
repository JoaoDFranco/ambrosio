// SPDX-License-Identifier: Apache-2.0
import { OUTBOX_STATUSES } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import {
  approvalRequirement,
  checkDestination,
  checkScan,
  chooseDeliveryPath,
  countTowardDailyLimit,
  editOutboxContent,
  outboxPayloadHash,
  transitionOutbox,
  type AllowlistEntry,
  type OutboxEvent,
  type OutboxMessage,
  type OutboxStatus,
} from './outbox';

const ALLOWLIST: readonly AllowlistEntry[] = [
  { type: 'channel', to: 'C-internal' },
  { type: 'dm', to: 'self' },
];

const NOW = new Date('2026-01-01T12:00:00.000Z');

function hashOrThrow(
  destination: OutboxMessage['destination'],
  text: string,
  blocks: readonly unknown[] | null,
): string {
  const result = outboxPayloadHash(destination, text, blocks);
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

function baseMessage(overrides: Partial<OutboxMessage> = {}): OutboxMessage {
  const destination = overrides.destination ?? { type: 'channel' as const, to: 'C-internal' };
  const text = overrides.text ?? 'hello';
  const blocks = overrides.blocks ?? null;
  return {
    id: 'ob_1',
    destination,
    text,
    blocks,
    source: overrides.source ?? { kind: 'run', id: 'run_1' },
    scan: overrides.scan ?? null,
    payloadHash: overrides.payloadHash ?? hashOrThrow(destination, text, blocks),
    status: overrides.status ?? 'draft',
    ...overrides,
  };
}

function requestApprovalEvent(
  overrides: Partial<Extract<OutboxEvent, { kind: 'request_approval' }>> = {},
): Extract<OutboxEvent, { kind: 'request_approval' }> {
  return {
    kind: 'request_approval',
    scan: { secrets: 0, pii: 0, customerIds: 0 },
    peopleAssessment: 0,
    allowlist: ALLOWLIST,
    sharedStatus: 'internal',
    ...overrides,
  };
}

function startSendEvent(
  overrides: Partial<Extract<OutboxEvent, { kind: 'start_send' }>> = {},
): Extract<OutboxEvent, { kind: 'start_send' }> {
  return {
    kind: 'start_send',
    countToday: 0,
    toggles: { 'slack.post': true },
    allowlist: ALLOWLIST,
    sharedStatus: 'internal',
    ...overrides,
  };
}

describe('outbox payload hash and edits', () => {
  it('returns an approved message to draft with a new payload hash when content is edited', () => {
    const approved = baseMessage({ status: 'approved' });
    const edited = editOutboxContent(approved, { text: 'updated' });
    expect(edited.ok).toBe(true);
    if (!edited.ok) {
      return;
    }
    expect(edited.value.status).toBe('draft');
    expect(edited.value.scan).toBeNull();
    expect(edited.value.payloadHash).not.toBe(approved.payloadHash);
    expect(edited.value.payloadHash).toBe(
      hashOrThrow(edited.value.destination, edited.value.text, edited.value.blocks),
    );
  });

  it('recomputes payload hash when a draft is edited', () => {
    const draft = baseMessage({ status: 'draft', text: 'before' });
    const edited = editOutboxContent(draft, { text: 'after' });
    expect(edited.ok).toBe(true);
    if (!edited.ok) {
      return;
    }
    expect(edited.value.status).toBe('draft');
    expect(edited.value.payloadHash).toBe(
      hashOrThrow(edited.value.destination, 'after', edited.value.blocks),
    );
  });

  it('recomputes payload hash when destination or blocks change', () => {
    const draft = baseMessage({
      status: 'draft',
      scan: { secrets: 0, pii: 0, customerIds: 0 },
    });
    const newDest = { type: 'dm' as const, to: 'self' };
    const byDest = editOutboxContent(draft, { destination: newDest });
    expect(byDest.ok).toBe(true);
    if (!byDest.ok) {
      return;
    }
    expect(byDest.value.payloadHash).toBe(hashOrThrow(newDest, draft.text, draft.blocks));
    expect(byDest.value.payloadHash).not.toBe(draft.payloadHash);

    const blocks = [{ type: 'section', text: { type: 'plain_text', text: 'hi' } }];
    const byBlocks = editOutboxContent(draft, { blocks });
    expect(byBlocks.ok).toBe(true);
    if (!byBlocks.ok) {
      return;
    }
    expect(byBlocks.value.payloadHash).toBe(hashOrThrow(draft.destination, draft.text, blocks));
  });

  it('returns conflict when editing a sent message', () => {
    const sent = baseMessage({ status: 'sent' });
    const result = editOutboxContent(sent, { text: 'nope' });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('conflict');
  });

  it('rejects approve when stored payload hash is stale', () => {
    const awaiting = baseMessage({
      status: 'awaiting_approval',
      payloadHash: 'sha256:stale',
    });
    const result = transitionOutbox(
      awaiting,
      {
        kind: 'approve',
        receipt: {
          approvalId: 'ap_1',
          payloadHash: 'sha256:stale',
          consumedAt: '2026-01-01T11:00:00.000Z',
        },
      },
      NOW,
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('approval_invalid');
  });
});

describe('checkDestination', () => {
  it('allows an allowlisted destination when shared status is internal', () => {
    const listed = { type: 'channel' as const, to: 'C-internal' };
    const result = checkDestination(listed, ALLOWLIST, 'internal');
    expect(result.ok).toBe(true);
  });

  it('rejects non-allowlisted, externally shared and unknown-shared destinations with forbidden', () => {
    const dest = { type: 'channel' as const, to: 'C-other' };
    const notListed = checkDestination(dest, ALLOWLIST, 'internal');
    expect(notListed.ok).toBe(false);
    if (notListed.ok) {
      return;
    }
    expect(notListed.error.code).toBe('forbidden');

    const listed = { type: 'channel' as const, to: 'C-internal' };
    const external = checkDestination(listed, ALLOWLIST, 'external_shared');
    expect(external.ok).toBe(false);
    if (external.ok) {
      return;
    }
    expect(external.error.code).toBe('forbidden');

    const unknownShared = checkDestination(listed, ALLOWLIST, 'unknown');
    expect(unknownShared.ok).toBe(false);
    if (unknownShared.ok) {
      return;
    }
    expect(unknownShared.error.code).toBe('forbidden');
  });
});

describe('request_approval destination rejection', () => {
  it('leaves draft and returns forbidden for non-allowlisted, external_shared and unknown shared status', () => {
    const draft = baseMessage();
    const notListed = transitionOutbox(
      draft,
      requestApprovalEvent({ allowlist: [{ type: 'channel', to: 'C-other' }] }),
      NOW,
    );
    expect(notListed.ok).toBe(false);
    if (notListed.ok) {
      return;
    }
    expect(notListed.error.code).toBe('forbidden');
    expect(draft.status).toBe('draft');

    const external = transitionOutbox(
      baseMessage(),
      requestApprovalEvent({ sharedStatus: 'external_shared' }),
      NOW,
    );
    expect(external.ok).toBe(false);
    if (external.ok) {
      return;
    }
    expect(external.error.code).toBe('forbidden');

    const unknownShared = transitionOutbox(
      baseMessage(),
      requestApprovalEvent({ sharedStatus: 'unknown' }),
      NOW,
    );
    expect(unknownShared.ok).toBe(false);
    if (unknownShared.ok) {
      return;
    }
    expect(unknownShared.error.code).toBe('forbidden');
  });
});

describe('request_approval success path', () => {
  it('moves a clean draft to awaiting_approval and stores the scan', () => {
    const channelDraft = baseMessage();
    const channelResult = transitionOutbox(channelDraft, requestApprovalEvent(), NOW);
    expect(channelResult.ok).toBe(true);
    if (!channelResult.ok) {
      return;
    }
    expect(channelResult.value.status).toBe('awaiting_approval');
    expect(channelResult.value.scan).toEqual({ secrets: 0, pii: 0, customerIds: 0 });

    const selfDm = baseMessage({
      destination: { type: 'dm', to: 'self' },
    });
    const dmResult = transitionOutbox(selfDm, requestApprovalEvent(), NOW);
    expect(dmResult.ok).toBe(true);
    if (!dmResult.ok) {
      return;
    }
    expect(dmResult.value.status).toBe('awaiting_approval');
  });

  it('rejects start_send when the destination is no longer allowlisted', () => {
    const approved = baseMessage({ status: 'approved' });
    const result = transitionOutbox(
      approved,
      startSendEvent({ allowlist: [{ type: 'channel', to: 'C-other' }] }),
      NOW,
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('forbidden');
  });

  it('starts send on slack_app with idempotency key when under the daily limit', () => {
    const approved = baseMessage({ status: 'approved' });
    const result = transitionOutbox(
      approved,
      startSendEvent({ countToday: 9, toggles: { 'slack.post': true } }),
      NOW,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.status).toBe('sending');
    expect(result.value.deliveryPath).toBe('slack_app');
    expect(result.value.idempotencyKey).toBeDefined();
    expect(result.value.sendStartedAt).toBe('2026-01-01T12:00:00.000Z');
  });
});

describe('scan and daily limit', () => {
  it('blocks preview when the scan reports a secret', () => {
    const message = baseMessage();
    const result = transitionOutbox(
      message,
      requestApprovalEvent({ scan: { secrets: 1, pii: 0, customerIds: 0 } }),
      NOW,
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('forbidden');
    expect(result.error.details?.['blocked']).toEqual(['secrets']);
  });

  it('lists blocked scan kinds for pii and customerIds', () => {
    const message = baseMessage();
    const pii = transitionOutbox(
      message,
      requestApprovalEvent({ scan: { secrets: 0, pii: 2, customerIds: 0 } }),
      NOW,
    );
    expect(pii.ok).toBe(false);
    if (pii.ok) {
      return;
    }
    expect(pii.error.details?.['blocked']).toEqual(['pii']);

    const ids = transitionOutbox(
      message,
      requestApprovalEvent({ scan: { secrets: 0, pii: 0, customerIds: 1 } }),
      NOW,
    );
    expect(ids.ok).toBe(false);
    if (ids.ok) {
      return;
    }
    expect(ids.error.details?.['blocked']).toEqual(['customerIds']);
  });

  it('returns rate_limited on the eleventh send when the default daily limit is ten', () => {
    const approved = baseMessage({ status: 'approved' });
    const eleventh = transitionOutbox(
      approved,
      startSendEvent({ countToday: 10, toggles: { 'slack.post': false } }),
      NOW,
    );
    expect(eleventh.ok).toBe(false);
    if (eleventh.ok) {
      return;
    }
    expect(eleventh.error.code).toBe('rate_limited');
    expect(eleventh.error.details?.['limit']).toBe(10);
    expect(eleventh.error.details?.['countToday']).toBe(10);
  });

  it('returns rate_limited when countToday reaches a custom limit on start_send', () => {
    const approved = baseMessage({ status: 'approved' });
    const atLimit = transitionOutbox(
      approved,
      startSendEvent({ countToday: 3, limit: 3, toggles: { 'slack.post': false } }),
      NOW,
    );
    expect(atLimit.ok).toBe(false);
    if (atLimit.ok) {
      return;
    }
    expect(atLimit.error.code).toBe('rate_limited');
    expect(atLimit.error.details?.['limit']).toBe(3);
    expect(atLimit.error.details?.['countToday']).toBe(3);
  });

  it('counts sending and unknown toward the daily limit but not draft or failed', () => {
    const dayStart = new Date('2026-01-01T00:00:00.000Z');
    const dayEnd = new Date('2026-01-02T00:00:00.000Z');
    const messages: OutboxMessage[] = [
      baseMessage({ status: 'sending', sendStartedAt: '2026-01-01T11:00:00.000Z' }),
      baseMessage({
        id: 'ob_2',
        status: 'unknown',
        sendStartedAt: '2026-01-01T09:00:00.000Z',
      }),
      baseMessage({ id: 'ob_3', status: 'failed' }),
      baseMessage({ id: 'ob_4', status: 'draft' }),
      baseMessage({
        id: 'ob_5',
        status: 'sent',
        sendStartedAt: '2026-01-01T08:00:00.000Z',
        postedAt: '2026-01-01T10:00:00.000Z',
      }),
    ];
    expect(countTowardDailyLimit(messages, dayStart, dayEnd)).toBe(3);
  });

  it('counts sending and unknown without a usable timestamp toward the daily limit', () => {
    const dayStart = new Date('2026-01-01T00:00:00.000Z');
    const dayEnd = new Date('2026-01-02T00:00:00.000Z');
    const messages: OutboxMessage[] = [
      baseMessage({ status: 'sending' }),
      baseMessage({ id: 'ob_2', status: 'unknown' }),
      baseMessage({
        id: 'ob_3',
        status: 'unknown',
        sendStartedAt: 'not-a-date',
      }),
    ];
    expect(countTowardDailyLimit(messages, dayStart, dayEnd)).toBe(3);
  });

  it('does not count unknown or sending attempts on other days', () => {
    const dayStart = new Date('2026-01-02T00:00:00.000Z');
    const dayEnd = new Date('2026-01-03T00:00:00.000Z');
    const messages: OutboxMessage[] = [
      baseMessage({
        status: 'unknown',
        sendStartedAt: '2026-01-01T09:00:00.000Z',
      }),
    ];
    expect(countTowardDailyLimit(messages, dayStart, dayEnd)).toBe(0);
  });
});

describe('approvalRequirement', () => {
  it('returns auto_self_dm only for digest self-DM when slack.selfDmException is on', () => {
    const digestSelf = baseMessage({
      destination: { type: 'dm', to: 'self' },
      source: { kind: 'digest', id: 'dg_1' },
    });
    expect(approvalRequirement(digestSelf, { 'slack.selfDmException': false }).kind).toBe('human');
    expect(approvalRequirement(digestSelf, { 'slack.selfDmException': true }).kind).toBe(
      'auto_self_dm',
    );
    const channel = baseMessage({
      destination: { type: 'channel', to: 'C-internal' },
      source: { kind: 'digest', id: 'dg_1' },
    });
    expect(approvalRequirement(channel, { 'slack.selfDmException': true }).kind).toBe('human');
  });
});

describe('OUTBOX_STATUSES', () => {
  it('matches the schema outbox status tuple (not the database CHECK list in this suite)', () => {
    expect(OUTBOX_STATUSES).toEqual([
      'draft',
      'awaiting_approval',
      'approved',
      'sending',
      'sent',
      'failed',
      'unknown',
    ]);
  });
});

describe('peopleAssessment gate', () => {
  it('fails closed when peopleAssessment is missing or greater than zero', () => {
    const message = baseMessage();
    const missing = transitionOutbox(
      message,
      requestApprovalEvent({ peopleAssessment: undefined }),
      NOW,
    );
    expect(missing.ok).toBe(false);

    const performance = transitionOutbox(
      message,
      requestApprovalEvent({ peopleAssessment: 1 }),
      NOW,
    );
    expect(performance.ok).toBe(false);
    if (performance.ok) {
      return;
    }
    expect(performance.error.code).toBe('forbidden');
    expect(performance.error.details?.['reason']).toBe('about_individual_performance');
  });
});

describe('chooseDeliveryPath', () => {
  it('selects copy_and_deep_link when slack.post is off', () => {
    expect(chooseDeliveryPath({ 'slack.post': false })).toBe('copy_and_deep_link');
    expect(chooseDeliveryPath({ 'slack.post': true })).toBe('slack_app');
  });
});

describe('transitionOutbox table', () => {
  it('returns conflict for illegal status and event pairs', () => {
    const draft = baseMessage({ status: 'draft' });
    expect(
      transitionOutbox(
        draft,
        {
          kind: 'approve',
          receipt: {
            approvalId: 'a',
            payloadHash: draft.payloadHash,
            consumedAt: '2026-01-01T11:00:00.000Z',
          },
        },
        NOW,
      ).ok,
    ).toBe(false);

    const unknown = baseMessage({ status: 'unknown' });
    expect(transitionOutbox(unknown, { kind: 'mark_unknown' }, NOW).ok).toBe(false);
  });

  it('never moves unknown directly to sending', () => {
    const unknown = baseMessage({ status: 'unknown' });
    const result = transitionOutbox(unknown, startSendEvent(), NOW);
    expect(result.ok).toBe(false);
  });

  it('approves with a matching receipt and rejects a mismatched hash', () => {
    const awaiting = baseMessage({ status: 'awaiting_approval' });
    const good = transitionOutbox(
      awaiting,
      {
        kind: 'approve',
        receipt: {
          approvalId: 'ap_1',
          payloadHash: awaiting.payloadHash,
          consumedAt: '2026-01-01T11:00:00.000Z',
        },
      },
      NOW,
    );
    expect(good.ok).toBe(true);
    if (!good.ok) {
      return;
    }
    expect(good.value.status).toBe('approved');
    expect(good.value.approvalId).toBe('ap_1');

    const bad = transitionOutbox(
      awaiting,
      {
        kind: 'approve',
        receipt: {
          approvalId: 'ap_2',
          payloadHash: 'sha256:other',
          consumedAt: '2026-01-01T11:00:00.000Z',
        },
      },
      NOW,
    );
    expect(bad.ok).toBe(false);
    if (bad.ok) {
      return;
    }
    expect(bad.error.code).toBe('approval_invalid');
  });

  it('returns awaiting_approval to draft on edit and clears scan', () => {
    const awaiting = baseMessage({
      status: 'awaiting_approval',
      scan: { secrets: 0, pii: 0, customerIds: 0 },
    });
    const result = transitionOutbox(awaiting, { kind: 'edit' }, NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.status).toBe('draft');
    expect(result.value.scan).toBeNull();
  });

  it('covers sending to sent, failed and unknown', () => {
    const sending = baseMessage({
      status: 'sending',
      deliveryPath: 'copy_and_deep_link',
    });
    const sent = transitionOutbox(sending, { kind: 'mark_sent', permalink: null }, NOW);
    expect(sent.ok).toBe(true);
    if (!sent.ok) {
      return;
    }
    expect(sent.value.status).toBe('sent');
    expect(sent.value.permalink).toBeNull();

    const sendingApp = baseMessage({
      status: 'sending',
      deliveryPath: 'slack_app',
    });
    const sentApp = transitionOutbox(
      sendingApp,
      { kind: 'mark_sent', permalink: 'https://slack.example/p' },
      NOW,
    );
    expect(sentApp.ok).toBe(true);

    const failed = transitionOutbox(sending, { kind: 'mark_failed' }, NOW);
    expect(failed.ok).toBe(true);
    if (!failed.ok) {
      return;
    }
    expect(failed.value.status).toBe('failed');

    const unk = transitionOutbox(sending, { kind: 'mark_unknown' }, NOW);
    expect(unk.ok).toBe(true);
    if (!unk.ok) {
      return;
    }
    expect(unk.value.status).toBe('unknown');
  });

  it('rejects non-null permalink for copy_and_deep_link', () => {
    const sending = baseMessage({
      status: 'sending',
      deliveryPath: 'copy_and_deep_link',
    });
    const result = transitionOutbox(
      sending,
      { kind: 'mark_sent', permalink: 'https://example.com' },
      NOW,
    );
    expect(result.ok).toBe(false);
  });

  it('retries failed only with the same idempotency key assigned at start_send', () => {
    const approved = baseMessage({ status: 'approved' });
    const started = transitionOutbox(
      approved,
      startSendEvent({ toggles: { 'slack.post': false } }),
      NOW,
    );
    expect(started.ok).toBe(true);
    if (!started.ok) {
      return;
    }
    const key = started.value.idempotencyKey;
    expect(key).toBeDefined();

    const failed = transitionOutbox(started.value, { kind: 'mark_failed' }, NOW);
    expect(failed.ok).toBe(true);
    if (!failed.ok) {
      return;
    }

    const noKey = transitionOutbox(
      failed.value,
      { kind: 'retry_failed', idempotencyKey: 'wrong' },
      NOW,
    );
    expect(noKey.ok).toBe(false);

    const retry = transitionOutbox(
      failed.value,
      { kind: 'retry_failed', idempotencyKey: key ?? '' },
      NOW,
    );
    expect(retry.ok).toBe(true);
    if (!retry.ok) {
      return;
    }
    expect(retry.value.status).toBe('approved');
  });

  it('resolves unknown through lookup with human confirmation on found', () => {
    const unknown = baseMessage({ status: 'unknown' });
    const needsConfirm = transitionOutbox(
      unknown,
      { kind: 'resolve_unknown', lookup: 'found' },
      NOW,
    );
    expect(needsConfirm.ok).toBe(false);
    if (needsConfirm.ok) {
      return;
    }
    expect(needsConfirm.error.details?.['needsConfirmation']).toBe(true);

    const confirmed = transitionOutbox(
      unknown,
      {
        kind: 'resolve_unknown',
        lookup: 'found',
        confirmed: true,
        permalink: null,
      },
      NOW,
    );
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) {
      return;
    }
    expect(confirmed.value.status).toBe('sent');
    expect(confirmed.value.postedAt).toBe('2026-01-01T12:00:00.000Z');
    expect(confirmed.value.permalink).toBeNull();

    const unknownApp = baseMessage({
      status: 'unknown',
      deliveryPath: 'slack_app',
    });
    const confirmedApp = transitionOutbox(
      unknownApp,
      {
        kind: 'resolve_unknown',
        lookup: 'found',
        confirmed: true,
        permalink: 'https://slack.example/p',
      },
      NOW,
    );
    expect(confirmedApp.ok).toBe(true);
    if (!confirmedApp.ok) {
      return;
    }
    expect(confirmedApp.value.permalink).toBe('https://slack.example/p');

    const notFound = transitionOutbox(
      baseMessage({ status: 'unknown' }),
      { kind: 'resolve_unknown', lookup: 'not_found' },
      NOW,
    );
    expect(notFound.ok).toBe(true);
    if (!notFound.ok) {
      return;
    }
    expect(notFound.value.status).toBe('failed');

    const ambiguous = transitionOutbox(
      baseMessage({ status: 'unknown' }),
      { kind: 'resolve_unknown', lookup: 'ambiguous' },
      NOW,
    );
    expect(ambiguous.ok).toBe(true);
    if (!ambiguous.ok) {
      return;
    }
    expect(ambiguous.value.status).toBe('unknown');
  });

  it('exercises edit transitions for every status', () => {
    const editable: readonly OutboxStatus[] = ['draft', 'awaiting_approval', 'approved'];
    for (const status of editable) {
      const message = baseMessage({ status });
      const result = transitionOutbox(message, { kind: 'edit' }, NOW);
      expect(result.ok).toBe(true);
    }
    const notEditable: readonly OutboxStatus[] = ['sending', 'sent', 'failed', 'unknown'];
    for (const status of notEditable) {
      const message = baseMessage({ status });
      const result = transitionOutbox(message, { kind: 'edit' }, NOW);
      expect(result.ok).toBe(false);
      if (result.ok) {
        return;
      }
      expect(result.error.code).toBe('conflict');
    }
  });
});

describe('checkScan validation', () => {
  it('allows zero scan counts and zero people assessment', () => {
    const clean = checkScan({ secrets: 0, pii: 0, customerIds: 0 }, 0);
    expect(clean.ok).toBe(true);
  });

  it('forbids a missing scan result', () => {
    expect(checkScan(undefined, 0).ok).toBe(false);
    expect(checkScan(null, 0).ok).toBe(false);
  });

  it('rejects non-finite scan counts', () => {
    const result = checkScan({ secrets: Number.NaN, pii: 0, customerIds: 0 }, 0);
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
  });
});
