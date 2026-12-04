// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { COPY } from './copy';

describe('COPY', () => {
  it('exposes readonly nested strings for each console area', () => {
    expect(COPY.empty.queue.length).toBeGreaterThan(0);
    expect(COPY.empty.prs.length).toBeGreaterThan(0);
    expect(COPY.empty.brain.length).toBeGreaterThan(0);
    expect(COPY.empty.proposals.length).toBeGreaterThan(0);
    expect(COPY.empty.digests.length).toBeGreaterThan(0);
    expect(COPY.empty.outbox.length).toBeGreaterThan(0);
    expect(COPY.empty.agents.length).toBeGreaterThan(0);
    expect(COPY.welcome.tagline.length).toBeGreaterThan(0);
    expect(COPY.tips.length).toBeGreaterThan(0);
  });

  it('uses original wording without the Odysseus voyage tagline', () => {
    const blob = JSON.stringify(COPY);
    expect(blob).not.toContain('A voyage begins');
  });
});
