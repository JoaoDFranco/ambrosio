// SPDX-License-Identifier: Apache-2.0
// In-memory fakes for the study ports and the workspace initialisation ports.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import type { BookAst } from '@ambrosio/book-compiler';
import type { ResolvedThread, RootIndexEntry, StudyTask } from '@ambrosio/domain-projects';

import type {
  CardScheduler,
  StudyBookPort,
  StudyBookRevision,
  StudyProposal,
  StudyProposalSink,
  StudyTaskRepository,
  StudyTeacherPort,
  TeacherAnswer,
  TeacherTurnRequest,
} from '../ports/study';
import type {
  LocalRepoScanner,
  RepoScan,
  RootIndexSource,
  WorkspaceRootWriter,
} from '../ports/workspace-init';

export class InMemoryStudyTaskRepository implements StudyTaskRepository {
  readonly tasks = new Map<string, StudyTask>();

  insert(_tx: Tx, task: StudyTask): Promise<Result<void>> {
    this.tasks.set(task.id, task);
    return Promise.resolve(ok(undefined));
  }

  get(_tx: Tx, taskId: string): Promise<Result<StudyTask | null>> {
    return Promise.resolve(ok(this.tasks.get(taskId) ?? null));
  }

  update(_tx: Tx, task: StudyTask): Promise<Result<void>> {
    this.tasks.set(task.id, task);
    return Promise.resolve(ok(undefined));
  }

  listByProject(_tx: Tx, projectId: string): Promise<Result<readonly StudyTask[]>> {
    return Promise.resolve(
      ok([...this.tasks.values()].filter((task) => task.projectId === projectId)),
    );
  }
}

export class InMemoryStudyBook implements StudyBookPort {
  current: StudyBookRevision;
  threads: readonly ResolvedThread[] = [];

  constructor(book: BookAst, rev = 1) {
    this.current = { book, rev };
  }

  load(): Promise<Result<StudyBookRevision>> {
    return Promise.resolve(ok(this.current));
  }

  save(
    _ctx: UseCaseContext,
    _slug: string,
    book: BookAst,
    baseRev: number,
  ): Promise<Result<{ readonly rev: number }>> {
    if (baseRev !== this.current.rev) {
      return Promise.resolve(
        err(appError('base_revision_changed', 'the study book changed since it was read')),
      );
    }
    this.current = { book, rev: this.current.rev + 1 };
    return Promise.resolve(ok({ rev: this.current.rev }));
  }

  resolvedThreads(): Promise<Result<readonly ResolvedThread[]>> {
    return Promise.resolve(ok(this.threads));
  }
}

export class ScriptedTeacher implements StudyTeacherPort {
  answerValue: TeacherAnswer = { text: '', citations: [] };
  readonly requests: TeacherTurnRequest[] = [];

  answer(_ctx: UseCaseContext, request: TeacherTurnRequest): Promise<Result<TeacherAnswer>> {
    this.requests.push(request);
    return Promise.resolve(ok(this.answerValue));
  }
}

export class RecordingProposalSink implements StudyProposalSink {
  readonly submitted: StudyProposal[] = [];

  submit(_ctx: UseCaseContext, proposal: StudyProposal): Promise<Result<void>> {
    this.submitted.push(proposal);
    return Promise.resolve(ok(undefined));
  }
}

export class RecordingCardScheduler implements CardScheduler {
  readonly queued: (readonly string[])[] = [];

  queue(_ctx: UseCaseContext, unitRevisionIds: readonly string[]): Promise<Result<number>> {
    this.queued.push(unitRevisionIds);
    return Promise.resolve(ok(unitRevisionIds.length));
  }
}

export class StubRepoScanner implements LocalRepoScanner {
  scanValue: RepoScan = { repos: [], brainDumpTopics: [] };
  calls = 0;

  scan(): Promise<Result<RepoScan>> {
    this.calls += 1;
    return Promise.resolve(ok(this.scanValue));
  }
}

export class StaticRootIndexSource implements RootIndexSource {
  entriesValue: readonly RootIndexEntry[];

  constructor(entries: readonly RootIndexEntry[] = []) {
    this.entriesValue = entries;
  }

  entries(): Promise<Result<readonly RootIndexEntry[]>> {
    return Promise.resolve(ok(this.entriesValue));
  }
}

export class RecordingRootWriter implements WorkspaceRootWriter {
  readonly writes: string[] = [];

  writeRootIndex(_ctx: UseCaseContext, markdown: string): Promise<Result<void>> {
    this.writes.push(markdown);
    return Promise.resolve(ok(undefined));
  }
}
