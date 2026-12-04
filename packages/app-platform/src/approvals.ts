// SPDX-License-Identifier: Apache-2.0
// Approval tokens for external writes: issue, consume, and receipt lookup.

import type {
  AppDeps,
  ApprovalConsumeRequest,
  ApprovalGate,
  ApprovalReceipt,
  Tx,
  UseCaseContext,
} from '@ambrosio/app-kit';
import {
  CanonicalJsonError,
  appError,
  createEvent,
  hashPayload,
  type Result,
  err,
  ok,
} from '@ambrosio/kernel';
import {
  consumeApproval,
  expireIfDue,
  issueApproval,
  type ApprovalToken,
} from '@ambrosio/domain-platform';
import type { ApprovalAction, ApprovalBinding, ApprovalView } from '@ambrosio/schemas';

import type {
  ApprovalPreview,
  ApprovalRecord,
  ApprovalRepository,
  PersistedApprovalToken,
} from './ports/approvals';

interface IssueRequest {
  readonly action: ApprovalAction;
  readonly payload: unknown;
  readonly preview?: { readonly payload: unknown; readonly rendered?: unknown };
  readonly binding?: ApprovalBinding;
}

interface ApprovalServicePorts {
  readonly approvals: ApprovalRepository;
}

/** Maps a stored token and preview to the API view shape. */
export function toApprovalView(
  token: PersistedApprovalToken,
  preview: ApprovalPreview,
): ApprovalView {
  return {
    id: token.id,
    action: token.action,
    payloadHash: token.payloadHash,
    preview,
    binding: token.binding,
    status: token.status,
    issuedAt: token.issuedAt,
    expiresAt: token.expiresAt,
    consumedAt: token.consumedAt,
  };
}

export class ApprovalService implements ApprovalGate {
  private readonly clock: AppDeps['clock'];
  private readonly ids: AppDeps['ids'];
  private readonly uow: AppDeps['uow'];
  private readonly events: AppDeps['events'];
  private readonly settings: AppDeps['settings'];
  private readonly approvals: ApprovalRepository;

  constructor(deps: AppDeps, ports: ApprovalServicePorts) {
    this.clock = deps.clock;
    this.ids = deps.ids;
    this.uow = deps.uow;
    this.events = deps.events;
    this.settings = deps.settings;
    this.approvals = ports.approvals;
  }

  async issue(ctx: UseCaseContext, req: IssueRequest): Promise<Result<ApprovalView>> {
    const binding = req.binding ?? {};
    const payloadHash = hashPayloadForIssue(req.payload);
    if (!payloadHash.ok) {
      return payloadHash;
    }
    if (req.preview !== undefined) {
      const previewHash = hashPayloadForIssue(req.preview.payload);
      if (!previewHash.ok || previewHash.value !== payloadHash.value) {
        return err(appError('validation_failed', 'preview payload hash mismatch'));
      }
    }

    const now = this.clock.now();
    const ttlMinutes = this.settings.get('approvals.ttlMinutes');
    const id = this.ids.next();
    const issued = issueApproval({
      id,
      action: req.action,
      payload: req.payload,
      binding,
      now,
      ttlMinutes,
    });
    if (!issued.ok) {
      return issued;
    }

    const rendered = req.preview?.rendered;
    const preview: ApprovalPreview =
      rendered === undefined ? { payload: req.payload } : { payload: req.payload, rendered };

    const issuedResult = await this.uow.run(async (tx) => {
      await this.approvals.insert(tx, issued.value, preview);
      await this.events.append(tx, [
        createEvent(
          {
            type: 'approval.issued',
            aggregate: 'approval',
            aggregateId: id,
            actor: ctx.actor,
            payload: buildIssuedEventPayload(issued.value),
          },
          this.clock,
        ),
      ]);
      return toApprovalView(issued.value, preview);
    });

    return ok(issuedResult);
  }

  async get(ctx: UseCaseContext, id: string): Promise<Result<ApprovalView>> {
    void ctx;
    return this.uow.read(async (tx) => {
      const row = await this.approvals.findById(tx, id);
      if (row === null) {
        return err(appError('not_found', 'approval not found'));
      }
      const token = expireIfDue(row.token, this.clock.now());
      return ok(toApprovalView(token, row.preview));
    });
  }

  async consume(tx: Tx, request: ApprovalConsumeRequest): Promise<Result<ApprovalReceipt>> {
    const now = this.clock.now();
    if (request.approvalId === undefined) {
      return err(appError('approval_required', 'approval id is required'));
    }
    const row = await this.approvals.findForUpdate(tx, request.approvalId);
    const token = row === null ? undefined : expireIfDue(row.token, now);
    const consumed = consumeApproval(token, request, now);
    if (!consumed.ok) {
      return consumed;
    }

    const marked = await this.approvals.markConsumed(
      tx,
      consumed.value.token.id,
      consumed.value.receipt.consumedAt,
    );
    if (!marked) {
      return err(appError('approval_used', 'approval token was already consumed'));
    }

    await this.events.append(tx, [
      createEvent(
        {
          type: 'approval.consumed',
          aggregate: 'approval',
          aggregateId: consumed.value.token.id,
          actor: 'system',
          payload: {
            approvalId: consumed.value.token.id,
            action: consumed.value.token.action,
            payloadHash: consumed.value.token.payloadHash,
          },
        },
        this.clock,
      ),
    ]);

    return ok(consumed.value.receipt);
  }

  async receiptFor(tx: Tx, approvalId: string): Promise<Result<ApprovalReceipt | null>> {
    const row = await this.approvals.findById(tx, approvalId);
    if (row === null) {
      return ok(null);
    }
    if (row.token.status !== 'consumed' || row.token.consumedAt === null) {
      return ok(null);
    }
    return ok({
      approvalId: row.token.id,
      payloadHash: row.token.payloadHash,
      consumedAt: row.token.consumedAt,
    });
  }
}

function hashPayloadForIssue(payload: unknown): Result<string> {
  try {
    return ok(hashPayload(payload));
  } catch (error) {
    if (error instanceof CanonicalJsonError) {
      return err(appError('validation_failed', 'payload cannot be canonicalized'));
    }
    throw error;
  }
}

function buildIssuedEventPayload(token: ApprovalToken): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    approvalId: token.id,
    action: token.action,
    payloadHash: token.payloadHash,
    expiresAt: token.expiresAt,
  };
  if (token.binding.destination !== undefined) {
    payload.destination = token.binding.destination;
  }
  if (token.binding.headSha !== undefined) {
    payload.headSha = token.binding.headSha;
  }
  return payload;
}

export type { ApprovalRecord, ApprovalRepository, ApprovalPreview, PersistedApprovalToken };
