// SPDX-License-Identifier: Apache-2.0
import { CLASSIFICATIONS, SOURCE_EVENT_KINDS } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { canPurge, classifyUpstreamChange, looserThan } from './source-event-rules';

describe('classifyUpstreamChange', () => {
  it('ignores a deletion caused only by upstream retention expiry', () => {
    expect(
      classifyUpstreamChange({ ownerAction: false, retentionExpiry: true, kind: 'deleted' }),
    ).toBe('ignore');
  });

  it('records a deletion the owner asked for even when retention also applies', () => {
    expect(
      classifyUpstreamChange({ ownerAction: true, retentionExpiry: true, kind: 'deleted' }),
    ).toBe('record');
  });

  it('records a deletion observed upstream without a retention policy', () => {
    expect(
      classifyUpstreamChange({ ownerAction: false, retentionExpiry: false, kind: 'deleted' }),
    ).toBe('record');
  });

  it.each(SOURCE_EVENT_KINDS.filter((kind) => kind !== 'deleted'))('records a %s event', (kind) => {
    expect(classifyUpstreamChange({ ownerAction: false, retentionExpiry: true, kind })).toBe(
      'record',
    );
  });
});

describe('looserThan', () => {
  it('is true only when the next level ranks below the current one', () => {
    expect(looserThan('internal', 'restricted')).toBe(true);
    expect(looserThan('public', 'internal')).toBe(true);
    expect(looserThan('restricted', 'internal')).toBe(false);
    expect(looserThan('confidential', 'confidential')).toBe(false);
  });

  it('orders every classification strictly', () => {
    CLASSIFICATIONS.forEach((current, index) => {
      CLASSIFICATIONS.forEach((next, nextIndex) => {
        expect(looserThan(next, current)).toBe(nextIndex < index);
      });
    });
  });
});

describe('canPurge', () => {
  it('allows the owner with a purge approval', () => {
    expect(canPurge('owner', { action: 'privacy.purge' }).ok).toBe(true);
  });

  it('refuses a connector or the system', () => {
    for (const actor of ['connector', 'system'] as const) {
      const result = canPurge(actor, { action: 'privacy.purge' });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('forbidden');
      }
    }
  });

  it('requires an approval for the purge action', () => {
    for (const approval of [null, { action: 'knowledge.accept' }]) {
      const result = canPurge('owner', approval);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('approval_required');
      }
    }
  });
});
