// SPDX-License-Identifier: Apache-2.0
// Provider-neutral publishing: plan preparation, approved ordered execution, verification and
// look-before-retry recovery of writes whose outcome was not observed.

import type {
  ApprovalGate,
  ApprovalReceipt,
  AppDeps,
  Tx,
  UseCaseContext,
} from '@ambrosio/app-kit';
import {
  DEFAULT_ADD_AMBROSIO_LABEL,
  assertApprovedPayload,
  assessRecovery,
  buildIterationQuestion,
  buildPublishPlan,
  issueProjectionFromTicket,
  checkBoardFilter,
  nextExecutableStep,
  planPayloadHash,
  resolveBatchPlacement,
  resolveBoard,
  summarisePartialFailure,
  ticketCreateDestination,
  ticketDraftFromSpec,
  transitionStep,
  validateRecoveryDecision,
  verifyPublished,
  RECOVERY_WINDOW_MINUTES,
  type BoardLookup,
  type FlavourBoardRef,
  type IterationQuestion,
  type ObservedPublishedIssue,
  type PartialFailureSummary,
  type PlanDraftPayload,
  type PlanPlacementChoice,
  type PublishPlan,
  type RecoveryCandidate,
  type RecoveryConfirmationAction,
  type RecoveryDecision,
  type ResolvedFlavour,
  type SearchedIssue,
} from '@ambrosio/domain-tickets';
import {
  appError,
  assertNever,
  createEvent,
  err,
  hashPayload,
  ok,
  toIso,
  type AppError,
  type Result,
} from '@ambrosio/kernel';
import {
  buildTicketIssueCreateApprovalPayload,
  type TicketBoardSummary,
  type TicketDraft,
  type TicketDraftResponse,
  type TicketFlavour,
  type TicketIssue,
  type TicketIssueCreateApprovalPayload,
  type TicketIssueCreateChildIssue,
  type TicketOperation,
  type TicketPlacementChoice,
  type TicketPreviewResponse,
  type TicketSpec,
} from '@ambrosio/schemas';

import { fieldMapRecord } from './field-map';
import { runJournaledWrite, type WriteOutcome } from './journal';
import type {
  BoardDefaultSink,
  TicketBoardLookupPort,
  TicketFieldMapPort,
  TicketLinkRepository,
  TicketOperationRepository,
  TicketProviderPort,
  TicketSpecVersionRepository,
  TicketWriteContext,
} from './ports/ticket-provider-port';
import type {
  FlavourSource,
  StoredTicketDraft,
  TicketDraftRepository,
  TicketRenderer,
} from './ports/tickets';

/** Reporter label used when matching searched issues against a create whose outcome is unknown. */
export const SELF_REPORTER = 'self';

export type TicketPublishPorts = {
  readonly drafts: TicketDraftRepository;
  readonly flavours: FlavourSource;
  readonly renderer: TicketRenderer;
  readonly provider: TicketProviderPort;
  readonly boards: TicketBoardLookupPort;
  readonly fieldMaps: TicketFieldMapPort;
  readonly operations: TicketOperationRepository;
  readonly links: TicketLinkRepository;
  readonly specVersions: TicketSpecVersionRepository;
  readonly approvals: ApprovalGate;
  readonly boardDefaults: BoardDefaultSink;
};

export type PreparePublishOptions = {
  /** Direct child drafts published together with the root draft; defaults to none. */
  readonly childDraftIds?: readonly string[];
  readonly addAmbrosioLabel?: boolean;
  readonly saveBoardAsDefault?: boolean;
};

export type PreparedPublish =
  | {
      readonly kind: 'needs_board';
      readonly mandatory: true;
      readonly reason: string;
      readonly suggestions: readonly TicketBoardSummary[];
    }
  | {
      readonly kind: 'ready';
      readonly plan: PublishPlan;
      /** The approval payload shown to the human and hashed by the approval gate. */
      readonly payload: TicketIssueCreateApprovalPayload;
      /** Hash of the plan content; the publish request must carry exactly this value. */
      readonly planPayloadHash: string;
      readonly board: TicketBoardSummary;
      readonly iterationQuestion: IterationQuestion;
      readonly ticketDrafts: Readonly<Record<string, TicketDraft>>;
    };

export type PublishRequest = PreparePublishOptions & {
  readonly approvalId?: string;
  readonly payloadHash: string;
  readonly placement: PlanPlacementChoice;
};

export type PublishOutcome =
  | {
      readonly kind: 'published';
      readonly planId: string;
      readonly payloadHash: string;
      readonly issueKeysByDraftId: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: 'unknown_outcome';
      readonly planId: string;
      readonly operationId: string;
      readonly draftId: string;
      readonly step: TicketOperation['step'];
    }
  | {
      readonly kind: 'failed';
      readonly planId: string;
      readonly error: AppError;
      readonly summary: PartialFailureSummary;
    };

export type ResolveUnknownOutcome =
  | {
      readonly kind: 'unknown_outcome';
      readonly operationId: string;
      readonly candidates: readonly RecoveryCandidate[];
      readonly allowedConfirmations: readonly RecoveryConfirmationAction[];
    }
  | { readonly kind: 'resolved'; readonly operationId: string; readonly issueKey: string }
  | { readonly kind: 'unknown_again'; readonly operationId: string };

function uuidFromHash(hash: string): string {
  const hex = hash.slice('sha256:'.length);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function boardRefFromFlavour(flavour: ResolvedFlavour): FlavourBoardRef {
  const board = flavour.spec.target.board;
  if (board === undefined) {
    return null;
  }
  if ('id' in board) {
    return { kind: 'id', id: board.id };
  }
  return { kind: 'name', name: board.name };
}

function flavourDocument(resolved: ResolvedFlavour): TicketFlavour {
  return {
    apiVersion: 'ambrosio/v1',
    kind: 'TicketFlavour',
    metadata: {
      key: resolved.key,
      version: resolved.version,
      ...(resolved.description === undefined ? {} : { description: resolved.description }),
    },
    spec: resolved.spec,
  };
}

function approvalPlacement(
  placement: PlanPlacementChoice,
  boardId: string,
): TicketPlacementChoice {
  switch (placement.kind) {
    case 'iteration':
      return { kind: 'sprint', boardId, sprintId: placement.iterationId };
    case 'backlog':
      return { kind: 'backlog', boardId };
    case 'none':
      return { kind: 'kanban', boardId, confirmNoSprint: true };
    default:
      return assertNever(placement);
  }
}

function statusOf(error: AppError): number {
  const status = error.details?.['status'];
  return typeof status === 'number' ? status : 500;
}

function isoMinutesBefore(now: Date, minutes: number): string {
  return toIso(new Date(now.getTime() - minutes * 60 * 1000));
}

export class TicketPublishService {
  private readonly deps: AppDeps;
  private readonly ports: TicketPublishPorts;

  constructor(deps: AppDeps, ports: TicketPublishPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  /** Builds the plan and approval payload for a validated draft; performs reads only. */
  async preparePublish(
    ctx: UseCaseContext,
    draftId: string,
    placement: PlanPlacementChoice,
    options: PreparePublishOptions = {},
  ): Promise<Result<PreparedPublish>> {
    const loaded = await this.deps.uow.read(async (tx) => this.loadDrafts(tx, ctx, draftId, options));
    if (!loaded.ok) {
      return loaded;
    }
    const { root, children } = loaded.value;
    const rootSpec = root.spec;
    if (rootSpec === null) {
      return err(appError('precondition_failed', 'draft has no spec'));
    }
    const resolved = await this.ports.flavours.resolve(root.flavourKey, root.flavourVersion);
    if (!resolved.ok) {
      return resolved;
    }
    const container = rootSpec.target.container;
    const provider = this.ports.provider.provider;

    const containerBoards = await this.ports.boards.listBoards(container);
    const suggestions = containerBoards.ok ? containerBoards.value : [];
    const boardRef = boardRefFromFlavour(resolved.value);
    const lookup = await this.lookupBoard(boardRef, suggestions);
    const resolution = resolveBoard(boardRef, lookup, container, suggestions);
    if (resolution.kind === 'ask') {
      return ok({
        kind: 'needs_board',
        mandatory: true,
        reason: resolution.reason,
        suggestions: resolution.suggestions,
      });
    }
    const board = resolution.board;

    const filter = await this.ports.boards.boardFilter(board.id);
    if (!filter.ok) {
      return filter;
    }
    const iterations = await this.ports.boards.listIterations(board.id);
    if (!iterations.ok) {
      return iterations;
    }
    const iterationQuestion = buildIterationQuestion(board, iterations.value, resolved.value.spec);
    const allDraftIds = [root.id, ...children.map((child) => child.id)];
    const placements = resolveBatchPlacement(
      allDraftIds,
      { mode: 'all', choice: placement },
      iterationQuestion,
    );
    if (!placements.ok) {
      return placements;
    }

    const flavourDoc = flavourDocument(resolved.value);
    const addAmbrosioLabel = options.addAmbrosioLabel ?? DEFAULT_ADD_AMBROSIO_LABEL;
    const planDrafts: PlanDraftPayload[] = [];
    const ticketDrafts: Record<string, TicketDraft> = {};
    const children_: Record<string, TicketIssueCreateChildIssue> = {};
    let rootPreview: TicketPreviewResponse | null = null;

    const rootParentKey = await this.rootParentKey(ctx, root, rootSpec);
    if (!rootParentKey.ok) {
      return rootParentKey;
    }

    for (const row of [root, ...children]) {
      const spec = row.spec;
      if (spec === null) {
        return err(appError('precondition_failed', 'draft has no spec', { draftId: row.id }));
      }
      const rendered = await this.ports.renderer.render({ spec, flavour: flavourDoc });
      if (!rendered.ok) {
        return rendered;
      }
      const fieldMap = await this.ports.fieldMaps.fieldMap(spec.target.container, spec.target.kind);
      if (!fieldMap.ok) {
        return fieldMap;
      }
      const built = ticketDraftFromSpec(spec, rendered.value.markdown, fieldMap.value, {
        addAmbrosioLabel,
      });
      if (!built.ok) {
        return built;
      }
      const isRoot = row.id === root.id;
      const parentIssueKey = isRoot ? rootParentKey.value : null;
      const ticketDraft: TicketDraft =
        parentIssueKey === null ? built.value : { ...built.value, parentKey: parentIssueKey };
      const filterCheck = checkBoardFilter(
        { projectKey: spec.target.container, labels: ticketDraft.labels },
        filter.value.conditions,
      );
      if (!filterCheck.ok) {
        return filterCheck;
      }
      ticketDrafts[row.id] = ticketDraft;
      planDrafts.push({
        draftId: row.id,
        parentDraftId: isRoot ? null : root.id,
        parentIssueKey,
        renderedPayload: ticketDraft,
        fieldValues: ticketDraft.fields,
        placement,
      });
      const preview: TicketPreviewResponse = {
        markdown: rendered.value.markdown,
        providerBody: rendered.value.providerBody,
        fieldMap: fieldMapRecord(fieldMap.value),
        parent: parentIssueKey === null ? null : { issueKey: parentIssueKey },
        payload: ticketDraft,
        payloadHash: hashPayload(ticketDraft),
        placementPlan: [],
        iterationOptions: [],
        citations: [],
      };
      if (isRoot) {
        rootPreview = preview;
      } else {
        children_[row.id] = {
          spec,
          fieldMap: preview.fieldMap,
          createPayload: ticketDraft,
          title: ticketDraft.title,
        };
      }
    }
    if (rootPreview === null) {
      return err(appError('invariant_violated', 'root preview was not built'));
    }

    const plan = buildPublishPlan({
      planId: uuidFromHash(hashPayload({ draftIds: allDraftIds, provider, container })),
      board: { boardId: board.id, filterConditions: filter.value.conditions },
      drafts: planDrafts,
      addAmbrosioLabel,
    });
    const payload = buildTicketIssueCreateApprovalPayload({
      draft: this.draftResponse(root, rootSpec, children.map((child) => child.id)),
      preview: rootPreview,
      provider,
      container,
      placement: approvalPlacement(placement, board.id),
      childDraftIds: children.map((child) => child.id),
      saveIterationAsDefault: options.saveBoardAsDefault === true,
      children: children_,
    });
    return ok({
      kind: 'ready',
      plan,
      payload,
      planPayloadHash: planPayloadHash(plan),
      board,
      iterationQuestion,
      ticketDrafts,
    });
  }

  /**
   * Consumes the approval, journals every plan step as pending and then executes the steps in
   * order. The approval is consumed before the first provider call; each step is committed as
   * in flight before its call so a crash leaves a recoverable record.
   */
  async publish(
    ctx: UseCaseContext,
    draftId: string,
    request: PublishRequest,
  ): Promise<Result<PublishOutcome>> {
    if (!this.deps.toggles.isOn('tickets.writes.enabled')) {
      return err(appError('toggle_off', 'ticket writes are disabled'));
    }
    if (request.approvalId === undefined) {
      return err(appError('approval_required', 'publishing needs an approved token'));
    }
    const prepared = await this.preparePublish(ctx, draftId, request.placement, request);
    if (!prepared.ok) {
      return prepared;
    }
    if (prepared.value.kind !== 'ready') {
      return err(
        appError('precondition_failed', 'a board must be chosen before publishing', {
          reason: prepared.value.reason,
        }),
      );
    }
    const ready = prepared.value;
    const approved = assertApprovedPayload(ready.plan, request.payloadHash);
    if (!approved.ok) {
      return approved;
    }
    const provider = this.ports.provider.provider;
    const container = ready.payload.binding.container;
    const approvalId = request.approvalId;

    const duplicate = await this.deps.uow.read(async (tx) => {
      for (const step of ready.plan.steps) {
        const existing = await this.ports.operations.findByIdempotencyKey(tx, step.idempotencyKey);
        if (!existing.ok) {
          return existing;
        }
        if (existing.value !== null) {
          return err(
            appError('conflict', 'this publish plan has already been submitted', {
              planId: ready.plan.planId,
            }),
          );
        }
      }
      return ok(undefined);
    });
    if (!duplicate.ok) {
      return duplicate;
    }

    const started = await this.deps.uow.run(async (tx) => {
      const receipt = await this.ports.approvals.consume(tx, {
        approvalId,
        action: 'ticket.issue.create',
        payload: ready.payload,
        binding: { destination: ticketCreateDestination(provider, container) },
      });
      if (!receipt.ok) {
        return receipt;
      }
      const operations = new Map<string, TicketOperation>();
      for (const step of ready.plan.steps) {
        const inserted = await this.ports.operations.insertPending(tx, {
          id: this.deps.ids.next(),
          projectId: ctx.workspaceId,
          provider,
          planId: ready.plan.planId,
          draftId: step.draftId,
          opKind: step.step === 'create' ? 'create' : 'update',
          step: step.step,
          targetKey: null,
          idempotencyKey: step.idempotencyKey,
          payloadHash: hashPayload({
            step: step.step,
            draft: ready.ticketDrafts[step.draftId],
            placement: request.placement,
          }),
        });
        if (!inserted.ok) {
          return inserted;
        }
        operations.set(step.stepId, inserted.value);
      }
      const marked = await this.markDrafts(tx, ctx, ready.plan, 'publishing');
      if (!marked.ok) {
        return marked;
      }
      return ok({ receipt: receipt.value, operations });
    });
    if (!started.ok) {
      return started;
    }

    const outcome = await this.executePlan(
      ctx,
      ready,
      started.value.receipt,
      started.value.operations,
      request.placement,
    );
    if (outcome.kind === 'published' && request.saveBoardAsDefault === true) {
      const saved = await this.saveIterationAsDefault(ctx, {
        boardId: ready.board.id,
        container,
      });
      if (!saved.ok) {
        this.deps.logger.warn('board default proposal failed', { code: saved.error.code });
      }
    }
    return ok(outcome);
  }

  /**
   * Looks for an issue that an unobserved create may have produced. Without a decision the
   * candidates are returned; with a decision the step is settled and, for a retry, re-sent with the
   * same idempotency key under the already consumed approval.
   */
  async resolveUnknown(
    ctx: UseCaseContext,
    operationId: string,
    decision: RecoveryDecision | null,
  ): Promise<Result<ResolveUnknownOutcome>> {
    const loaded = await this.deps.uow.read(async (tx) => {
      const row = await this.ports.operations.get(tx, operationId);
      if (!row.ok) {
        return row;
      }
      const op = row.value;
      if (op === null || op.projectId !== ctx.workspaceId) {
        return err(appError('not_found', 'ticket operation not found'));
      }
      if (op.status !== 'unknown' || op.step !== 'create' || op.draftId === null) {
        return err(
          appError('precondition_failed', 'only an unknown create operation can be resolved'),
        );
      }
      const draft = await this.ports.drafts.get(tx, ctx.workspaceId, op.draftId);
      if (!draft.ok) {
        return draft;
      }
      if (draft.value === null || draft.value.spec === null) {
        return err(appError('not_found', 'ticket draft not found'));
      }
      return ok({ op, draft: draft.value, spec: draft.value.spec });
    });
    if (!loaded.ok) {
      return loaded;
    }
    const { op, draft, spec } = loaded.value;
    const now = this.deps.clock.now();
    const searched = await this.ports.provider.searchIssues({
      container: spec.target.container,
      text: spec.title.trim().slice(0, 200),
      updatedSince: isoMinutesBefore(now, RECOVERY_WINDOW_MINUTES),
    });
    if (!searched.ok) {
      return searched;
    }
    const issues: SearchedIssue[] = searched.value.issues.map((issue) => ({
      provider: issue.provider,
      issueKey: issue.externalKey,
      projectKey: spec.target.container,
      reporterAccountId: SELF_REPORTER,
      summary: issue.title,
      createdAt: new Date(issue.updatedAt),
    }));
    const assessment = assessRecovery(
      { stepId: op.id, step: op.step, state: op.status },
      {
        provider: op.provider,
        projectKey: spec.target.container,
        reporterAccountId: SELF_REPORTER,
        summary: spec.title,
      },
      issues,
      now,
    );
    if (!assessment.ok) {
      return assessment;
    }
    if (decision === null) {
      return ok({
        kind: 'unknown_outcome',
        operationId: op.id,
        candidates: assessment.value.candidates,
        allowedConfirmations: assessment.value.allowedConfirmations,
      });
    }
    const validated = validateRecoveryDecision(assessment.value, decision);
    if (!validated.ok) {
      return validated;
    }

    if (validated.value.kind === 'confirm_match') {
      const issueKey = validated.value.issueKey;
      const settled = await this.deps.uow.run(async (tx) =>
        this.ports.operations.markOutcome(tx, op.id, {
          status: 'succeeded',
          response: { recoveredIssueKey: issueKey },
          targetKey: issueKey,
          executedAt: toIso(now),
        }),
      );
      if (!settled.ok) {
        return settled;
      }
      return ok({ kind: 'resolved', operationId: op.id, issueKey });
    }

    if (!this.deps.toggles.isOn('tickets.writes.enabled')) {
      return err(appError('toggle_off', 'ticket writes are disabled'));
    }
    if (op.approvalId === null) {
      return err(appError('approval_required', 'the unknown operation has no consumed approval'));
    }
    const rebuilt = await this.rebuildDraft(draft, spec, op);
    if (!rebuilt.ok) {
      return rebuilt;
    }
    const receipt: ApprovalReceipt = {
      approvalId: op.approvalId,
      payloadHash: op.payloadHash,
      consumedAt: op.executedAt ?? toIso(now),
    };
    const stepOutcome = await this.runWrite(op, receipt, async (write) => {
      const created = await this.ports.provider.createIssue(rebuilt.value, write);
      return created.ok ? ok({ key: created.value.externalKey, response: created.value }) : created;
    });
    switch (stepOutcome.kind) {
      case 'succeeded':
        return ok({ kind: 'resolved', operationId: op.id, issueKey: stepOutcome.key });
      case 'unknown':
        return ok({ kind: 'unknown_again', operationId: op.id });
      case 'failed':
        return err(stepOutcome.error);
      default:
        return assertNever(stepOutcome);
    }
  }

  async getPlan(ctx: UseCaseContext, planId: string): Promise<Result<readonly TicketOperation[]>> {
    return this.deps.uow.read(async (tx) => {
      const rows = await this.ports.operations.listByPlan(tx, planId);
      if (!rows.ok) {
        return rows;
      }
      return ok(rows.value.filter((row) => row.projectId === ctx.workspaceId));
    });
  }

  /** Sends a personal-pack proposal for the board; no other path writes packs. */
  async saveIterationAsDefault(
    _ctx: UseCaseContext,
    input: { readonly boardId: string; readonly container: string },
  ): Promise<Result<void>> {
    return this.ports.boardDefaults.propose(input.boardId, input.container);
  }

  private async loadDrafts(
    tx: Tx,
    ctx: UseCaseContext,
    draftId: string,
    options: PreparePublishOptions,
  ): Promise<Result<{ root: StoredTicketDraft; children: readonly StoredTicketDraft[] }>> {
    const rootRow = await this.ports.drafts.get(tx, ctx.workspaceId, draftId);
    if (!rootRow.ok) {
      return rootRow;
    }
    if (rootRow.value === null) {
      return err(appError('not_found', 'ticket draft not found'));
    }
    const root = rootRow.value;
    const ready = this.requireReady(root);
    if (!ready.ok) {
      return ready;
    }
    const wanted = options.childDraftIds ?? [];
    const children: StoredTicketDraft[] = [];
    if (wanted.length > 0) {
      const all = await this.ports.drafts.listChildren(tx, ctx.workspaceId, root.id);
      if (!all.ok) {
        return all;
      }
      for (const childId of wanted) {
        const child = all.value.find((row) => row.id === childId);
        if (child === undefined) {
          return err(
            appError('precondition_failed', 'child draft is not a direct child of the draft', {
              childDraftId: childId,
            }),
          );
        }
        const childReady = this.requireReady(child);
        if (!childReady.ok) {
          return childReady;
        }
        children.push(child);
      }
    }
    return ok({ root, children });
  }

  private requireReady(row: StoredTicketDraft): Result<void> {
    if (row.status !== 'validated' || row.validation === null || !row.validation.ready) {
      return err(
        appError('precondition_failed', 'draft must be validated and ready before publishing', {
          draftId: row.id,
          status: row.status,
        }),
      );
    }
    if (row.spec === null) {
      return err(appError('precondition_failed', 'draft has no spec', { draftId: row.id }));
    }
    return ok(undefined);
  }

  private async rootParentKey(
    ctx: UseCaseContext,
    root: StoredTicketDraft,
    spec: TicketSpec,
  ): Promise<Result<string | null>> {
    if (root.parentEpicKey !== null) {
      return ok(root.parentEpicKey);
    }
    if (root.parentDraftId !== null) {
      const link = await this.deps.uow.read(async (tx) =>
        this.ports.links.getByDraft(tx, root.parentDraftId ?? ''),
      );
      if (!link.ok) {
        return link;
      }
      if (link.value === null) {
        return err(
          appError('precondition_failed', 'the parent draft must be published first', {
            parentDraftId: root.parentDraftId,
          }),
        );
      }
      return ok(link.value.externalKey);
    }
    return ok(spec.target.parentKey ?? null);
  }

  private draftResponse(
    row: StoredTicketDraft,
    spec: TicketSpec,
    childDraftIds: readonly string[],
  ): TicketDraftResponse {
    return {
      id: row.id,
      status: row.status,
      flavourKey: row.flavourKey,
      flavourVersion: row.flavourVersion,
      site: row.ticketSite ?? spec.target.container,
      project: spec.target.container,
      parentDraftId: row.parentDraftId,
      childDraftIds: [...childDraftIds],
      spec,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private async lookupBoard(
    ref: FlavourBoardRef,
    suggestions: readonly TicketBoardSummary[],
  ): Promise<BoardLookup | null> {
    if (ref === null || ref === undefined) {
      return null;
    }
    if (ref.kind === 'name') {
      const found = suggestions.find((board) => board.name === ref.name);
      return found === undefined
        ? { kind: 'not_found', boardRef: ref.name }
        : { kind: 'success', board: found };
    }
    if (ref.id === null) {
      return null;
    }
    const boardRef = String(ref.id);
    const board = await this.ports.boards.getBoard(boardRef);
    if (board.ok) {
      return { kind: 'success', board: board.value };
    }
    if (board.error.code === 'not_found') {
      return { kind: 'not_found', boardRef };
    }
    if (board.error.code === 'forbidden') {
      return { kind: 'forbidden', boardRef };
    }
    return { kind: 'error', boardRef, status: statusOf(board.error) };
  }

  private async markDrafts(
    tx: Tx,
    ctx: UseCaseContext,
    plan: PublishPlan,
    status: 'publishing' | 'failed',
  ): Promise<Result<void>> {
    for (const draft of plan.drafts) {
      const saved = await this.ports.drafts.update(tx, ctx.workspaceId, draft.draftId, { status });
      if (!saved.ok) {
        return saved;
      }
    }
    return ok(undefined);
  }

  private async rebuildDraft(
    row: StoredTicketDraft,
    spec: TicketSpec,
    op: TicketOperation,
  ): Promise<Result<TicketDraft>> {
    const resolved = await this.ports.flavours.resolve(row.flavourKey, row.flavourVersion);
    if (!resolved.ok) {
      return resolved;
    }
    const rendered = await this.ports.renderer.render({
      spec,
      flavour: flavourDocument(resolved.value),
    });
    if (!rendered.ok) {
      return rendered;
    }
    const fieldMap = await this.ports.fieldMaps.fieldMap(spec.target.container, spec.target.kind);
    if (!fieldMap.ok) {
      return fieldMap;
    }
    const built = ticketDraftFromSpec(spec, rendered.value.markdown, fieldMap.value, {
      addAmbrosioLabel: DEFAULT_ADD_AMBROSIO_LABEL,
    });
    if (!built.ok) {
      return built;
    }
    const parentKey = await this.parentKeyForRetry(row, op);
    if (!parentKey.ok) {
      return parentKey;
    }
    return ok(parentKey.value === null ? built.value : { ...built.value, parentKey: parentKey.value });
  }

  private async parentKeyForRetry(
    row: StoredTicketDraft,
    op: TicketOperation,
  ): Promise<Result<string | null>> {
    if (row.parentEpicKey !== null) {
      return ok(row.parentEpicKey);
    }
    if (row.parentDraftId === null) {
      return ok(null);
    }
    const parentDraftId = row.parentDraftId;
    return this.deps.uow.read(async (tx) => {
      if (op.planId !== null) {
        const ops = await this.ports.operations.listByPlan(tx, op.planId);
        if (!ops.ok) {
          return ops;
        }
        const parentCreate = ops.value.find(
          (candidate) =>
            candidate.draftId === parentDraftId &&
            candidate.step === 'create' &&
            candidate.status === 'succeeded',
        );
        if (parentCreate?.targetKey !== undefined && parentCreate.targetKey !== null) {
          return ok(parentCreate.targetKey);
        }
      }
      const link = await this.ports.links.getByDraft(tx, parentDraftId);
      if (!link.ok) {
        return link;
      }
      if (link.value === null) {
        return err(
          appError('precondition_failed', 'the parent issue has not been created', {
            parentDraftId,
          }),
        );
      }
      return ok(link.value.externalKey);
    });
  }

  private runWrite(
    op: TicketOperation,
    receipt: ApprovalReceipt,
    call: (write: TicketWriteContext) => Promise<Result<{ key: string; response: unknown }>>,
  ): Promise<WriteOutcome> {
    return runJournaledWrite(this.deps, this.ports.operations, op, receipt, call);
  }

  private async executePlan(
    ctx: UseCaseContext,
    ready: Extract<PreparedPublish, { kind: 'ready' }>,
    receipt: ApprovalReceipt,
    operations: ReadonlyMap<string, TicketOperation>,
    placement: PlanPlacementChoice,
  ): Promise<PublishOutcome> {
    let plan = ready.plan;
    const planId = plan.planId;

    const fail = async (error: AppError): Promise<PublishOutcome> => {
      await this.deps.uow.run(async (tx) => this.markDrafts(tx, ctx, plan, 'failed'));
      return { kind: 'failed', planId, error, summary: summarisePartialFailure(plan) };
    };

    for (;;) {
      const step = nextExecutableStep(plan);
      if (step === null) {
        break;
      }
      const op = operations.get(step.stepId);
      if (op === undefined) {
        return fail(appError('invariant_violated', 'plan step has no journal row'));
      }
      const flagged = transitionStep(plan, step.stepId, 'in_flight', {
        approvalId: receipt.approvalId,
      });
      if (!flagged.ok) {
        return fail(flagged.error);
      }
      plan = flagged.value;

      const outcome = await this.runWrite(op, receipt, (write) =>
        this.runStep(ready, plan, step.draftId, step.step, write, placement),
      );
      if (outcome.kind === 'unknown') {
        const marked = transitionStep(plan, step.stepId, 'unknown');
        if (marked.ok) {
          plan = marked.value;
        }
        return {
          kind: 'unknown_outcome',
          planId,
          operationId: op.id,
          draftId: step.draftId,
          step: step.step,
        };
      }
      if (outcome.kind === 'failed') {
        const marked = transitionStep(plan, step.stepId, 'failed');
        if (marked.ok) {
          plan = marked.value;
        }
        return fail(outcome.error);
      }
      const settled = transitionStep(plan, step.stepId, 'succeeded', { issueKey: outcome.key });
      if (!settled.ok) {
        return fail(settled.error);
      }
      plan = settled.value;
    }

    const verified = await this.verify(ctx, ready, plan, operations);
    if (!verified.ok) {
      return fail(verified.error);
    }
    return {
      kind: 'published',
      planId,
      payloadHash: ready.planPayloadHash,
      issueKeysByDraftId: verified.value,
    };
  }

  private async runStep(
    ready: Extract<PreparedPublish, { kind: 'ready' }>,
    plan: PublishPlan,
    draftId: string,
    step: PublishPlan['steps'][number]['step'],
    write: TicketWriteContext,
    placement: PlanPlacementChoice,
  ): Promise<Result<{ key: string; response: unknown }>> {
    const createdKey = (id: string): string | undefined =>
      plan.steps.find((candidate) => candidate.draftId === id && candidate.step === 'create')
        ?.issueKey;
    switch (step) {
      case 'create': {
        const base = ready.ticketDrafts[draftId];
        if (base === undefined) {
          return err(appError('invariant_violated', 'plan draft payload is missing'));
        }
        const planDraft = plan.drafts.find((candidate) => candidate.draftId === draftId);
        const parentDraftId = planDraft?.parentDraftId ?? null;
        const parentKey =
          parentDraftId === null ? base.parentKey : (createdKey(parentDraftId) ?? base.parentKey);
        const draft: TicketDraft = parentKey === undefined ? base : { ...base, parentKey };
        const created = await this.ports.provider.createIssue(draft, write);
        return created.ok ? ok({ key: created.value.externalKey, response: created.value }) : created;
      }
      case 'link_parent': {
        const key = createdKey(draftId);
        const planDraft = plan.drafts.find((candidate) => candidate.draftId === draftId);
        if (key === undefined || planDraft === undefined) {
          return err(appError('invariant_violated', 'link_parent needs a created issue'));
        }
        const expected =
          planDraft.parentIssueKey ??
          (planDraft.parentDraftId === null || planDraft.parentDraftId === undefined
            ? undefined
            : createdKey(planDraft.parentDraftId));
        const issue = await this.ports.provider.getIssue(key);
        if (!issue.ok) {
          return issue;
        }
        if (issue.value === null || issue.value.parentKey !== (expected ?? null)) {
          return err(
            appError('precondition_failed', 'created issue is not linked to the expected parent', {
              key,
            }),
          );
        }
        return ok({ key, response: { parentKey: issue.value.parentKey } });
      }
      case 'place': {
        const key = createdKey(draftId);
        if (key === undefined) {
          return err(appError('invariant_violated', 'place needs a created issue'));
        }
        if (placement.kind === 'none') {
          return err(appError('invariant_violated', 'no placement step is planned for none'));
        }
        const updated = await this.ports.provider.updateIssue(key, { placement }, write);
        return updated.ok ? ok({ key, response: updated.value }) : updated;
      }
      case 'verify':
        return err(appError('invariant_violated', 'verify is not a provider write'));
      default:
        return assertNever(step);
    }
  }

  private async verify(
    ctx: UseCaseContext,
    ready: Extract<PreparedPublish, { kind: 'ready' }>,
    plan: PublishPlan,
    operations: ReadonlyMap<string, TicketOperation>,
  ): Promise<Result<Readonly<Record<string, string>>>> {
    void operations;
    const created = plan.steps.filter((step) => step.step === 'create' && step.issueKey !== undefined);
    const observed: ObservedPublishedIssue[] = [];
    const issues = new Map<string, TicketIssue>();
    for (const step of created) {
      const key = step.issueKey ?? '';
      const issue = await this.ports.provider.getIssue(key);
      if (!issue.ok) {
        return issue;
      }
      if (issue.value === null) {
        continue;
      }
      issues.set(step.draftId, issue.value);
      observed.push({
        draftId: step.draftId,
        issueKey: issue.value.externalKey,
        projectKey: ready.payload.binding.container,
        componentIds: [],
        labels: issue.value.labels,
        iterationId: issue.value.iteration?.id ?? null,
      });
    }
    const verification = verifyPublished(plan, observed);
    if (!verification.ok) {
      return verification;
    }

    const keys: Record<string, string> = {};
    const placed = plan.steps.some((step) => step.step === 'place');
    return this.deps.uow.run(async (tx) => {
      const now = toIso(this.deps.clock.now());
      for (const step of created) {
        const issue = issues.get(step.draftId);
        if (issue === undefined || step.issueKey === undefined) {
          continue;
        }
        keys[step.draftId] = step.issueKey;
        const latest = await this.ports.specVersions.latest(tx, step.draftId);
        if (!latest.ok) {
          return latest;
        }
        const specVersion = latest.value?.version ?? 1;
        const linked = await this.ports.links.save(tx, {
          draftId: step.draftId,
          provider: issue.provider,
          externalKey: step.issueKey,
          specVersion,
          confirmedSpecVersion: specVersion,
          lastSyncedAt: now,
          driftStatus: 'in_sync',
          projection: issueProjectionFromTicket(issue),
        });
        if (!linked.ok) {
          return linked;
        }
        const legacy = await this.ports.drafts.saveTicketLink(
          tx,
          ctx.workspaceId,
          step.draftId,
          step.issueKey,
          specVersion,
        );
        if (!legacy.ok) {
          return legacy;
        }
        const saved = await this.ports.drafts.update(tx, ctx.workspaceId, step.draftId, {
          status: 'published',
        });
        if (!saved.ok) {
          return saved;
        }
        await this.deps.events.append(tx, [
          createEvent(
            {
              type: 'ticket.published',
              aggregate: 'ticket_draft',
              aggregateId: step.draftId,
              payload: {
                workspaceId: ctx.workspaceId,
                draftId: step.draftId,
                provider: issue.provider,
                externalKey: step.issueKey,
              },
              actor: ctx.actor,
            },
            this.deps.clock,
          ),
          ...(placed
            ? [
                createEvent(
                  {
                    type: 'ticket.placed' as const,
                    aggregate: 'ticket_draft',
                    aggregateId: step.draftId,
                    payload: {
                      workspaceId: ctx.workspaceId,
                      draftId: step.draftId,
                      externalKey: step.issueKey,
                      iterationId: issue.iteration?.id ?? null,
                    },
                    actor: ctx.actor,
                  },
                  this.deps.clock,
                ),
              ]
            : []),
        ]);
      }
      return ok<Readonly<Record<string, string>>>(keys);
    });
  }
}
