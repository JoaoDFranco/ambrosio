// SPDX-License-Identifier: Apache-2.0
// Board resolution, iteration questions, filter checks and post-publish verification.

import { assertNever, appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { TicketBoardSummary, TicketIteration } from '@ambrosio/schemas';

import type { BoardFilterCondition, PlanPlacementChoice, PublishPlan } from './publish-plan';

export type FlavourBoardRef =
  | { readonly kind: 'id'; readonly id: number | string | null }
  | { readonly kind: 'name'; readonly name: string }
  | null
  | undefined;

export type BoardLookup =
  | { readonly kind: 'success'; readonly board: TicketBoardSummary }
  | { readonly kind: 'not_found'; readonly boardRef: string }
  | { readonly kind: 'forbidden'; readonly boardRef: string }
  | { readonly kind: 'error'; readonly boardRef: string; readonly status: number };

export type BoardResolution =
  | { readonly kind: 'use'; readonly board: TicketBoardSummary }
  | {
      readonly kind: 'ask';
      readonly mandatory: true;
      readonly reason: string;
      readonly suggestions: readonly TicketBoardSummary[];
    };

export type IterationQuestionOption = {
  readonly iteration: TicketIteration;
  readonly highlighted: boolean;
};

export type IterationQuestion =
  | {
      readonly kind: 'choose_iteration';
      readonly mandatory: true;
      readonly options: readonly IterationQuestionOption[];
      readonly backlogOptionLabel: string | null;
    }
  | {
      readonly kind: 'confirm_no_iteration';
      readonly mandatory: true;
      readonly message: string;
    };

export type IterationPlacementChoice =
  | { readonly kind: 'iteration'; readonly iterationId: string }
  | { readonly kind: 'backlog' }
  | { readonly kind: 'none' };

export type BatchPlacementInput =
  | {
      readonly mode: 'per_ticket';
      readonly choices: Readonly<Record<string, IterationPlacementChoice>>;
    }
  | { readonly mode: 'all'; readonly choice: IterationPlacementChoice };

export type IssueFieldSnapshot = {
  readonly projectKey: string;
  readonly componentIds?: readonly string[];
  readonly labels?: readonly string[];
};

export type ObservedPublishedIssue = {
  readonly draftId: string;
  readonly issueKey: string;
  readonly projectKey: string;
  readonly componentIds: readonly string[];
  readonly labels: readonly string[];
  readonly iterationId: string | null;
};

export type PublishVerificationFailure = {
  readonly issueKey: string;
  readonly draftId: string;
  readonly message: string;
  readonly failedConditions?: readonly BoardFilterCondition[];
};

export type PublishVerification = {
  readonly ok: boolean;
  readonly failures: readonly PublishVerificationFailure[];
};

function boardCoversContainer(board: TicketBoardSummary, targetContainer: string): boolean {
  return board.containers.includes(targetContainer);
}

function flavourBoardIsSet(flavourBoard: FlavourBoardRef): boolean {
  if (flavourBoard === null || flavourBoard === undefined) {
    return false;
  }
  if (flavourBoard.kind === 'id') {
    return flavourBoard.id !== null;
  }
  return flavourBoard.name.trim() !== '';
}

function flavourBoardRefLabel(flavourBoard: FlavourBoardRef): string {
  if (flavourBoard === null || flavourBoard === undefined) {
    return 'board';
  }
  if (flavourBoard.kind === 'id') {
    return String(flavourBoard.id ?? 'null');
  }
  return flavourBoard.name;
}

/** Resolves a flavour board reference against lookup results and project coverage. */
export function resolveBoard(
  flavourBoard: FlavourBoardRef,
  boardLookup: BoardLookup | null,
  targetContainer: string,
  containerBoards: readonly TicketBoardSummary[],
): BoardResolution {
  const suggestions = containerBoards;

  if (!flavourBoardIsSet(flavourBoard)) {
    return {
      kind: 'ask',
      mandatory: true,
      reason: 'No board is configured on the flavour; choose a board for this container.',
      suggestions,
    };
  }

  if (boardLookup === null) {
    return {
      kind: 'ask',
      mandatory: true,
      reason: `Board ${flavourBoardRefLabel(flavourBoard)} was not resolved.`,
      suggestions,
    };
  }

  switch (boardLookup.kind) {
    case 'success': {
      if (!boardCoversContainer(boardLookup.board, targetContainer)) {
        return {
          kind: 'ask',
          mandatory: true,
          reason: `Board ${boardLookup.board.id} does not include container ${targetContainer}.`,
          suggestions,
        };
      }
      return { kind: 'use', board: boardLookup.board };
    }
    case 'not_found':
      return {
        kind: 'ask',
        mandatory: true,
        reason: `Board ${boardLookup.boardRef} was not found by the ticket provider.`,
        suggestions,
      };
    case 'forbidden':
      return {
        kind: 'ask',
        mandatory: true,
        reason: `The ticket provider denied access to board ${boardLookup.boardRef}.`,
        suggestions,
      };
    case 'error':
      return {
        kind: 'ask',
        mandatory: true,
        reason: `The ticket provider answered board ${boardLookup.boardRef} with status ${boardLookup.status}.`,
        suggestions,
      };
    default:
      assertNever(boardLookup);
  }
}

/**
 * Builds the mandatory iteration question for boards with iterations or an explicit
 * no-iteration confirmation for continuous-flow boards.
 */
export function buildIterationQuestion(
  board: TicketBoardSummary,
  iterations: readonly TicketIteration[],
  flavour: { readonly target?: { readonly iteration?: { readonly allowBacklog?: boolean } } },
): IterationQuestion {
  if (board.kind === 'kanban') {
    return {
      kind: 'confirm_no_iteration',
      mandatory: true,
      message: `Confirm ticket placement on continuous-flow board "${board.name}" with no iteration.`,
    };
  }

  const allowBacklog = flavour.target?.iteration?.allowBacklog === true;
  const activeAndFuture = iterations.filter(
    (iteration) => iteration.state === 'active' || iteration.state === 'future',
  );
  const options: IterationQuestionOption[] = activeAndFuture.map((iteration) => ({
    iteration,
    highlighted: iteration.state === 'active',
  }));

  return {
    kind: 'choose_iteration',
    mandatory: true,
    options,
    backlogOptionLabel: allowBacklog ? 'Backlog, no iteration' : null,
  };
}

function validatePlacementChoice(
  choice: IterationPlacementChoice,
  question: IterationQuestion,
): Result<void, AppError> {
  switch (question.kind) {
    case 'choose_iteration': {
      switch (choice.kind) {
        case 'iteration': {
          const allowed = question.options.some(
            (option) => option.iteration.id === choice.iterationId,
          );
          if (!allowed) {
            return err(
              appError('validation_failed', 'iteration id not among active or future options', {
                iterationId: choice.iterationId,
              }),
            );
          }
          return ok(undefined);
        }
        case 'backlog':
          if (question.backlogOptionLabel === null) {
            return err(
              appError('validation_failed', 'backlog placement is not allowed for this board'),
            );
          }
          return ok(undefined);
        case 'none':
          return err(appError('validation_failed', 'none is not valid for an iteration question'));
        default:
          assertNever(choice);
      }
      break;
    }
    case 'confirm_no_iteration':
      if (choice.kind !== 'none') {
        return err(
          appError('validation_failed', 'continuous-flow placement must confirm no iteration'),
        );
      }
      return ok(undefined);
    default:
      assertNever(question);
  }
}

/** Expands batch iteration choices; missing per-ticket choices fail validation. */
export function resolveBatchPlacement(
  draftIds: readonly string[],
  input: BatchPlacementInput,
  question: IterationQuestion,
): Result<Readonly<Record<string, IterationPlacementChoice>>, AppError> {
  const validateAndReturn = (
    choices: Readonly<Record<string, IterationPlacementChoice>>,
  ): Result<Readonly<Record<string, IterationPlacementChoice>>, AppError> => {
    for (const draftId of draftIds) {
      const choice = choices[draftId];
      if (choice === undefined) {
        return err(
          appError('validation_failed', 'missing iteration placement choice for draft', {
            draftId,
          }),
        );
      }
      const validated = validatePlacementChoice(choice, question);
      if (!validated.ok) {
        return validated;
      }
    }
    return ok(choices);
  };

  if (input.mode === 'all') {
    const choiceCheck = validatePlacementChoice(input.choice, question);
    if (!choiceCheck.ok) {
      return choiceCheck;
    }
    const mapped: Record<string, IterationPlacementChoice> = {};
    for (const draftId of draftIds) {
      mapped[draftId] = input.choice;
    }
    return ok(mapped);
  }

  for (const draftId of draftIds) {
    if (input.choices[draftId] === undefined) {
      return err(
        appError('validation_failed', 'missing iteration placement choice for draft', {
          draftId,
        }),
      );
    }
  }
  return validateAndReturn(input.choices);
}

function evaluateCondition(
  issue: IssueFieldSnapshot,
  condition: BoardFilterCondition,
): 'match' | 'mismatch' | 'unevaluable' {
  switch (condition.kind) {
    case 'project':
      return issue.projectKey === condition.projectKey ? 'match' : 'mismatch';
    case 'component': {
      const components = issue.componentIds ?? [];
      return components.includes(condition.componentId) ? 'match' : 'mismatch';
    }
    case 'label': {
      const labels = issue.labels ?? [];
      return labels.includes(condition.label) ? 'match' : 'mismatch';
    }
    case 'unevaluable':
      return 'unevaluable';
    default:
      assertNever(condition);
  }
}

/** Checks issue fields against a board filter; unevaluable conditions fail closed. */
export function checkBoardFilter(
  issueFields: IssueFieldSnapshot,
  filterConditions: readonly BoardFilterCondition[],
): Result<'match', AppError> {
  const failed: BoardFilterCondition[] = [];
  let unevaluable = false;

  for (const condition of filterConditions) {
    const outcome = evaluateCondition(issueFields, condition);
    if (outcome === 'match') {
      continue;
    }
    if (outcome === 'unevaluable') {
      unevaluable = true;
    }
    failed.push(condition);
  }

  if (failed.length > 0) {
    const message = unevaluable
      ? 'board filter has conditions that cannot be evaluated'
      : 'issue does not match the board filter';
    return err(appError('precondition_failed', message, { failedConditions: failed }));
  }

  return ok('match');
}

function expectedIterationId(choice: PlanPlacementChoice): string | null {
  switch (choice.kind) {
    case 'iteration':
      return choice.iterationId;
    case 'backlog':
    case 'none':
      return null;
    default:
      assertNever(choice);
  }
}

type CreatedIssue = {
  readonly draftId: string;
  readonly issueKey: string;
};

function createdIssues(plan: PublishPlan): readonly CreatedIssue[] {
  const created: CreatedIssue[] = [];
  for (const step of plan.steps) {
    if (step.step === 'create' && step.state === 'succeeded' && step.issueKey !== undefined) {
      created.push({ draftId: step.draftId, issueKey: step.issueKey });
    }
  }
  return created;
}

/**
 * Verifies every created issue against the approved plan's board filter and the exact iteration
 * chosen for its draft, or no iteration for backlog and continuous-flow placements.
 */
export function verifyPublished(
  plan: PublishPlan,
  observed: readonly ObservedPublishedIssue[],
): Result<PublishVerification, AppError> {
  const failures: PublishVerificationFailure[] = [];
  const observedByDraft = new Map(observed.map((issue) => [issue.draftId, issue]));
  const placementByDraft = new Map(plan.drafts.map((draft) => [draft.draftId, draft.placement]));

  for (const { draftId, issueKey } of createdIssues(plan)) {
    const issue = observedByDraft.get(draftId);
    if (issue === undefined) {
      failures.push({
        draftId,
        issueKey,
        message: 'created issue was not observed at the ticket provider',
      });
      continue;
    }
    if (issue.issueKey !== issueKey) {
      failures.push({
        draftId,
        issueKey,
        message: `observed issue ${issue.issueKey} does not match created issue ${issueKey}`,
      });
      continue;
    }
    const placement = placementByDraft.get(draftId);
    if (placement === undefined) {
      failures.push({ draftId, issueKey, message: 'created draft is not part of the plan' });
      continue;
    }

    const filterResult = checkBoardFilter(
      {
        projectKey: issue.projectKey,
        componentIds: issue.componentIds,
        labels: issue.labels,
      },
      plan.board.filterConditions,
    );
    if (!filterResult.ok) {
      failures.push({
        draftId,
        issueKey: issue.issueKey,
        message: filterResult.error.message,
        failedConditions: filterResult.error.details?.['failedConditions'] as
          readonly BoardFilterCondition[] | undefined,
      });
      continue;
    }

    const expected = expectedIterationId(placement);
    if (issue.iterationId !== expected) {
      failures.push({
        draftId,
        issueKey: issue.issueKey,
        message: `issue iteration ${String(issue.iterationId)} does not match chosen placement`,
      });
    }
  }

  if (failures.length > 0) {
    return err(
      appError('precondition_failed', 'published issue verification failed', { failures }),
    );
  }

  return ok({ ok: true, failures: [] });
}
