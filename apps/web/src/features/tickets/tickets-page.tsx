// SPDX-License-Identifier: Apache-2.0
/** Ticket Studio: drafts, interview, validation, preview and publish. */
/* eslint-disable react-refresh/only-export-components -- the citation mapper is part of the public API */

import { assertNever, hashPayload } from '@ambrosio/kernel';
import {
  APPROVAL_TTL_MINUTES,
  buildTicketIssueUpdateApprovalPayload,
  isToggleModeOn,
  ticketIssueUpdateApprovalPayloadHash,
  UnitRefSchema,
  validate,
} from '@ambrosio/schemas';
import type {
  AgentEvent,
  PublishResultResponse,
  TicketDraftListResponse,
  TicketDraftResponse,
  TicketPreviewResponse,
  TicketValidationResponse,
} from '@ambrosio/schemas';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMatch, useNavigate } from 'react-router';

import {
  useCreateTicketDraft,
  useFlavours,
  useTicketBoards,
  useTicketIterations,
  usePublishTicketDraft,
  useProposeDescriptionUpdate,
  useTicketDraft,
  useTicketDrafts,
  useTicketInterview,
  useTicketPreview,
  useTicketProvider,
  useTicketTreeMembers,
  useTicketTreeValidations,
  useValidateTicketDraft,
} from '../../api/hooks/tickets';
import { useCreateApproval, useToggles } from '../../api/hooks/platform';
import { isApiError } from '../../api/errors';
import { getActiveWorkspaceSlug } from '../../api/workspace';
import { ConfirmWriteDialog } from '../../components/ai/confirm-write-dialog';
import { Markdown } from '../../components/ai/markdown';
import type { ChipReference } from '../../components/ai/reference-chips';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogFooter } from '../../components/ui/dialog';
import { EmptyState } from '../../components/ui/empty-state';
import { Skeleton } from '../../components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs';
import { COPY } from '../../lib/copy';

import {
  FlavourPicker,
  buildFlavourDetailsFromList,
  type FlavourDisplayDetails,
} from './flavour-picker';
import { InterviewPanel } from './interview-panel';
import {
  PublishDialog,
  approvalFailureMessage,
  isChangedSinceApproval,
  isPublishUnsupported,
  buildPublishConfirmView,
  buildPublishPlacementBody,
  type PublishConfirmChildIssue,
  canProposeDescriptionUpdate,
  collectPlacementIssueKeys,
  createDestination,
  descriptionUpdateDestination,
  formatPublishConfirmDestination,
  linkedIssueKey,
  placeDestination,
  publishApprovalPayloadHash,
  readPublishPreviewMeta,
  reconcilePublishResultWithDraft,
  resolveBoardType,
  resolvePublishBoardId,
  resolvePublishFlowMode,
  treePublishGateReason,
  type IterationChoiceState,
  type TreePlacementInput,
} from './publish-dialog';
import { copyTextToClipboard } from './clipboard';
import { ValidationReport } from './validation-report';

function flattenDraftPages(
  data: { readonly pages: ReadonlyArray<TicketDraftListResponse> } | undefined,
): readonly TicketDraftListResponse['items'][number][] {
  if (data === undefined) {
    return [];
  }
  const rows: TicketDraftListResponse['items'][number][] = [];
  for (const page of data.pages) {
    rows.push(...page.items);
  }
  return rows;
}

/** Default chosen: poll interval while publish steps stay pending or in-flight. */
const PUBLISH_STEP_POLL_MS = 2000 as const;

function chipReferencesFromSpec(spec: TicketDraftResponse['spec']): readonly ChipReference[] {
  return spec.references.map((reference) => ({
    kind: 'unit' as const,
    ref: reference.ref,
    resolved: validate(UnitRefSchema, reference.ref).ok,
  }));
}

const CODE_CITATION_PATTERN = /^([^:]+):(.+)@([^@#]+)#L(\d+)-L(\d+)$/;

type PreviewCitation = TicketPreviewResponse['citations'][number];

/** Maps one structured preview citation to a typed chip; unparseable code refs stay unresolved. */
export function chipReferenceFromCitation(citation: PreviewCitation): ChipReference {
  switch (citation.kind) {
    case 'ku':
      return {
        kind: 'unit',
        ref: citation.ref,
        resolved: validate(UnitRefSchema, citation.ref).ok,
      };
    case 'source':
      return { kind: 'source', label: citation.label, sourceId: citation.ref, resolved: true };
    case 'code': {
      const match = CODE_CITATION_PATTERN.exec(citation.ref);
      const repo = match?.[1];
      const path = match?.[2];
      const sha = match?.[3];
      const startLine = match?.[4];
      const endLine = match?.[5];
      if (
        repo === undefined ||
        path === undefined ||
        sha === undefined ||
        startLine === undefined ||
        endLine === undefined
      ) {
        return { kind: 'source', label: citation.label, sourceId: citation.ref, resolved: false };
      }
      return {
        kind: 'code',
        repo,
        path,
        sha,
        startLine: Number(startLine),
        endLine: Number(endLine),
        resolved: true,
      };
    }
    default:
      return assertNever(citation.kind);
  }
}

function chipReferencesFromPreview(
  spec: TicketDraftResponse['spec'] | undefined,
  preview: TicketPreviewResponse | undefined,
): readonly ChipReference[] {
  return [
    ...(spec === undefined ? [] : chipReferencesFromSpec(spec)),
    ...(preview?.citations ?? []).map(chipReferenceFromCitation),
  ];
}

function workspacePath(path: string): string {
  const slug = getActiveWorkspaceSlug();
  return slug === undefined ? path : `/ws/${slug}${path}`;
}

type ValidationCache = {
  readonly draftId: string;
  readonly specHash: string;
  readonly report: TicketValidationResponse;
};

type InterviewTurn = {
  readonly draftId: string;
  readonly message: string;
  readonly turnId: number;
};

type PendingPublish = {
  readonly createApprovalId?: string;
  readonly placeApprovalId?: string;
  readonly placement: NonNullable<ReturnType<typeof buildPublishPlacementBody>>;
  readonly childDraftIds: readonly string[];
  readonly payloadHash: string;
  readonly approvalPayload: unknown;
  readonly saveBoardAsDefault: boolean;
  readonly draftId: string;
};

type RecoveryMatchState = {
  readonly operationId: string;
  readonly issueKey: string;
  readonly pending: PendingPublish;
};

type ConfirmState =
  | { readonly kind: 'closed' }
  | {
      readonly kind: 'publish';
      readonly approvalPayload: unknown;
      readonly payloadHash: string;
      readonly createDestination: string;
      readonly placeDestination: string | null;
      readonly expiresAt: string;
      readonly placement: NonNullable<ReturnType<typeof buildPublishPlacementBody>>;
      readonly childDraftIds: readonly string[];
      readonly draftId: string;
      readonly saveBoardAsDefault: boolean;
    }
  | {
      readonly kind: 'place';
      readonly approvalPayload: unknown;
      readonly payloadHash: string;
      readonly placeDestination: string;
      readonly expiresAt: string;
      readonly pending: PendingPublish;
    }
  | {
      readonly kind: 'description';
      readonly payload: unknown;
      readonly payloadHash: string;
      readonly destination: string;
      readonly expiresAt: string;
      readonly draftId: string;
    };

function fieldMapRows(fieldMap: TicketPreviewResponse['fieldMap']): ReadonlyArray<{
  readonly name: string;
  readonly value: string;
  readonly required: boolean;
}> {
  return Object.entries(fieldMap).map(([name, raw]) => {
    if (typeof raw === 'object' && raw !== null && 'value' in raw) {
      const record = raw as { value: unknown; required?: boolean };
      return {
        name,
        value: typeof record.value === 'string' ? record.value : JSON.stringify(record.value),
        required: record.required === true,
      };
    }
    return { name, value: String(raw), required: false };
  });
}

function placementPlanLabel(
  choice: TicketPreviewResponse['placementPlan'][number]['choice'],
): string {
  if (
    choice === 'pending' ||
    typeof choice !== 'object' ||
    choice === null ||
    !('kind' in choice)
  ) {
    return choice === 'pending' ? 'pending' : String(choice);
  }
  switch (choice.kind) {
    case 'sprint':
      return `board ${choice.boardId}, iteration ${choice.sprintId}`;
    case 'backlog':
      return `board ${choice.boardId}, backlog`;
    case 'kanban':
      return `board ${choice.boardId}, no iteration (board only)`;
    default:
      return assertNever(choice);
  }
}

export function TicketsPage(): React.JSX.Element {
  const navigate = useNavigate();
  const draftsQuery = useTicketDrafts({ limit: 50 });
  const flavoursQuery = useFlavours();
  const togglesQuery = useToggles();
  const createDraft = useCreateTicketDraft();
  const validateDraft = useValidateTicketDraft();
  const publishDraft = usePublishTicketDraft();
  const descriptionUpdate = useProposeDescriptionUpdate();
  const createApproval = useCreateApproval();
  const projectMatch = useMatch('/ws/:slug/projects/:projectSlug/*');
  const providerQuery = useTicketProvider(projectMatch?.params.projectSlug);
  const [providerRejected, setProviderRejected] = useState(false);

  const [selectedId, setSelectedId] = useState<string | undefined>();
  const [flavourKey, setFlavourKey] = useState('');
  const [site, setSite] = useState('');
  const [project, setProject] = useState('');
  const [parentItem, setParentItem] = useState('');
  const [interviewTurn, setInterviewTurn] = useState<InterviewTurn | undefined>();
  const [interviewEvents, setInterviewEvents] = useState<readonly AgentEvent[]>([]);
  const [validationCache, setValidationCache] = useState<ValidationCache | null>(null);
  const [selectedBoardId, setSelectedBoardId] = useState('');
  const [saveBoardAsDefault, setSaveBoardAsDefault] = useState(false);
  const [iterationChoice, setIterationChoice] = useState<IterationChoiceState>({ kind: 'unset' });
  const [perTicketChoices, setPerTicketChoices] = useState<
    Readonly<Record<string, IterationChoiceState>>
  >({});
  const [applyPlacementToAll, setApplyPlacementToAll] = useState(false);
  const [interviewStreamError, setInterviewStreamError] = useState<string | null>(null);
  const [descriptionUpdateResultsByDraftId, setDescriptionUpdateResultsByDraftId] = useState<
    Readonly<Record<string, PublishResultResponse['create']>>
  >({});
  const [confirm, setConfirm] = useState<ConfirmState>({ kind: 'closed' });
  const [publishOperationError, setPublishOperationError] = useState<string | null>(null);
  const [publishResultsByDraftId, setPublishResultsByDraftId] = useState<
    Readonly<Record<string, PublishResultResponse>>
  >({});
  const [recoveryConfirmedByDraftId, setRecoveryConfirmedByDraftId] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const [pendingPublishByDraftId, setPendingPublishByDraftId] = useState<
    Readonly<Record<string, PendingPublish>>
  >({});
  const [clipboardStatus, setClipboardStatus] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [recoveryMatch, setRecoveryMatch] = useState<RecoveryMatchState | null>(null);
  const interviewTurnCounter = useRef(0);

  const draftQuery = useTicketDraft(selectedId);
  const previewBoardId = selectedBoardId.trim().length > 0 ? selectedBoardId.trim() : undefined;
  const previewQuery = useTicketPreview(selectedId, previewBoardId);
  const interviewActive =
    interviewTurn !== undefined && interviewTurn.draftId === selectedId && selectedId !== undefined;
  const interviewStream = useTicketInterview(
    interviewActive ? selectedId : undefined,
    interviewActive ? { message: interviewTurn.message, turnId: interviewTurn.turnId } : undefined,
  );

  const writesToggle = togglesQuery.data?.items.find(
    (toggle) => toggle.key === 'tickets.writes.enabled',
  );
  const writesEnabled = writesToggle !== undefined ? isToggleModeOn(writesToggle.mode) : false;

  const previewMeta = useMemo(
    () => readPublishPreviewMeta(previewQuery.data, false, selectedBoardId),
    [previewQuery.data, selectedBoardId],
  );

  const provider = providerQuery.data;
  const providerLabel = provider?.label ?? 'Ticket provider';
  const publishAvailable =
    provider !== undefined && provider.capabilities.publish && !providerRejected;
  const boardsAvailable = provider?.capabilities.boards === true;
  const iterationsAvailable = provider?.capabilities.iterations === true;

  const boardsQuery = useTicketBoards(
    writesEnabled === true && boardsAvailable ? draftQuery.data?.spec.target.container : undefined,
  );
  const resolvedBoardId = resolvePublishBoardId(previewMeta, selectedBoardId);
  const effectiveBoardType = resolveBoardType(previewMeta, selectedBoardId, boardsQuery.data);
  const previewSuppliesIterations =
    previewMeta.board.kind === 'use' && (previewQuery.data?.iterationOptions?.length ?? 0) > 0;
  const iterationsQuery = useTicketIterations(
    writesEnabled === true &&
      iterationsAvailable &&
      resolvedBoardId.length > 0 &&
      effectiveBoardType.toLowerCase() !== 'kanban' &&
      !previewSuppliesIterations
      ? resolvedBoardId
      : undefined,
  );

  const childDraftIds = useMemo(
    () => draftQuery.data?.childDraftIds ?? [],
    [draftQuery.data?.childDraftIds],
  );
  const treeMembers = useTicketTreeMembers(
    childDraftIds,
    resolvedBoardId.length > 0 ? resolvedBoardId : undefined,
  );
  const treeValidations = useTicketTreeValidations(
    childDraftIds,
    writesEnabled === true && childDraftIds.length > 0,
  );
  const childPreviewMetas = useMemo((): Readonly<
    Record<string, ReturnType<typeof readPublishPreviewMeta>>
  > => {
    const metas: Record<string, ReturnType<typeof readPublishPreviewMeta>> = {};
    for (const member of treeMembers.members) {
      metas[member.draftId] = readPublishPreviewMeta(member.preview, false, resolvedBoardId);
    }
    return metas;
  }, [resolvedBoardId, treeMembers.members]);
  const childDraftsById = useMemo((): Readonly<Record<string, TicketDraftResponse>> => {
    const record: Record<string, TicketDraftResponse> = {};
    for (const member of treeMembers.members) {
      record[member.draftId] = member.draft;
    }
    return record;
  }, [treeMembers.members]);
  const treeGateReason = useMemo(
    () =>
      treePublishGateReason({
        childDraftIds,
        treeLoading: treeMembers.isLoading || treeValidations.isLoading,
        treeError: treeMembers.isError,
        treeComplete: treeMembers.isComplete,
        childValidationsById: treeValidations.byDraftId,
        childPreviewMetas,
        childDraftsById,
      }),
    [childDraftIds, childDraftsById, childPreviewMetas, treeMembers, treeValidations],
  );
  const childPublishIssues = useMemo(():
    Readonly<Record<string, PublishConfirmChildIssue>> | undefined => {
    if (!treeMembers.isComplete || treeMembers.members.length !== childDraftIds.length) {
      return undefined;
    }
    const record: Record<string, PublishConfirmChildIssue> = {};
    for (const member of treeMembers.members) {
      record[member.draftId] = {
        spec: member.draft.spec,
        fieldMap: member.preview.fieldMap,
        createPayload: member.preview.payload,
        title: member.draft.spec.title,
      };
    }
    return record;
  }, [treeMembers.members]);
  const draftTitlesById = useMemo((): Readonly<Record<string, string>> => {
    const titles: Record<string, string> = {};
    if (selectedId !== undefined && draftQuery.data !== undefined) {
      titles[selectedId] = draftQuery.data.spec.title;
    }
    for (const member of treeMembers.members) {
      titles[member.draftId] = member.draft.spec.title;
    }
    return titles;
  }, [draftQuery.data, selectedId, treeMembers.members]);
  const treePlacement: TreePlacementInput = useMemo(
    () => ({
      rootDraftId: selectedId ?? '',
      childDraftIds,
      applyToAll: applyPlacementToAll,
      rootChoice: iterationChoice,
      perTicketChoices: perTicketChoices,
    }),
    [applyPlacementToAll, childDraftIds, perTicketChoices, selectedId, iterationChoice],
  );

  const validationForPublish = useMemo((): TicketValidationResponse | null => {
    if (validationCache === null || selectedId === undefined || draftQuery.data === undefined) {
      return null;
    }
    if (validationCache.draftId !== selectedId) {
      return null;
    }
    if (validationCache.report.specHash !== hashPayload(draftQuery.data.spec)) {
      return null;
    }
    return validationCache.report;
  }, [draftQuery.data, selectedId, validationCache]);

  const sessionPublishResult =
    selectedId !== undefined ? (publishResultsByDraftId[selectedId] ?? null) : null;
  const publishResult = useMemo((): PublishResultResponse | null => {
    if (draftQuery.data === undefined) {
      return sessionPublishResult;
    }
    return reconcilePublishResultWithDraft(draftQuery.data, sessionPublishResult);
  }, [draftQuery.data, sessionPublishResult]);

  useEffect(() => {
    if (
      selectedId === undefined ||
      draftQuery.data === undefined ||
      sessionPublishResult === null
    ) {
      return;
    }
    const next = reconcilePublishResultWithDraft(draftQuery.data, sessionPublishResult);
    if (next === null || next === sessionPublishResult) {
      return;
    }
    const createChanged = next.create.status !== sessionPublishResult.create.status;
    const placeChanged = next.place?.status !== sessionPublishResult.place?.status;
    if (!createChanged && !placeChanged) {
      return;
    }
    setPublishResultsByDraftId((prev) => ({ ...prev, [selectedId]: next }));
  }, [draftQuery.data, selectedId, sessionPublishResult]);
  const recoveryConfirmed =
    selectedId !== undefined ? (recoveryConfirmedByDraftId[selectedId] ?? false) : false;
  const publishedIssueKey = draftQuery.data?.issueKey ?? publishResult?.issueKey;
  const publishFlowMode = useMemo(
    () =>
      resolvePublishFlowMode({
        draftStatus: draftQuery.data?.status,
        sessionResult: sessionPublishResult,
        linkedIssueKey: linkedIssueKey(draftQuery.data, publishedIssueKey),
      }),
    [draftQuery.data, publishedIssueKey, sessionPublishResult],
  );
  const pollStableRef = useRef({ status: '', unchanged: 0 });
  useEffect(() => {
    const status = draftQuery.data?.status ?? '';
    if (status !== pollStableRef.current.status) {
      pollStableRef.current = { status, unchanged: 0 };
    } else {
      pollStableRef.current = { unchanged: pollStableRef.current.unchanged + 1, status };
    }
  }, [draftQuery.data?.status, draftQuery.dataUpdatedAt]);

  useEffect(() => {
    if (selectedId === undefined) {
      return;
    }
    const draftStatus = draftQuery.data?.status;
    const createOpen =
      sessionPublishResult !== null &&
      (sessionPublishResult.create.status === 'pending' ||
        sessionPublishResult.create.status === 'in_flight');
    const placeOpen =
      sessionPublishResult !== null &&
      (sessionPublishResult.place?.status === 'pending' ||
        sessionPublishResult.place?.status === 'in_flight');
    const shouldPoll =
      (draftStatus === 'publishing' && pollStableRef.current.unchanged < 3) ||
      createOpen ||
      placeOpen;
    if (!shouldPoll) {
      return;
    }
    const handle = window.setInterval(() => {
      void draftQuery.refetch();
    }, PUBLISH_STEP_POLL_MS);
    return () => {
      window.clearInterval(handle);
    };
  }, [draftQuery.refetch, draftQuery.data?.status, sessionPublishResult, selectedId]);

  const flavourDetailsByKey = useMemo(
    (): Readonly<Record<string, FlavourDisplayDetails>> =>
      buildFlavourDetailsFromList(flavoursQuery.data),
    [flavoursQuery.data],
  );

  const drafts = useMemo(() => flattenDraftPages(draftsQuery.data), [draftsQuery.data]);

  useEffect(() => {
    const active = flavoursQuery.data?.items.find((group) => group.active);
    const first = active?.flavours[0];
    if (first !== undefined && flavourKey.length === 0) {
      setFlavourKey(first.key);
    }
  }, [flavourKey.length, flavoursQuery.data]);

  useEffect(() => {
    if (previewQuery.data?.boardResolution?.kind === 'use') {
      setSaveBoardAsDefault(false);
    }
  }, [previewQuery.data?.boardResolution]);

  useEffect(() => {
    setValidationCache(null);
    setPublishOperationError(null);
    setInterviewTurn(undefined);
    setInterviewEvents([]);
    setInterviewStreamError(null);
    setConfirm({ kind: 'closed' });
    setSelectedBoardId('');
    setSaveBoardAsDefault(false);
    setIterationChoice({ kind: 'unset' });
    setPerTicketChoices({});
    setApplyPlacementToAll(false);
  }, [selectedId]);

  useEffect(() => {
    setIterationChoice({ kind: 'unset' });
    setPerTicketChoices({});
  }, [resolvedBoardId, effectiveBoardType]);

  const interviewHandledTurnRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (interviewTurn === undefined) {
      return;
    }
    if (
      interviewStream.status === 'connecting' ||
      interviewStream.status === 'open' ||
      interviewStream.status === 'error'
    ) {
      interviewHandledTurnRef.current = interviewTurn.turnId;
    }
    if (interviewHandledTurnRef.current !== interviewTurn.turnId) {
      return;
    }
    if (interviewStream.status === 'closed' && interviewStream.events.length === 0) {
      return;
    }
    if (interviewStream.events.length > 0) {
      setInterviewEvents(interviewStream.events);
    }
    const terminal = interviewStream.events.some(
      (event) => event.type === 'final' || event.type === 'error' || event.type === 'unavailable',
    );
    if (terminal) {
      const last = interviewStream.events[interviewStream.events.length - 1];
      if (last?.type === 'error') {
        setInterviewStreamError(last.message);
      } else if (last?.type === 'unavailable') {
        setInterviewStreamError(last.reason);
      } else {
        setInterviewStreamError(null);
      }
      setInterviewTurn(undefined);
      return;
    }
    if (interviewStream.status === 'error' && interviewStream.events.length === 0) {
      setInterviewStreamError('The interview stream failed before any event arrived.');
      setInterviewTurn(undefined);
    }
  }, [interviewStream.events, interviewStream.status, interviewTurn]);

  const canCreate =
    flavourKey.trim().length > 0 &&
    site.trim().length > 0 &&
    project.trim().length > 0 &&
    !createDraft.isPending;

  const handleCreateDraft = useCallback((): void => {
    if (!canCreate) {
      return;
    }
    setActionError(null);
    void createDraft
      .mutateAsync({
        flavourKey,
        site: site.trim(),
        project: project.trim(),
        ...(parentItem.trim().length > 0 ? { parentEpicKey: parentItem.trim() } : {}),
      })
      .then((created) => {
        setSelectedId(created.id);
      })
      .catch((error: unknown) => {
        setActionError(isApiError(error) ? error.title : COPY.error.default);
      });
  }, [canCreate, createDraft, flavourKey, parentItem, project, site]);

  const handleValidate = useCallback((): void => {
    if (selectedId === undefined || draftQuery.data === undefined) {
      return;
    }
    setActionError(null);
    void validateDraft
      .mutateAsync({ id: selectedId })
      .then((report: TicketValidationResponse) => {
        setValidationCache({
          draftId: selectedId,
          specHash: report.specHash,
          report,
        });
      })
      .catch((error: unknown) => {
        setActionError(isApiError(error) ? error.title : COPY.error.default);
      });
  }, [draftQuery.data, selectedId, validateDraft]);

  const buildPublishBundle = useCallback((): {
    readonly pending: PendingPublish;
    readonly approvalPayload: ReturnType<typeof buildPublishConfirmView>;
    readonly payloadHash: string;
    readonly createDestination: string;
    readonly placeDestination: string | null;
    readonly placement: NonNullable<ReturnType<typeof buildPublishPlacementBody>>;
  } | null => {
    const preview = previewQuery.data;
    const draft = draftQuery.data;
    if (
      previewQuery.isPlaceholderData ||
      preview === undefined ||
      draft === undefined ||
      selectedId === undefined ||
      provider === undefined ||
      !publishAvailable
    ) {
      return null;
    }
    if (treeGateReason !== null) {
      return null;
    }
    if (draft.childDraftIds.length > 0 && childPublishIssues === undefined) {
      return null;
    }
    const placement = buildPublishPlacementBody(
      previewMeta,
      selectedBoardId,
      effectiveBoardType,
      treePlacement,
    );
    if (placement === null) {
      return null;
    }
    const boardId = resolvePublishBoardId(previewMeta, selectedBoardId);
    const approvalPayload = buildPublishConfirmView({
      provider: provider.id,
      draft,
      preview,
      boardId,
      placement,
      childDraftIds: draft.childDraftIds,
      saveBoardAsDefault,
      children: childPublishIssues,
    });
    const payloadHash = publishApprovalPayloadHash(approvalPayload);
    const createDestinationValue = createDestination(provider.id, draft.spec.target.container);
    if (createDestinationValue === null) {
      return null;
    }
    const issueKeys = collectPlacementIssueKeys(
      draft,
      publishedIssueKey,
      publishResult?.issueKeysByDraftId,
    );
    const placeDestinationValue =
      issueKeys !== null
        ? placeDestination(provider.id, draft.spec.target.container, issueKeys)
        : null;
    const pending: PendingPublish = {
      placement,
      childDraftIds: draft.childDraftIds,
      payloadHash,
      approvalPayload,
      saveBoardAsDefault,
      draftId: selectedId,
    };
    return {
      pending,
      approvalPayload,
      payloadHash,
      createDestination: createDestinationValue,
      placeDestination: placeDestinationValue,
      placement,
    };
  }, [
    childPublishIssues,
    draftQuery.data,
    effectiveBoardType,
    previewMeta,
    previewQuery.data,
    previewQuery.isPlaceholderData,
    provider,
    publishAvailable,
    publishedIssueKey,
    publishResult?.issueKeysByDraftId,
    saveBoardAsDefault,
    selectedBoardId,
    selectedId,
    treeGateReason,
    treePlacement,
  ]);

  const startPublish = useCallback((): void => {
    const bundle = buildPublishBundle();
    if (bundle === null) {
      setPublishOperationError(
        previewQuery.isPlaceholderData
          ? 'Preview is reloading for this draft; try again in a moment.'
          : 'Preview is not ready for publishing.',
      );
      return;
    }
    const draft = draftQuery.data;
    if (draft === undefined || selectedId === undefined) {
      setPublishOperationError('Select a draft before publishing.');
      return;
    }
    setPublishOperationError(null);
    setPendingPublishByDraftId((prev) => ({ ...prev, [selectedId]: bundle.pending }));
    setConfirm({
      kind: 'publish',
      approvalPayload: bundle.approvalPayload,
      payloadHash: bundle.payloadHash,
      createDestination: bundle.createDestination,
      placeDestination: bundle.placeDestination,
      expiresAt: new Date(Date.now() + APPROVAL_TTL_MINUTES * 60_000).toISOString(),
      placement: bundle.placement,
      childDraftIds: draft.childDraftIds,
      draftId: selectedId,
      saveBoardAsDefault,
    });
  }, [buildPublishBundle, draftQuery.data, previewQuery.isPlaceholderData, selectedId]);

  const startPlaceConfirm = useCallback((): void => {
    const bundle = buildPublishBundle();
    const draft = draftQuery.data;
    if (bundle === null || draft === undefined || provider === undefined) {
      setPublishOperationError('Preview and placement must be ready before confirming placement.');
      return;
    }
    const keys = collectPlacementIssueKeys(
      draft,
      publishedIssueKey,
      publishResult?.issueKeysByDraftId,
    );
    const placeDestinationValue =
      keys !== null ? placeDestination(provider.id, draft.spec.target.container, keys) : null;
    if (placeDestinationValue === null) {
      setPublishOperationError('Issue keys are not ready for placement confirmation.');
      return;
    }
    setPublishOperationError(null);
    setPendingPublishByDraftId((prev) => ({ ...prev, [bundle.pending.draftId]: bundle.pending }));
    setConfirm({
      kind: 'place',
      approvalPayload: bundle.approvalPayload,
      payloadHash: bundle.payloadHash,
      placeDestination: placeDestinationValue,
      expiresAt: new Date(Date.now() + APPROVAL_TTL_MINUTES * 60_000).toISOString(),
      pending: {
        ...bundle.pending,
        createApprovalId: undefined,
        placeApprovalId: undefined,
      },
    });
  }, [
    buildPublishBundle,
    draftQuery.data,
    provider,
    publishResult?.issueKeysByDraftId,
    publishedIssueKey,
  ]);

  const offerPlaceConfirmIfNeeded = useCallback(
    (result: PublishResultResponse, pending: PendingPublish): void => {
      if (
        draftQuery.data === undefined ||
        draftQuery.data.id !== pending.draftId ||
        previewQuery.data === undefined ||
        provider === undefined
      ) {
        return;
      }
      const keys = collectPlacementIssueKeys(
        draftQuery.data,
        result.issueKey,
        result.issueKeysByDraftId,
      );
      if (keys === null) {
        return;
      }
      const placeDestinationNext = placeDestination(
        provider.id,
        draftQuery.data.spec.target.container,
        keys,
      );
      if (
        result.issueKey === undefined ||
        pending.placeApprovalId !== undefined ||
        placeDestinationNext === null ||
        (result.place?.status !== 'pending' && result.place?.status !== 'in_flight')
      ) {
        return;
      }
      setConfirm({
        kind: 'place',
        approvalPayload: pending.approvalPayload,
        payloadHash: pending.payloadHash,
        placeDestination: placeDestinationNext,
        expiresAt: new Date(Date.now() + APPROVAL_TTL_MINUTES * 60_000).toISOString(),
        pending: {
          ...pending,
          createApprovalId: undefined,
          placeApprovalId: undefined,
        },
      });
    },
    [draftQuery.data, previewQuery.data, provider],
  );

  const handlePublishFailure = useCallback(
    (error: unknown, alwaysRefresh: boolean): void => {
      setPublishOperationError(approvalFailureMessage(error));
      const changed = isApiError(error) && isChangedSinceApproval(error);
      if (isApiError(error) && isPublishUnsupported(error)) {
        setProviderRejected(true);
      }
      if (alwaysRefresh || changed) {
        void draftQuery.refetch();
        void previewQuery.refetch();
      }
    },
    [draftQuery, previewQuery],
  );

  const finishPublish = useCallback(
    async (pending: PendingPublish): Promise<void> => {
      const draftId = pending.draftId;
      if (draftId.length === 0) {
        setPublishOperationError('Publish could not start because the draft was lost.');
        return;
      }
      try {
        const result = await publishDraft.mutateAsync({
          id: draftId,
          ...(pending.createApprovalId !== undefined
            ? { approvalId: pending.createApprovalId }
            : {}),
          ...(pending.placeApprovalId !== undefined
            ? { placeApprovalId: pending.placeApprovalId }
            : {}),
          payloadHash: pending.payloadHash,
          placement: pending.placement,
          ...(pending.saveBoardAsDefault ? { saveBoardAsDefault: true } : {}),
          ...(pending.childDraftIds.length > 0
            ? { childDraftIds: [...pending.childDraftIds] }
            : {}),
        });
        setPublishResultsByDraftId((prev) => ({ ...prev, [draftId]: result }));
        setPublishOperationError(null);
        const terminalCreate =
          result.create.status === 'succeeded' || result.create.status === 'failed';
        const terminalPlace =
          result.place === undefined ||
          result.place.status === 'succeeded' ||
          result.place.status === 'failed';
        if (terminalCreate && terminalPlace && result.create.needsRecoveryConfirmation !== true) {
          setIterationChoice({ kind: 'unset' });
          setPerTicketChoices({});
        }
        if (result.create.needsRecoveryConfirmation === true) {
          setPendingPublishByDraftId((prev) => ({ ...prev, [draftId]: pending }));
        }
        offerPlaceConfirmIfNeeded(result, pending);
      } catch (error: unknown) {
        handlePublishFailure(error, true);
      }
    },
    [draftQuery, handlePublishFailure, offerPlaceConfirmIfNeeded, previewQuery, publishDraft],
  );

  const handleConfirmWrite = useCallback((): void => {
    if (confirm.kind === 'closed') {
      return;
    }
    if (confirm.kind === 'description') {
      const draftId = confirm.draftId;
      void createApproval
        .mutateAsync({
          action: 'ticket.issue.update',
          payload: confirm.payload,
          binding: { destination: confirm.destination },
        })
        .then((approval) =>
          descriptionUpdate
            .mutateAsync({ id: draftId, approvalId: approval.id })
            .then((response) => {
              setDescriptionUpdateResultsByDraftId((prev) => ({
                ...prev,
                [draftId]: response.operation,
              }));
              setPublishOperationError(null);
            }),
        )
        .catch((error: unknown) => {
          handlePublishFailure(error, false);
        })
        .finally(() => {
          setConfirm({ kind: 'closed' });
        });
      return;
    }
    void (async (): Promise<void> => {
      try {
        if (confirm.kind === 'place') {
          const placeApprovalResult = await createApproval.mutateAsync({
            action: 'ticket.issue.update',
            payload: confirm.approvalPayload,
            binding: { destination: confirm.placeDestination },
          });
          const pending: PendingPublish = {
            ...confirm.pending,
            placeApprovalId: placeApprovalResult.id,
          };
          setConfirm({ kind: 'closed' });
          await finishPublish(pending);
          return;
        }
        const createApprovalResult = await createApproval.mutateAsync({
          action: 'ticket.issue.create',
          payload: confirm.approvalPayload,
          binding: { destination: confirm.createDestination },
        });
        let placeApprovalId: string | undefined;
        if (confirm.placeDestination !== null) {
          const placeApprovalResult = await createApproval.mutateAsync({
            action: 'ticket.issue.update',
            payload: confirm.approvalPayload,
            binding: { destination: confirm.placeDestination },
          });
          placeApprovalId = placeApprovalResult.id;
        }
        const pending: PendingPublish = {
          createApprovalId: createApprovalResult.id,
          placeApprovalId,
          placement: confirm.placement,
          childDraftIds: confirm.childDraftIds,
          payloadHash: confirm.payloadHash,
          approvalPayload: confirm.approvalPayload,
          saveBoardAsDefault: confirm.saveBoardAsDefault,
          draftId: confirm.draftId,
        };
        setConfirm({ kind: 'closed' });
        await finishPublish(pending);
      } catch (error: unknown) {
        handlePublishFailure(error, false);
        setConfirm({ kind: 'closed' });
      }
    })();
  }, [
    confirm,
    createApproval,
    descriptionUpdate,
    finishPublish,
    handlePublishFailure,
    offerPlaceConfirmIfNeeded,
    publishDraft,
  ]);

  const handleConfirmRecoveryMatch = useCallback((): void => {
    if (recoveryMatch === null) {
      return;
    }
    void (async (): Promise<void> => {
      try {
        const result = await publishDraft.mutateAsync({
          id: recoveryMatch.pending.draftId,
          payloadHash: recoveryMatch.pending.payloadHash,
          placement: recoveryMatch.pending.placement,
          recoveryConfirmation: {
            operationId: recoveryMatch.operationId,
            issueKey: recoveryMatch.issueKey,
          },
          ...(recoveryMatch.pending.childDraftIds.length > 0
            ? { childDraftIds: [...recoveryMatch.pending.childDraftIds] }
            : {}),
          ...(recoveryMatch.pending.saveBoardAsDefault ? { saveBoardAsDefault: true } : {}),
        });
        setPublishResultsByDraftId((prev) => ({
          ...prev,
          [recoveryMatch.pending.draftId]: result,
        }));
        setRecoveryConfirmedByDraftId((prev) => ({
          ...prev,
          [recoveryMatch.pending.draftId]: true,
        }));
        setPublishOperationError(null);
        setRecoveryMatch(null);
        offerPlaceConfirmIfNeeded(result, recoveryMatch.pending);
      } catch (error: unknown) {
        handlePublishFailure(error, false);
        setRecoveryMatch(null);
      }
    })();
  }, [handlePublishFailure, offerPlaceConfirmIfNeeded, publishDraft, recoveryMatch]);

  const handleCopyMarkdown = useCallback((): void => {
    const markdown = previewQuery.data?.markdown;
    setClipboardStatus(null);
    if (markdown === undefined) {
      setClipboardStatus('Copy failed');
      return;
    }
    void copyTextToClipboard(markdown).then((ok) => {
      setClipboardStatus(ok ? 'Markdown copied' : 'Copy failed');
    });
  }, [previewQuery.data?.markdown]);

  const handleCopyProviderBody = useCallback((): void => {
    const providerBody = previewQuery.data?.providerBody;
    setClipboardStatus(null);
    if (providerBody === undefined) {
      setClipboardStatus('Copy failed');
      return;
    }
    void copyTextToClipboard(JSON.stringify(providerBody, null, 2)).then((ok) => {
      setClipboardStatus(ok ? 'Provider body copied' : 'Copy failed');
    });
  }, [previewQuery.data?.providerBody]);

  const descriptionUpdateResult =
    selectedId !== undefined ? descriptionUpdateResultsByDraftId[selectedId] : undefined;

  const descriptionUpdateVisible = canProposeDescriptionUpdate({
    writesEnabled: writesEnabled === true && publishAvailable,
    draft: draftQuery.data,
    publishedIssueKey,
  });

  const confirmOpen = confirm.kind !== 'closed';
  const confirmAction =
    confirm.kind === 'description' || confirm.kind === 'place'
      ? 'ticket.issue.update'
      : 'ticket.issue.create';
  const confirmSummary =
    confirm.kind === 'closed'
      ? ''
      : confirm.kind === 'description'
        ? `Update the linked ${providerLabel} issue description with the previewed provider body.`
        : confirm.kind === 'place'
          ? 'Approve moving the created issue(s) to the board and iteration shown in the payload.'
          : confirm.kind === 'publish' && confirm.placeDestination !== null
            ? 'Issue both create and place approvals with the board and iteration choices in the payload.'
            : `Create ${providerLabel} issues with the board and iteration choices shown in the payload.`;
  const confirmDestination =
    confirm.kind === 'closed'
      ? ''
      : confirm.kind === 'description'
        ? confirm.destination
        : confirm.kind === 'place'
          ? confirm.placeDestination
          : confirm.kind === 'publish'
            ? formatPublishConfirmDestination({
                site: draftQuery.data?.spec.target.provider ?? '',
                project: confirm.createDestination,
                boardId: resolvePublishBoardId(previewMeta, selectedBoardId),
                placement: confirm.placement,
                placeBinding: confirm.placeDestination,
              })
            : '';
  const confirmPayload =
    confirm.kind === 'closed'
      ? {}
      : confirm.kind === 'description'
        ? confirm.payload
        : confirm.kind === 'place' || confirm.kind === 'publish'
          ? confirm.approvalPayload
          : {};
  const confirmPayloadHash = confirm.kind === 'closed' ? '' : confirm.payloadHash;

  return (
    <div className="stack" data-gap="6" data-testid="tickets-page">
      <header className="cluster" data-gap="4" data-wrap="true">
        <h1>Ticket Studio</h1>
        <Button type="button" variant="primary" onClick={handleCreateDraft} disabled={!canCreate}>
          New draft
        </Button>
      </header>
      {actionError !== null ? (
        <div role="alert" className="stripe" data-tone="danger">
          <p>{actionError}</p>
        </div>
      ) : null}

      <div className="cluster" data-gap="6" data-align="start">
        <DraftSidebar
          drafts={drafts}
          loading={draftsQuery.isLoading}
          error={draftsQuery.isError ? (draftsQuery.error ?? null) : null}
          onRetry={() => {
            void draftsQuery.refetch();
          }}
          hasMoreDrafts={draftsQuery.hasNextPage === true}
          loadingMoreDrafts={draftsQuery.isFetchingNextPage}
          onLoadMore={() => {
            void draftsQuery.fetchNextPage();
          }}
          selectedId={selectedId}
          onSelect={setSelectedId}
          onCreateDraft={handleCreateDraft}
          canCreate={canCreate}
        />

        <div className="stack" data-gap="4">
          <FlavourPicker
            flavours={flavoursQuery.data}
            flavourKey={flavourKey}
            onFlavourChange={setFlavourKey}
            site={site}
            onSiteChange={setSite}
            project={project}
            onProjectChange={setProject}
            parentItemKey={parentItem}
            onParentItemChange={setParentItem}
            detailsByKey={flavourDetailsByKey}
          />

          {selectedId !== undefined ? (
            <Tabs defaultValue="interview">
              <TabsList>
                <TabsTrigger value="interview">Interview</TabsTrigger>
                <TabsTrigger value="validate">Validate</TabsTrigger>
                <TabsTrigger value="preview">Preview</TabsTrigger>
                <TabsTrigger value="publish">Publish</TabsTrigger>
              </TabsList>
              <TabsContent value="interview">
                <InterviewPanel
                  events={interviewEvents}
                  status={interviewStream.status}
                  streamError={interviewStreamError ?? undefined}
                  onSubmit={(message) => {
                    setInterviewStreamError(null);
                    if (selectedId === undefined) {
                      return;
                    }
                    setInterviewTurn(undefined);
                    interviewTurnCounter.current += 1;
                    setInterviewEvents([]);
                    setInterviewTurn({
                      draftId: selectedId,
                      message,
                      turnId: interviewTurnCounter.current,
                    });
                  }}
                  onCancel={() => {
                    setInterviewTurn(undefined);
                  }}
                />
              </TabsContent>
              <TabsContent value="validate">
                <ValidationReport
                  report={validationForPublish}
                  validating={validateDraft.isPending}
                  onValidate={handleValidate}
                />
              </TabsContent>
              <TabsContent value="preview">
                <PreviewPanel
                  preview={previewQuery.data}
                  loading={previewQuery.isLoading || previewQuery.isPlaceholderData}
                  error={previewQuery.isError ? (previewQuery.error ?? null) : null}
                  onRetry={() => {
                    void previewQuery.refetch();
                  }}
                  previewMeta={previewMeta}
                  providerLabel={providerLabel}
                  references={chipReferencesFromPreview(draftQuery.data?.spec, previewQuery.data)}
                  childTreeMembers={treeMembers.members}
                  onOpenReference={(reference) => {
                    if (!reference.resolved) {
                      return;
                    }
                    if (reference.kind === 'unit') {
                      const unitKey = reference.ref.split('@')[0] ?? reference.ref;
                      void navigate(workspacePath(`/brain/units/${encodeURIComponent(unitKey)}`));
                    } else if (reference.kind === 'source') {
                      void navigate(
                        workspacePath(`/brain/sources/${encodeURIComponent(reference.sourceId)}`),
                      );
                    }
                  }}
                />
              </TabsContent>
              <TabsContent value="publish">
                {providerQuery.isLoading ? (
                  <Skeleton lines={5} testId="provider-skeleton" />
                ) : (
                  <>
                    <PublishDialog
                      preview={previewQuery.data}
                      validation={validationForPublish}
                      boards={boardsQuery.data}
                      boardsLoading={boardsQuery.isLoading}
                      boardsError={
                        boardsQuery.isError && boardsQuery.error !== null
                          ? boardsQuery.error.title
                          : undefined
                      }
                      onBoardsRetry={() => {
                        void boardsQuery.refetch();
                      }}
                      iterations={iterationsQuery.data}
                      iterationsLoading={iterationsQuery.isLoading}
                      iterationsError={
                        iterationsQuery.isError && iterationsQuery.error !== null
                          ? iterationsQuery.error.title
                          : undefined
                      }
                      onIterationsRetry={() => {
                        void iterationsQuery.refetch();
                      }}
                      draftStatus={draftQuery.data?.status}
                      linkedIssueKey={linkedIssueKey(draftQuery.data, publishedIssueKey)}
                      draftTitlesById={draftTitlesById}
                      previewMeta={previewMeta}
                      selectedBoardId={selectedBoardId}
                      onBoardChange={setSelectedBoardId}
                      saveBoardAsDefault={saveBoardAsDefault}
                      onSaveBoardAsDefaultChange={setSaveBoardAsDefault}
                      iterationChoice={iterationChoice}
                      onIterationChoiceChange={setIterationChoice}
                      childDraftIds={childDraftIds}
                      applyPlacementToAll={applyPlacementToAll}
                      onApplyPlacementToAllChange={setApplyPlacementToAll}
                      treePlacement={treePlacement}
                      onPerTicketIterationChange={(draftId, choice) => {
                        setPerTicketChoices((prev) => ({ ...prev, [draftId]: choice }));
                      }}
                      writesEnabled={writesEnabled === true}
                      providerLabel={providerLabel}
                      publishAvailable={publishAvailable}
                      onCopyMarkdown={handleCopyMarkdown}
                      onCopyProviderBody={handleCopyProviderBody}
                      draft={draftQuery.data}
                      flowMode={publishFlowMode}
                      onPublish={startPublish}
                      onConfirmPlacement={startPlaceConfirm}
                      publishPending={publishDraft.isPending || createApproval.isPending}
                      publishOperationError={publishOperationError}
                      publishResult={publishResult}
                      recoveryConfirmed={recoveryConfirmed}
                      onConfirmRecovery={() => {
                        const candidate = publishResult?.create.recoveryCandidate;
                        const pending =
                          selectedId !== undefined
                            ? (pendingPublishByDraftId[selectedId] ?? buildPublishBundle()?.pending)
                            : undefined;
                        if (
                          selectedId === undefined ||
                          candidate === undefined ||
                          pending === undefined
                        ) {
                          setPublishOperationError(
                            'Choose placement and use Resume publish before confirming a recovery match.',
                          );
                          return;
                        }
                        setRecoveryMatch({
                          operationId: candidate.operationId,
                          issueKey: candidate.issueKey,
                          pending,
                        });
                      }}
                      recoveryContext={
                        draftQuery.data !== undefined
                          ? {
                              project: draftQuery.data.spec.target.container,
                              summary: draftQuery.data.spec.title,
                            }
                          : undefined
                      }
                      clipboardStatus={clipboardStatus}
                      treeGateReason={treeGateReason}
                    />
                    {descriptionUpdateVisible && draftQuery.data !== undefined ? (
                      <DescriptionUpdatePanel
                        preview={previewQuery.data}
                        issueKey={linkedIssueKey(draftQuery.data, publishedIssueKey) ?? ''}
                        operation={descriptionUpdateResult}
                        onPropose={() => {
                          const preview = previewQuery.data;
                          const issueKey = linkedIssueKey(draftQuery.data, publishedIssueKey);
                          if (preview === undefined || issueKey === undefined) {
                            return;
                          }
                          const draft = draftQuery.data;
                          if (provider === undefined) {
                            return;
                          }
                          const payload = buildTicketIssueUpdateApprovalPayload({
                            bodyMarkdown: preview.markdown,
                            externalKey: issueKey,
                            provider: provider.id,
                          });
                          setConfirm({
                            kind: 'description',
                            payload,
                            payloadHash: ticketIssueUpdateApprovalPayloadHash(payload),
                            destination: descriptionUpdateDestination(provider.id, issueKey),
                            expiresAt: new Date(
                              Date.now() + APPROVAL_TTL_MINUTES * 60_000,
                            ).toISOString(),
                            draftId: draft.id,
                          });
                        }}
                      />
                    ) : null}
                  </>
                )}
              </TabsContent>
            </Tabs>
          ) : (
            <EmptyState
              title="Select a draft"
              description="Pick a draft from the list or create a new one."
            />
          )}
        </div>
      </div>

      <Dialog
        open={recoveryMatch !== null}
        onOpenChange={(open) => !open && setRecoveryMatch(null)}
      >
        <DialogContent
          testId="recovery-match-dialog"
          title="Confirm recovery match"
          description={`Ambrosio found a ${providerLabel} issue that may be the same create operation (same project, reporter and summary).`}
        >
          {recoveryMatch !== null ? (
            <p>
              Use existing issue <strong>{recoveryMatch.issueKey}</strong> and continue publishing
              with the placement you already chose?
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setRecoveryMatch(null)}>
              Cancel
            </Button>
            <Button type="button" variant="primary" onClick={handleConfirmRecoveryMatch}>
              Confirm match
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmWriteDialog
        key={confirm.kind === 'closed' ? 'confirm-closed' : confirm.kind}
        open={confirmOpen}
        action={confirmOpen ? confirmAction : 'ticket.issue.create'}
        destination={confirmDestination}
        payload={confirmPayload}
        payloadHash={confirmPayloadHash}
        expiresAt={confirm.kind === 'closed' ? new Date().toISOString() : confirm.expiresAt}
        summary={confirmSummary}
        onConfirm={() => {
          handleConfirmWrite();
        }}
        onCancel={() => {
          setConfirm({ kind: 'closed' });
        }}
        pending={createApproval.isPending || publishDraft.isPending}
      />
    </div>
  );
}

type DraftSidebarProps = {
  readonly drafts: readonly TicketDraftListResponse['items'][number][];
  readonly loading: boolean;
  readonly error: { title?: string; detail?: string } | null;
  readonly onRetry: () => void;
  readonly hasMoreDrafts: boolean;
  readonly loadingMoreDrafts: boolean;
  readonly onLoadMore: () => void;
  readonly selectedId: string | undefined;
  readonly onSelect: (id: string) => void;
  readonly onCreateDraft: () => void;
  readonly canCreate: boolean;
};

function DraftSidebar({
  drafts,
  loading,
  error,
  onRetry,
  hasMoreDrafts,
  loadingMoreDrafts,
  onLoadMore,
  selectedId,
  onSelect,
  onCreateDraft,
  canCreate,
}: DraftSidebarProps): React.JSX.Element {
  if (loading) {
    return (
      <aside className="stack" data-gap="3">
        <Skeleton lines={5} testId="draft-list-skeleton" />
      </aside>
    );
  }
  if (error !== null) {
    return (
      <aside data-testid="tickets-error" className="stack" data-gap="3" role="alert">
        <p>{error.title ?? COPY.error.default}</p>
        {error.detail !== undefined && error.detail.length > 0 ? (
          <p className="muted">{error.detail}</p>
        ) : null}
        <Button type="button" variant="secondary" size="sm" onClick={onRetry}>
          Retry
        </Button>
      </aside>
    );
  }
  if (drafts.length === 0) {
    return (
      <aside data-testid="tickets-empty">
        <EmptyState
          title="No drafts yet"
          description="Create a draft to start the ticket writer interview."
          action={
            <Button type="button" variant="primary" onClick={onCreateDraft} disabled={!canCreate}>
              New draft
            </Button>
          }
        />
      </aside>
    );
  }
  return (
    <aside>
      <ul data-testid="draft-list" className="stack" data-gap="2">
        {drafts.map((draft) => {
          const versionLabel = `@${draft.flavourVersion}`;
          const selected = selectedId === draft.id;
          return (
            <li key={draft.id}>
              <button
                type="button"
                data-testid={`draft-row-${draft.id}`}
                className="btn"
                data-variant={selected ? 'primary' : 'ghost'}
                data-size="sm"
                aria-current={selected ? 'true' : undefined}
                onClick={() => {
                  onSelect(draft.id);
                }}
              >
                <span>{draft.title}</span>
                <span className="muted">
                  {draft.flavourKey}
                  {versionLabel} · {draft.status} · {new Date(draft.updatedAt).toLocaleString()}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {hasMoreDrafts ? (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          data-testid="draft-list-load-more"
          disabled={loadingMoreDrafts}
          onClick={onLoadMore}
        >
          {loadingMoreDrafts ? 'Loading…' : 'Load more drafts'}
        </Button>
      ) : null}
    </aside>
  );
}

type PreviewPanelProps = {
  readonly preview: TicketPreviewResponse | undefined;
  readonly loading: boolean;
  readonly error: { title?: string } | null;
  readonly onRetry: () => void;
  readonly previewMeta: ReturnType<typeof readPublishPreviewMeta>;
  readonly providerLabel: string;
  readonly references: readonly ChipReference[];
  readonly childTreeMembers: ReadonlyArray<{
    readonly draftId: string;
    readonly draft: TicketDraftResponse;
    readonly preview: TicketPreviewResponse;
  }>;
  readonly onOpenReference: (reference: ChipReference) => void;
};

function PreviewPanel({
  preview,
  loading,
  error,
  onRetry,
  previewMeta,
  providerLabel,
  references,
  childTreeMembers,
  onOpenReference,
}: PreviewPanelProps): React.JSX.Element {
  if (loading) {
    return (
      <div data-testid="ticket-preview">
        <Skeleton lines={6} />
      </div>
    );
  }
  if (error !== null) {
    return (
      <div data-testid="ticket-preview" className="panel tinted" role="alert">
        <header className="tinted-header">Preview</header>
        <div className="card stack" data-gap="3">
          <p>{error.title ?? COPY.error.default}</p>
          <Button type="button" variant="secondary" size="sm" onClick={onRetry}>
            Retry
          </Button>
        </div>
      </div>
    );
  }
  if (preview === undefined) {
    return (
      <div data-testid="ticket-preview" className="panel tinted">
        <header className="tinted-header">Preview</header>
        <div className="card">
          <p className="muted">No preview loaded.</p>
        </div>
      </div>
    );
  }
  return (
    <div data-testid="ticket-preview" className="panel tinted">
      <header className="tinted-header">Preview</header>
      <div className="card stack" data-gap="4">
        {previewMeta.boardFilterMismatch !== null ? (
          <div role="alert" className="stripe" data-tone="danger">
            <p>{previewMeta.boardFilterMismatch}</p>
          </div>
        ) : null}
        <Markdown
          source={preview.markdown}
          references={references}
          onOpenReference={onOpenReference}
        />
        <section className="stack" data-gap="2">
          <h3>{providerLabel} field map</h3>
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">Field</th>
                <th scope="col">Value</th>
                <th scope="col">Required</th>
              </tr>
            </thead>
            <tbody>
              {fieldMapRows(preview.fieldMap).map((row) => (
                <tr key={row.name}>
                  <td>{row.name}</td>
                  <td>{row.value}</td>
                  <td>{row.required ? 'Yes' : 'No'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
        {preview.parent !== null ? <p>Parent issue: {preview.parent.issueKey}</p> : null}
        {childTreeMembers.length > 0 ? (
          <section className="stack" data-gap="3" data-testid="tree-child-previews">
            <h3>Child drafts in this tree</h3>
            {childTreeMembers.map((member) => (
              <article key={member.draftId} className="stripe" data-tone="neutral">
                <h4>{member.draft.spec.title}</h4>
                <Markdown
                  source={member.preview.markdown}
                  references={chipReferencesFromPreview(member.draft.spec, member.preview)}
                  onOpenReference={onOpenReference}
                />
              </article>
            ))}
          </section>
        ) : null}
        <section>
          <h3>Placement plan</h3>
          <ul>
            {preview.placementPlan.map((entry) => (
              <li key={entry.draftId}>{placementPlanLabel(entry.choice)}</li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
}

type DescriptionUpdatePanelProps = {
  readonly preview: TicketPreviewResponse | undefined;
  readonly issueKey: string;
  readonly operation: PublishResultResponse['create'] | undefined;
  readonly onPropose: () => void;
};

function DescriptionUpdatePanel({
  preview,
  issueKey,
  operation,
  onPropose,
}: DescriptionUpdatePanelProps): React.JSX.Element {
  if (preview === undefined) {
    return <></>;
  }
  return (
    <section className="stack" data-gap="2" data-testid="description-update-panel">
      <h3>Propose description update</h3>
      <p className="muted">Destination {issueKey}</p>
      <pre className="confirm-write-payload">{JSON.stringify(preview.providerBody, null, 2)}</pre>
      <Button type="button" variant="secondary" onClick={onPropose}>
        Propose description update
      </Button>
      {operation !== undefined ? (
        <p role="status" data-testid="description-update-step">
          Update description: {operation.status}
        </p>
      ) : null}
    </section>
  );
}
