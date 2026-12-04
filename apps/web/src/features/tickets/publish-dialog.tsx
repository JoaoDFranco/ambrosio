// SPDX-License-Identifier: Apache-2.0
/** Publish and placement controls for Ticket Studio. */

/* eslint-disable react-refresh/only-export-components -- placement helpers are part of the publish contract */

import { assertNever, hashPayload } from '@ambrosio/kernel';
import {
  buildTicketIssueCreateApprovalPayload,
  ticketIssueCreateApprovalPayloadHash,
} from '@ambrosio/schemas';
import type {
  TicketBoardListResponse,
  TicketIterationListResponse,
  PublishResultResponse,
  PublishTicketDraftRequest,
  TicketDraftResponse,
  TicketIssueCreateApprovalPayload,
  TicketIssueCreateChildIssue,
  TicketPlacementChoice,
  TicketPreviewResponse,
  TicketValidationResponse,
} from '@ambrosio/schemas';

import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Checkbox } from '../../components/ui/checkbox';
import { EmptyState } from '../../components/ui/empty-state';
import { Field } from '../../components/ui/field';
import { Select } from '../../components/ui/select';

import { isApiError, type ApiError } from '../../api/errors';
import { isValidationReady } from './validation-report';

export type BoardResolutionView =
  | {
      readonly kind: 'use';
      readonly boardId: string;
      readonly boardName: string;
      readonly boardType: string;
    }
  | {
      readonly kind: 'ask';
      readonly reason: string;
    };

export type PublishPreviewMeta = {
  readonly valid: boolean;
  readonly metaError: string | null;
  readonly board: BoardResolutionView;
  readonly boardFilterMismatch: string | null;
  readonly allowBacklog: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseBoardResolution(value: unknown): BoardResolutionView | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const kind = value.kind;
  if (kind === 'use') {
    const boardId = value.boardId;
    const boardName = value.boardName;
    const boardType = value.boardType;
    if (
      typeof boardId === 'string' &&
      boardId.length > 0 &&
      typeof boardName === 'string' &&
      boardName.length > 0 &&
      typeof boardType === 'string' &&
      boardType.length > 0
    ) {
      return { kind: 'use', boardId, boardName, boardType };
    }
    return undefined;
  }
  if (kind === 'ask') {
    const reason = value.reason;
    if (typeof reason === 'string' && reason.length > 0) {
      return { kind: 'ask', reason };
    }
  }
  return undefined;
}

/** Read board resolution, filter check and backlog allowance from typed preview fields only. */
export function readPublishPreviewMeta(
  preview: TicketPreviewResponse | undefined,
  allowBacklogDefault = false,
  selectedBoardId = '',
): PublishPreviewMeta {
  if (preview === undefined) {
    return {
      valid: false,
      metaError: 'Preview payload is missing.',
      board: { kind: 'ask', reason: 'Choose a board for this project.' },
      boardFilterMismatch: 'Board filter status is unknown; publishing is blocked.',
      allowBacklog: allowBacklogDefault,
    };
  }
  const boardResolution = parseBoardResolution(preview.boardResolution);
  const metaError =
    boardResolution === undefined ? 'Board resolution metadata is missing or invalid.' : null;
  const board = boardResolution ?? { kind: 'ask', reason: 'Choose a board for this project.' };
  let boardFilterMismatch: string | null;
  if (preview.boardFilter === undefined) {
    boardFilterMismatch = 'Board filter status is unknown; publishing is blocked.';
  } else {
    const mismatch = preview.boardFilter.mismatch;
    boardFilterMismatch =
      mismatch === null
        ? null
        : typeof mismatch === 'string' && mismatch.length > 0
          ? mismatch
          : 'Board filter check is invalid; publishing is blocked.';
  }
  const chosenBoardId = selectedBoardId.trim();
  if (board.kind === 'ask' && chosenBoardId.length > 0) {
    const checkedBoardId = preview.boardFilter?.checkedBoardId;
    if (checkedBoardId !== chosenBoardId) {
      boardFilterMismatch =
        boardFilterMismatch ??
        'Board filter has not been checked for the chosen board; publishing is blocked.';
    }
  }
  const allowBacklog = preview.allowBacklog ?? allowBacklogDefault;
  return {
    valid: metaError === null && boardResolution !== undefined,
    metaError,
    board,
    boardFilterMismatch,
    allowBacklog,
  };
}

export type IterationChoiceState =
  | { readonly kind: 'unset' }
  | { readonly kind: 'sprint'; readonly sprintId: string }
  | { readonly kind: 'backlog' }
  | { readonly kind: 'kanban'; readonly confirmed: boolean };

export type TreePlacementInput = {
  readonly rootDraftId: string;
  readonly childDraftIds: readonly string[];
  readonly applyToAll: boolean;
  readonly rootChoice: IterationChoiceState;
  readonly perTicketChoices: Readonly<Record<string, IterationChoiceState>>;
};

function buildPlacementChoice(
  boardId: string,
  iterationChoice: IterationChoiceState,
  boardType: string,
  allowBacklog: boolean,
): TicketPlacementChoice | null {
  const kanban = boardType.toLowerCase() === 'kanban';
  if (kanban) {
    if (iterationChoice.kind !== 'kanban' || !iterationChoice.confirmed) {
      return null;
    }
    return { kind: 'kanban', boardId, confirmNoSprint: true };
  }
  if (iterationChoice.kind === 'kanban') {
    return null;
  }
  switch (iterationChoice.kind) {
    case 'unset':
      return null;
    case 'sprint':
      return { kind: 'sprint', boardId, sprintId: iterationChoice.sprintId };
    case 'backlog':
      return allowBacklog ? { kind: 'backlog', boardId } : null;
    default:
      return assertNever(iterationChoice);
  }
}

/** True when the user picked a placement choice that is valid for the current board and flavour. */
export function publishPlacementComplete(
  boardId: string,
  boardType: string,
  iterationChoice: IterationChoiceState,
  allowBacklog: boolean,
): boolean {
  return buildPlacementChoice(boardId, iterationChoice, boardType, allowBacklog) !== null;
}

function iterationChoiceForDraft(input: TreePlacementInput, draftId: string): IterationChoiceState {
  if (input.applyToAll) {
    return input.rootChoice;
  }
  return input.perTicketChoices[draftId] ?? { kind: 'unset' };
}

/** True when every draft in the tree has a valid placement choice. */
export function treePlacementComplete(
  boardId: string,
  boardType: string,
  input: TreePlacementInput,
  allowBacklog: boolean,
): boolean {
  const allIds = [input.rootDraftId, ...input.childDraftIds];
  return allIds.every((id) => {
    const choice = iterationChoiceForDraft(input, id);
    return publishPlacementComplete(boardId, boardType, choice, allowBacklog);
  });
}

/** Placement body for POST /publish from the current tree and preview meta. */
export function buildPublishPlacementBody(
  previewMeta: PublishPreviewMeta,
  selectedBoardId: string,
  boardType: string,
  input: TreePlacementInput,
): PublishTicketDraftRequest['placement'] | null {
  const boardId = resolvePublishBoardId(previewMeta, selectedBoardId);
  const allowBacklog = previewMeta.allowBacklog;
  if (input.childDraftIds.length === 0) {
    const choice = iterationChoiceForDraft(input, input.rootDraftId);
    return buildPlacementChoice(boardId, choice, boardType, allowBacklog);
  }
  if (input.applyToAll) {
    const choice = buildPlacementChoice(boardId, input.rootChoice, boardType, allowBacklog);
    if (choice === null) {
      return null;
    }
    return { mode: 'all', choice };
  }
  const choices: Record<string, TicketPlacementChoice> = {};
  for (const draftId of [input.rootDraftId, ...input.childDraftIds]) {
    const iterationChoice = iterationChoiceForDraft(input, draftId);
    if (iterationChoice.kind === 'unset') {
      return null;
    }
    const choice = buildPlacementChoice(boardId, iterationChoice, boardType, allowBacklog);
    if (choice === null) {
      return null;
    }
    choices[draftId] = choice;
  }
  return { mode: 'per-ticket', choices };
}

export type PublishConfirmChildIssue = TicketIssueCreateChildIssue;

export type PublishConfirmPayload = TicketIssueCreateApprovalPayload;

/** Full publish approval payload via the shared schemas builder. */
export function buildPublishConfirmView(input: {
  readonly provider: string;
  readonly draft: TicketDraftResponse;
  readonly preview: TicketPreviewResponse;
  readonly boardId: string;
  readonly placement: PublishTicketDraftRequest['placement'];
  readonly childDraftIds: readonly string[];
  readonly saveBoardAsDefault: boolean;
  readonly children?: Readonly<Record<string, PublishConfirmChildIssue>>;
}): PublishConfirmPayload {
  return buildTicketIssueCreateApprovalPayload({
    draft: input.draft,
    preview: input.preview,
    provider: input.provider,
    container: input.draft.spec.target.container,
    iterationId: input.boardId,
    placement: input.placement,
    childDraftIds: input.childDraftIds,
    saveIterationAsDefault: input.saveBoardAsDefault,
    children: input.children,
  });
}

/** Hash for the publish approval dialog and consume gate. */
export function publishApprovalPayloadHash(payload: PublishConfirmPayload): string {
  return ticketIssueCreateApprovalPayloadHash(payload);
}

export type PublishFlowMode = 'create' | 'resume' | 'place-only';

/** Chooses whether the user is starting create, resuming after a crash, or confirming placement only. */
export function resolvePublishFlowMode(input: {
  readonly draftStatus?: TicketDraftResponse['status'];
  readonly sessionResult: PublishResultResponse | null;
  readonly linkedIssueKey?: string;
}): PublishFlowMode {
  if (input.draftStatus === 'publishing') {
    return 'resume';
  }
  const createSucceeded =
    input.sessionResult?.create.status === 'succeeded' ||
    (input.draftStatus === 'published' &&
      input.linkedIssueKey !== undefined &&
      input.linkedIssueKey.length > 0);
  const placeNeedsConfirmation =
    input.sessionResult?.place?.status === 'pending' ||
    input.sessionResult?.place?.status === 'in_flight' ||
    input.sessionResult?.place?.status === 'failed';
  if (createSucceeded && placeNeedsConfirmation) {
    return 'place-only';
  }
  if (
    input.draftStatus === 'published' &&
    input.linkedIssueKey !== undefined &&
    input.linkedIssueKey.length > 0 &&
    (input.sessionResult === null || input.sessionResult.place?.status !== 'succeeded')
  ) {
    return 'place-only';
  }
  return 'create';
}

/** Issue keys known from the draft record when session publish results are missing. */
export function issueKeysKnownFromDraft(draft: TicketDraftResponse | undefined): readonly string[] {
  if (draft === undefined) {
    return [];
  }
  const keys: string[] = [];
  if (draft.issueKey !== undefined && draft.issueKey.length > 0) {
    keys.push(draft.issueKey);
  }
  return keys;
}

/** Merges persisted draft status into an in-session publish result when a session result exists. */
export function reconcilePublishResultWithDraft(
  draft: TicketDraftResponse,
  result: PublishResultResponse | null,
): PublishResultResponse | null {
  if (result === null) {
    return null;
  }
  if (
    draft.status === 'published' &&
    (result.create.status === 'pending' || result.create.status === 'in_flight')
  ) {
    return {
      ...result,
      create: { ...result.create, status: 'succeeded' },
      issueKey: draft.issueKey ?? result.issueKey,
      place:
        result.place !== undefined &&
        (result.place.status === 'pending' || result.place.status === 'in_flight')
          ? { ...result.place, status: 'succeeded' }
          : result.place,
    };
  }
  if (
    draft.status === 'failed' &&
    (result.create.status === 'pending' || result.create.status === 'in_flight')
  ) {
    return { ...result, create: { status: 'failed' } };
  }
  return result;
}

/** Blocking reason when ticket-tree children are not fully loaded, validated, or filter-clean. */
export function treePublishGateReason(input: {
  readonly childDraftIds: readonly string[];
  readonly treeLoading: boolean;
  readonly treeError: boolean;
  readonly treeComplete: boolean;
  readonly childValidationsById: Readonly<Record<string, TicketValidationResponse | undefined>>;
  readonly childPreviewMetas: Readonly<Record<string, PublishPreviewMeta>>;
  readonly childDraftsById: Readonly<Record<string, TicketDraftResponse | undefined>>;
}): string | null {
  if (input.childDraftIds.length === 0) {
    return null;
  }
  if (input.treeLoading) {
    return 'Loading child drafts for this tree…';
  }
  if (input.treeError) {
    return 'A child draft or preview failed to load.';
  }
  if (!input.treeComplete) {
    return 'Every child draft must load before publishing.';
  }
  for (const childId of input.childDraftIds) {
    const draft = input.childDraftsById[childId];
    const validation = input.childValidationsById[childId];
    const meta = input.childPreviewMetas[childId];
    if (draft === undefined) {
      return 'A child draft is missing from the tree preview.';
    }
    if (validation === undefined) {
      return `Validation has not run for child ticket “${draft.spec.title}”.`;
    }
    if (validation.specHash !== hashPayload(draft.spec) || !isValidationReady(validation)) {
      return `Child ticket “${draft.spec.title}” is not validated and ready.`;
    }
    if (meta === undefined || !meta.valid) {
      return meta?.metaError ?? `Child ticket “${draft.spec.title}” has invalid preview metadata.`;
    }
    if (meta.boardFilterMismatch !== null) {
      return meta.boardFilterMismatch;
    }
  }
  return null;
}

export function formatPublishConfirmDestination(input: {
  readonly site: string;
  readonly project: string;
  readonly boardId: string;
  readonly placement: PublishTicketDraftRequest['placement'];
  readonly placeBinding: string | null;
}): string {
  const placementLabel = JSON.stringify(input.placement);
  const parts = [
    `site=${input.site}`,
    `project=${input.project}`,
    `board=${input.boardId}`,
    `placement=${placementLabel}`,
  ];
  if (input.placeBinding !== null) {
    parts.push(`place=${input.placeBinding}`);
  }
  return parts.join('; ');
}

/** Approval binding destination for creating issues: `<provider>:<container>`. */
export function createDestination(provider: string, container: string): string | null {
  const key = container.trim();
  return key.length > 0 ? `${provider}:${key}` : null;
}

/**
 * Approval binding for a place approval: `<provider>:<container>` followed by the unique issue keys
 * in code-point order, joined with tabs (same canonical form as the server placement destination).
 */
export function placeDestination(
  provider: string,
  container: string,
  issueKeys: readonly string[],
): string | null {
  const trimmed = container.trim();
  if (trimmed.length === 0 || issueKeys.length === 0) {
    return null;
  }
  const sorted = [...new Set(issueKeys)].sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  return `${provider}:${trimmed}\t${sorted.join('\t')}`;
}

/** Explains why Publish stays disabled, including server draft status and in-session results. */
export function publishDisabledReason(input: {
  readonly writesEnabled: boolean;
  readonly validation: TicketValidationResponse | null;
  readonly previewMeta: PublishPreviewMeta;
  readonly boardId: string;
  readonly iterationChoice: IterationChoiceState;
  readonly boardType: string;
  readonly treePlacement: TreePlacementInput;
  readonly publishResult: PublishResultResponse | null;
  readonly draftStatus?: TicketDraftResponse['status'];
  readonly linkedIssueKey?: string;
  readonly treeGateReason?: string | null;
  readonly flowMode?: PublishFlowMode;
}): string | null {
  const flowMode = input.flowMode ?? 'create';
  if (flowMode === 'create' && input.draftStatus === 'publishing') {
    return 'Use Resume publish to continue this operation.';
  }
  if (flowMode === 'create' && input.draftStatus === 'published') {
    return 'This draft is already published; starting another create is blocked.';
  }
  if (
    flowMode === 'create' &&
    input.linkedIssueKey !== undefined &&
    input.linkedIssueKey.length > 0
  ) {
    return 'This draft is already linked to an issue; starting another create is blocked.';
  }
  const createStatus = input.publishResult?.create.status;
  const placeStatus = input.publishResult?.place?.status;
  const awaitingRecovery =
    input.publishResult?.create.needsRecoveryConfirmation === true &&
    input.publishResult.create.recoveryCandidate !== undefined;
  const createActive =
    createStatus === 'succeeded' || createStatus === 'in_flight' || createStatus === 'pending';
  const placeActive =
    placeStatus === 'succeeded' || placeStatus === 'in_flight' || placeStatus === 'pending';
  if (flowMode === 'create' && (createActive || placeActive) && !awaitingRecovery) {
    return 'This draft already has a publish in progress or completed.';
  }
  if (!input.writesEnabled) {
    return null;
  }
  if (!input.previewMeta.valid) {
    return input.previewMeta.metaError ?? 'Preview metadata is invalid.';
  }
  if (!isValidationReady(input.validation)) {
    return 'Validation is not ready.';
  }
  if (input.previewMeta.boardFilterMismatch !== null) {
    return input.previewMeta.boardFilterMismatch;
  }
  if (input.previewMeta.board.kind === 'ask' && input.boardId.trim().length === 0) {
    return 'Choose a board before publishing.';
  }
  if (input.treeGateReason !== undefined && input.treeGateReason !== null) {
    return input.treeGateReason;
  }
  if (
    !treePlacementComplete(
      input.boardId,
      input.boardType,
      input.treePlacement,
      input.previewMeta.allowBacklog,
    )
  ) {
    return 'Choose iteration placement for every ticket.';
  }
  return null;
}

export type PublishDialogProps = {
  readonly preview: TicketPreviewResponse | undefined;
  readonly validation: TicketValidationResponse | null;
  readonly boards: TicketBoardListResponse | undefined;
  readonly boardsLoading?: boolean;
  readonly boardsError?: string | null;
  readonly onBoardsRetry?: () => void;
  readonly iterations: TicketIterationListResponse | undefined;
  readonly iterationsLoading?: boolean;
  readonly iterationsError?: string | null;
  readonly onIterationsRetry?: () => void;
  readonly draftStatus?: TicketDraftResponse['status'];
  readonly linkedIssueKey?: string;
  readonly draftTitlesById?: Readonly<Record<string, string>>;
  readonly previewMeta: PublishPreviewMeta;
  readonly selectedBoardId: string;
  readonly onBoardChange: (boardId: string) => void;
  readonly saveBoardAsDefault: boolean;
  readonly onSaveBoardAsDefaultChange: (value: boolean) => void;
  readonly iterationChoice: IterationChoiceState;
  readonly onIterationChoiceChange: (choice: IterationChoiceState) => void;
  readonly childDraftIds: readonly string[];
  readonly applyPlacementToAll: boolean;
  readonly onApplyPlacementToAllChange: (value: boolean) => void;
  readonly treePlacement: TreePlacementInput;
  readonly onPerTicketIterationChange: (draftId: string, choice: IterationChoiceState) => void;
  readonly writesEnabled: boolean;
  readonly providerLabel: string;
  readonly publishAvailable?: boolean;
  readonly onCopyMarkdown: () => void;
  readonly onCopyProviderBody: () => void;
  readonly onPublish: () => void;
  readonly publishPending?: boolean;
  readonly publishDisabledReason?: string | null;
  readonly publishOperationError?: string | null;
  readonly publishResult?: PublishResultResponse | null;
  readonly recoveryConfirmed: boolean;
  readonly onConfirmRecovery: () => void;
  readonly recoveryContext?: { readonly project: string; readonly summary: string };
  readonly clipboardStatus?: string | null;
  readonly treeGateReason?: string | null;
  readonly flowMode?: PublishFlowMode;
  readonly onConfirmPlacement?: () => void;
  readonly draft?: TicketDraftResponse;
};

/** True when the server rejected a publish because the approved write no longer matches reality. */
export function isChangedSinceApproval(error: ApiError): boolean {
  return (
    error.status === 409 &&
    (error.code === 'base_revision_changed' ||
      error.code === 'payload_hash_mismatch' ||
      error.code === 'ground_truth_changed')
  );
}

/** True when the server refused the write because the active provider cannot publish. */
export function isPublishUnsupported(error: ApiError): boolean {
  return error.status === 422 && error.code === 'unsupported_in_none_mode';
}

export function approvalFailureMessage(error: unknown): string {
  if (!isApiError(error)) {
    return 'Something went wrong. Try again.';
  }
  if (isChangedSinceApproval(error)) {
    return `${error.title}: the draft or its target changed since you approved this write. Review the refreshed preview and request a fresh approval.`;
  }
  if (
    error.code === 'approval_required' ||
    error.code === 'approval_invalid' ||
    error.code === 'approval_used' ||
    error.code === 'stale'
  ) {
    return `${error.title}: request a fresh confirmation before retrying.`;
  }
  return error.title;
}

export function PublishDialog({
  preview,
  validation,
  boards,
  boardsLoading = false,
  boardsError,
  onBoardsRetry,
  iterations,
  iterationsLoading = false,
  iterationsError,
  onIterationsRetry,
  draftStatus,
  linkedIssueKey,
  draftTitlesById = {},
  previewMeta,
  selectedBoardId,
  onBoardChange,
  saveBoardAsDefault,
  onSaveBoardAsDefaultChange,
  iterationChoice,
  onIterationChoiceChange,
  childDraftIds,
  applyPlacementToAll,
  onApplyPlacementToAllChange,
  treePlacement,
  onPerTicketIterationChange,
  writesEnabled,
  providerLabel,
  publishAvailable = true,
  onCopyMarkdown,
  onCopyProviderBody,
  onPublish,
  publishPending = false,
  publishDisabledReason: publishDisabledReasonOverride,
  publishOperationError,
  publishResult,
  recoveryConfirmed,
  onConfirmRecovery,
  recoveryContext,
  clipboardStatus,
  treeGateReason,
  flowMode = 'create',
  onConfirmPlacement,
  draft,
}: PublishDialogProps): React.JSX.Element {
  const resolvedBoardId =
    previewMeta.board.kind === 'use' ? previewMeta.board.boardId : selectedBoardId;
  const boardType =
    previewMeta.board.kind === 'use'
      ? previewMeta.board.boardType
      : (boards?.items.find((board) => board.id === resolvedBoardId)?.kind ?? 'scrum');
  const isKanban = boardType.toLowerCase() === 'kanban';
  const usePreviewBoardIterations =
    previewMeta.board.kind === 'use' &&
    preview !== undefined &&
    (preview.iterationOptions?.length ?? 0) > 0;
  const iterationOptions = usePreviewBoardIterations
    ? (preview?.iterationOptions ?? [])
    : (iterations?.items ?? []);
  const disabledReason =
    publishDisabledReasonOverride ??
    publishDisabledReason({
      writesEnabled,
      validation,
      previewMeta,
      boardId: resolvedBoardId,
      iterationChoice,
      boardType,
      treePlacement,
      publishResult: publishResult ?? null,
      draftStatus,
      linkedIssueKey,
      treeGateReason,
      flowMode,
    });
  const placeDisabledReason =
    flowMode === 'place-only'
      ? publishDisabledReason({
          writesEnabled,
          validation,
          previewMeta,
          boardId: resolvedBoardId,
          iterationChoice,
          boardType,
          treePlacement,
          publishResult: publishResult ?? null,
          draftStatus,
          linkedIssueKey,
          treeGateReason,
          flowMode: 'place-only',
        })
      : null;

  const treeIds =
    treePlacement.rootDraftId.length > 0 ? [treePlacement.rootDraftId, ...childDraftIds] : [];
  const perTicketPlacement = treeIds.length > 1 && !applyPlacementToAll;

  function draftTitle(draftId: string): string {
    return draftTitlesById[draftId] ?? `Draft ${draftId.slice(0, 8)}`;
  }

  return (
    <section
      data-testid="publish-dialog"
      className="panel tinted"
      aria-labelledby="publish-heading"
    >
      <header className="tinted-header" id="publish-heading">
        Publish and placement
      </header>
      <div className="card stack" data-gap="4">
        {publishOperationError !== undefined && publishOperationError !== null ? (
          <div
            role="alert"
            className="stripe"
            data-tone="danger"
            data-testid="publish-operation-error"
          >
            <p>{publishOperationError}</p>
          </div>
        ) : null}
        {previewMeta.boardFilterMismatch !== null ? (
          <div role="alert" className="stripe" data-tone="danger">
            <p>{previewMeta.boardFilterMismatch}</p>
          </div>
        ) : null}
        {!previewMeta.valid && previewMeta.metaError !== null ? (
          <div role="alert" className="stripe" data-tone="danger">
            <p>{previewMeta.metaError}</p>
          </div>
        ) : null}

        {draftStatus === 'publishing' &&
        (publishResult === undefined ||
          publishResult === null ||
          publishResult.create.status === 'pending' ||
          publishResult.create.status === 'in_flight') ? (
          <div className="stripe" data-tone="warning" data-testid="publish-outcome-unknown">
            <p>
              Publish step outcome is unknown after a reload. Confirm a recovery match if prompted
              instead of starting a new publish.
            </p>
          </div>
        ) : null}

        {writesEnabled && publishAvailable ? (
          <>
            {previewMeta.board.kind === 'use' ? (
              <p>
                Board <strong>{previewMeta.board.boardName}</strong> ({previewMeta.board.boardType})
              </p>
            ) : (
              <fieldset data-testid="board-chooser" className="stack" data-gap="3">
                <legend>Board (required)</legend>
                <p className="stripe" data-tone="warning">
                  {previewMeta.board.reason}
                </p>
                {boardsLoading ? <p className="muted">Loading boards…</p> : null}
                {boardsError !== undefined && boardsError !== null ? (
                  <div role="alert" className="stripe" data-tone="danger">
                    <p>{boardsError}</p>
                    {onBoardsRetry !== undefined ? (
                      <Button type="button" variant="secondary" size="sm" onClick={onBoardsRetry}>
                        Retry
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                {!boardsLoading &&
                (boardsError === undefined || boardsError === null) &&
                (boards?.items.length ?? 0) === 0 ? (
                  <p className="muted">No boards returned for this project.</p>
                ) : null}
                <Field label="Board">
                  <Select
                    label="Board"
                    value={selectedBoardId.length > 0 ? selectedBoardId : undefined}
                    onValueChange={onBoardChange}
                    options={(boards?.items ?? []).map((board) => ({
                      value: board.id,
                      label: `${board.name} (${board.kind})`,
                    }))}
                  />
                </Field>
                <Checkbox
                  label="Save as this flavour's default"
                  checked={saveBoardAsDefault}
                  onCheckedChange={(checked) => {
                    onSaveBoardAsDefaultChange(checked === true);
                  }}
                />
              </fieldset>
            )}

            <fieldset
              data-testid="iteration-question"
              className="stack"
              data-gap="3"
              aria-labelledby="iteration-placement-legend"
            >
              <legend id="iteration-placement-legend">Iteration placement (required)</legend>
              {iterationsLoading ? <p className="muted">Loading iterations…</p> : null}
              {iterationsError !== undefined && iterationsError !== null ? (
                <div role="alert" className="stripe" data-tone="danger">
                  <p>{iterationsError}</p>
                  {onIterationsRetry !== undefined ? (
                    <Button type="button" variant="secondary" size="sm" onClick={onIterationsRetry}>
                      Retry
                    </Button>
                  ) : null}
                </div>
              ) : null}
              {!iterationsLoading &&
              (iterationsError === undefined || iterationsError === null) &&
              !isKanban &&
              iterationOptions.length === 0 ? (
                <p className="muted">No active or future iterations returned for this board.</p>
              ) : null}
              {childDraftIds.length > 0 ? (
                <Checkbox
                  label="Apply the same placement to all tickets in the tree"
                  checked={applyPlacementToAll}
                  onCheckedChange={(checked) => {
                    onApplyPlacementToAllChange(checked === true);
                  }}
                />
              ) : null}
              {isKanban ? (
                (applyPlacementToAll ? [treePlacement.rootDraftId] : treeIds).map((draftId) => {
                  const choice = applyPlacementToAll
                    ? iterationChoice
                    : (treePlacement.perTicketChoices[draftId] ?? { kind: 'unset' as const });
                  return (
                    <Checkbox
                      key={draftId}
                      data-testid="kanban-no-sprint-confirm"
                      data-tree-draft-id={perTicketPlacement ? draftId : undefined}
                      label={
                        perTicketPlacement
                          ? `No iteration for ${draftTitle(draftId)}: goes to the board`
                          : 'No iteration: goes to the board'
                      }
                      checked={choice.kind === 'kanban' && choice.confirmed}
                      onCheckedChange={(checked) => {
                        const next = { kind: 'kanban' as const, confirmed: checked === true };
                        if (applyPlacementToAll) {
                          onIterationChoiceChange(next);
                        } else {
                          onPerTicketIterationChange(draftId, next);
                        }
                      }}
                    />
                  );
                })
              ) : (
                <IterationRadioGroup>
                  {(applyPlacementToAll ? [treePlacement.rootDraftId] : treeIds).map((draftId) => (
                    <fieldset key={draftId} className="stack" data-gap="2">
                      <legend>
                        {treeIds.length > 1 ? draftTitle(draftId) : 'Iteration placement'}
                      </legend>
                      {iterationOptions.map((iteration) => {
                        const choice = applyPlacementToAll
                          ? iterationChoice
                          : (treePlacement.perTicketChoices[draftId] ?? { kind: 'unset' as const });
                        return (
                          <label
                            key={`${draftId}-${iteration.id}`}
                            className="cluster"
                            data-gap="2"
                          >
                            <input
                              type="radio"
                              name={`iteration-placement-${draftId}`}
                              data-testid={`sprint-option-${iteration.id}`}
                              data-tree-draft-id={perTicketPlacement ? draftId : undefined}
                              value={iteration.id}
                              checked={choice.kind === 'sprint' && choice.sprintId === iteration.id}
                              onChange={() => {
                                const next = { kind: 'sprint' as const, sprintId: iteration.id };
                                if (applyPlacementToAll) {
                                  onIterationChoiceChange(next);
                                } else {
                                  onPerTicketIterationChange(draftId, next);
                                }
                              }}
                            />
                            <span>
                              {iteration.name}{' '}
                              {iteration.state === 'active' ? (
                                <Badge tone="accent">Active iteration</Badge>
                              ) : null}
                            </span>
                          </label>
                        );
                      })}
                      {previewMeta.allowBacklog ? (
                        <label className="cluster" data-gap="2">
                          <input
                            type="radio"
                            name={`iteration-placement-${draftId}`}
                            data-testid="sprint-backlog-option"
                            data-tree-draft-id={perTicketPlacement ? draftId : undefined}
                            value="backlog"
                            checked={
                              (applyPlacementToAll
                                ? iterationChoice
                                : (treePlacement.perTicketChoices[draftId] ?? { kind: 'unset' })
                              ).kind === 'backlog'
                            }
                            onChange={() => {
                              const next = { kind: 'backlog' as const };
                              if (applyPlacementToAll) {
                                onIterationChoiceChange(next);
                              } else {
                                onPerTicketIterationChange(draftId, next);
                              }
                            }}
                          />
                          <span>Backlog, no iteration</span>
                        </label>
                      ) : null}
                    </fieldset>
                  ))}
                </IterationRadioGroup>
              )}
            </fieldset>
          </>
        ) : null}

        {publishResult !== undefined && publishResult !== null ? (
          <PublishResultSteps
            result={publishResult}
            draftStatus={draftStatus}
            recoveryConfirmed={recoveryConfirmed}
            onConfirmRecovery={onConfirmRecovery}
            recoveryContext={recoveryContext}
            draftIssueKeys={issueKeysKnownFromDraft(draft)}
          />
        ) : draftStatus === 'publishing' || draftStatus === 'failed' ? (
          <div className="stripe" data-tone="warning" data-testid="publish-outcome-unknown">
            <p>
              Step outcomes are unknown until the server returns a publish response. Confirm a
              recovery match if prompted, or use Resume publish with your current placement choices.
            </p>
            {issueKeysKnownFromDraft(draft).length > 0 ? (
              <PublishCleanupChecklist issueKeys={issueKeysKnownFromDraft(draft)} />
            ) : null}
          </div>
        ) : null}

        {writesEnabled && publishAvailable ? (
          <div className="stack" data-gap="2">
            {flowMode === 'place-only' && onConfirmPlacement !== undefined ? (
              <Button
                type="button"
                data-testid="confirm-placement-button"
                variant="primary"
                disabled={placeDisabledReason !== null || publishPending}
                onClick={onConfirmPlacement}
              >
                {publishPending ? 'Confirming…' : 'Confirm placement'}
              </Button>
            ) : (
              <Button
                type="button"
                data-testid="publish-button"
                variant="primary"
                disabled={disabledReason !== null || publishPending}
                onClick={onPublish}
              >
                {publishPending
                  ? 'Publishing…'
                  : flowMode === 'resume'
                    ? 'Resume publish'
                    : 'Publish'}
              </Button>
            )}
            {(flowMode === 'place-only' ? placeDisabledReason : disabledReason) !== null ? (
              <p role="status" className="muted">
                {flowMode === 'place-only' ? placeDisabledReason : disabledReason}
              </p>
            ) : null}
          </div>
        ) : (
          <div className="stack" data-gap="2">
            {!publishAvailable ? (
              <>
                <EmptyState
                  testId="publish-unavailable"
                  title="Publishing is not available"
                  description="Drafts stay local and can be exported with the copy buttons below."
                />
                <Button type="button" data-testid="publish-button" variant="primary" disabled>
                  Publish
                </Button>
              </>
            ) : null}
            <div className="cluster" data-gap="3">
              <Button
                type="button"
                data-testid="export-copy-markdown"
                variant="secondary"
                onClick={onCopyMarkdown}
              >
                Copy Markdown
              </Button>
              <Button
                type="button"
                data-testid="export-copy-provider-body"
                variant="secondary"
                onClick={onCopyProviderBody}
              >
                Copy provider body
              </Button>
            </div>
            {publishAvailable ? (
              <p className="muted">{providerLabel} writes are off; export only.</p>
            ) : null}
            {clipboardStatus !== undefined && clipboardStatus !== null ? (
              <p role="status">{clipboardStatus}</p>
            ) : null}
          </div>
        )}
      </div>
    </section>
  );
}

type PublishResultStepsProps = {
  readonly result: PublishResultResponse;
  readonly draftStatus?: TicketDraftResponse['status'];
  readonly recoveryConfirmed: boolean;
  readonly onConfirmRecovery: () => void;
  readonly recoveryContext?: { readonly project: string; readonly summary: string };
  readonly draftIssueKeys?: readonly string[];
};

function PublishResultSteps({
  result,
  draftStatus,
  recoveryConfirmed,
  onConfirmRecovery,
  recoveryContext,
  draftIssueKeys = [],
}: PublishResultStepsProps): React.JSX.Element {
  const steps: Array<{
    readonly label: string;
    readonly status: PublishResultResponse['create'];
    readonly testId: string;
  }> = [
    { label: 'Create issue', status: result.create, testId: 'publish-step-0' },
    ...(result.place !== undefined
      ? [{ label: 'Place on board', status: result.place, testId: 'publish-step-1' }]
      : []),
  ];
  const issueKeys: string[] = [];
  if (result.issueKey !== undefined) {
    issueKeys.push(result.issueKey);
  }
  if (result.issueKeysByDraftId !== undefined) {
    for (const key of Object.values(result.issueKeysByDraftId)) {
      if (!issueKeys.includes(key)) {
        issueKeys.push(key);
      }
    }
  }
  for (const key of draftIssueKeys) {
    if (!issueKeys.includes(key)) {
      issueKeys.push(key);
    }
  }
  const recovery =
    result.create.needsRecoveryConfirmation === true &&
    result.create.recoveryCandidate !== undefined;
  return (
    <section className="stack" data-gap="3" aria-label="Publish steps">
      {draftStatus !== undefined ? <p className="muted">Draft status: {draftStatus}</p> : null}
      {steps.map((step) => (
        <PublishStepStatusCard
          key={step.testId}
          testId={step.testId}
          title={step.label}
          status={step.status.status}
        />
      ))}
      {result.issueKey !== undefined ? <p>Created issue {result.issueKey}</p> : null}
      {recovery && !recoveryConfirmed ? (
        <div className="stripe" data-tone="warning" data-testid="publish-recovery-prompt">
          <p>
            Found a possible existing issue with the same project, reporter and summary as this
            draft.
            {recoveryContext !== undefined ? (
              <>
                {' '}
                Project {recoveryContext.project}; summary “{recoveryContext.summary}”.
              </>
            ) : null}{' '}
            Candidate {result.create.recoveryCandidate?.issueKey} (operation{' '}
            {result.create.recoveryCandidate?.operationId}). Confirm this match before continuing.
          </p>
          <Button type="button" variant="secondary" onClick={onConfirmRecovery}>
            Confirm recovery match
          </Button>
        </div>
      ) : null}
      {result.create.status === 'failed' || result.place?.status === 'failed' ? (
        <PublishCleanupChecklist issueKeys={issueKeys} />
      ) : null}
    </section>
  );
}

function PublishCleanupChecklist({
  issueKeys,
}: {
  readonly issueKeys: readonly string[];
}): React.JSX.Element {
  return (
    <div className="stripe" data-tone="warning" data-testid="publish-cleanup-checklist">
      <h3>Cleanup checklist</h3>
      <p>Ambrosio does not delete provider issues automatically.</p>
      <ul>
        {issueKeys.map((key) => (
          <li key={key}>
            Verify issue {key} in the provider and close or update it manually if needed.
          </li>
        ))}
        <li>Re-run validation and publish only after fixing the reported failure.</li>
      </ul>
    </div>
  );
}

function PublishStepStatusCard({
  testId,
  title,
  status,
}: {
  readonly testId: string;
  readonly title: string;
  readonly status: string;
}): React.JSX.Element {
  const tone =
    status === 'succeeded'
      ? 'success'
      : status === 'failed'
        ? 'danger'
        : status === 'in_flight'
          ? 'accent'
          : 'neutral';
  return (
    <div data-testid={testId} className="stripe" data-tone={tone}>
      <span className="cluster" data-gap="2">
        <Badge tone={tone}>{status}</Badge>
        <span>{title}</span>
      </span>
    </div>
  );
}

function IterationRadioGroup({
  children,
}: {
  readonly children: React.ReactNode;
}): React.JSX.Element {
  return (
    <div className="stack" data-gap="3">
      {children}
    </div>
  );
}

/** Resolves the board id used for placement from preview metadata or the user's choice. */
export function resolvePublishBoardId(
  previewMeta: PublishPreviewMeta,
  selectedBoardId: string,
): string {
  return previewMeta.board.kind === 'use' ? previewMeta.board.boardId : selectedBoardId;
}

/** Resolves the board type for the effective placement board. */
export function resolveBoardType(
  previewMeta: PublishPreviewMeta,
  selectedBoardId: string,
  boards: TicketBoardListResponse | undefined,
): string {
  if (previewMeta.board.kind === 'use') {
    return previewMeta.board.boardType;
  }
  const boardId = selectedBoardId.trim();
  if (boardId.length === 0) {
    return 'scrum';
  }
  return boards?.items.find((board) => board.id === boardId)?.kind ?? 'scrum';
}

/** Returns the linked issue key for a draft when one is known. */
export function linkedIssueKey(
  draft: TicketDraftResponse | undefined,
  publishedIssueKey: string | undefined,
): string | undefined {
  if (draft?.issueKey !== undefined && draft.issueKey.length > 0) {
    return draft.issueKey;
  }
  if (publishedIssueKey !== undefined && publishedIssueKey.length > 0) {
    return publishedIssueKey;
  }
  if (draft === undefined) {
    return undefined;
  }
  if (draft.spec.origin === 'imported') {
    return draft.spec.source.issue;
  }
  return undefined;
}

/** Whether the description-update panel may be shown for this draft. */
export function canProposeDescriptionUpdate(input: {
  readonly writesEnabled: boolean;
  readonly draft: TicketDraftResponse | undefined;
  readonly publishedIssueKey: string | undefined;
}): boolean {
  if (!input.writesEnabled || input.draft === undefined) {
    return false;
  }
  if (input.draft.status !== 'published') {
    return false;
  }
  if (input.draft.spec.origin !== 'imported') {
    return false;
  }
  const key = linkedIssueKey(input.draft, input.publishedIssueKey);
  return key !== undefined;
}

/** Approval binding destination for a description update. */
export function descriptionUpdateDestination(provider: string, issueKey: string): string {
  return `${provider}:${issueKey}`;
}

/** Collects sorted issue keys for a place approval binding across a publish tree. */
export function collectPlacementIssueKeys(
  draft: TicketDraftResponse,
  publishedIssueKey: string | undefined,
  issueKeysByDraftId?: Readonly<Record<string, string>>,
): readonly string[] | null {
  const keys: string[] = [];
  const root = linkedIssueKey(draft, publishedIssueKey);
  if (root !== undefined && root.length > 0) {
    keys.push(root);
  }
  for (const childId of draft.childDraftIds) {
    const childKey = issueKeysByDraftId?.[childId];
    if (childKey !== undefined && childKey.length > 0) {
      keys.push(childKey);
    }
  }
  const unique = [...new Set(keys)].sort();
  const expectedCount = draft.childDraftIds.length + 1;
  if (draft.childDraftIds.length > 0 && unique.length < expectedCount) {
    return null;
  }
  return unique;
}
