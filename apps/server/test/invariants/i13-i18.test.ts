// SPDX-License-Identifier: Apache-2.0
import { describe, it } from 'vitest';
import { assertProbe } from './probes';

describe('plan, context, harness, messaging, Dream and claim invariants', () => {
  it('a mutating step outside an approved plan bound by its hash is refused, and pre-plan steps are read-only', async () => {
    await assertProbe('mutating-step-needs-approved-plan');
  });

  it('writer and reviewer steps receive the same policy bundle hash, brain watermark and changes-since block', async () => {
    await assertProbe('writer-reviewer-share-policy-and-watermark');
  });

  it('writer and reviewer context packs carry an identical changes-since block, and a drifted block is refused', async () => {
    await assertProbe('writer-reviewer-share-changes-since');
  });

  it('a plan approval issued for one plan hash is refused for an amended plan with a different hash', async () => {
    await assertProbe('plan-approval-bound-to-plan-hash');
  });

  it('interactive steps run only as harness turns and the turn environment carries no model key', async () => {
    await assertProbe('interactive-steps-run-as-harness-turns');
  });

  it('a Slack post needs an approval bound to both payload hash and destination', async () => {
    await assertProbe('slack-post-bound-to-destination');
  });

  it('a Dream run leaves canonical statements unchanged', async () => {
    await assertProbe('dream-leaves-canonical-unchanged');
  });

  it('a code-behaviour claim is verified only with a passing check at a recorded commit', async () => {
    await assertProbe('code-claim-needs-passing-check');
  });
});
