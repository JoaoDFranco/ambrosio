// SPDX-License-Identifier: Apache-2.0
import { describe, it } from 'vitest';
import { assertProbe } from './probes';

describe('rendering, SQL, planning and intake invariants', () => {
  it('explainer and agent HTML is delivered only for the sandboxed frame with a network-blocking policy', async () => {
    await assertProbe('html-delivered-in-sandboxed-frame');
  });

  it('generated SQL never reaches the executor unless enabled, approved, allowlisted and read-only', async () => {
    await assertProbe('sql-needs-read-only-approval');
  });

  it('plan approval is refused for a stale dossier or an open blocking question', async () => {
    await assertProbe('plan-refused-for-stale-dossier');
  });

  it('intake refuses tools outside the read allowlist and dossier facts without a logged source', async () => {
    await assertProbe('intake-stays-read-only-and-sourced');
  });
});
