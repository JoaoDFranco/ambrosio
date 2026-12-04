// SPDX-License-Identifier: Apache-2.0
import { addMinutes } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import {
  consumeApproval,
  expireIfDue,
  issueApproval,
  ticketPlacementDestination,
  transitionApproval,
  type ApprovalToken,
} from './approval';

const TOKEN_ID = '11111111-1111-4111-8111-111111111111';
const HEAD_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

function issuedSlackToken(payload: unknown, destination: string, now: Date): ApprovalToken {
  const issued = issueApproval({
    id: TOKEN_ID,
    action: 'slack.post',
    payload,
    binding: { destination },
    now,
  });
  if (!issued.ok) {
    throw new Error('expected issued token');
  }
  return issued.value;
}

describe('consumeApproval payload binding', () => {
  it('returns approval_invalid when the request payload hash differs from the token', () => {
    const now = new Date('2026-01-01T12:00:00.000Z');
    const token = issuedSlackToken({ text: 'hello' }, '#general', now);
    const result = consumeApproval(
      token,
      {
        approvalId: TOKEN_ID,
        action: 'slack.post',
        payload: { text: 'goodbye' },
        binding: { destination: '#general' },
      },
      now,
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('approval_invalid');
  });

  it('returns approval_used for a consumed token and approval_required when approvalId is missing', () => {
    const now = new Date('2026-01-01T12:00:00.000Z');
    const token = issuedSlackToken({ text: 'hello' }, '#general', now);
    const request = {
      approvalId: TOKEN_ID,
      action: 'slack.post' as const,
      payload: { text: 'hello' },
      binding: { destination: '#general' },
    };
    const first = consumeApproval(token, request, now);
    expect(first.ok).toBe(true);
    const consumed = first.ok ? first.value.token : token;
    const second = consumeApproval(consumed, request, now);
    expect(second.ok).toBe(false);
    if (second.ok) {
      return;
    }
    expect(second.error.code).toBe('approval_used');

    const missingId = consumeApproval(token, { ...request, approvalId: undefined }, now);
    expect(missingId.ok).toBe(false);
    if (missingId.ok) {
      return;
    }
    expect(missingId.error.code).toBe('approval_required');
  });
});

describe('approval TTL', () => {
  it('returns stale at issuedAt plus fifteen minutes and succeeds at plus fourteen minutes', () => {
    const issuedAt = new Date('2026-01-01T12:00:00.000Z');
    const token = issuedSlackToken({ text: 'hello' }, '#general', issuedAt);
    const request = {
      approvalId: TOKEN_ID,
      action: 'slack.post' as const,
      payload: { text: 'hello' },
      binding: { destination: '#general' },
    };
    const atFourteen = consumeApproval(token, request, addMinutes(issuedAt, 14));
    expect(atFourteen.ok).toBe(true);

    const atFifteen = consumeApproval(token, request, addMinutes(issuedAt, 15));
    expect(atFifteen.ok).toBe(false);
    if (atFifteen.ok) {
      return;
    }
    expect(atFifteen.error.code).toBe('stale');
  });
});

describe('destination and headSha binding', () => {
  it('rejects slack.post without destination at issue and mismatched destination at consume', () => {
    const now = new Date('2026-01-01T12:00:00.000Z');
    const missing = issueApproval({
      id: TOKEN_ID,
      action: 'slack.post',
      payload: { text: 'x' },
      binding: {},
      now,
    });
    expect(missing.ok).toBe(false);
    if (missing.ok) {
      return;
    }
    expect(missing.error.code).toBe('validation_failed');

    const token = issuedSlackToken({ text: 'x' }, '#general', now);
    const mismatch = consumeApproval(
      token,
      {
        approvalId: TOKEN_ID,
        action: 'slack.post',
        payload: { text: 'x' },
        binding: { destination: '#other' },
      },
      now,
    );
    expect(mismatch.ok).toBe(false);
    if (mismatch.ok) {
      return;
    }
    expect(mismatch.error.code).toBe('approval_invalid');
  });

  it('returns stale when the bound headSha changes', () => {
    const now = new Date('2026-01-01T12:00:00.000Z');
    const payload = { comments: [] };
    const issued = issueApproval({
      id: TOKEN_ID,
      action: 'github.review.colleague',
      payload,
      binding: { headSha: HEAD_SHA },
      now,
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) {
      return;
    }
    const moved = consumeApproval(
      issued.value,
      {
        approvalId: TOKEN_ID,
        action: 'github.review.colleague',
        payload,
        binding: { headSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
      },
      now,
    );
    expect(moved.ok).toBe(false);
    if (moved.ok) {
      return;
    }
    expect(moved.error.code).toBe('stale');
  });
});

describe('ticket comment and update destinations', () => {
  it('rejects missing destination at issue for ticket.comment.create, ticket.issue.update and ticket.issue.transition', () => {
    const now = new Date('2026-01-01T12:00:00.000Z');
    for (const action of [
      'ticket.comment.create',
      'ticket.issue.update',
      'ticket.issue.transition',
    ] as const) {
      const result = issueApproval({
        id: TOKEN_ID,
        action,
        payload: { body: 'note' },
        binding: {},
        now,
      });
      expect(result.ok).toBe(false);
      if (result.ok) {
        return;
      }
      expect(result.error.code).toBe('validation_failed');
    }
  });

  it('rejects an external-key mismatch at consume for ticket.comment.create', () => {
    const now = new Date('2026-01-01T12:00:00.000Z');
    const payload = { body: 'note' };
    const issued = issueApproval({
      id: TOKEN_ID,
      action: 'ticket.comment.create',
      payload,
      binding: { destination: 'tracker:PROJ-1' },
      now,
    });
    expect(issued.ok).toBe(true);
    if (!issued.ok) {
      return;
    }
    const mismatch = consumeApproval(
      issued.value,
      {
        approvalId: TOKEN_ID,
        action: 'ticket.comment.create',
        payload,
        binding: { destination: 'tracker:PROJ-2' },
      },
      now,
    );
    expect(mismatch.ok).toBe(false);
    if (mismatch.ok) {
      return;
    }
    expect(mismatch.error.code).toBe('approval_invalid');
  });
});

describe('ticketPlacementDestination', () => {
  it('sorts external keys deterministically regardless of input order', () => {
    expect(ticketPlacementDestination('tracker', 'ENG', ['B-2', 'A-1'])).toBe(
      ticketPlacementDestination('tracker', 'ENG', ['A-1', 'B-2']),
    );
    expect(ticketPlacementDestination('tracker', 'ENG', ['B-2', 'A-1'])).toBe(
      'tracker:ENG\tA-1\tB-2',
    );
  });

  it('deduplicates keys and orders by code point including case', () => {
    expect(ticketPlacementDestination('p', 'c', ['B', 'A', 'B'])).toBe('p:c\tA\tB');
    expect(ticketPlacementDestination('p', 'c', ['b', 'A'])).toBe('p:c\tA\tb');
  });

  it('keeps providers and containers apart so equal keys never share a destination', () => {
    expect(ticketPlacementDestination('one', 'X', ['K-1'])).not.toBe(
      ticketPlacementDestination('two', 'X', ['K-1']),
    );
    expect(ticketPlacementDestination('one', 'X', ['K-1'])).not.toBe(
      ticketPlacementDestination('one', 'Y', ['K-1']),
    );
  });
});

describe('actions whose exactness is carried by the payload hash', () => {
  const now = new Date('2026-01-01T12:00:00.000Z');
  const payload = {
    unitKey: 'org/area/topic',
    baseRevs: [
      { unitKey: 'org/area/topic', baseRev: 3 },
      { unitKey: 'org/area/other', baseRev: 7 },
    ],
  };

  function issuedKnowledgeAccept(): ApprovalToken {
    const issued = issueApproval({
      id: TOKEN_ID,
      action: 'knowledge.accept',
      payload,
      binding: {},
      now,
    });
    if (!issued.ok) {
      throw new Error('expected issued token');
    }
    return issued.value;
  }

  it('consumes a knowledge.accept token for the identical payload without any binding field', () => {
    const consumed = consumeApproval(
      issuedKnowledgeAccept(),
      { approvalId: TOKEN_ID, action: 'knowledge.accept', payload },
      now,
    );
    expect(consumed.ok).toBe(true);
  });

  it('returns approval_invalid when one baseRev differs', () => {
    const changed = {
      ...payload,
      baseRevs: [
        { unitKey: 'org/area/topic', baseRev: 4 },
        { unitKey: 'org/area/other', baseRev: 7 },
      ],
    };
    const result = consumeApproval(
      issuedKnowledgeAccept(),
      { approvalId: TOKEN_ID, action: 'knowledge.accept', payload: changed },
      now,
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('approval_invalid');
  });

  it('returns approval_used when a knowledge.accept token is presented a second time', () => {
    const first = consumeApproval(
      issuedKnowledgeAccept(),
      { approvalId: TOKEN_ID, action: 'knowledge.accept', payload },
      now,
    );
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }
    const second = consumeApproval(
      first.value.token,
      { approvalId: TOKEN_ID, action: 'knowledge.accept', payload },
      now,
    );
    expect(second.ok).toBe(false);
    if (second.ok) {
      return;
    }
    expect(second.error.code).toBe('approval_used');
  });

  it('requires a destination for privacy.purge at issue time', () => {
    const missing = issueApproval({
      id: TOKEN_ID,
      action: 'privacy.purge',
      payload: { sourceId: 'src-1' },
      binding: {},
      now,
    });
    expect(missing.ok).toBe(false);
    const bound = issueApproval({
      id: TOKEN_ID,
      action: 'privacy.purge',
      payload: { sourceId: 'src-1' },
      binding: { destination: 'src-1' },
      now,
    });
    expect(bound.ok).toBe(true);
  });
});

describe('transitionApproval', () => {
  it('moves issued tokens to consumed, expired or revoked with consumedAt on consume', () => {
    const now = new Date('2026-01-01T12:00:00.000Z');
    const issued = issuedSlackToken({ text: 'x' }, '#general', now);

    const consumed = transitionApproval(issued, 'consumed', now);
    expect(consumed.ok).toBe(true);
    if (consumed.ok) {
      expect(consumed.value.status).toBe('consumed');
      expect(consumed.value.consumedAt).toBe('2026-01-01T12:00:00.000Z');
    }

    const expired = transitionApproval(issued, 'expired', now);
    expect(expired.ok).toBe(true);
    if (expired.ok) {
      expect(expired.value.status).toBe('expired');
    }

    const revoked = transitionApproval(issued, 'revoked', now);
    expect(revoked.ok).toBe(true);
    if (revoked.ok) {
      expect(revoked.value.status).toBe('revoked');
    }
  });

  it('returns conflict for terminal states and for issued to issued', () => {
    const now = new Date('2026-01-01T12:00:00.000Z');
    const issued = issuedSlackToken({ text: 'x' }, '#general', now);
    const same = transitionApproval(issued, 'issued', now);
    expect(same.ok).toBe(false);
    if (same.ok) {
      return;
    }
    expect(same.error.code).toBe('conflict');

    const terminals: ApprovalToken[] = [
      { ...issued, status: 'consumed', consumedAt: '2026-01-01T12:00:00.000Z' },
      { ...issued, status: 'expired' },
      { ...issued, status: 'revoked' },
    ];
    for (const token of terminals) {
      for (const to of ['consumed', 'expired', 'revoked', 'issued'] as const) {
        const result = transitionApproval(token, to, now);
        expect(result.ok).toBe(false);
        if (result.ok) {
          return;
        }
        expect(result.error.code).toBe('conflict');
      }
    }
  });
});

describe('expireIfDue', () => {
  it('expires at exactly expiresAt, stays issued one minute earlier, and ignores non-issued', () => {
    const issuedAt = new Date('2026-01-01T12:00:00.000Z');
    const token = issuedSlackToken({ text: 'hello' }, '#general', issuedAt);
    const atExpiry = expireIfDue(token, addMinutes(issuedAt, 15));
    expect(atExpiry.status).toBe('expired');

    const before = expireIfDue(token, addMinutes(issuedAt, 14));
    expect(before).toEqual(token);

    const consumed: ApprovalToken = { ...token, status: 'consumed', consumedAt: token.issuedAt };
    expect(expireIfDue(consumed, addMinutes(issuedAt, 20))).toBe(consumed);
  });
});

describe('consumeApproval fail-closed paths', () => {
  it('returns approval_invalid for bad payload, revoked token, action mismatch, and missing or wrong id', () => {
    const now = new Date('2026-01-01T12:00:00.000Z');
    const token = issuedSlackToken({ text: 'hello' }, '#general', now);
    const baseRequest = {
      approvalId: TOKEN_ID,
      action: 'slack.post' as const,
      payload: { text: 'hello' },
      binding: { destination: '#general' },
    };

    const badPayload = consumeApproval(
      token,
      { ...baseRequest, payload: { ratio: Number.NaN } },
      now,
    );
    expect(badPayload.ok).toBe(false);
    if (badPayload.ok) {
      return;
    }
    expect(badPayload.error.code).toBe('approval_invalid');

    const revoked: ApprovalToken = { ...token, status: 'revoked' };
    const revokedResult = consumeApproval(revoked, baseRequest, now);
    expect(revokedResult.ok).toBe(false);
    if (revokedResult.ok) {
      return;
    }
    expect(revokedResult.error.code).toBe('approval_invalid');

    const wrongAction = consumeApproval(token, { ...baseRequest, action: 'sql.execute' }, now);
    expect(wrongAction.ok).toBe(false);
    if (wrongAction.ok) {
      return;
    }
    expect(wrongAction.error.code).toBe('approval_invalid');

    const missing = consumeApproval(undefined, baseRequest, now);
    expect(missing.ok).toBe(false);
    if (missing.ok) {
      return;
    }
    expect(missing.error.code).toBe('approval_invalid');

    const wrongId = consumeApproval(
      token,
      { ...baseRequest, approvalId: '22222222-2222-4222-8222-222222222222' },
      now,
    );
    expect(wrongId.ok).toBe(false);
    if (wrongId.ok) {
      return;
    }
    expect(wrongId.error.code).toBe('approval_invalid');
  });

  it('returns stale when status is already expired before wall-clock expiry', () => {
    const now = new Date('2026-01-01T12:00:00.000Z');
    const token = issuedSlackToken({ text: 'hello' }, '#general', now);
    const expired: ApprovalToken = { ...token, status: 'expired' };
    const result = consumeApproval(
      expired,
      {
        approvalId: TOKEN_ID,
        action: 'slack.post',
        payload: { text: 'hello' },
        binding: { destination: '#general' },
      },
      now,
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('stale');
  });
});

describe('issueApproval canonical payload', () => {
  it('returns validation_failed at issue for non-finite numbers in the payload', () => {
    const now = new Date('2026-01-01T12:00:00.000Z');
    const result = issueApproval({
      id: TOKEN_ID,
      action: 'sql.execute',
      payload: { ratio: Number.NaN },
      binding: {},
      now,
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
  });
});

describe('consumeApproval does not mutate input token', () => {
  it('leaves the original token object unchanged after a successful consume', () => {
    const now = new Date('2026-01-01T12:00:00.000Z');
    const token = issuedSlackToken({ text: 'hello' }, '#general', now);
    const snapshot = { ...token };
    const request = {
      approvalId: TOKEN_ID,
      action: 'slack.post' as const,
      payload: { text: 'hello' },
      binding: { destination: '#general' },
    };
    const result = consumeApproval(token, request, now);
    expect(result.ok).toBe(true);
    expect(token).toEqual(snapshot);
    if (result.ok) {
      expect(result.value.token.status).toBe('consumed');
    }
  });
});
