// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { OUTBOX_DESTINATION_TYPES, OUTBOX_STATUSES, SlackOutboxMessage } from './slack-outbox';

const payloadHash = `sha256:${'b'.repeat(64)}`;

const exampleMessage = {
  id: 'ob_1',
  destination: { type: 'dm', to: 'self' },
  text: 'Digest preview text.',
  blocks: null,
  source: { kind: 'digest', id: 'dg_1' },
  scan: { secrets: 0, pii: 0, customerIds: 0 },
  payloadHash,
  status: 'awaiting_approval',
};

describe('slack-outbox', () => {
  it('accepts the example outbox message', () => {
    expect(Value.Check(SlackOutboxMessage, exampleMessage)).toBe(true);
  });

  it('rejects messages without payloadHash', () => {
    expect(
      Value.Check(SlackOutboxMessage, {
        ...exampleMessage,
        payloadHash: undefined,
      }),
    ).toBe(false);
  });

  it('exports destination types and statuses matching slack_outbox CHECK', () => {
    expect(OUTBOX_DESTINATION_TYPES).toEqual(['channel', 'thread', 'dm']);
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
