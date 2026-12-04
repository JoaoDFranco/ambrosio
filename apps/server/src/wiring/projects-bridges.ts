// SPDX-License-Identifier: Apache-2.0
// Bridges of the projects context: the run count behind the work-in-progress warning, the study
// book in the library, study proposals into the knowledge service and the two model-written
// pieces of a project, the rolling summary and the teacher's answer.

import type { UseCaseContext } from '@ambrosio/app-kit';
import type { KnowledgeService, LibraryService, ProposalCandidate } from '@ambrosio/app-knowledge';
import type { ModelRouterService } from '@ambrosio/app-platform';
import type {
  ActiveRunCounter,
  RollingSummaryDrafter,
  StudyBookPort,
  StudyBookRevision,
  StudyProposal,
  StudyProposalSink,
  StudyTeacherPort,
  TeacherAnswer,
  TeacherTurnRequest,
} from '@ambrosio/app-projects';
import type { RunService } from '@ambrosio/app-work';
import { isImplementationWorkflowKey } from '@ambrosio/domain-work';
import { ok, type Result } from '@ambrosio/kernel';
import { validate, type Classification } from '@ambrosio/schemas';
import { Type } from '@sinclair/typebox';

import { backgroundJob, callProvider } from './bridge-call.js';

export const ROLLING_SUMMARY_JOB_TYPE = 'projects.rolling_summary';
export const STUDY_TEACHER_JOB_TYPE = 'projects.study_teacher';

const RollingSummaryOutputSchema = Type.Object(
  { summary: Type.String({ minLength: 1 }) },
  { additionalProperties: false },
);

const TeacherOutputSchema = Type.Object(
  { text: Type.String({ minLength: 1 }), citations: Type.Array(Type.String({ minLength: 1 })) },
  { additionalProperties: false },
);

/** Runs that are still in flight; a finished run no longer counts as work in progress. */
const ACTIVE_RUN_STATES = ['queued', 'running', 'waiting_gate'] as const;

/**
 * Counts the feature runs that are queued, running or waiting at a gate, for the work-in-progress
 * warning. A feature run is a run of an implementation workflow.
 */
export class FeatureRunCounter implements ActiveRunCounter {
  private readonly runs: Pick<RunService, 'list'>;

  constructor(runs: Pick<RunService, 'list'>) {
    this.runs = runs;
  }

  async countActiveFeatureRuns(ctx: UseCaseContext): Promise<Result<number>> {
    const listed = await callProvider('the active run listing', () =>
      this.runs.list(ctx, { statuses: ACTIVE_RUN_STATES }),
    );
    if (!listed.ok) {
      return listed;
    }
    return ok(listed.value.filter((run) => isImplementationWorkflowKey(run.workflowKey)).length);
  }
}

/** The resolved margin questions of a study book, which the library does not track on its own. */
export interface ResolvedThreadSource {
  resolvedThreads(ctx: UseCaseContext, slug: string): ReturnType<StudyBookPort['resolvedThreads']>;
}

/**
 * Reads and writes study books in the library. A save keeps the shelf, collections, tags and kind
 * the book already declares and writes against the revision the caller loaded, so a stale
 * revision fails in the library and never overwrites newer text.
 */
export class LibraryStudyBook implements StudyBookPort {
  private readonly library: Pick<LibraryService, 'get' | 'save'>;
  private readonly threads: ResolvedThreadSource;

  constructor(library: Pick<LibraryService, 'get' | 'save'>, threads: ResolvedThreadSource) {
    this.library = library;
    this.threads = threads;
  }

  async load(ctx: UseCaseContext, slug: string): Promise<Result<StudyBookRevision>> {
    const loaded = await callProvider('the study book read', () => this.library.get(ctx, slug));
    if (!loaded.ok) {
      return loaded;
    }
    return ok({ book: loaded.value.ast, rev: loaded.value.rev });
  }

  async save(
    ctx: UseCaseContext,
    slug: string,
    book: Parameters<StudyBookPort['save']>[2],
    baseRev: number,
  ): Promise<Result<{ readonly rev: number }>> {
    const saved = await callProvider('the study book save', () =>
      this.library.save(ctx, {
        slug,
        shelf: book.frontmatter.shelf,
        collections: book.frontmatter.collections,
        tags: book.frontmatter.tags,
        bookKind: book.frontmatter.book_kind,
        ast: book,
        expectedRev: baseRev,
      }),
    );
    if (!saved.ok) {
      return saved;
    }
    return ok({ rev: saved.value.rev });
  }

  resolvedThreads(ctx: UseCaseContext, slug: string): ReturnType<StudyBookPort['resolvedThreads']> {
    return callProvider('the resolved study threads', () =>
      this.threads.resolvedThreads(ctx, slug),
    );
  }
}

/**
 * Builds the knowledge proposal a study insight stands for: its title, assertion and evidence
 * quotes. The mapping is deterministic and does no I/O.
 */
export interface StudyProposalCandidates {
  candidateFor(ctx: UseCaseContext, proposal: StudyProposal): Result<ProposalCandidate>;
}

/** Submits study proposals through the knowledge service; nothing reaches the brain unreviewed. */
export class KnowledgeStudyProposals implements StudyProposalSink {
  private readonly knowledge: Pick<KnowledgeService, 'propose'>;
  private readonly candidates: StudyProposalCandidates;

  constructor(knowledge: Pick<KnowledgeService, 'propose'>, candidates: StudyProposalCandidates) {
    this.knowledge = knowledge;
    this.candidates = candidates;
  }

  async submit(ctx: UseCaseContext, proposal: StudyProposal): Promise<Result<void>> {
    const candidate = this.candidates.candidateFor(ctx, proposal);
    if (!candidate.ok) {
      return candidate;
    }
    const proposed = await callProvider('the study proposal', () =>
      this.knowledge.propose(ctx, candidate.value),
    );
    if (!proposed.ok) {
      return proposed;
    }
    return ok(undefined);
  }
}

/** Limits the project jobs run under; the workspace context arrives with each call. */
export type ProjectJobScope = {
  readonly budgetWindow: string;
  readonly containsCode: boolean;
  readonly classification: Classification;
};

type ProjectRouter = Pick<ModelRouterService, 'run'>;

/** Drafts the rolling summary of a feature hub on the router's background lane. */
export class RouterRollingSummaryDrafter implements RollingSummaryDrafter {
  private readonly router: ProjectRouter;
  private readonly scope: ProjectJobScope;

  constructor(router: ProjectRouter, scope: ProjectJobScope) {
    this.router = router;
    this.scope = scope;
  }

  async draft(
    ctx: UseCaseContext,
    snapshot: Parameters<RollingSummaryDrafter['draft']>[1],
  ): Promise<Result<string>> {
    const ran = await callProvider('the rolling summary call', () =>
      this.router.run(
        ctx,
        backgroundJob(
          { ctx, budgetWindow: this.scope.budgetWindow, containsCode: this.scope.containsCode },
          {
            jobType: ROLLING_SUMMARY_JOB_TYPE,
            classification: this.scope.classification,
            input: snapshot,
          },
        ),
      ),
    );
    if (!ran.ok) {
      return ran;
    }
    const output = validate(RollingSummaryOutputSchema, ran.value.output);
    if (!output.ok) {
      return output;
    }
    return ok(output.value.summary);
  }
}

/** Answers a study question on the router's interactive lane; the user is waiting on it. */
export class RouterStudyTeacher implements StudyTeacherPort {
  private readonly router: ProjectRouter;
  private readonly scope: ProjectJobScope;

  constructor(router: ProjectRouter, scope: ProjectJobScope) {
    this.router = router;
    this.scope = scope;
  }

  async answer(ctx: UseCaseContext, request: TeacherTurnRequest): Promise<Result<TeacherAnswer>> {
    const ran = await callProvider('the study teacher call', () =>
      this.router.run(ctx, {
        lane: 'interactive',
        jobType: STUDY_TEACHER_JOB_TYPE,
        input: request,
        classification: this.scope.classification,
        containsCode: this.scope.containsCode,
        budgetWindow: this.scope.budgetWindow,
      }),
    );
    if (!ran.ok) {
      return ran;
    }
    return validate(TeacherOutputSchema, ran.value.output);
  }
}

export type ProjectsBridgeDeps = {
  readonly runs: Pick<RunService, 'list'>;
  readonly library: Pick<LibraryService, 'get' | 'save'>;
  readonly threads: ResolvedThreadSource;
  readonly knowledge: Pick<KnowledgeService, 'propose'>;
  readonly studyCandidates: StudyProposalCandidates;
  readonly router: ProjectRouter;
  readonly jobScope: ProjectJobScope;
};

export type ProjectsBridges = {
  readonly activeRuns: ActiveRunCounter;
  readonly studyBooks: StudyBookPort;
  readonly studyProposals: StudyProposalSink;
  readonly rollingSummaries: RollingSummaryDrafter;
  readonly studyTeacher: StudyTeacherPort;
};

export function createProjectsBridges(deps: ProjectsBridgeDeps): ProjectsBridges {
  return {
    activeRuns: new FeatureRunCounter(deps.runs),
    studyBooks: new LibraryStudyBook(deps.library, deps.threads),
    studyProposals: new KnowledgeStudyProposals(deps.knowledge, deps.studyCandidates),
    rollingSummaries: new RouterRollingSummaryDrafter(deps.router, deps.jobScope),
    studyTeacher: new RouterStudyTeacher(deps.router, deps.jobScope),
  };
}
