// SPDX-License-Identifier: Apache-2.0
import { describe, it } from 'vitest';
import { assertProbe } from './probes';

describe('locked principles', () => {
  it('machine paths cannot edit, decay or unlock a locked principle', async () => {
    await assertProbe('locked-principles-immutable-to-machines');
  });
});

describe('adapter training and improver loci', () => {
  it('adapter training for writer, reviewer, judge or domain-fact jobs is refused', async () => {
    await assertProbe('adapter-training-refused-for-core-jobs');
  });

  it('an improver experiment without a declared locus or with a weights locus is refused', async () => {
    await assertProbe('improver-needs-allowed-locus');
  });
});

describe('terse output and interruption policy', () => {
  it('agent output that breaks the terse-output contract is rejected and interruptions outside policy are blocked', async () => {
    await assertProbe('terse-output-and-interruptions-enforced');
  });
});

describe('workspace isolation', () => {
  it("nothing reaches another workspace's database, root, keychain prefix or token, and a repository path collision is refused", async () => {
    await assertProbe('workspaces-fully-isolated');
  });
});

describe('tracker-free projects', () => {
  it('a study project with no ticket provider makes zero tracker calls and core surfaces carry no vendor tracker terms', async () => {
    await assertProbe('tracker-free-project-makes-no-tracker-calls');
  });
});

describe('human-approved promotion', () => {
  it('promotion without human action or with any failing gate stage is refused', async () => {
    await assertProbe('promotion-needs-human-and-gates');
  });
});
