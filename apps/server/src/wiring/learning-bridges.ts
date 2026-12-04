// SPDX-License-Identifier: Apache-2.0
// Bridges of the learning context: background model jobs through the router and digest drafts
// through the outbox. Each method makes one provider call and passes errors through unchanged.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type {
  KnowledgeService,
  ProposalCandidate,
  ValidatedProposalPipeline,
} from '@ambrosio/app-knowledge';
import type {
  ModelJobRequest,
  ModelJobs,
  OutboxDraftInput,
  OutboxDrafts,
  ProposalSink,
  StudyItemRequest,
  StudyItems,
  SubmittedProposalRecord,
} from '@ambrosio/app-learning';
import type { ModelRouterService } from '@ambrosio/app-platform';
import type { AppError, Result } from '@ambrosio/kernel';
import { appError, err, ok } from '@ambrosio/kernel';
import type { Classification } from '@ambrosio/schemas';

import { backgroundJob, callProvider } from './bridge-call.js';

/** The outbox's drafting call; the outbox service satisfies it directly. */
export interface OutboxDrafter {
  draft(
    ctx: UseCaseContext,
    input: {
      readonly destination: OutboxDraftInput['destination'];
      readonly text: string;
      readonly blocks: null;
      readonly source: OutboxDraftInput['source'];
    },
  ): Promise<Result<{ readonly id: string }>>;
}

/** Limits every learning job runs under; the workspace context arrives with each call. */
export type LearningJobScope = {
  readonly budgetWindow: string;
  readonly containsCode: boolean;
  readonly classification: Classification;
};

/** Runs a learning job on the router's background lane. */
export class RouterLearningModelJobs implements ModelJobs {
  private readonly router: Pick<ModelRouterService, 'run'>;
  private readonly scope: LearningJobScope;

  constructor(router: Pick<ModelRouterService, 'run'>, scope: LearningJobScope) {
    this.router = router;
    this.scope = scope;
  }

  async run(ctx: UseCaseContext, request: ModelJobRequest): Promise<Result<unknown, AppError>> {
    const ran = await callProvider('the learning model job', () =>
      this.router.run(
        ctx,
        backgroundJob(
          { ctx, budgetWindow: this.scope.budgetWindow, containsCode: this.scope.containsCode },
          {
            jobType: request.job,
            classification: this.scope.classification,
            input: request.input,
            params: { inputHash: request.inputHash },
          },
        ),
      ),
    );
    if (!ran.ok) {
      return ran;
    }
    return ok(ran.value.output);
  }
}

/**
 * Creates an outbox draft for a digest. The outbox keeps its own transaction, so the caller's
 * transaction is not used; sending and approval stay with the outbox service.
 */
export class OutboxDraftBridge implements OutboxDrafts {
  private readonly outbox: OutboxDrafter;

  constructor(outbox: OutboxDrafter) {
    this.outbox = outbox;
  }

  async createDraft(
    _tx: Tx,
    ctx: UseCaseContext,
    input: OutboxDraftInput,
  ): Promise<Result<{ readonly draftId: string }, AppError>> {
    const drafted = await callProvider('the outbox draft', () =>
      this.outbox.draft(ctx, {
        destination: input.destination,
        text: input.text,
        blocks: null,
        source: input.source,
      }),
    );
    if (!drafted.ok) {
      return drafted;
    }
    return ok({ draftId: drafted.value.id });
  }
}

/**
 * Adds one item to the study plan. The study service only recommends and transitions items, so
 * the container supplies the planner that creates an item from a digest's suggestion.
 */
export interface StudyPlanner {
  addItem(ctx: UseCaseContext, input: StudyItemRequest): Promise<Result<{ readonly id: string }>>;
}

/** Adds a digest-suggested study item through the study planner. */
export class StudyItemBridge implements StudyItems {
  private readonly planner: StudyPlanner;

  constructor(planner: StudyPlanner) {
    this.planner = planner;
  }

  async add(
    _tx: Tx,
    ctx: UseCaseContext,
    input: StudyItemRequest,
  ): Promise<Result<{ readonly studyItemId: string }, AppError>> {
    const added = await callProvider('the study item', () => this.planner.addItem(ctx, input));
    if (!added.ok) {
      return added;
    }
    return ok({ studyItemId: added.value.id });
  }
}

type SubmitInput = Parameters<ProposalSink['submit']>[2];
type DecideInput = Parameters<ProposalSink['decide']>[2];
type BagReferenceIntent = Extract<SubmitInput['intent'], { readonly kind: 'bag_reference' }>;
type TableIntent = Exclude<SubmitInput['intent'], BagReferenceIntent>;

/**
 * Builds the proposal candidate a learning intent stands for: its statement, evidence quotes and
 * hashes. The mapping is deterministic and does no I/O, so it is a mapper and not a provider.
 */
export interface ProposalCandidateBuilder {
  candidateFor(
    ctx: UseCaseContext,
    input: { readonly intent: TableIntent; readonly origin: SubmitInput['origin'] },
  ): Result<ProposalCandidate>;
}

/** Records a bag reference suggestion with the bag service, which owns reference writes. */
export interface BagReferenceRecorder {
  record(
    ctx: UseCaseContext,
    input: { readonly intent: BagReferenceIntent; readonly origin: SubmitInput['origin'] },
  ): Promise<Result<{ readonly id: string }>>;
}

export type ValidatedProposalSinkDeps = {
  readonly pipeline: Pick<ValidatedProposalPipeline, 'submit'>;
  readonly knowledge: Pick<KnowledgeService, 'decideProposal'>;
  readonly candidates: ProposalCandidateBuilder;
  readonly bagReferences: BagReferenceRecorder;
};

/**
 * Feeds learning proposals into the validated proposal pipeline, the only way into the proposal
 * table; a bag reference goes to the bag service instead. A decision goes to the knowledge
 * service, which accepts only with an approval bound to the exact proposal; the sink never holds
 * one, so an accept fails closed there. The providers keep their own transactions, so the
 * caller's is not used.
 */
export class ValidatedProposalSink implements ProposalSink {
  private readonly deps: ValidatedProposalSinkDeps;

  constructor(deps: ValidatedProposalSinkDeps) {
    this.deps = deps;
  }

  async submit(
    _tx: Tx,
    ctx: UseCaseContext,
    input: SubmitInput,
  ): Promise<Result<SubmittedProposalRecord, AppError>> {
    const { intent, origin } = input;
    if (intent.kind === 'bag_reference') {
      const recorded = await callProvider('the bag reference', () =>
        this.deps.bagReferences.record(ctx, { intent, origin }),
      );
      if (!recorded.ok) {
        return recorded;
      }
      return ok({ proposalId: recorded.value.id, intent, origin, route: 'bag_service' });
    }
    const candidate = this.deps.candidates.candidateFor(ctx, { intent, origin });
    if (!candidate.ok) {
      return candidate;
    }
    const submitted = await callProvider('the proposal submission', () =>
      this.deps.pipeline.submit(ctx, candidate.value),
    );
    if (!submitted.ok) {
      return submitted;
    }
    const outcome = submitted.value;
    switch (outcome.status) {
      case 'staged':
        return ok({ proposalId: outcome.proposalId, intent, origin, route: 'proposal_table' });
      case 'discarded':
        return err(
          appError('validation_failed', 'the proposal failed validation and was discarded', {
            reason: 'proposal_discarded',
            reasons: outcome.reasons,
          }),
        );
      case 'noop':
        return err(
          appError('conflict', 'the proposal changes nothing that is already known', {
            reason: 'proposal_noop',
          }),
        );
    }
  }

  async decide(_tx: Tx, ctx: UseCaseContext, input: DecideInput): Promise<Result<void, AppError>> {
    const decided = await callProvider('the proposal decision', () =>
      this.deps.knowledge.decideProposal(ctx, input.proposalId, { kind: input.decision }),
    );
    if (!decided.ok) {
      return decided;
    }
    return ok(undefined);
  }
}

export type LearningBridgeDeps = {
  readonly router: Pick<ModelRouterService, 'run'>;
  readonly jobScope: LearningJobScope;
  readonly outbox: OutboxDrafter;
  readonly planner: StudyPlanner;
  readonly proposals: ValidatedProposalSinkDeps;
};

export type LearningBridges = {
  readonly modelJobs: ModelJobs;
  readonly outboxDrafts: OutboxDrafts;
  readonly studyItems: StudyItems;
  readonly proposals: ProposalSink;
};

export function createLearningBridges(deps: LearningBridgeDeps): LearningBridges {
  return {
    modelJobs: new RouterLearningModelJobs(deps.router, deps.jobScope),
    outboxDrafts: new OutboxDraftBridge(deps.outbox),
    studyItems: new StudyItemBridge(deps.planner),
    proposals: new ValidatedProposalSink(deps.proposals),
  };
}
