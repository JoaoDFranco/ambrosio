// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import type { BookAst } from '@ambrosio/book-compiler';

import { createProject } from './para-project';
import {
  assertStudyProvider,
  buildStudyCandidates,
  marginAnswerDiff,
  type StudyTask,
} from './study-mode';

const task = (id: string, status: StudyTask['status']): StudyTask => ({
  id,
  projectId: 'p1',
  kind: 'lab',
  title: `Lab ${id}`,
  bodyMd: 'Do the thing',
  status,
  position: 1,
});

describe('assertStudyProvider', () => {
  it('rejects a study project bound to an external provider', () => {
    const created = createProject({
      id: 'p',
      slug: 'study-one',
      title: 'Study',
      template: 'study',
      defaultProvider: 'tracker',
    });
    if (!created.ok) throw new Error('setup failed');
    expect(assertStudyProvider(created.value).ok).toBe(true);
    expect(assertStudyProvider({ ...created.value, ticketProvider: 'tracker' }).ok).toBe(false);
  });
});

describe('buildStudyCandidates', () => {
  it('demotes synthetic-only evidence to a question', () => {
    const result = buildStudyCandidates({
      doneTasks: [task('1', 'done'), task('2', 'open')],
      resolvedThreads: [
        { anchor: 'a1', answer: 'real', refs: [{ ref: 'unit@r1', synthetic: false }] },
        { anchor: 'a2', answer: 'made up', refs: [{ ref: 'gen', synthetic: true }] },
      ],
    });
    expect(result.proposals.map((c) => c.title)).toEqual(['Lab 1', 'a1']);
    expect(result.demotedToQuestion.map((c) => c.title)).toEqual(['a2']);
  });
});

const book: BookAst = {
  kind: 'book',
  frontmatter: {
    slug: 'b',
    title: 'B',
    shelf: 'Study & Mastery',
    collections: [],
    tags: [],
    book_kind: 'study',
    current_rev: 1,
  },
  children: [
    {
      kind: 'chapter',
      title: 'C',
      children: [
        {
          kind: 'callout',
          tone: 'note',
          title: 'n',
          children: [
            { kind: 'qa_thread', anchor: 'q1', entries: [{ author: 'owner', text: 'why?' }] },
          ],
        },
      ],
    },
  ],
};

describe('marginAnswerDiff', () => {
  it('appends the answer to the matching thread without mutating the input', () => {
    const result = marginAnswerDiff(book, 'q1', 'because');
    if (!result.ok) throw new Error('expected ok');
    expect(JSON.stringify(result.value)).toContain('because');
    expect(JSON.stringify(book)).not.toContain('because');
  });

  it('returns not_found for a missing anchor', () => {
    const result = marginAnswerDiff(book, 'missing', 'x');
    expect(!result.ok && result.error.code).toBe('not_found');
  });
});
