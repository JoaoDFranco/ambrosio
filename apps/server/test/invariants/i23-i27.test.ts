// SPDX-License-Identifier: Apache-2.0
import { describe, it } from 'vitest';
import { assertProbe } from './probes';

describe('package, agent, colleague and scoring invariants', () => {
  it('improver, Dream and bag runs never change an installed package version', async () => {
    await assertProbe('learning-runs-keep-package-versions');
  });

  it('imported agents are capped by locked policy and their scripts stay disabled until trusted', async () => {
    await assertProbe('imported-agents-capped-and-untrusted');
  });

  it('every required agent request appears in the approved plan or its waivers', async () => {
    await assertProbe('agent-requests-appear-in-plan');
  });

  it("colleague reviews post comments only, bound to the head commit, and never load the PR's agent configuration", async () => {
    await assertProbe('colleague-review-comments-only');
  });

  it('no response or stored row carries per-person scores', async () => {
    await assertProbe('no-per-person-scores');
  });
});
