// SPDX-License-Identifier: Apache-2.0
// Work item origins, lifecycle transitions and profile resolution.

import {
  appError,
  assertNever,
  createEvent,
  err,
  ok,
  type AppError,
  type Clock,
  type DomainEvent,
  type Result,
} from '@ambrosio/kernel';

/** Must stay aligned with the work_item.status database check constraint. */
export const WORK_ITEM_STATES = [
  'inbox',
  'ready',
  'intake',
  'planned',
  'running',
  'in_review',
  'done',
  'abandoned',
  'followed_up',
] as const;

export type WorkItemState = (typeof WORK_ITEM_STATES)[number];

/** Must stay aligned with the work_item.intake_substate database check constraint. */
export const INTAKE_SUB_STATES = [
  'gathering',
  'waiting_for_me',
  'waiting_for_others',
  'confirmed',
] as const;

export type IntakeSubState = (typeof INTAKE_SUB_STATES)[number];

export const WORK_ITEM_ORIGINS = ['studio', 'imported', 'local'] as const;

export type WorkItemOrigin = (typeof WORK_ITEM_ORIGINS)[number];

export const IMPORT_MODES = ['key', 'url', 'query', 'parent'] as const;

export type ImportMode = (typeof IMPORT_MODES)[number];

export type WorkItemReadiness = {
  readonly definitionOfReady: 'passes' | 'fails';
  readonly missing: readonly string[];
  readonly blocking: readonly string[];
};

export type WorkItem = {
  readonly id: string;
  readonly workspaceId: string;
  readonly source: 'ticket' | 'local';
  readonly origin: WorkItemOrigin;
  readonly importedVia: ImportMode | null;
  readonly ticketProvider: string | null;
  readonly externalKey: string | null;
  readonly title: string;
  readonly status: WorkItemState;
  readonly intakeSubstate: IntakeSubState | null;
  /**
   * True after intake has returned from a waiting sub-state; required before confirmation.
   * It has no database column, so a persistence adapter that rehydrates an item in the
   * gathering sub-state must derive it from the recorded state-change history.
   */
  readonly intakeReturnedFromWaiting: boolean;
  readonly repo: string | null;
  readonly priority: string | null;
  readonly readiness: WorkItemReadiness | null;
  readonly profileKey: string | null;
  readonly createdAt: Date;
};

const ABANDON_ALLOWED_STATUSES: ReadonlySet<WorkItemState> = new Set([
  'inbox',
  'ready',
  'intake',
  'planned',
  'running',
  'in_review',
]);

const TICKET_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.#/-]{0,127}$/;

export type ResolveOriginInput = {
  readonly hasTicket: boolean;
  readonly ticketStudioLink: boolean;
};

/** Classifies how a work item entered the queue. */
export function resolveOrigin(input: ResolveOriginInput): WorkItemOrigin {
  if (!input.hasTicket) {
    return 'local';
  }
  if (input.ticketStudioLink) {
    return 'studio';
  }
  return 'imported';
}

export type CreateLocalWorkItemInput = {
  readonly kind: 'local';
  readonly id: string;
  readonly workspaceId: string;
  readonly title: string;
  readonly profileKey: string;
  readonly repo?: string | null;
  readonly priority?: string | null;
};

export type CreateTicketWorkItemInput = {
  readonly kind: 'ticket';
  readonly provider: string;
  readonly id: string;
  readonly workspaceId: string;
  readonly origin: 'studio' | 'imported';
  readonly externalKey: string;
  readonly importedVia: ImportMode | null;
  readonly title: string;
  readonly readiness?: WorkItemReadiness | null;
  readonly repo?: string | null;
  readonly priority?: string | null;
};

export type CreateWorkItemInput = CreateLocalWorkItemInput | CreateTicketWorkItemInput;

export type CreateWorkItemContext = {
  readonly existingItems?: readonly WorkItem[];
};

export type WorkItemMutation = {
  readonly item: WorkItem;
  /** Null when an import finds an already-queued item (idempotent retry). */
  readonly event: DomainEvent | null;
};

function cloneWorkItem(item: WorkItem, patch: Partial<WorkItem>): WorkItem {
  return Object.freeze({ ...item, ...patch });
}

function workAggregateEvent<
  TType extends 'work.created' | 'work.imported' | 'work.state_changed',
  TPayload,
>(
  type: TType,
  item: WorkItem,
  payload: TPayload,
  clock: Clock,
  actor: string,
): DomainEvent<TType, TPayload> {
  return createEvent(
    {
      type,
      aggregate: 'work_item',
      aggregateId: item.id,
      payload,
      actor,
    },
    clock,
  );
}

function findExistingByExternalKey(
  workspaceId: string,
  externalKey: string,
  existingItems: readonly WorkItem[],
): WorkItem | undefined {
  return existingItems.find(
    (candidate) => candidate.workspaceId === workspaceId && candidate.externalKey === externalKey,
  );
}

function validateCreateInput(input: CreateWorkItemInput): Result<void, AppError> {
  if (input.kind === 'local') {
    return ok(undefined);
  }
  const key = parseTicketKey(input.externalKey);
  if (!key.ok) {
    return key;
  }
  if (input.provider.length === 0) {
    return err(appError('validation_failed', 'ticket work items require a provider'));
  }
  if (input.origin === 'imported' && input.importedVia === null) {
    return err(appError('validation_failed', 'imported items require importedVia'));
  }
  return ok(undefined);
}

/** Creates a work item and emits work.created or work.imported. */
export function createWorkItem(
  input: CreateWorkItemInput,
  context: CreateWorkItemContext,
  clock: Clock,
  actor: string,
): Result<WorkItemMutation, AppError> {
  const validation = validateCreateInput(input);
  if (!validation.ok) {
    return validation;
  }

  if (input.kind === 'ticket') {
    const existing = findExistingByExternalKey(
      input.workspaceId,
      input.externalKey,
      context.existingItems ?? [],
    );
    if (existing !== undefined) {
      return ok({ item: existing, event: null });
    }
  }

  const createdAt = clock.now();
  if (input.kind === 'local') {
    const item = cloneWorkItem(
      {
        id: input.id,
        workspaceId: input.workspaceId,
        source: 'local',
        origin: 'local',
        importedVia: null,
        ticketProvider: null,
        externalKey: null,
        title: input.title,
        status: 'inbox',
        intakeSubstate: null,
        intakeReturnedFromWaiting: false,
        repo: input.repo ?? null,
        priority: input.priority ?? null,
        readiness: null,
        profileKey: input.profileKey,
        createdAt,
      },
      {},
    );
    return ok({
      item,
      event: workAggregateEvent('work.created', item, { origin: 'local' }, clock, actor),
    });
  }

  const item = cloneWorkItem(
    {
      id: input.id,
      workspaceId: input.workspaceId,
      source: 'ticket',
      origin: input.origin,
      importedVia: input.importedVia,
      ticketProvider: input.provider,
      externalKey: input.externalKey,
      title: input.title,
      status: 'inbox',
      intakeSubstate: null,
      intakeReturnedFromWaiting: false,
      repo: input.repo ?? null,
      priority: input.priority ?? null,
      readiness: input.readiness ?? null,
      profileKey: null,
      createdAt,
    },
    {},
  );
  const eventType = input.origin === 'imported' ? 'work.imported' : 'work.created';
  return ok({
    item,
    event: workAggregateEvent(eventType, item, { origin: input.origin }, clock, actor),
  });
}

/**
 * Validates a provider issue key. Keys are opaque to the core: they may be a project-prefixed
 * number, a repository reference such as `acme/app#12` or a file path inside a local board.
 */
export function parseTicketKey(raw: string): Result<string, AppError> {
  const trimmed = raw.trim();
  if (!TICKET_KEY_PATTERN.test(trimmed) || trimmed.split('/').includes('..')) {
    return err(appError('validation_failed', 'ticket key has an invalid shape'));
  }
  return ok(trimmed);
}

export type WorkItemTransition =
  | { readonly kind: 'promote_ready' }
  | { readonly kind: 'demote_inbox'; readonly readiness: WorkItemReadiness }
  | { readonly kind: 'implement' }
  | { readonly kind: 'set_intake_substate'; readonly substate: IntakeSubState }
  | { readonly kind: 'advance_to_planned' }
  | { readonly kind: 'advance_to_running' }
  | { readonly kind: 'advance_to_in_review' }
  | { readonly kind: 'advance_to_done' }
  | { readonly kind: 'follow_up' }
  | { readonly kind: 'abandon' };

function readinessPasses(readiness: WorkItemReadiness | null): boolean {
  return readiness?.definitionOfReady === 'passes';
}

function stateChangedPayload(
  item: WorkItem,
  previous: Pick<WorkItem, 'status' | 'intakeSubstate'>,
): {
  readonly fromStatus: WorkItemState;
  readonly toStatus: WorkItemState;
  readonly fromIntakeSubstate: IntakeSubState | null;
  readonly toIntakeSubstate: IntakeSubState | null;
} {
  return {
    fromStatus: previous.status,
    toStatus: item.status,
    fromIntakeSubstate: previous.intakeSubstate,
    toIntakeSubstate: item.intakeSubstate,
  };
}

/** Applies an allowed lifecycle transition and emits work.state_changed. */
export function transitionWorkItem(
  item: WorkItem,
  transition: WorkItemTransition,
  clock: Clock,
  actor: string,
): Result<WorkItemMutation, AppError> {
  const previous = {
    status: item.status,
    intakeSubstate: item.intakeSubstate,
  };

  switch (transition.kind) {
    case 'promote_ready': {
      if (item.status !== 'inbox') {
        return err(appError('precondition_failed', 'only inbox items can become ready'));
      }
      if (!readinessPasses(item.readiness)) {
        return err(appError('precondition_failed', 'readiness must pass before ready'));
      }
      const next = cloneWorkItem(item, { status: 'ready', intakeSubstate: null });
      return ok({
        item: next,
        event: workAggregateEvent(
          'work.state_changed',
          next,
          stateChangedPayload(next, previous),
          clock,
          actor,
        ),
      });
    }
    case 'demote_inbox': {
      if (item.status !== 'ready') {
        return err(appError('precondition_failed', 'only ready items can return to inbox'));
      }
      if (transition.readiness.definitionOfReady !== 'fails') {
        return err(appError('precondition_failed', 'demote requires a failing readiness report'));
      }
      const next = cloneWorkItem(item, {
        status: 'inbox',
        intakeSubstate: null,
        readiness: transition.readiness,
      });
      return ok({
        item: next,
        event: workAggregateEvent(
          'work.state_changed',
          next,
          stateChangedPayload(next, previous),
          clock,
          actor,
        ),
      });
    }
    case 'implement': {
      if (item.status !== 'inbox' && item.status !== 'ready') {
        return err(appError('precondition_failed', 'implement only applies from inbox or ready'));
      }
      const next = cloneWorkItem(item, {
        status: 'intake',
        intakeSubstate: 'gathering',
        intakeReturnedFromWaiting: false,
      });
      return ok({
        item: next,
        event: workAggregateEvent(
          'work.state_changed',
          next,
          stateChangedPayload(next, previous),
          clock,
          actor,
        ),
      });
    }
    case 'set_intake_substate': {
      if (item.status !== 'intake') {
        return err(appError('precondition_failed', 'intake sub-states require intake status'));
      }
      const current = item.intakeSubstate;
      const target = transition.substate;
      if (current === null) {
        return err(appError('precondition_failed', 'intake sub-state is missing'));
      }
      let intakeReturnedFromWaiting = item.intakeReturnedFromWaiting;
      if (current === 'gathering') {
        if (target !== 'waiting_for_me' && target !== 'waiting_for_others') {
          if (target === 'confirmed' && intakeReturnedFromWaiting) {
            const next = cloneWorkItem(item, { intakeSubstate: 'confirmed' });
            return ok({
              item: next,
              event: workAggregateEvent(
                'work.state_changed',
                next,
                stateChangedPayload(next, previous),
                clock,
                actor,
              ),
            });
          }
          return err(appError('precondition_failed', 'invalid intake sub-state edge'));
        }
      } else if (current === 'waiting_for_me' || current === 'waiting_for_others') {
        if (target !== 'gathering') {
          return err(appError('precondition_failed', 'waiting sub-states return to gathering'));
        }
        intakeReturnedFromWaiting = true;
      } else {
        return err(appError('precondition_failed', 'confirmed intake cannot change sub-state'));
      }
      const next = cloneWorkItem(item, {
        intakeSubstate: target,
        intakeReturnedFromWaiting,
      });
      return ok({
        item: next,
        event: workAggregateEvent(
          'work.state_changed',
          next,
          stateChangedPayload(next, previous),
          clock,
          actor,
        ),
      });
    }
    case 'advance_to_planned': {
      if (item.status !== 'intake' || item.intakeSubstate !== 'confirmed') {
        return err(appError('precondition_failed', 'planned requires confirmed intake'));
      }
      const next = cloneWorkItem(item, { status: 'planned', intakeSubstate: null });
      return ok({
        item: next,
        event: workAggregateEvent(
          'work.state_changed',
          next,
          stateChangedPayload(next, previous),
          clock,
          actor,
        ),
      });
    }
    case 'advance_to_running': {
      if (item.status !== 'planned') {
        return err(appError('precondition_failed', 'running requires planned status'));
      }
      const next = cloneWorkItem(item, { status: 'running' });
      return ok({
        item: next,
        event: workAggregateEvent(
          'work.state_changed',
          next,
          stateChangedPayload(next, previous),
          clock,
          actor,
        ),
      });
    }
    case 'advance_to_in_review': {
      if (item.status !== 'running') {
        return err(appError('precondition_failed', 'in_review requires running status'));
      }
      const next = cloneWorkItem(item, { status: 'in_review' });
      return ok({
        item: next,
        event: workAggregateEvent(
          'work.state_changed',
          next,
          stateChangedPayload(next, previous),
          clock,
          actor,
        ),
      });
    }
    case 'advance_to_done': {
      if (item.status !== 'in_review') {
        return err(appError('precondition_failed', 'done requires in_review status'));
      }
      const next = cloneWorkItem(item, { status: 'done' });
      return ok({
        item: next,
        event: workAggregateEvent(
          'work.state_changed',
          next,
          stateChangedPayload(next, previous),
          clock,
          actor,
        ),
      });
    }
    case 'follow_up': {
      if (item.status !== 'done' && item.status !== 'abandoned') {
        return err(appError('precondition_failed', 'follow up requires done or abandoned'));
      }
      const next = cloneWorkItem(item, { status: 'followed_up', intakeSubstate: null });
      return ok({
        item: next,
        event: workAggregateEvent(
          'work.state_changed',
          next,
          stateChangedPayload(next, previous),
          clock,
          actor,
        ),
      });
    }
    case 'abandon': {
      if (!ABANDON_ALLOWED_STATUSES.has(item.status)) {
        return err(
          appError('precondition_failed', 'item cannot be abandoned from its current status'),
        );
      }
      const next = cloneWorkItem(item, { status: 'abandoned', intakeSubstate: null });
      return ok({
        item: next,
        event: workAggregateEvent(
          'work.state_changed',
          next,
          stateChangedPayload(next, previous),
          clock,
          actor,
        ),
      });
    }
    default:
      return assertNever(transition);
  }
}

/** Text before the first `-` or `#` of a ticket key; the whole key when neither occurs. */
export function ticketKeyPrefix(key: string): string {
  const boundary = key.search(/[-#]/);
  return boundary === -1 ? key : key.slice(0, boundary);
}

/** Resolves the active profile key for a work item. */
export function resolveProfileKey(
  item: WorkItem,
  projectToProfile: Readonly<Record<string, string>>,
  localProfileChoice?: string,
): Result<string, AppError> {
  if (item.origin === 'local') {
    const choice = localProfileChoice ?? item.profileKey;
    if (choice === null || choice.length === 0) {
      return err(appError('validation_failed', 'local work items require a profile choice'));
    }
    return ok(choice);
  }
  if (item.externalKey === null) {
    return err(appError('validation_failed', 'ticket work items require an external key'));
  }
  const project = ticketKeyPrefix(item.externalKey);
  const profile = projectToProfile[project];
  if (profile === undefined) {
    return err(appError('not_found', `no profile mapped for project ${project}`));
  }
  return ok(profile);
}
