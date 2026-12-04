// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { isHumanActor } from './human-actor';

describe('isHumanActor', () => {
  it('accepts a plain user id', () => {
    expect(isHumanActor('user')).toBe(true);
  });

  it.each([
    'run:abc',
    'RUN:abc',
    'job:nightly',
    'job.worker',
    'system',
    'machine',
    'connector',
    'worker:1',
    '',
    '   ',
  ])('rejects %j', (actor) => {
    expect(isHumanActor(actor)).toBe(false);
  });
});
