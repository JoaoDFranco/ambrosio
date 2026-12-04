// SPDX-License-Identifier: Apache-2.0
import { describe, it } from 'vitest';
import { assertProbe } from './probes';

describe('external write and truth invariants', () => {
  it('publishing a ticket without a consumed approval bound to the payload hash makes no provider call', async () => {
    await assertProbe('approval-bound-to-payload');
  });

  it('retrying a publish with the same idempotency key creates exactly one issue, and an unknown outcome is recovered before any retry', async () => {
    await assertProbe('idempotent-retry');
  });

  it('accepting a revision without evidence or human authorship is refused', async () => {
    await assertProbe('revision-needs-evidence');
  });

  it('a machine proposal never becomes accepted without an explicit human decision', async () => {
    await assertProbe('machine-proposal-needs-human-decision');
  });

  it('machine paths cannot write the canonical text of insight and point-of-view units', async () => {
    await assertProbe('machine-cannot-write-canonical-text');
  });

  it('an agent claim whose reference is not in the step context, a logged tool call or an intake source is rejected', async () => {
    await assertProbe('claim-cites-known-reference');
  });
});
