// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  buildPublishPlan,
  transitionStep,
  type BoardFilterCondition,
  type OperationStepState,
  type PlanBoard,
  type PlanPlacementChoice,
  type PublishPlan,
} from './publish-plan';
import {
  buildIterationQuestion,
  checkBoardFilter,
  resolveBatchPlacement,
  resolveBoard,
  verifyPublished,
  type ObservedPublishedIssue,
  type IterationQuestion,
} from './placement';
import type { TicketBoardSummary } from '@ambrosio/schemas';

function applyTransition(
  plan: PublishPlan,
  stepId: string,
  state: OperationStepState,
  patch?: Readonly<{ approvalId?: string; issueKey?: string }>,
): PublishPlan {
  const effectivePatch =
    state === 'in_flight' && patch?.approvalId === undefined
      ? { ...patch, approvalId: 'approval-test' }
      : patch;
  const result = transitionStep(plan, stepId, state, effectivePatch);
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

const testBoard: PlanBoard = {
  boardId: '7',
  filterConditions: [{ kind: 'project', projectKey: 'PROJ' }],
};

function publishedPlan(
  board: PlanBoard,
  placement: PlanPlacementChoice,
  issueKey: string,
): PublishPlan {
  let plan = buildPublishPlan({
    planId: 'plan-a',
    board,
    drafts: [{ draftId: 'draft-1', renderedPayload: {}, fieldValues: {}, placement }],
  });
  plan = applyTransition(plan, 'draft-1:create', 'in_flight');
  return applyTransition(plan, 'draft-1:create', 'succeeded', { issueKey });
}

function observedIssue(overrides: Partial<ObservedPublishedIssue> = {}): ObservedPublishedIssue {
  return {
    draftId: 'draft-1',
    issueKey: 'PROJ-9',
    projectKey: 'PROJ',
    componentIds: [],
    labels: [],
    iterationId: null,
    ...overrides,
  };
}

type FailureDetail = {
  readonly issueKey: string;
  readonly message: string;
  readonly failedConditions?: readonly BoardFilterCondition[];
};

const scrumIterationQuestion: IterationQuestion = {
  kind: 'choose_iteration',
  mandatory: true,
  options: [
    { iteration: { id: '1', name: 'Sprint 1', state: 'active' }, highlighted: true },
    { iteration: { id: '2', name: 'Sprint 2', state: 'future' }, highlighted: false },
  ],
  backlogOptionLabel: null,
};

const scrumIterationQuestionWithBacklog: IterationQuestion = {
  kind: 'choose_iteration',
  mandatory: true,
  options: [{ iteration: { id: '1', name: 'Sprint 1', state: 'active' }, highlighted: true }],
  backlogOptionLabel: 'Backlog, no iteration',
};

const continuousNoIterationQuestion: IterationQuestion = {
  kind: 'confirm_no_iteration',
  mandatory: true,
  message: 'Confirm no iteration',
};

const scrumBoard: TicketBoardSummary = {
  id: '1',
  name: 'Team board',
  kind: 'scrum',
  containers: ['PROJ'],
};

const kanbanBoard: TicketBoardSummary = {
  id: '2',
  name: 'Flow board',
  kind: 'kanban',
  containers: ['PROJ'],
};

describe('resolveBoard', () => {
  it('uses a board when lookup succeeds and covers the project', () => {
    const resolution = resolveBoard(
      { kind: 'id', id: 1 },
      { kind: 'success', board: scrumBoard },
      'PROJ',
      [scrumBoard],
    );
    expect(resolution).toEqual({ kind: 'use', board: scrumBoard });
  });

  it('asks when the provider does not know the board', () => {
    const resolution = resolveBoard(
      { kind: 'id', id: 123 },
      { kind: 'not_found', boardRef: '123' },
      'PROJ',
      [scrumBoard],
    );
    expect(resolution.kind).toBe('ask');
    if (resolution.kind !== 'ask') {
      return;
    }
    expect(resolution.mandatory).toBe(true);
    expect(resolution.reason).toContain('not found');
  });

  it('asks when the provider denies access to the board', () => {
    const resolution = resolveBoard(
      { kind: 'id', id: 123 },
      { kind: 'forbidden', boardRef: '123' },
      'PROJ',
      [scrumBoard],
    );
    expect(resolution.kind).toBe('ask');
    if (resolution.kind !== 'ask') {
      return;
    }
    expect(resolution.reason).toContain('denied access');
  });

  it('asks when the flavour board is null', () => {
    const resolution = resolveBoard(null, null, 'PROJ', [scrumBoard]);
    expect(resolution.kind).toBe('ask');
  });

  it('asks when the flavour board is absent', () => {
    const resolution = resolveBoard(undefined, null, 'PROJ', [scrumBoard]);
    expect(resolution.kind).toBe('ask');
  });

  it('asks when the board does not cover the target project', () => {
    const resolution = resolveBoard(
      { kind: 'id', id: 1 },
      { kind: 'success', board: scrumBoard },
      'OTHER',
      [scrumBoard],
    );
    expect(resolution.kind).toBe('ask');
  });
});

describe('buildIterationQuestion', () => {
  it('highlights the active iteration without preselecting it and offers backlog only with allowBacklog', () => {
    const withoutBacklog = buildIterationQuestion(
      scrumBoard,
      [
        { id: '1', name: 'Sprint 1', state: 'active' },
        { id: '2', name: 'Sprint 2', state: 'future' },
      ],
      { target: { iteration: { allowBacklog: false } } },
    );
    expect(withoutBacklog.kind).toBe('choose_iteration');
    if (withoutBacklog.kind !== 'choose_iteration') {
      return;
    }
    expect(withoutBacklog.backlogOptionLabel).toBeNull();
    expect(withoutBacklog.options.find((option) => option.highlighted)?.iteration.id).toBe('1');

    const withBacklog = buildIterationQuestion(
      scrumBoard,
      [{ id: '1', name: 'Sprint 1', state: 'active' }],
      { target: { iteration: { allowBacklog: true } } },
    );
    expect(withBacklog.kind).toBe('choose_iteration');
    if (withBacklog.kind !== 'choose_iteration') {
      return;
    }
    expect(withBacklog.backlogOptionLabel).toBe('Backlog, no iteration');
  });

  it('returns a no-iteration confirmation instead of an iteration question', () => {
    const question = buildIterationQuestion(kanbanBoard, [], {});
    expect(question.kind).toBe('confirm_no_iteration');
  });
});

describe('resolveBatchPlacement', () => {
  it('returns validation_failed when a per-ticket choice is missing', () => {
    const result = resolveBatchPlacement(
      ['a', 'b'],
      {
        mode: 'per_ticket',
        choices: { a: { kind: 'iteration', iterationId: '1' } },
      },
      scrumIterationQuestion,
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
  });

  it('rejects backlog when the question does not offer backlog', () => {
    const result = resolveBatchPlacement(
      ['a'],
      { mode: 'all', choice: { kind: 'backlog' } },
      scrumIterationQuestion,
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
  });

  it('rejects iteration ids that are not among the question options', () => {
    const result = resolveBatchPlacement(
      ['a'],
      { mode: 'all', choice: { kind: 'iteration', iterationId: '99' } },
      scrumIterationQuestion,
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
  });

  it('rejects none answers to an iteration choice question', () => {
    const result = resolveBatchPlacement(
      ['a'],
      { mode: 'all', choice: { kind: 'none' } },
      scrumIterationQuestion,
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
  });

  it('accepts valid iteration and backlog choices for the question', () => {
    const iterationResult = resolveBatchPlacement(
      ['a', 'b'],
      { mode: 'all', choice: { kind: 'iteration', iterationId: '1' } },
      scrumIterationQuestion,
    );
    expect(iterationResult.ok).toBe(true);

    const backlogResult = resolveBatchPlacement(
      ['a'],
      { mode: 'all', choice: { kind: 'backlog' } },
      scrumIterationQuestionWithBacklog,
    );
    expect(backlogResult.ok).toBe(true);
  });

  it('accepts only none for a continuous-flow confirmation question', () => {
    const okResult = resolveBatchPlacement(
      ['a'],
      { mode: 'all', choice: { kind: 'none' } },
      continuousNoIterationQuestion,
    );
    expect(okResult.ok).toBe(true);

    const badResult = resolveBatchPlacement(
      ['a'],
      { mode: 'all', choice: { kind: 'iteration', iterationId: '1' } },
      continuousNoIterationQuestion,
    );
    expect(badResult.ok).toBe(false);
    if (badResult.ok) {
      return;
    }
    expect(badResult.error.code).toBe('validation_failed');
  });
});

describe('checkBoardFilter', () => {
  it('blocks publishing on filter mismatch', () => {
    const result = checkBoardFilter({ projectKey: 'PROJ', labels: ['other'] }, [
      { kind: 'project', projectKey: 'PROJ' },
      { kind: 'label', label: 'team-a' },
    ]);
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('precondition_failed');
  });

  it('blocks publishing when a filter condition cannot be evaluated', () => {
    const result = checkBoardFilter({ projectKey: 'PROJ' }, [
      { kind: 'unevaluable', description: 'custom filter fragment' },
    ]);
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('precondition_failed');
  });
});

describe('verifyPublished', () => {
  it('fails closed and reports the issue key when the iteration differs from the approved placement', () => {
    const plan = publishedPlan(testBoard, { kind: 'iteration', iterationId: '10' }, 'PROJ-9');

    const result = verifyPublished(plan, [observedIssue({ iterationId: '99' })]);

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('precondition_failed');
    const failures = result.error.details?.['failures'] as FailureDetail[];
    expect(failures.map((failure) => failure.issueKey)).toEqual(['PROJ-9']);
  });

  it('passes when the issue sits in the iteration chosen in the approved plan', () => {
    const plan = publishedPlan(testBoard, { kind: 'iteration', iterationId: '10' }, 'PROJ-9');

    const result = verifyPublished(plan, [observedIssue({ iterationId: '10' })]);

    expect(result.ok).toBe(true);
  });

  it('expects no iteration for a backlog placement', () => {
    const plan = publishedPlan(testBoard, { kind: 'backlog' }, 'PROJ-9');

    const result = verifyPublished(plan, [observedIssue({ iterationId: '3' })]);

    expect(result.ok).toBe(false);
  });

  it('reports board filter mismatches with the failed conditions and without proposing deletion', () => {
    const plan = publishedPlan(testBoard, { kind: 'backlog' }, 'PROJ-2');

    const result = verifyPublished(plan, [
      observedIssue({ issueKey: 'PROJ-2', projectKey: 'WRONG' }),
    ]);

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    const failures = result.error.details?.['failures'] as FailureDetail[];
    expect(failures[0]?.issueKey).toBe('PROJ-2');
    expect(failures[0]?.failedConditions).toEqual([{ kind: 'project', projectKey: 'PROJ' }]);
    expect(JSON.stringify(result.error.details)).not.toMatch(/delete/i);
  });

  it('fails closed on an unevaluable board filter and lists it with the other failed conditions', () => {
    const unevaluable: BoardFilterCondition = {
      kind: 'unevaluable',
      description: 'custom filter fragment',
    };
    const board: PlanBoard = {
      boardId: '7',
      filterConditions: [
        { kind: 'project', projectKey: 'PROJ' },
        unevaluable,
        { kind: 'label', label: 'team-a' },
      ],
    };
    const plan = publishedPlan(board, { kind: 'backlog' }, 'PROJ-3');

    const result = verifyPublished(plan, [observedIssue({ issueKey: 'PROJ-3' })]);

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('precondition_failed');
    const failures = result.error.details?.['failures'] as FailureDetail[];
    expect(failures[0]?.issueKey).toBe('PROJ-3');
    expect(failures[0]?.failedConditions).toEqual([
      unevaluable,
      { kind: 'label', label: 'team-a' },
    ]);
  });

  it('reports the created issue key when the issue is missing or a different key is observed', () => {
    const plan = publishedPlan(testBoard, { kind: 'backlog' }, 'PROJ-4');

    const missing = verifyPublished(plan, []);
    const mismatched = verifyPublished(plan, [observedIssue({ issueKey: 'PROJ-5' })]);

    for (const result of [missing, mismatched]) {
      expect(result.ok).toBe(false);
      if (result.ok) {
        continue;
      }
      const failures = result.error.details?.['failures'] as FailureDetail[];
      expect(failures[0]?.issueKey).toBe('PROJ-4');
    }
  });
});
