// SPDX-License-Identifier: Apache-2.0
import type { UseCaseContext } from '@ambrosio/app-kit';
import type { LibraryBookView, LibrarySaveInput, ProposalCandidate } from '@ambrosio/app-knowledge';
import { buildProposal, testUuid } from '@ambrosio/app-knowledge/testing';
import type { RollingSummaryDrafter, StudyBookPort, StudyProposal } from '@ambrosio/app-projects';
import type { RunFilter, StoredRun } from '@ambrosio/app-work';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { FakeRouter, TEST_CONTEXT, batchResult } from './test-support.js';
import {
  FeatureRunCounter,
  KnowledgeStudyProposals,
  LibraryStudyBook,
  ROLLING_SUMMARY_JOB_TYPE,
  RouterRollingSummaryDrafter,
  RouterStudyTeacher,
  STUDY_TEACHER_JOB_TYPE,
  createProjectsBridges,
  type ProjectJobScope,
} from './projects-bridges.js';

const SCOPE: ProjectJobScope = {
  budgetWindow: '2026-03-02',
  containsCode: false,
  classification: 'internal',
};

function runOf(workflowKey: string, status: StoredRun['status']): StoredRun {
  return { id: `${workflowKey}-${status}`, workflowKey, status } as unknown as StoredRun;
}

describe('FeatureRunCounter', () => {
  it('lists the queued, running and gated runs once under the caller context', async () => {
    const calls: { ctx: UseCaseContext; filter: RunFilter }[] = [];
    const counter = new FeatureRunCounter({
      list: (ctx, filter) => {
        calls.push({ ctx, filter });
        return Promise.resolve(ok([]));
      },
    });

    await counter.countActiveFeatureRuns(TEST_CONTEXT);

    expect(calls).toEqual([
      { ctx: TEST_CONTEXT, filter: { statuses: ['queued', 'running', 'waiting_gate'] } },
    ]);
  });

  it('counts only runs of implementation workflows', async () => {
    const counter = new FeatureRunCounter({
      list: () =>
        Promise.resolve(
          ok([
            runOf('feature-task', 'running'),
            runOf('bugfix', 'queued'),
            runOf('retrospective', 'running'),
            runOf('spike', 'waiting_gate'),
          ]),
        ),
    });

    expect(await counter.countActiveFeatureRuns(TEST_CONTEXT)).toEqual(ok(3));
  });

  it('returns a run listing failure unchanged and wraps a thrown one', async () => {
    const failure = appError('unavailable', 'the run store is down');
    const failing = new FeatureRunCounter({ list: () => Promise.resolve(err(failure)) });
    const throwing = new FeatureRunCounter({ list: () => Promise.reject(new Error('crash')) });

    expect(await failing.countActiveFeatureRuns(TEST_CONTEXT)).toEqual(err(failure));
    const thrown = await throwing.countActiveFeatureRuns(TEST_CONTEXT);
    expect(!thrown.ok && thrown.error.code).toBe('external_failed');
  });
});

type Book = Parameters<StudyBookPort['save']>[2];

const BOOK: Book = {
  kind: 'book',
  frontmatter: {
    slug: 'retention-study',
    title: 'Retention study',
    shelf: 'Study & Mastery',
    collections: ['onboarding'],
    tags: ['topic:retention'],
    book_kind: 'study',
    current_rev: 4,
  },
  children: [],
};

function bookView(overrides: Partial<LibraryBookView> = {}): LibraryBookView {
  return {
    slug: 'retention-study',
    title: 'Retention study',
    shelf: 'Study & Mastery',
    collections: ['onboarding'],
    tags: ['topic:retention'],
    bookKind: 'study',
    rev: 4,
    facets: { flavours: [], domains: [] },
    ast: BOOK,
    astSha256: `sha256:${'e'.repeat(64)}`,
    ...overrides,
  };
}

describe('LibraryStudyBook', () => {
  type Harness = {
    readonly studyBook: LibraryStudyBook;
    readonly reads: { ctx: UseCaseContext; slug: string }[];
    readonly saves: { ctx: UseCaseContext; input: LibrarySaveInput }[];
    readonly threadReads: { ctx: UseCaseContext; slug: string }[];
  };

  function build(
    options: {
      read?: Result<LibraryBookView> | 'throw';
      save?: Result<{ rev: number; astSha256: string }> | 'throw';
    } = {},
  ): Harness {
    const reads: Harness['reads'] = [];
    const saves: Harness['saves'] = [];
    const threadReads: Harness['threadReads'] = [];
    const studyBook = new LibraryStudyBook(
      {
        get: (ctx, slug) => {
          reads.push({ ctx, slug });
          return options.read === 'throw'
            ? Promise.reject(new Error('crash'))
            : Promise.resolve(options.read ?? ok(bookView()));
        },
        save: (ctx, input) => {
          saves.push({ ctx, input });
          return options.save === 'throw'
            ? Promise.reject(new Error('crash'))
            : Promise.resolve(options.save ?? ok({ rev: 5, astSha256: 'sha256:x' }));
        },
      },
      {
        resolvedThreads: (ctx, slug) => {
          threadReads.push({ ctx, slug });
          return Promise.resolve(ok([]));
        },
      },
    );
    return { studyBook, reads, saves, threadReads };
  }

  it('loads the book and its revision with one library read', async () => {
    const h = build();

    const result = await h.studyBook.load(TEST_CONTEXT, 'retention-study');

    expect(h.reads).toEqual([{ ctx: TEST_CONTEXT, slug: 'retention-study' }]);
    expect(result).toEqual(ok({ book: BOOK, rev: 4 }));
  });

  it('saves the book against the loaded revision with the shelf and tags it declares', async () => {
    const h = build();

    const result = await h.studyBook.save(TEST_CONTEXT, 'retention-study', BOOK, 4);

    expect(h.saves).toEqual([
      {
        ctx: TEST_CONTEXT,
        input: {
          slug: 'retention-study',
          shelf: 'Study & Mastery',
          collections: ['onboarding'],
          tags: ['topic:retention'],
          bookKind: 'study',
          ast: BOOK,
          expectedRev: 4,
        },
      },
    ]);
    expect(result).toEqual(ok({ rev: 5 }));
  });

  it('returns a stale revision refusal unchanged', async () => {
    const stale = appError('conflict', 'the book changed', { reason: 'base_revision_changed' });
    const h = build({ save: err(stale) });

    expect(await h.studyBook.save(TEST_CONTEXT, 'retention-study', BOOK, 3)).toEqual(err(stale));
  });

  it('reads resolved threads from the thread source under the caller context', async () => {
    const h = build();

    const result = await h.studyBook.resolvedThreads(TEST_CONTEXT, 'retention-study');

    expect(h.threadReads).toEqual([{ ctx: TEST_CONTEXT, slug: 'retention-study' }]);
    expect(result).toEqual(ok([]));
  });

  it('wraps a thrown library read or save as external_failed', async () => {
    const read = await build({ read: 'throw' }).studyBook.load(TEST_CONTEXT, 'retention-study');
    const save = await build({ save: 'throw' }).studyBook.save(
      TEST_CONTEXT,
      'retention-study',
      BOOK,
      4,
    );

    expect(!read.ok && read.error.code).toBe('external_failed');
    expect(!save.ok && save.error.code).toBe('external_failed');
  });
});

describe('KnowledgeStudyProposals', () => {
  const proposal: StudyProposal = {
    projectId: 'project-1',
    kind: 'concept',
    title: 'Retention window',
    assertion: 'Audit rows are kept for 30 days.',
    evidenceRefs: ['retention@r3'],
    status: 'open',
  };
  const candidate: ProposalCandidate = {
    origin: { key: 'study:project-1' },
    proposal: buildProposal({
      id: testUuid(3),
      op: 'ADD',
      payload: { statement: proposal.assertion },
      targetKey: 'retention-window',
    }),
  };

  it('proposes the built candidate once and returns nothing', async () => {
    const proposed: { ctx: UseCaseContext; candidate: ProposalCandidate }[] = [];
    const built: unknown[] = [];
    const sink = new KnowledgeStudyProposals(
      {
        propose: (ctx, next) => {
          proposed.push({ ctx, candidate: next });
          return Promise.resolve(ok('proposal-1'));
        },
      },
      {
        candidateFor: (_ctx, input) => {
          built.push(input);
          return ok(candidate);
        },
      },
    );

    const result = await sink.submit(TEST_CONTEXT, proposal);

    expect(built).toEqual([proposal]);
    expect(proposed).toEqual([{ ctx: TEST_CONTEXT, candidate }]);
    expect(result).toEqual(ok(undefined));
  });

  it('does not propose when the candidate cannot be built', async () => {
    const failure = appError('validation_failed', 'the insight has no evidence');
    const proposed: unknown[] = [];
    const sink = new KnowledgeStudyProposals(
      {
        propose: (_ctx, next) => {
          proposed.push(next);
          return Promise.resolve(ok('proposal-1'));
        },
      },
      { candidateFor: () => err(failure) },
    );

    expect(await sink.submit(TEST_CONTEXT, proposal)).toEqual(err(failure));
    expect(proposed).toEqual([]);
  });

  it('returns a knowledge failure unchanged and wraps a thrown one', async () => {
    const failure = appError('forbidden', 'restricted content cannot be proposed');
    const failing = new KnowledgeStudyProposals(
      { propose: () => Promise.resolve(err(failure)) },
      { candidateFor: () => ok(candidate) },
    );
    const throwing = new KnowledgeStudyProposals(
      { propose: () => Promise.reject(new Error('crash')) },
      { candidateFor: () => ok(candidate) },
    );

    expect(await failing.submit(TEST_CONTEXT, proposal)).toEqual(err(failure));
    const thrown = await throwing.submit(TEST_CONTEXT, proposal);
    expect(!thrown.ok && thrown.error.code).toBe('external_failed');
  });
});

describe('RouterRollingSummaryDrafter', () => {
  const snapshot = { projectId: 'project-1' } as unknown as Parameters<
    RollingSummaryDrafter['draft']
  >[1];

  it('makes one background router call with the snapshot and returns the summary text', async () => {
    const router = new FakeRouter(batchResult({ output: { summary: 'Two specs are drafted.' } }));

    const result = await new RouterRollingSummaryDrafter(router, SCOPE).draft(
      TEST_CONTEXT,
      snapshot,
    );

    expect(router.calls).toHaveLength(1);
    expect(router.calls[0]?.ctx).toBe(TEST_CONTEXT);
    expect(router.calls[0]?.job).toEqual({
      lane: 'background',
      jobType: ROLLING_SUMMARY_JOB_TYPE,
      input: snapshot,
      classification: 'internal',
      containsCode: false,
      budgetWindow: '2026-03-02',
    });
    expect(result).toEqual(ok('Two specs are drafted.'));
  });

  it('refuses an answer that is not a summary', async () => {
    const router = new FakeRouter(batchResult({ output: { text: 'wrong shape' } }));

    const result = await new RouterRollingSummaryDrafter(router, SCOPE).draft(
      TEST_CONTEXT,
      snapshot,
    );

    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('returns a router failure unchanged and wraps a thrown one', async () => {
    const failing = new FakeRouter();
    const failure = appError('budget_exceeded', 'no budget');
    failing.failWith(failure);
    const throwing = new FakeRouter();
    throwing.throwWith(new Error('crash'));

    expect(
      await new RouterRollingSummaryDrafter(failing, SCOPE).draft(TEST_CONTEXT, snapshot),
    ).toEqual(err(failure));
    const thrown = await new RouterRollingSummaryDrafter(throwing, SCOPE).draft(
      TEST_CONTEXT,
      snapshot,
    );
    expect(!thrown.ok && thrown.error.code).toBe('external_failed');
  });
});

describe('RouterStudyTeacher', () => {
  const request = {
    slug: 'retention-study',
    question: 'Why 30 days?',
    contextRefs: ['retention@r3'],
  };

  it('makes one interactive router call and returns the validated answer', async () => {
    const router = new FakeRouter(
      batchResult({
        output: { text: 'It matches the audit policy.', citations: ['retention@r3'] },
      }),
    );

    const result = await new RouterStudyTeacher(router, SCOPE).answer(TEST_CONTEXT, request);

    expect(router.calls).toHaveLength(1);
    expect(router.calls[0]?.job).toEqual({
      lane: 'interactive',
      jobType: STUDY_TEACHER_JOB_TYPE,
      input: request,
      classification: 'internal',
      containsCode: false,
      budgetWindow: '2026-03-02',
    });
    expect(result).toEqual(
      ok({ text: 'It matches the audit policy.', citations: ['retention@r3'] }),
    );
  });

  it('refuses an answer without citations', async () => {
    const router = new FakeRouter(batchResult({ output: { text: 'No sources.' } }));

    const result = await new RouterStudyTeacher(router, SCOPE).answer(TEST_CONTEXT, request);

    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('returns a router failure unchanged and wraps a thrown one', async () => {
    const failing = new FakeRouter();
    const failure = appError('unavailable', 'no model is ready');
    failing.failWith(failure);
    const throwing = new FakeRouter();
    throwing.throwWith(new Error('crash'));

    expect(await new RouterStudyTeacher(failing, SCOPE).answer(TEST_CONTEXT, request)).toEqual(
      err(failure),
    );
    const thrown = await new RouterStudyTeacher(throwing, SCOPE).answer(TEST_CONTEXT, request);
    expect(!thrown.ok && thrown.error.code).toBe('external_failed');
  });
});

describe('createProjectsBridges', () => {
  it('builds the run counter, study book, study proposal, summary and teacher ports', () => {
    const bridges = createProjectsBridges({
      runs: { list: () => Promise.resolve(ok([])) },
      library: {
        get: () => Promise.resolve(err(appError('not_found', 'none'))),
        save: () => Promise.resolve(err(appError('not_found', 'none'))),
      },
      threads: { resolvedThreads: () => Promise.resolve(ok([])) },
      knowledge: { propose: () => Promise.resolve(ok('proposal-1')) },
      studyCandidates: { candidateFor: () => err(appError('validation_failed', 'none')) },
      router: new FakeRouter(),
      jobScope: SCOPE,
    });

    expect(Object.keys(bridges).sort()).toEqual([
      'activeRuns',
      'rollingSummaries',
      'studyBooks',
      'studyProposals',
      'studyTeacher',
    ]);
  });
});
