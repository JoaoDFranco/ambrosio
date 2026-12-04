// SPDX-License-Identifier: Apache-2.0
import type { BookAst } from '@ambrosio/book-compiler';
import { describe, expect, it } from 'vitest';

import { StudyProjectService } from './study-project-service';
import {
  InMemoryProjectRepository,
  InMemoryStudyBook,
  InMemoryStudyTaskRepository,
  seedProject,
  RecordingCardScheduler,
  RecordingProposalSink,
  ScriptedTeacher,
  TEST_CTX,
  createTestDeps,
} from './testing';

const book: BookAst = {
  kind: 'book',
  frontmatter: {
    slug: 'study',
    title: 'Study',
    shelf: 'Study & Mastery',
    collections: [],
    tags: [],
    book_kind: 'study',
    current_rev: 1,
  },
  children: [
    {
      kind: 'chapter',
      title: 'One',
      children: [{ kind: 'qa_thread', anchor: 'q1', entries: [{ author: 'owner', text: 'Why?' }] }],
    },
  ],
};

async function setup() {
  const harness = createTestDeps();
  const projects = new InMemoryProjectRepository();
  const tasks = new InMemoryStudyTaskRepository();
  const bookPort = new InMemoryStudyBook(book, 3);
  const teacher = new ScriptedTeacher();
  const proposals = new RecordingProposalSink();
  const cards = new RecordingCardScheduler();
  const project = await seedProject(projects, 'learn', 'study');
  const service = new StudyProjectService(harness.deps, {
    projects,
    tasks,
    book: bookPort,
    teacher,
    proposals,
    cards,
  });
  return { ...harness, projects, tasks, bookPort, teacher, proposals, cards, project, service };
}

describe('StudyProjectService tasks', () => {
  it('creates tasks in order and updates them', async () => {
    const env = await setup();
    const first = await env.service.createStudyTask(TEST_CTX, 'learn', {
      kind: 'chapter',
      title: 'Ch 1',
      bodyMd: 'body',
    });
    const second = await env.service.createStudyTask(TEST_CTX, 'learn', {
      kind: 'lab',
      title: 'Lab',
      bodyMd: '',
    });
    expect(first.ok && first.value.position).toBe(0);
    expect(second.ok && second.value.position).toBe(1);
    const updated = await env.service.updateStudyTask(
      TEST_CTX,
      'learn',
      first.ok ? first.value.id : '',
      { status: 'done' },
    );
    expect(updated.ok && updated.value.status).toBe('done');
  });

  it('refuses tasks on a project that is not a study project', async () => {
    const env = await setup();
    await seedProject(env.projects, 'feat', 'feature');
    const result = await env.service.createStudyTask(TEST_CTX, 'feat', {
      kind: 'chapter',
      title: 'x',
      bodyMd: '',
    });
    expect(!result.ok && result.error.code).toBe('precondition_failed');
  });
});

describe('StudyProjectService teacher turn', () => {
  it('returns an answer whose citations resolve to the supplied context', async () => {
    const env = await setup();
    env.teacher.answerValue = { text: 'Because.', citations: ['unit@r2'] };
    const result = await env.service.teacherTurn(TEST_CTX, 'learn', 'Why?', ['unit@r2']);
    expect(result.ok && result.value.text).toBe('Because.');
  });

  it('rejects an answer that cites something outside the context', async () => {
    const env = await setup();
    env.teacher.answerValue = { text: 'Because.', citations: ['made-up'] };
    const result = await env.service.teacherTurn(TEST_CTX, 'learn', 'Why?', ['unit@r2']);
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('rejects an answer with no citations', async () => {
    const env = await setup();
    env.teacher.answerValue = { text: 'Because.', citations: [] };
    const result = await env.service.teacherTurn(TEST_CTX, 'learn', 'Why?', ['unit@r2']);
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });
});

describe('StudyProjectService margin answer', () => {
  it('appends the answer to the thread and bumps the revision', async () => {
    const env = await setup();
    const result = await env.service.marginAnswer(TEST_CTX, 'learn', {
      threadId: 'q1',
      answer: 'Because of X.',
      baseRev: 3,
    });
    expect(result.ok && result.value.rev).toBe(4);
    const block = env.bookPort.current.book.children[0]?.children[0];
    expect(block?.kind === 'qa_thread' && block.entries).toHaveLength(2);
  });

  it('fails with base_revision_changed when the book moved on', async () => {
    const env = await setup();
    const result = await env.service.marginAnswer(TEST_CTX, 'learn', {
      threadId: 'q1',
      answer: 'x',
      baseRev: 2,
    });
    expect(!result.ok && result.error.code).toBe('base_revision_changed');
    expect(env.bookPort.current.rev).toBe(3);
  });

  it('returns not_found for an unknown thread', async () => {
    const env = await setup();
    const result = await env.service.marginAnswer(TEST_CTX, 'learn', {
      threadId: 'nope',
      answer: 'x',
      baseRev: 3,
    });
    expect(!result.ok && result.error.code).toBe('not_found');
  });
});

describe('StudyProjectService daily compile', () => {
  it('submits open proposals and demotes synthetic-only candidates to questions', async () => {
    const env = await setup();
    const task = await env.service.createStudyTask(TEST_CTX, 'learn', {
      kind: 'chapter',
      title: 'Ch 1',
      bodyMd: 'Closures capture bindings.',
    });
    await env.service.updateStudyTask(TEST_CTX, 'learn', task.ok ? task.value.id : '', {
      status: 'done',
    });
    env.bookPort.threads = [
      {
        anchor: 'q1',
        answer: 'Teacher says so.',
        refs: [{ ref: 'teacher:1', synthetic: true }],
      },
    ];
    const result = await env.service.compileDailySession(TEST_CTX, 'learn');
    expect(result.ok && result.value).toEqual({ submitted: 2, demotedToQuestion: 1 });
    expect(env.proposals.submitted.map((p) => p.kind)).toEqual(['concept', 'question']);
    expect(env.proposals.submitted.every((p) => p.status === 'open')).toBe(true);
  });

  it('queues cards for accepted revisions and skips an empty list', async () => {
    const env = await setup();
    const none = await env.service.queueCards(TEST_CTX, []);
    expect(none.ok && none.value).toBe(0);
    const some = await env.service.queueCards(TEST_CTX, ['rev-1', 'rev-2']);
    expect(some.ok && some.value).toBe(2);
    expect(env.cards.queued).toEqual([['rev-1', 'rev-2']]);
  });
});
