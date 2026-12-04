// SPDX-License-Identifier: Apache-2.0
import { describe, it } from 'vitest';
import { assertProbe } from './probes';

describe('review, run, policy and isolation invariants', () => {
  it('a new head commit marks earlier findings and verdicts stale', async () => {
    await assertProbe('new-head-marks-verdicts-stale');
  });

  it('a run pins each blueprint by content hash and refuses a changed blueprint', async () => {
    await assertProbe('run-pins-blueprint-hash');
  });

  it('lower layers cannot override locked keys and the allowed-harness list replaces the retired gateway lock', async () => {
    await assertProbe('locked-keys-not-overridable');
  });

  it('restricted content never reaches prompts, context packs, source bodies, Slack drafts or exports', async () => {
    await assertProbe('restricted-content-withheld');
  });

  it("retrieval and its cache never return another workspace's units", async () => {
    await assertProbe('retrieval-stays-in-workspace');
  });

  it('no service can approve, request changes on or merge a pull request', async () => {
    await assertProbe('no-pull-request-approval-or-merge');
  });
});
