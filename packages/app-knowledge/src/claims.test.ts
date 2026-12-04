// SPDX-License-Identifier: Apache-2.0
import type { Result } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import type { ClaimAnchor } from './ports/claims';
import type { SweepReport } from './claims';
import { SWEEP_JUDGE_BUDGET } from './claims';
import {
  buildClaimHarness,
  claimAnchor,
  seedClaimUnit,
  testUuid,
  type ClaimHarness,
} from './testing';

const REPO = 'example/service';
const HEAD = 'b'.repeat(40);

function value<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`expected ok, got ${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

type UnitSetup = {
  readonly flavour?: string;
  readonly dok?: 1 | 2 | 3 | 4;
  readonly humanConfirmed?: boolean;
  readonly anchor?: Partial<ClaimAnchor>;
};

function addUnit(h: ClaimHarness, n: number, setup: UnitSetup = {}): { unitId: string } {
  const unitId = testUuid(n);
  seedClaimUnit(h.state, {
    id: unitId,
    key: `unit-${n}`,
    flavour: setup.flavour ?? 'concept',
    dok: setup.dok ?? 1,
    humanConfirmed: setup.humanConfirmed ?? false,
  });
  const anchor = claimAnchor({
    id: `anchor-${n}`,
    unitId,
    path: `src/file-${n}.ts`,
    ...setup.anchor,
  });
  h.store.anchors.set(anchor.id, anchor);
  return { unitId };
}

function sameFile(h: ClaimHarness, path: string): void {
  h.git.setFile(path, {
    blobSha: 'blob-2',
    snippetHash: 'snippet-1',
    lineStart: 10,
    lineEnd: 20,
    content: 'function applyRefund() {}',
  });
}

function editedFile(h: ClaimHarness, path: string, content = 'function other() {}'): void {
  h.git.setFile(path, {
    blobSha: 'blob-3',
    snippetHash: 'snippet-edited',
    lineStart: 10,
    lineEnd: 20,
    content,
  });
}

function sweep(
  h: ClaimHarness,
  trigger: 'scheduled' | 'manual' = 'manual',
): Promise<Result<SweepReport>> {
  return h.claims.runSweep(h.ctx(), { repo: REPO, trigger });
}

function twoJudges(h: ClaimHarness): void {
  h.registry.judges = [
    { profileId: 'judge-a', modelClass: 'class-a' },
    { profileId: 'judge-b', modelClass: 'class-b' },
  ];
}

describe('claim sweep', () => {
  it('classifies unchanged, moved-identical, changed and deleted anchors from a diff with renames', async () => {
    const h = buildClaimHarness();
    addUnit(h, 1);
    addUnit(h, 2);
    addUnit(h, 3);
    addUnit(h, 4);
    h.git.head = HEAD;
    h.git.diff = [
      'M\tsrc/file-1.ts',
      'R100\tsrc/file-2.ts\tsrc/renamed-2.ts',
      'M\tsrc/file-3.ts',
      'D\tsrc/file-4.ts',
    ].join('\n');
    sameFile(h, 'src/file-1.ts');
    sameFile(h, 'src/renamed-2.ts');
    editedFile(h, 'src/file-3.ts');

    const report = value(await sweep(h));

    expect(report).toMatchObject({ hits: 4, unchanged: 1, moved: 1, changed: 1, deleted: 1 });
    const flags = h.pipeline.staged.map((entry) => entry.proposal.flags[0]);
    expect(flags.sort()).toEqual(
      ['class_a:anchor_moved', 'class_a:last_verified', 'possibly_obsolete'].sort(),
    );
    const obsolete = h.pipeline.staged.find(
      (entry) => entry.proposal.flags[0] === 'possibly_obsolete',
    );
    expect(obsolete?.proposal.kind).toBe('ku_deprecate');
    expect(h.store.watermarks.get(REPO)).toBe(HEAD);
  });

  it('prefers the renamed path when observing a renamed anchor', async () => {
    const h = buildClaimHarness();
    addUnit(h, 1);
    h.git.head = HEAD;
    h.git.diff = 'R090\tsrc/file-1.ts\tsrc/renamed-1.ts';
    sameFile(h, 'src/renamed-1.ts');

    await sweep(h);

    expect(h.git.snapshotRequests[0]?.paths).toEqual(['src/renamed-1.ts', 'src/file-1.ts']);
  });

  it('rejects a verified verdict that has no commit', async () => {
    const h = buildClaimHarness();
    const { unitId } = addUnit(h, 1);

    const result = await h.claims.recordVerdict(h.ctx(), {
      unitId,
      method: 'judge',
      sha: null,
      result: 'verified',
      verdictJson: {},
    });

    expect(result.ok).toBe(false);
    expect(result.ok ? null : result.error.code).toBe('invariant_violated');
    expect(h.store.checks).toHaveLength(0);
  });

  it('records a verified verdict at its commit and stamps the unit through the meta port', async () => {
    const h = buildClaimHarness();
    const { unitId } = addUnit(h, 1);

    value(
      await h.claims.recordVerdict(h.ctx(), {
        unitId,
        method: 'deterministic',
        sha: HEAD,
        result: 'verified',
        verdictJson: { ok: true },
      }),
    );

    expect(h.store.checks).toMatchObject([{ unitId, sha: HEAD, result: 'verified' }]);
    expect(h.meta.stamps).toMatchObject([{ unitId, sha: HEAD }]);
  });

  it('writes a check row carrying the commit and one event for every check', async () => {
    const h = buildClaimHarness();
    addUnit(h, 1);
    addUnit(h, 2);
    h.git.head = HEAD;
    h.git.diff = 'M\tsrc/file-1.ts\nM\tsrc/file-2.ts';
    sameFile(h, 'src/file-1.ts');
    editedFile(h, 'src/file-2.ts');

    value(await sweep(h));

    expect(h.store.checks.length).toBeGreaterThan(0);
    expect(h.store.checks.every((row) => row.sha === HEAD)).toBe(true);
    const checked = h.events.events.filter((event) => event.type === 'claim.checked');
    expect(checked).toHaveLength(h.store.checks.length);
    expect(h.events.events.filter((event) => event.type === 'sweep.completed')).toHaveLength(1);
  });

  it('turns an anchor move into a proposal and makes no meta write while auto-apply is off', async () => {
    const h = buildClaimHarness();
    addUnit(h, 1);
    h.git.head = HEAD;
    h.git.diff = 'R100\tsrc/file-1.ts\tsrc/renamed-1.ts';
    sameFile(h, 'src/renamed-1.ts');

    const report = value(await sweep(h));

    expect(h.meta.calls).toBe(0);
    expect(report.metaWrites).toBe(0);
    expect(h.pipeline.staged).toHaveLength(1);
    expect(h.pipeline.staged[0]?.proposal.riskClass).toBe('A');
  });

  it('applies an anchor move through the meta port when auto-apply is on', async () => {
    const h = buildClaimHarness({ 'dream.autoApplyClassA': 'on' });
    addUnit(h, 1);
    h.git.head = HEAD;
    h.git.diff = 'R100\tsrc/file-1.ts\tsrc/renamed-1.ts';
    sameFile(h, 'src/renamed-1.ts');

    const report = value(await sweep(h));

    expect(h.meta.moves).toEqual([{ anchorId: 'anchor-1', path: 'src/renamed-1.ts' }]);
    expect(h.meta.stamps).toHaveLength(1);
    expect(report.metaWrites).toBe(2);
    expect(h.pipeline.staged).toHaveLength(0);
  });

  it('leaves the watermark and every row untouched when a sweep fails', async () => {
    const h = buildClaimHarness();
    addUnit(h, 1);
    h.git.head = HEAD;
    h.git.diff = 'D\tsrc/file-1.ts';
    h.pipeline.fail = true;

    const failed = await sweep(h);

    expect(failed.ok).toBe(false);
    expect(h.store.watermarks.has(REPO)).toBe(false);
    expect(h.store.checks).toHaveLength(0);
    expect(h.store.sweeps).toHaveLength(0);
  });

  it('leaves the watermark unchanged when the diff cannot be read', async () => {
    const h = buildClaimHarness();
    addUnit(h, 1);
    h.git.head = HEAD;
    h.git.failDiff = true;

    const failed = await sweep(h);

    expect(failed.ok).toBe(false);
    expect(h.store.watermarks.has(REPO)).toBe(false);
  });

  it('refuses a scheduled sweep while the daily sweep is off but allows a manual one', async () => {
    const h = buildClaimHarness({ 'sweep.daily': 'off' });
    h.git.head = HEAD;

    const scheduled = await sweep(h, 'scheduled');
    const manual = await sweep(h, 'manual');

    expect(scheduled.ok ? null : scheduled.error.code).toBe('toggle_off');
    expect(manual.ok).toBe(true);
  });

  it('records judge_unavailable and calls no judge when the calibrated registry is empty', async () => {
    const h = buildClaimHarness();
    addUnit(h, 1);
    h.git.head = HEAD;
    h.git.diff = 'M\tsrc/file-1.ts';
    editedFile(h, 'src/file-1.ts');

    const report = value(await sweep(h));

    expect(h.judge.calls).toHaveLength(0);
    expect(report.judgeUnavailable).toBe(1);
    expect(h.store.checks.map((row) => row.result)).toContain('judge_unavailable');
  });

  it('verifies a changed anchor deterministically before asking any judge', async () => {
    const h = buildClaimHarness();
    addUnit(h, 1, { anchor: { expectations: { symbolPresent: true, patterns: ['refund'] } } });
    twoJudges(h);
    h.git.head = HEAD;
    h.git.diff = 'M\tsrc/file-1.ts';
    editedFile(h, 'src/file-1.ts', 'function applyRefund() { /* refund */ }');

    const report = value(await sweep(h));

    expect(report.verified).toBe(1);
    expect(h.judge.calls).toHaveLength(0);
    expect(h.store.checks.find((row) => row.method === 'deterministic')?.result).toBe('verified');
  });

  it('stops calling judges once the sweep budget is spent', async () => {
    const h = buildClaimHarness();
    const total = SWEEP_JUDGE_BUDGET + 2;
    const lines: string[] = [];
    for (let n = 1; n <= total; n += 1) {
      addUnit(h, n);
      lines.push(`M\tsrc/file-${n}.ts`);
      editedFile(h, `src/file-${n}.ts`);
    }
    h.registry.judges = [{ profileId: 'judge-a', modelClass: 'class-a' }];
    h.judge.answer({ verdict: 'holds', rationale: 'still true' });
    h.git.head = HEAD;
    h.git.diff = lines.join('\n');

    const report = value(await sweep(h));

    expect(h.judge.calls).toHaveLength(SWEEP_JUDGE_BUDGET);
    expect(report.judgeCalls).toBe(SWEEP_JUDGE_BUDGET);
    expect(report.budgetSkipped).toBe(2);
  });

  it('asks the owner a question when a second judge of another class disagrees', async () => {
    const h = buildClaimHarness();
    addUnit(h, 1, { flavour: 'metric-definition' });
    twoJudges(h);
    h.judge.answer(
      { verdict: 'holds', rationale: 'still true' },
      { verdict: 'contradicted', rationale: 'no longer true' },
    );
    h.git.head = HEAD;
    h.git.diff = 'M\tsrc/file-1.ts';
    editedFile(h, 'src/file-1.ts');

    const report = value(await sweep(h));

    expect(h.judge.calls.map((call) => call.profileId)).toEqual(['judge-a', 'judge-b']);
    expect(h.registry.requests.at(-1)).toEqual({ modelClassExclude: 'class-a' });
    expect(report).toMatchObject({ questions: 1, verified: 0, contradicted: 0 });
    expect(
      h.store.checks.filter((row) => row.method !== 'deterministic').map((row) => row.result),
    ).toEqual(['inconclusive', 'inconclusive']);
    const question = h.pipeline.staged.find((entry) =>
      entry.proposal.flags.includes('claim_question'),
    );
    expect(question?.proposal.op).toBe('ADD');
  });

  it('accepts a verdict that two judges of different classes share', async () => {
    const h = buildClaimHarness();
    addUnit(h, 1, { flavour: 'metric-definition' });
    twoJudges(h);
    h.judge.answer({ verdict: 'holds', rationale: 'a' }, { verdict: 'holds', rationale: 'b' });
    h.git.head = HEAD;
    h.git.diff = 'M\tsrc/file-1.ts';
    editedFile(h, 'src/file-1.ts');

    const report = value(await sweep(h));

    expect(report.verified).toBe(1);
    expect(h.store.checks.map((row) => row.method)).toEqual([
      'deterministic',
      'judge',
      'second_judge',
    ]);
  });

  it('asks no second judge for a concept unit that nobody confirmed', async () => {
    const h = buildClaimHarness();
    addUnit(h, 1);
    twoJudges(h);
    h.judge.answer({ verdict: 'holds', rationale: 'still true' });
    h.git.head = HEAD;
    h.git.diff = 'M\tsrc/file-1.ts';
    editedFile(h, 'src/file-1.ts');

    value(await sweep(h));

    expect(h.judge.calls).toHaveLength(1);
  });

  it('asks a second judge for an unconfirmed metric definition', async () => {
    const h = buildClaimHarness();
    addUnit(h, 1, { flavour: 'metric-definition', humanConfirmed: false });
    twoJudges(h);
    h.judge.answer({ verdict: 'holds', rationale: 'a' }, { verdict: 'holds', rationale: 'b' });
    h.git.head = HEAD;
    h.git.diff = 'M\tsrc/file-1.ts';
    editedFile(h, 'src/file-1.ts');

    value(await sweep(h));

    expect(h.judge.calls).toHaveLength(2);
  });

  it('counts an exhausted budget for the second judge as skipped, not unavailable', async () => {
    const h = buildClaimHarness();
    const lines: string[] = [];
    for (let n = 1; n <= SWEEP_JUDGE_BUDGET; n += 1) {
      addUnit(h, n, { flavour: n === SWEEP_JUDGE_BUDGET ? 'metric-definition' : 'concept' });
      lines.push(`M\tsrc/file-${n}.ts`);
      editedFile(h, `src/file-${n}.ts`);
    }
    twoJudges(h);
    h.judge.answer({ verdict: 'holds', rationale: 'still true' });
    h.git.head = HEAD;
    h.git.diff = lines.join('\n');

    const report = value(await sweep(h));

    expect(report.budgetSkipped).toBe(1);
    expect(report.judgeUnavailable).toBe(0);
    expect(h.store.checks.find((row) => row.method === 'second_judge')?.result).toBe(
      'inconclusive',
    );
  });

  it('stamps a unit once when an unchanged anchor and a verified changed anchor are both settled', async () => {
    const h = buildClaimHarness();
    const { unitId } = addUnit(h, 1);
    const second = claimAnchor({ id: 'anchor-1b', unitId, path: 'src/other-1.ts' });
    h.store.anchors.set(second.id, second);
    h.git.head = HEAD;
    h.git.diff = 'M\tsrc/file-1.ts\nM\tsrc/other-1.ts';
    sameFile(h, 'src/file-1.ts');
    editedFile(h, 'src/other-1.ts', 'function applyRefund() {}');
    h.store.anchors.set(second.id, {
      ...second,
      expectations: { symbolPresent: true, patterns: [] },
    });

    value(await sweep(h));

    const classA = h.pipeline.staged.filter((entry) =>
      entry.proposal.flags.includes('class_a:last_verified'),
    );
    expect(classA).toHaveLength(1);
  });

  it('does not advance last-verified when one anchor is unchanged and another is contradicted', async () => {
    const h = buildClaimHarness();
    const { unitId } = addUnit(h, 1);
    const second = claimAnchor({ id: 'anchor-1b', unitId, path: 'src/other-1.ts' });
    h.store.anchors.set(second.id, second);
    twoJudges(h);
    h.judge.answer({ verdict: 'contradicted', rationale: 'no longer true' });
    h.git.head = HEAD;
    h.git.diff = 'M\tsrc/file-1.ts\nM\tsrc/other-1.ts';
    sameFile(h, 'src/file-1.ts');
    editedFile(h, 'src/other-1.ts');

    const report = value(await sweep(h));

    expect(report.contradicted).toBe(1);
    expect(
      h.pipeline.staged.some((entry) => entry.proposal.flags.some((f) => f.startsWith('class_a'))),
    ).toBe(false);
  });

  it('does not advance last-verified when another anchor of the unit is deleted', async () => {
    const h = buildClaimHarness();
    const { unitId } = addUnit(h, 1);
    const second = claimAnchor({ id: 'anchor-1b', unitId, path: 'src/other-1.ts' });
    h.store.anchors.set(second.id, second);
    h.git.head = HEAD;
    h.git.diff = 'M\tsrc/file-1.ts\nD\tsrc/other-1.ts';
    sameFile(h, 'src/file-1.ts');

    value(await sweep(h));

    expect(
      h.pipeline.staged.some((entry) => entry.proposal.flags.some((f) => f.startsWith('class_a'))),
    ).toBe(false);
  });

  it('rejects a verified verdict recorded at an empty commit', async () => {
    const h = buildClaimHarness();
    seedClaimUnit(h.state, { id: testUuid(1), key: 'unit-1' });

    const result = await h.claims.recordVerdict(h.ctx(), {
      unitId: testUuid(1),
      method: 'deterministic',
      sha: '',
      result: 'verified',
      verdictJson: {},
    });

    expect(result.ok ? null : result.error.code).toBe('invariant_violated');
  });

  it('routes a DOK4 unit to the owner without asking a judge', async () => {
    const h = buildClaimHarness();
    addUnit(h, 1, { dok: 4 });
    twoJudges(h);
    h.git.head = HEAD;
    h.git.diff = 'M\tsrc/file-1.ts';
    editedFile(h, 'src/file-1.ts');

    const report = value(await sweep(h));

    expect(h.judge.calls).toHaveLength(0);
    expect(report.questions).toBe(1);
    expect(h.pipeline.staged.map((entry) => entry.proposal.flags[0])).toContain('claim_question');
  });

  it('proposes a revision that closes validity when a code-behaviour claim is contradicted', async () => {
    const h = buildClaimHarness();
    addUnit(h, 1);
    h.registry.judges = [{ profileId: 'judge-a', modelClass: 'class-a' }];
    h.judge.answer({
      verdict: 'contradicted',
      rationale: 'refunds are now capped',
      observedBehaviour: 'Refunds above 100 are rejected.',
    });
    h.git.head = HEAD;
    h.git.diff = 'M\tsrc/file-1.ts';
    editedFile(h, 'src/file-1.ts');

    const report = value(await sweep(h));

    expect(report.contradicted).toBe(1);
    const proposal = h.pipeline.staged[0]?.proposal;
    expect(proposal?.kind).toBe('ku_update');
    expect(proposal?.payload).toMatchObject({
      observedBehaviour: 'Refunds above 100 are rejected.',
      validTo: h.clock.now().toISOString(),
    });
  });

  it('proposes a document correction with the uri, quote and commit for a contradicted document claim', async () => {
    const h = buildClaimHarness();
    addUnit(h, 1, {
      anchor: {
        document: { sourceUri: 'docs/refunds.md', quote: 'Refunds are unlimited.' },
      },
    });
    h.registry.judges = [{ profileId: 'judge-a', modelClass: 'class-a' }];
    h.judge.answer({
      verdict: 'contradicted',
      rationale: 'cap added',
      observedBehaviour: 'Refunds above 100 are rejected.',
    });
    h.git.head = HEAD;
    h.git.diff = 'M\tsrc/file-1.ts';
    editedFile(h, 'src/file-1.ts');

    value(await sweep(h));

    const proposal = h.pipeline.staged[0]?.proposal;
    expect(proposal?.kind).toBe('doc_correction');
    expect(proposal?.payload).toEqual({
      sourceUri: 'docs/refunds.md',
      contradictedQuote: 'Refunds are unlimited.',
      evidenceSha: HEAD,
      suggestedText: 'Refunds above 100 are rejected.',
    });
  });
});

describe('claim anchors', () => {
  it('registers an anchor for a unit and lists it with its latest check', async () => {
    const h = buildClaimHarness();
    seedClaimUnit(h.state, { id: testUuid(1), key: 'unit-1' });

    const registered = value(
      await h.claims.registerAnchor(h.ctx(), {
        unitId: testUuid(1),
        repo: REPO,
        path: 'src/billing.ts',
        symbol: 'applyRefund',
        lineStart: 1,
        lineEnd: 5,
        blobSha: 'blob-1',
        snippetHash: 'snippet-1',
        watchGlobs: ['src/**'],
      }),
    );
    value(
      await h.claims.recordVerdict(h.ctx(), {
        unitId: testUuid(1),
        method: 'deterministic',
        sha: HEAD,
        result: 'verified',
        verdictJson: {},
      }),
    );
    const claims = value(await h.claims.listClaims(h.ctx(), testUuid(1)));

    expect(claims).toMatchObject([
      { anchorId: registered.anchorId, latestCheck: { sha: HEAD, result: 'verified' } },
    ]);
  });

  it('refuses to register an anchor for a unit of another workspace', async () => {
    const h = buildClaimHarness();
    seedClaimUnit(h.state, {
      id: testUuid(1),
      key: 'unit-1',
      workspaceId: '99999999-9999-4999-8999-999999999999',
    });

    const result = await h.claims.registerAnchor(h.ctx(), {
      unitId: testUuid(1),
      repo: REPO,
      path: 'src/billing.ts',
      symbol: null,
      lineStart: null,
      lineEnd: null,
      blobSha: 'blob-1',
      snippetHash: 'snippet-1',
      watchGlobs: [],
    });

    expect(result.ok ? null : result.error.code).toBe('not_found');
  });
});
