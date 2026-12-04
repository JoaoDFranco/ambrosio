// SPDX-License-Identifier: Apache-2.0
// Study projects: tasks, grounded teacher turns, margin answers and the daily compile.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import {
  STUDY_TASK_KINDS,
  assertStudyProvider,
  buildStudyCandidates,
  marginAnswerDiff,
  type ParaProject,
  type StudyCandidate,
  type StudyTask,
  type StudyTaskKind,
} from '@ambrosio/domain-projects';

import type { ProjectRepository } from './ports/projects';
import type {
  CardScheduler,
  StudyBookPort,
  StudyProposal,
  StudyProposalSink,
  StudyTaskRepository,
  StudyTeacherPort,
  TeacherAnswer,
} from './ports/study';
import { runResult } from './tx-result';

export type StudyProjectPorts = {
  readonly projects: ProjectRepository;
  readonly tasks: StudyTaskRepository;
  readonly book: StudyBookPort;
  readonly teacher: StudyTeacherPort;
  readonly proposals: StudyProposalSink;
  readonly cards: CardScheduler;
};

export type NewStudyTask = {
  readonly kind: StudyTaskKind;
  readonly title: string;
  readonly bodyMd: string;
};

export type StudyTaskPatch = {
  readonly title?: string;
  readonly bodyMd?: string;
  readonly status?: StudyTask['status'];
  readonly position?: number;
};

export type MarginAnswerRequest = {
  readonly threadId: string;
  readonly answer: string;
  readonly baseRev: number;
};

export type CompileOutcome = { readonly submitted: number; readonly demotedToQuestion: number };

function toProposal(
  projectId: string,
  candidate: StudyCandidate,
  kind: StudyProposal['kind'],
): StudyProposal {
  return {
    projectId,
    kind,
    title: candidate.title,
    assertion: candidate.assertion,
    evidenceRefs: candidate.evidence.map((item) => item.ref),
    status: 'open',
  };
}

export class StudyProjectService {
  private readonly deps: AppDeps;
  private readonly ports: StudyProjectPorts;

  constructor(deps: AppDeps, ports: StudyProjectPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async createStudyTask(
    _ctx: UseCaseContext,
    slug: string,
    input: NewStudyTask,
  ): Promise<Result<StudyTask, AppError>> {
    if (!STUDY_TASK_KINDS.includes(input.kind)) {
      return err(appError('validation_failed', 'unknown study task kind', { kind: input.kind }));
    }
    if (input.title.trim() === '') {
      return err(appError('validation_failed', 'study task title must not be empty'));
    }
    return runResult(this.deps.uow, async (tx) => {
      const project = await this.requireStudyProject(tx, slug);
      if (!project.ok) return project;
      const existing = await this.ports.tasks.listByProject(tx, project.value.id);
      if (!existing.ok) return existing;
      const task: StudyTask = {
        id: this.deps.ids.next(),
        projectId: project.value.id,
        kind: input.kind,
        title: input.title,
        bodyMd: input.bodyMd,
        status: 'open',
        position: existing.value.length,
      };
      const inserted = await this.ports.tasks.insert(tx, task);
      if (!inserted.ok) return inserted;
      return ok(task);
    });
  }

  async updateStudyTask(
    _ctx: UseCaseContext,
    slug: string,
    taskId: string,
    patch: StudyTaskPatch,
  ): Promise<Result<StudyTask, AppError>> {
    if (patch.title !== undefined && patch.title.trim() === '') {
      return err(appError('validation_failed', 'study task title must not be empty'));
    }
    return runResult(this.deps.uow, async (tx) => {
      const project = await this.requireStudyProject(tx, slug);
      if (!project.ok) return project;
      const found = await this.ports.tasks.get(tx, taskId);
      if (!found.ok) return found;
      if (found.value === null || found.value.projectId !== project.value.id) {
        return err(appError('not_found', 'study task not found', { taskId }));
      }
      const next: StudyTask = {
        ...found.value,
        title: patch.title ?? found.value.title,
        bodyMd: patch.bodyMd ?? found.value.bodyMd,
        status: patch.status ?? found.value.status,
        position: patch.position ?? found.value.position,
      };
      const updated = await this.ports.tasks.update(tx, next);
      if (!updated.ok) return updated;
      return ok(next);
    });
  }

  async teacherTurn(
    ctx: UseCaseContext,
    slug: string,
    question: string,
    contextRefs: readonly string[],
  ): Promise<Result<TeacherAnswer, AppError>> {
    if (question.trim() === '') {
      return err(appError('validation_failed', 'question must not be empty'));
    }
    const project = await this.deps.uow.read((tx) => this.requireStudyProject(tx, slug));
    if (!project.ok) return project;
    const answered = await this.ports.teacher.answer(ctx, { slug, question, contextRefs });
    if (!answered.ok) return answered;
    const { citations } = answered.value;
    const unresolved = citations.filter((ref) => !contextRefs.includes(ref));
    if (citations.length === 0 || unresolved.length > 0) {
      return err(
        appError('validation_failed', 'teacher answer must cite supplied context references', {
          unresolved,
        }),
      );
    }
    return ok(answered.value);
  }

  async marginAnswer(
    ctx: UseCaseContext,
    slug: string,
    request: MarginAnswerRequest,
  ): Promise<Result<{ readonly rev: number }, AppError>> {
    if (request.answer.trim() === '') {
      return err(appError('validation_failed', 'answer must not be empty'));
    }
    const project = await this.deps.uow.read((tx) => this.requireStudyProject(tx, slug));
    if (!project.ok) return project;
    const loaded = await this.ports.book.load(ctx, slug);
    if (!loaded.ok) return loaded;
    if (loaded.value.rev !== request.baseRev) {
      return err(
        appError('base_revision_changed', 'the study book changed since it was read', {
          baseRev: request.baseRev,
          currentRev: loaded.value.rev,
        }),
      );
    }
    const diff = marginAnswerDiff(loaded.value.book, request.threadId, request.answer);
    if (!diff.ok) return diff;
    return this.ports.book.save(ctx, slug, diff.value, request.baseRev);
  }

  async compileDailySession(
    ctx: UseCaseContext,
    slug: string,
  ): Promise<Result<CompileOutcome, AppError>> {
    const loaded = await this.deps.uow.read(async (tx) => {
      const project = await this.requireStudyProject(tx, slug);
      if (!project.ok) return project;
      const tasks = await this.ports.tasks.listByProject(tx, project.value.id);
      if (!tasks.ok) return tasks;
      return ok({ project: project.value, tasks: tasks.value });
    });
    if (!loaded.ok) return loaded;
    const threads = await this.ports.book.resolvedThreads(ctx, slug);
    if (!threads.ok) return threads;
    const candidates = buildStudyCandidates({
      doneTasks: loaded.value.tasks.filter((task) => task.status === 'done'),
      resolvedThreads: threads.value,
    });
    const projectId = loaded.value.project.id;
    for (const candidate of candidates.proposals) {
      const submitted = await this.ports.proposals.submit(
        ctx,
        toProposal(projectId, candidate, candidate.kind),
      );
      if (!submitted.ok) return submitted;
    }
    for (const candidate of candidates.demotedToQuestion) {
      const submitted = await this.ports.proposals.submit(
        ctx,
        toProposal(projectId, candidate, 'question'),
      );
      if (!submitted.ok) return submitted;
    }
    return ok({
      submitted: candidates.proposals.length + candidates.demotedToQuestion.length,
      demotedToQuestion: candidates.demotedToQuestion.length,
    });
  }

  async queueCards(
    ctx: UseCaseContext,
    acceptedRevisionIds: readonly string[],
  ): Promise<Result<number, AppError>> {
    if (acceptedRevisionIds.length === 0) return ok(0);
    return this.ports.cards.queue(ctx, acceptedRevisionIds);
  }

  private async requireStudyProject(tx: Tx, slug: string): Promise<Result<ParaProject, AppError>> {
    const found = await this.ports.projects.getBySlug(tx, slug);
    if (!found.ok) return found;
    if (found.value === null) {
      return err(appError('not_found', 'project not found', { slug }));
    }
    if (found.value.template !== 'study') {
      return err(appError('precondition_failed', 'project is not a study project', { slug }));
    }
    const provider = assertStudyProvider(found.value);
    if (!provider.ok) return provider;
    return ok(found.value);
  }
}
