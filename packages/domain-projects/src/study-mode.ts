// SPDX-License-Identifier: Apache-2.0
// Study projects: tasks, evidence-gated candidates and margin answers written into a book.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { Block, BookAst } from '@ambrosio/book-compiler';

import type { ParaProject } from './para-project';

export const STUDY_TASK_KINDS = ['chapter', 'lab', 'question', 'misconception'] as const;
export type StudyTaskKind = (typeof STUDY_TASK_KINDS)[number];

export type StudyTask = {
  readonly id: string;
  readonly projectId: string;
  readonly kind: StudyTaskKind;
  readonly title: string;
  readonly bodyMd: string;
  readonly status: 'open' | 'in_progress' | 'done' | 'archived';
  readonly position: number;
};

/** Study projects never call an external tracker. */
export function assertStudyProvider(project: ParaProject): Result<void, AppError> {
  if (
    project.template === 'study' &&
    project.ticketProvider !== 'none' &&
    project.ticketProvider !== 'local_md'
  ) {
    return err(
      appError('validation_failed', 'study projects accept only the none or local_md provider', {
        ticketProvider: project.ticketProvider,
      }),
    );
  }
  return ok(undefined);
}

export type StudyEvidence = { readonly ref: string; readonly synthetic: boolean };

export type StudyCandidate = {
  readonly kind: 'concept' | 'how-to' | 'pitfall' | 'insight';
  readonly title: string;
  readonly assertion: string;
  readonly evidence: readonly StudyEvidence[];
};

export type ResolvedThread = {
  readonly anchor: string;
  readonly answer: string;
  readonly refs: readonly StudyEvidence[];
};

const TASK_CANDIDATE_KIND: Readonly<Record<StudyTaskKind, StudyCandidate['kind']>> = {
  chapter: 'concept',
  lab: 'how-to',
  question: 'insight',
  misconception: 'pitfall',
};

/** Turns finished work into proposals; candidates resting only on synthetic evidence become questions. */
export function buildStudyCandidates(input: {
  readonly doneTasks: readonly StudyTask[];
  readonly resolvedThreads: readonly ResolvedThread[];
}): {
  readonly proposals: readonly StudyCandidate[];
  readonly demotedToQuestion: readonly StudyCandidate[];
} {
  const candidates: StudyCandidate[] = [
    ...input.doneTasks
      .filter((task) => task.status === 'done')
      .map((task): StudyCandidate => ({
        kind: TASK_CANDIDATE_KIND[task.kind],
        title: task.title,
        assertion: task.bodyMd,
        evidence: [{ ref: `task:${task.id}`, synthetic: false }],
      })),
    ...input.resolvedThreads.map((thread): StudyCandidate => ({
      kind: 'insight',
      title: thread.anchor,
      assertion: thread.answer,
      evidence: thread.refs,
    })),
  ];
  const proposals: StudyCandidate[] = [];
  const demotedToQuestion: StudyCandidate[] = [];
  for (const candidate of candidates) {
    if (candidate.evidence.some((item) => !item.synthetic)) {
      proposals.push(candidate);
    } else {
      demotedToQuestion.push(candidate);
    }
  }
  return { proposals, demotedToQuestion };
}

function appendToThread(
  blocks: readonly Block[],
  anchor: string,
  answer: string,
): { readonly blocks: readonly Block[]; readonly found: boolean } {
  let found = false;
  const next = blocks.map((block): Block => {
    if (found) return block;
    if (block.kind === 'qa_thread' && block.anchor === anchor) {
      found = true;
      return { ...block, entries: [...block.entries, { author: 'agent', text: answer }] };
    }
    if (block.kind === 'callout' || block.kind === 'tier_block') {
      const inner = appendToThread(block.children, anchor, answer);
      if (inner.found) {
        found = true;
        return { ...block, children: inner.blocks };
      }
    }
    return block;
  });
  return { blocks: next, found };
}

/** Appends an answer to the question thread at the anchor. */
export function marginAnswerDiff(
  book: BookAst,
  threadAnchor: string,
  answer: string,
): Result<BookAst, AppError> {
  let found = false;
  const children = book.children.map((chapter) => {
    if (found) return chapter;
    const result = appendToThread(chapter.children, threadAnchor, answer);
    if (!result.found) return chapter;
    found = true;
    return { ...chapter, children: result.blocks };
  });
  if (!found) {
    return err(
      appError('not_found', 'no question thread has that anchor', { anchor: threadAnchor }),
    );
  }
  return ok({ ...book, children });
}
