// SPDX-License-Identifier: Apache-2.0
// Consumer-owned ports for study projects: tasks, the study book, teacher turns and proposals.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { Result } from '@ambrosio/kernel';
import type { BookAst } from '@ambrosio/book-compiler';
import type { ResolvedThread, StudyTask } from '@ambrosio/domain-projects';

export interface StudyTaskRepository {
  insert(tx: Tx, task: StudyTask): Promise<Result<void>>;
  get(tx: Tx, taskId: string): Promise<Result<StudyTask | null>>;
  update(tx: Tx, task: StudyTask): Promise<Result<void>>;
  listByProject(tx: Tx, projectId: string): Promise<Result<readonly StudyTask[]>>;
}

export type StudyBookRevision = { readonly book: BookAst; readonly rev: number };

export interface StudyBookPort {
  load(ctx: UseCaseContext, slug: string): Promise<Result<StudyBookRevision>>;
  /** Compare-and-swap on the revision; a stale baseRev fails with base_revision_changed. */
  save(
    ctx: UseCaseContext,
    slug: string,
    book: BookAst,
    baseRev: number,
  ): Promise<Result<{ readonly rev: number }>>;
  resolvedThreads(ctx: UseCaseContext, slug: string): Promise<Result<readonly ResolvedThread[]>>;
}

export type TeacherTurnRequest = {
  readonly slug: string;
  readonly question: string;
  readonly contextRefs: readonly string[];
};

export type TeacherAnswer = {
  readonly text: string;
  readonly citations: readonly string[];
};

export interface StudyTeacherPort {
  answer(ctx: UseCaseContext, request: TeacherTurnRequest): Promise<Result<TeacherAnswer>>;
}

export type StudyProposal = {
  readonly projectId: string;
  readonly kind: 'concept' | 'how-to' | 'pitfall' | 'insight' | 'question';
  readonly title: string;
  readonly assertion: string;
  readonly evidenceRefs: readonly string[];
  readonly status: 'open';
};

export interface StudyProposalSink {
  submit(ctx: UseCaseContext, proposal: StudyProposal): Promise<Result<void>>;
}

export interface CardScheduler {
  queue(ctx: UseCaseContext, unitRevisionIds: readonly string[]): Promise<Result<number>>;
}
