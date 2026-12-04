// SPDX-License-Identifier: Apache-2.0
// Retrospective lifecycle: start on work item close, model job, proposals and human decision.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  appError,
  assertNever,
  createEvent,
  hashPayload,
  type AppError,
  type Result,
  err,
  ok,
} from '@ambrosio/kernel';
import {
  addHumanReflection,
  computePlanDeviations,
  detectIntakeMisses,
  planEditSignals,
  RETRO_PROPOSAL_KINDS,
  shouldStartRetrospective,
  validateRetrospective,
  validateRetroProposal,
  type FollowUpDraft,
  type IntakeMiss,
  type Retrospective,
  type RetroProposalIntent,
  type StandardRetroProposalIntent,
} from '@ambrosio/domain-learning';
import { RESOURCE_KINDS, type StudyCandidate } from '@ambrosio/domain-learning';
import type { ContextManifest } from '@ambrosio/schemas';

import type {
  LearningPorts,
  RetrospectiveDecisionInput,
  RetrospectiveGapsEnvelope,
  RetrospectiveInputs,
  RetrospectiveModelOutput,
  StoredRetrospective,
} from './ports/learning';

import { isHumanActorId } from './study';

export type { LearningPorts } from './ports/learning';

export type OnWorkItemClosedInput = {
  readonly workItemId: string;
  readonly state: string;
};

class ProposalSubmitFailed extends Error {
  readonly appError: AppError;

  constructor(appError: AppError) {
    super(appError.message);
    this.appError = appError;
  }
}

const RESOURCE_KIND_SET: ReadonlySet<string> = new Set(RESOURCE_KINDS);
const RETRO_PROPOSAL_KIND_SET: ReadonlySet<string> = new Set(RETRO_PROPOSAL_KINDS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readStringArray(value: unknown, field: string): Result<readonly string[], AppError> {
  if (!Array.isArray(value)) {
    return err(appError('validation_failed', `model output field ${field} must be an array`));
  }
  const items: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') {
      return err(
        appError('validation_failed', `model output field ${field} must contain only strings`),
      );
    }
    items.push(entry);
  }
  return ok(items);
}

function requireStringFields(
  entry: Record<string, unknown>,
  fields: readonly string[],
): Result<Record<string, string>, AppError> {
  const picked: Record<string, string> = {};
  for (const field of fields) {
    const candidate = entry[field];
    if (typeof candidate !== 'string') {
      return err(
        appError('validation_failed', `model output proposal requires string field ${field}`, {
          kind: String(entry.kind),
        }),
      );
    }
    picked[field] = candidate;
  }
  return ok(picked);
}

/** Checks the model proposal shape field by field; the content rules live in the domain. */
function parseProposalIntent(entry: unknown): Result<RetroProposalIntent, AppError> {
  if (!isRecord(entry) || typeof entry.kind !== 'string') {
    return err(appError('validation_failed', 'model output proposal must be an object with kind'));
  }
  const kind = entry.kind;
  if (!RETRO_PROPOSAL_KIND_SET.has(kind)) {
    return err(
      appError('validation_failed', 'model output proposal has an unknown kind', { kind }),
    );
  }
  if (kind === 'bag_reference') {
    const fields = requireStringFields(entry, ['bag', 'statement']);
    if (!fields.ok) {
      return fields;
    }
    return ok({
      kind: 'bag_reference',
      bag: fields.value.bag ?? '',
      statement: fields.value.statement ?? '',
    });
  }
  if (kind === 'skill_delta' || kind === 'rubric_delta') {
    const fields = requireStringFields(entry, ['target', 'currentVersion', 'proposedVersion']);
    if (!fields.ok) {
      return fields;
    }
    return ok({
      kind,
      target: fields.value.target ?? '',
      currentVersion: fields.value.currentVersion ?? '',
      proposedVersion: fields.value.proposedVersion ?? '',
    });
  }
  const fields = requireStringFields(entry, ['target', 'rationale']);
  if (!fields.ok) {
    return fields;
  }
  return ok({
    kind: kind as StandardRetroProposalIntent['kind'],
    target: fields.value.target ?? '',
    rationale: fields.value.rationale ?? '',
  });
}

function parseRetrospectiveModelOutput(value: unknown): Result<RetrospectiveModelOutput, AppError> {
  if (!isRecord(value)) {
    return err(appError('validation_failed', 'model output must be an object'));
  }
  if (typeof value.summary !== 'string') {
    return err(appError('validation_failed', 'model output summary must be a string'));
  }
  const knowledgeUsed = readStringArray(value.knowledgeUsed, 'knowledgeUsed');
  if (!knowledgeUsed.ok) {
    return knowledgeUsed;
  }
  const knowledgeMissing = readStringArray(value.knowledgeMissing, 'knowledgeMissing');
  if (!knowledgeMissing.ok) {
    return knowledgeMissing;
  }
  const gaps = readStringArray(value.gaps, 'gaps');
  if (!gaps.ok) {
    return gaps;
  }
  if (!Array.isArray(value.proposals)) {
    return err(appError('validation_failed', 'model output proposals must be an array'));
  }
  const proposals: RetroProposalIntent[] = [];
  for (const entry of value.proposals) {
    const proposal = parseProposalIntent(entry);
    if (!proposal.ok) {
      return proposal;
    }
    proposals.push(proposal.value);
  }
  if (!Array.isArray(value.studyPlanItems)) {
    return err(appError('validation_failed', 'model output studyPlanItems must be an array'));
  }
  const studyPlanItems: StudyCandidate[] = [];
  for (const entry of value.studyPlanItems) {
    if (!isRecord(entry)) {
      return err(
        appError('validation_failed', 'model output studyPlanItems entry must be an object'),
      );
    }
    if (typeof entry.topicId !== 'string' || typeof entry.ref !== 'string') {
      return err(
        appError('validation_failed', 'studyPlanItems entry requires topicId and ref strings'),
      );
    }
    if (typeof entry.resourceKind !== 'string' || !RESOURCE_KIND_SET.has(entry.resourceKind)) {
      return err(appError('validation_failed', 'studyPlanItems entry has invalid resourceKind'));
    }
    if (typeof entry.reason !== 'string') {
      return err(appError('validation_failed', 'studyPlanItems entry requires reason string'));
    }
    studyPlanItems.push({
      topicId: entry.topicId,
      resourceKind: entry.resourceKind as StudyCandidate['resourceKind'],
      ref: entry.ref,
      reason: entry.reason,
    });
  }
  if (!Array.isArray(value.followUpDrafts)) {
    return err(appError('validation_failed', 'model output followUpDrafts must be an array'));
  }
  const followUpDrafts: FollowUpDraft[] = [];
  for (const entry of value.followUpDrafts) {
    if (
      !isRecord(entry) ||
      typeof entry.id !== 'string' ||
      typeof entry.title !== 'string' ||
      typeof entry.reason !== 'string'
    ) {
      return err(
        appError(
          'validation_failed',
          'model output followUpDrafts entry requires id, title and reason strings',
        ),
      );
    }
    followUpDrafts.push({ id: entry.id, title: entry.title, reason: entry.reason });
  }
  return ok({
    summary: value.summary,
    knowledgeUsed: knowledgeUsed.value,
    knowledgeMissing: knowledgeMissing.value,
    gaps: gaps.value,
    proposals,
    studyPlanItems,
    followUpDrafts,
  });
}

function unitRefsFromManifests(manifests: readonly ContextManifest[]): ReadonlySet<string> {
  const refs = new Set<string>();
  for (const manifest of manifests) {
    for (const item of manifest.items) {
      if (item.type === 'ku') {
        refs.add(item.ref);
      }
    }
  }
  return refs;
}

function validateKnowledgeUsedAgainstManifests(
  knowledgeUsed: readonly string[],
  manifests: readonly ContextManifest[],
): Result<void, AppError> {
  const allowed = unitRefsFromManifests(manifests);
  for (const ref of knowledgeUsed) {
    if (!allowed.has(ref)) {
      return err(
        appError('validation_failed', 'knowledgeUsed entry is not present in context manifests', {
          ref,
        }),
      );
    }
  }
  return ok(undefined);
}

function intakeMissToProposal(miss: IntakeMiss): RetroProposalIntent {
  switch (miss.hint) {
    case 'source':
      return {
        kind: 'doc_correction',
        target: miss.sourceId,
        rationale: `Intake miss: answer ${miss.answerId} was already in readable source ${miss.sourceId}`,
      };
    case 'search':
      return {
        kind: 'flavour_delta',
        target: 'search.profile',
        rationale: `Intake miss: answer ${miss.answerId} was already discoverable via search`,
      };
    case 'skill':
      return {
        kind: 'eval_case',
        target: miss.sourceId,
        rationale: `Intake miss: answer ${miss.answerId} was already covered by skill ${miss.sourceId}`,
      };
    default:
      return assertNever(miss.hint);
  }
}

function toDomainRetrospective(row: StoredRetrospective): Retrospective {
  const status = row.status === 'failed' ? 'draft' : row.status;
  return {
    id: row.id,
    workItemId: row.workItemId,
    summary: row.summary,
    deviations: row.deviations,
    knowledgeUsed: row.gaps.knowledgeUsed,
    knowledgeMissing: row.gaps.knowledgeMissing,
    gaps: row.gaps.gapQuestions,
    proposalIds: row.proposalIds,
    studyItemIds: row.studyItemIds,
    followUpDrafts: row.gaps.followUpDrafts,
    humanReflections: row.gaps.humanReflections,
    status,
  };
}

function mergeGaps(
  base: RetrospectiveGapsEnvelope,
  patch: Partial<RetrospectiveGapsEnvelope>,
): RetrospectiveGapsEnvelope {
  return {
    knowledgeUsed: patch.knowledgeUsed ?? base.knowledgeUsed,
    knowledgeMissing: patch.knowledgeMissing ?? base.knowledgeMissing,
    gapQuestions: patch.gapQuestions ?? base.gapQuestions,
    followUpDrafts: patch.followUpDrafts ?? base.followUpDrafts,
    humanReflections: patch.humanReflections ?? base.humanReflections,
    jobError: patch.jobError ?? base.jobError,
  };
}

function buildAllProposalIntents(
  parsed: RetrospectiveModelOutput,
  inputs: RetrospectiveInputs,
): RetroProposalIntent[] {
  const allIntents: RetroProposalIntent[] = [...parsed.proposals];
  for (const miss of detectIntakeMisses(inputs.intakeAnswers, inputs.readableSources)) {
    allIntents.push(intakeMissToProposal(miss));
  }
  for (const bagCandidate of planEditSignals(inputs.planEditDiffs, inputs.workKind)) {
    allIntents.push(bagCandidate);
  }
  return allIntents;
}

function validateAllProposalIntents(
  intents: readonly RetroProposalIntent[],
): Result<void, AppError> {
  for (const intent of intents) {
    const routeCheck = validateRetroProposal(intent);
    if (!routeCheck.ok) {
      return routeCheck;
    }
  }
  return ok(undefined);
}

export class RetrospectiveService {
  private readonly clock: AppDeps['clock'];
  private readonly ids: AppDeps['ids'];
  private readonly uow: AppDeps['uow'];
  private readonly events: AppDeps['events'];
  private readonly ports: LearningPorts;

  constructor(deps: AppDeps, ports: LearningPorts) {
    this.clock = deps.clock;
    this.ids = deps.ids;
    this.uow = deps.uow;
    this.events = deps.events;
    this.ports = ports;
  }

  async onWorkItemClosed(
    ctx: UseCaseContext,
    input: OnWorkItemClosedInput,
  ): Promise<Result<StoredRetrospective | null, AppError>> {
    if (!shouldStartRetrospective(input.state)) {
      return ok(null);
    }
    const started = await this.uow.run(async (tx) => {
      const id = this.ids.next();
      const placeholder: StoredRetrospective = {
        id,
        workspaceId: ctx.workspaceId,
        workItemId: input.workItemId,
        summary: '',
        deviations: [],
        gaps: {
          knowledgeUsed: [],
          knowledgeMissing: [],
          gapQuestions: [],
          followUpDrafts: [],
          humanReflections: [],
          jobError: null,
        },
        proposalIds: [],
        studyItemIds: [],
        status: 'draft',
        decided: false,
      };
      return this.ports.repo.startRetrospectiveIfAbsent(tx, placeholder);
    });
    if (!started.ok) {
      return started;
    }
    if (!started.value.created) {
      return ok(started.value.row);
    }
    const retrospectiveId = started.value.row.id;
    try {
      return await this.runRetrospectiveJob(ctx, retrospectiveId);
    } catch (error) {
      // An unexpected throw must not leave the placeholder in draft forever.
      const message = error instanceof Error ? error.message : 'retrospective job crashed';
      await this.failRetrospective(ctx, retrospectiveId, message).catch(() => undefined);
      throw error;
    }
  }

  async runRetrospectiveJob(
    ctx: UseCaseContext,
    retrospectiveId: string,
  ): Promise<Result<StoredRetrospective, AppError>> {
    const prep = await this.uow.read(async (tx) => {
      const loaded = await this.ports.repo.getRetrospective(tx, ctx.workspaceId, retrospectiveId);
      if (!loaded.ok) {
        return loaded;
      }
      if (loaded.value === null) {
        return err(appError('not_found', 'retrospective not found'));
      }
      const row = loaded.value;
      const inputs = await this.ports.sources.loadRetrospectiveInputs(tx, ctx, row.workItemId);
      if (!inputs.ok) {
        return inputs;
      }
      const deviationsResult = computePlanDeviations(
        inputs.value.approvedPlan,
        inputs.value.executedSteps,
        inputs.value.planAmendments,
      );
      if (!deviationsResult.ok) {
        return deviationsResult;
      }
      return ok({ row, inputs: inputs.value, deviations: deviationsResult.value });
    });

    if (!prep.ok) {
      const failure = await this.failRetrospective(ctx, retrospectiveId, prep.error.message);
      if (!failure.ok) {
        return failure;
      }
      return prep;
    }

    const { row, inputs, deviations } = prep.value;
    const jobInput = {
      workItemId: row.workItemId,
      ticketSpec: inputs.ticketSpec,
      runLogs: inputs.runLogs,
      notes: inputs.notes,
      findingsAndVerdicts: inputs.findingsAndVerdicts,
      reviewRoundCount: inputs.reviewRoundCount,
      ciFailures: inputs.ciFailures,
      contextManifests: inputs.contextManifests,
    };
    const inputHash = hashPayload(jobInput);

    const modelResult = await this.ports.modelJobs.run(ctx, {
      job: 'retrospective',
      input: jobInput,
      inputHash,
    });
    if (!modelResult.ok) {
      const failed = await this.failRetrospective(ctx, retrospectiveId, modelResult.error.message);
      if (!failed.ok) {
        return failed;
      }
      return ok(failed.value);
    }

    const parsedResult = parseRetrospectiveModelOutput(modelResult.value);
    if (!parsedResult.ok) {
      const failed = await this.failRetrospective(ctx, retrospectiveId, parsedResult.error.message);
      if (!failed.ok) {
        return failed;
      }
      return parsedResult;
    }
    const parsed = parsedResult.value;

    const manifestCheck = validateKnowledgeUsedAgainstManifests(
      parsed.knowledgeUsed,
      inputs.contextManifests,
    );
    if (!manifestCheck.ok) {
      const failed = await this.failRetrospective(
        ctx,
        retrospectiveId,
        manifestCheck.error.message,
      );
      if (!failed.ok) {
        return failed;
      }
      return manifestCheck;
    }

    const mappedDeviations = deviations.map((deviation) => ({
      kind: deviation.kind,
      stepId: deviation.stepId,
      reason: deviation.reason,
      fields: deviation.fields,
    }));

    const draft: Retrospective = {
      id: row.id,
      workItemId: row.workItemId,
      summary: parsed.summary,
      deviations: mappedDeviations,
      knowledgeUsed: parsed.knowledgeUsed,
      knowledgeMissing: parsed.knowledgeMissing,
      gaps: parsed.gaps,
      proposalIds: [],
      studyItemIds: [],
      followUpDrafts: parsed.followUpDrafts,
      humanReflections: [],
      status: 'in_review',
    };
    const validated = validateRetrospective(draft);
    if (!validated.ok) {
      const failed = await this.failRetrospective(ctx, retrospectiveId, validated.error.message);
      if (!failed.ok) {
        return failed;
      }
      return validated;
    }

    const allIntents = buildAllProposalIntents(parsed, inputs);
    const intentCheck = validateAllProposalIntents(allIntents);
    if (!intentCheck.ok) {
      const failed = await this.failRetrospective(ctx, retrospectiveId, intentCheck.error.message);
      if (!failed.ok) {
        return failed;
      }
      return intentCheck;
    }

    try {
      return await this.uow.run(async (tx) => {
        const fresh = await this.ports.repo.getRetrospective(tx, ctx.workspaceId, retrospectiveId);
        if (!fresh.ok) {
          return fresh;
        }
        if (fresh.value === null) {
          return err(appError('not_found', 'retrospective not found'));
        }
        const currentRow = fresh.value;

        const topics = await this.ports.repo.listTopics(tx, ctx.workspaceId);
        if (!topics.ok) {
          return topics;
        }
        const topicIds = new Set(topics.value.map((topic) => topic.id));
        for (const candidate of parsed.studyPlanItems) {
          if (!topicIds.has(candidate.topicId)) {
            const message = `studyPlanItems topic not found: ${candidate.topicId}`;
            await this.markFailed(tx, currentRow, message);
            return err(appError('validation_failed', message));
          }
          if (candidate.reason.trim().length === 0) {
            await this.markFailed(
              tx,
              currentRow,
              'studyPlanItems entry requires a non-empty reason',
            );
            return err(
              appError('validation_failed', 'studyPlanItems entry requires a non-empty reason'),
            );
          }
        }

        const proposalIds: string[] = [];
        for (const intent of allIntents) {
          const submitted = await this.ports.proposals.submit(tx, ctx, {
            intent,
            origin: 'machine',
          });
          if (!submitted.ok) {
            throw new ProposalSubmitFailed(submitted.error);
          }
          proposalIds.push(submitted.value.proposalId);
        }

        const studyItemIds: string[] = [];
        for (const candidate of parsed.studyPlanItems) {
          const itemId = this.ids.next();
          studyItemIds.push(itemId);
          await this.ports.repo.saveStudyItem(tx, {
            id: itemId,
            topicId: candidate.topicId,
            resourceKind: candidate.resourceKind,
            ref: candidate.ref,
            reason: candidate.reason,
            status: 'suggested',
          });
        }

        const completed: StoredRetrospective = {
          ...currentRow,
          summary: validated.value.summary,
          deviations: validated.value.deviations,
          proposalIds,
          studyItemIds,
          status: 'in_review',
          gaps: mergeGaps(currentRow.gaps, {
            knowledgeUsed: validated.value.knowledgeUsed,
            knowledgeMissing: validated.value.knowledgeMissing,
            gapQuestions: validated.value.gaps,
            followUpDrafts: validated.value.followUpDrafts,
            jobError: null,
          }),
        };
        await this.ports.repo.saveRetrospective(tx, completed);
        await this.events.append(tx, [
          createEvent(
            {
              type: 'retrospective.completed',
              aggregate: 'retrospective',
              aggregateId: completed.id,
              payload: { workItemId: completed.workItemId, proposalIds, studyItemIds },
              actor: ctx.actor,
            },
            this.clock,
          ),
        ]);
        return ok(completed);
      });
    } catch (error) {
      if (error instanceof ProposalSubmitFailed) {
        const failed = await this.failRetrospective(ctx, retrospectiveId, error.appError.message);
        if (!failed.ok) {
          return failed;
        }
        return err(error.appError);
      }
      throw error;
    }
  }

  async decide(
    ctx: UseCaseContext,
    retrospectiveId: string,
    input: RetrospectiveDecisionInput,
  ): Promise<Result<StoredRetrospective, AppError>> {
    if (!isHumanActorId(ctx.actor)) {
      return err(appError('forbidden', 'only a human may decide a retrospective'));
    }
    try {
      return await this.uow.run(async (tx) => {
        const loaded = await this.ports.repo.getRetrospective(tx, ctx.workspaceId, retrospectiveId);
        if (!loaded.ok) {
          return loaded;
        }
        if (loaded.value === null) {
          return err(appError('not_found', 'retrospective not found'));
        }
        if (loaded.value.decided) {
          return err(appError('conflict', 'retrospective already decided'));
        }
        if (loaded.value.status !== 'in_review') {
          return err(appError('precondition_failed', 'retrospective is not awaiting decision'));
        }

        // Validate everything before the first side effect so a rejected request changes nothing.
        const allowedProposals = new Set(loaded.value.proposalIds);
        const seenProposals = new Set<string>();
        for (const decision of input.proposalDecisions) {
          if (!allowedProposals.has(decision.proposalId)) {
            return err(
              appError('validation_failed', 'proposal id is not part of this retrospective', {
                proposalId: decision.proposalId,
              }),
            );
          }
          if (seenProposals.has(decision.proposalId)) {
            return err(
              appError('validation_failed', 'proposal id is decided more than once', {
                proposalId: decision.proposalId,
              }),
            );
          }
          seenProposals.add(decision.proposalId);
        }

        let gaps = loaded.value.gaps;
        if (input.reflections !== undefined) {
          let domain = toDomainRetrospective(loaded.value);
          for (const reflection of input.reflections) {
            const appended = addHumanReflection(domain, {
              id: reflection.id,
              text: reflection.text,
              at: this.clock.now().toISOString(),
            });
            if (!appended.ok) {
              return appended;
            }
            domain = appended.value;
          }
          gaps = mergeGaps(gaps, { humanReflections: domain.humanReflections });
        }

        for (const decision of input.proposalDecisions) {
          const decided = await this.ports.proposals.decide(tx, ctx, decision);
          if (!decided.ok) {
            // Throwing rolls back the decisions already forwarded in this transaction.
            throw new ProposalSubmitFailed(decided.error);
          }
        }

        const updated: StoredRetrospective = {
          ...loaded.value,
          status: 'decided',
          decided: true,
          gaps,
        };
        await this.ports.repo.saveRetrospective(tx, updated);
        return ok(updated);
      });
    } catch (error) {
      if (error instanceof ProposalSubmitFailed) {
        return err(error.appError);
      }
      throw error;
    }
  }

  async list(ctx: UseCaseContext): Promise<Result<readonly StoredRetrospective[], AppError>> {
    return this.uow.read((tx) => this.ports.repo.listRetrospectives(tx, ctx.workspaceId));
  }

  private async failRetrospective(
    ctx: UseCaseContext,
    retrospectiveId: string,
    message: string,
  ): Promise<Result<StoredRetrospective, AppError>> {
    return this.uow.run(async (tx) => {
      const loaded = await this.ports.repo.getRetrospective(tx, ctx.workspaceId, retrospectiveId);
      if (!loaded.ok) {
        return loaded;
      }
      if (loaded.value === null) {
        return err(appError('not_found', 'retrospective not found'));
      }
      await this.markFailed(tx, loaded.value, message);
      return ok(await this.requireRow(tx, ctx, retrospectiveId));
    });
  }

  private async markFailed(
    tx: Parameters<LearningPorts['repo']['saveRetrospective']>[0],
    row: StoredRetrospective,
    message: string,
  ): Promise<void> {
    await this.ports.repo.saveRetrospective(tx, {
      ...row,
      status: 'failed',
      gaps: mergeGaps(row.gaps, { jobError: message }),
    });
  }

  private async requireRow(
    tx: Parameters<LearningPorts['repo']['getRetrospective']>[0],
    ctx: UseCaseContext,
    id: string,
  ): Promise<StoredRetrospective> {
    const loaded = await this.ports.repo.getRetrospective(tx, ctx.workspaceId, id);
    if (!loaded.ok || loaded.value === null) {
      throw new Error('retrospective missing after update');
    }
    return loaded.value;
  }
}
