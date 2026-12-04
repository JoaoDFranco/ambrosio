// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { InvariantError } from '@ambrosio/kernel';

import { idempotencyKey, isSameOperation, operationStepKey } from './idempotency';

describe('idempotencyKey', () => {
  it('identical parts produce the same idem: key across calls', () => {
    const parts = {
      operation: 'slack.post',
      scope: 'workspace-1',
      payloadHash: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    };
    const first = idempotencyKey(parts);
    const second = idempotencyKey(parts);
    expect(first).toBe(second);
    expect(first.startsWith('idem:')).toBe(true);
    expect(first).toHaveLength(5 + 64);
  });

  it('changing payloadHash, scope or step changes the key', () => {
    const base = {
      operation: 'ticket.issue.create',
      scope: 'plan-1',
      payloadHash: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      step: '0:create',
    };
    const baseKey = idempotencyKey(base);
    expect(
      idempotencyKey({
        ...base,
        payloadHash: 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
      }),
    ).not.toBe(baseKey);
    expect(idempotencyKey({ ...base, scope: 'plan-2' })).not.toBe(baseKey);
    expect(idempotencyKey({ ...base, step: '1:create' })).not.toBe(baseKey);
    expect(idempotencyKey({ ...base, operation: 'ticket.issue.update' })).not.toBe(baseKey);
  });

  it('empty operation or scope throws via invariant', () => {
    expect(() =>
      idempotencyKey({
        operation: '',
        scope: 'x',
        payloadHash: 'sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
      }),
    ).toThrow(InvariantError);
    expect(() =>
      idempotencyKey({
        operation: 'op',
        scope: '',
        payloadHash: 'sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
      }),
    ).toThrow(InvariantError);
  });
});

describe('operationStepKey', () => {
  it('is stable for a retried step and contains no attempt counter', () => {
    const hash = 'sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
    const first = operationStepKey('plan-abc', 2, 'tracker.create', hash);
    const second = operationStepKey('plan-abc', 2, 'tracker.create', hash);
    expect(first).toBe(second);
    expect(first).not.toMatch(/attempt|retry|\d{13}/);
    expect(isSameOperation(first, second)).toBe(true);
    expect(first).not.toContain('attempt');
  });
});
