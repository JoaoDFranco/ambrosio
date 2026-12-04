// SPDX-License-Identifier: Apache-2.0
// Approved writes on existing provider issues: question comments, clarifications and the
// description rewrite of an adopted ticket.

import type { ApprovalGate, AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  requireConfirmed,
  ticketIssueDestination,
  type ResolvedFlavour,
} from '@ambrosio/domain-tickets';
import { appError, assertNever, err, hashPayload, ok, toIso, type Result } from '@ambrosio/kernel';
import {
  buildTicketIssueUpdateApprovalPayload,
  type ToggleKey,
  type TicketFlavour,
  type TicketOperation,
} from '@ambrosio/schemas';

import { runJournaledWrite } from './journal';
import type {
  TicketOperationRepository,
  TicketProviderPort,
  TicketSpecVersionRepository,
} from './ports/ticket-provider-port';
import type { FlavourSource, TicketDraftRepository, TicketRenderer } from './ports/tickets';

export type TicketExternalWritePorts = {
  readonly provider: TicketProviderPort;
  readonly operations: TicketOperationRepository;
  readonly approvals: ApprovalGate;
  readonly drafts: TicketDraftRepository;
  readonly flavours: FlavourSource;
  readonly renderer: TicketRenderer;
  readonly specVersions: TicketSpecVersionRepository;
};

export type CommentPurpose = 'question' | 'clarification';

export type PostCommentInput = {
  /** Identifies the question or clarification so a repeated request maps to one write. */
  readonly subjectId: string;
  readonly provider: string;
  readonly externalKey: string;
  readonly bodyMd: string;
  readonly approvalId?: string;
};

export type UpdateDescriptionInput = {
  readonly draftId: string;
  readonly approvalId?: string;
};

export type ExternalWriteOutcome =
  | { readonly kind: 'succeeded'; readonly operationId: string; readonly targetKey: string }
  | { readonly kind: 'unknown_outcome'; readonly operationId: string };

export type ExternalWriteDecision =
  | { readonly kind: 'inspect' }
  | { readonly kind: 'confirm_applied' }
  | { readonly kind: 'confirm_absent_then_retry' };

export type ResolveExternalWriteInput = {
  readonly operationId: string;
  readonly decision: ExternalWriteDecision;
  /** The exact body the original write carried; it must hash to the journalled payload. */
  readonly bodyMd: string;
};

export type ResolveExternalWriteOutcome =
  | { readonly kind: 'unknown_outcome'; readonly operationId: string; readonly alreadyApplied: boolean }
  | { readonly kind: 'succeeded'; readonly operationId: string; readonly targetKey: string }
  | { readonly kind: 'unknown_again'; readonly operationId: string };

type WriteKind = 'comment' | 'update';

type WriteSpec = {
  readonly kind: WriteKind;
  readonly provider: string;
  readonly externalKey: string;
  readonly bodyMd: string;
  readonly subjectId: string;
  readonly draftId: string | null;
  readonly approvalId: string | undefined;
  readonly action: 'ticket.comment.create' | 'ticket.issue.update';
  readonly approvalPayload: unknown;
};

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

export class TicketExternalWriteService {
  private readonly deps: AppDeps;
  private readonly ports: TicketExternalWritePorts;

  constructor(deps: AppDeps, ports: TicketExternalWritePorts) {
    this.deps = deps;
    this.ports = ports;
  }

  /** Posts an agreed question to the ticket; needs `intake.externalQuestions`. */
  postQuestionComment(
    ctx: UseCaseContext,
    input: PostCommentInput,
  ): Promise<Result<ExternalWriteOutcome>> {
    return this.postComment(ctx, input, 'question', 'intake.externalQuestions');
  }

  /** Posts an agreed clarification to the ticket; needs `intake.writeBack`. */
  postClarification(
    ctx: UseCaseContext,
    input: PostCommentInput,
  ): Promise<Result<ExternalWriteOutcome>> {
    return this.postComment(ctx, input, 'clarification', 'intake.writeBack');
  }

  /** Rewrites the description of a confirmed, adopted draft's source ticket. */
  async updateDescription(
    ctx: UseCaseContext,
    input: UpdateDescriptionInput,
  ): Promise<Result<ExternalWriteOutcome>> {
    const gate = this.requireToggles([]);
    if (!gate.ok) {
      return gate;
    }
    const loaded = await this.deps.uow.read(async (tx) => {
      const draft = await this.ports.drafts.get(tx, ctx.workspaceId, input.draftId);
      if (!draft.ok) {
        return draft;
      }
      if (draft.value === null) {
        return err(appError('not_found', 'ticket draft not found'));
      }
      const latest = await this.ports.specVersions.latest(tx, input.draftId);
      if (!latest.ok) {
        return latest;
      }
      return ok({ draft: draft.value, latest: latest.value });
    });
    if (!loaded.ok) {
      return loaded;
    }
    const { draft, latest } = loaded.value;
    const spec = latest?.spec ?? draft.spec;
    if (spec === null || spec.origin !== 'imported') {
      return err(
        appError('precondition_failed', 'only an adopted draft can update its source ticket'),
      );
    }
    if (latest === null) {
      return err(appError('precondition_failed', 'the draft has no confirmed spec version'));
    }
    const confirmed = requireConfirmed(latest);
    if (!confirmed.ok) {
      return confirmed;
    }
    const resolved = await this.ports.flavours.resolve(draft.flavourKey, draft.flavourVersion);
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
    const externalKey = spec.source.issue;
    const provider = spec.target.provider;
    return this.execute(ctx, {
      kind: 'update',
      provider,
      externalKey,
      bodyMd: rendered.value.markdown,
      subjectId: input.draftId,
      draftId: input.draftId,
      approvalId: input.approvalId,
      action: 'ticket.issue.update',
      approvalPayload: buildTicketIssueUpdateApprovalPayload({
        bodyMarkdown: rendered.value.markdown,
        externalKey,
        provider,
      }),
    });
  }

  /**
   * Settles an operation whose outcome was not observed. A retry first checks the provider
   * (look before retry), reuses the idempotency key and never consumes a second approval.
   */
  async resolveUnknown(
    ctx: UseCaseContext,
    input: ResolveExternalWriteInput,
  ): Promise<Result<ResolveExternalWriteOutcome>> {
    const row = await this.deps.uow.read(async (tx) =>
      this.ports.operations.get(tx, input.operationId),
    );
    if (!row.ok) {
      return row;
    }
    const op = row.value;
    if (op === null || op.projectId !== ctx.workspaceId) {
      return err(appError('not_found', 'ticket operation not found'));
    }
    if (
      op.status !== 'unknown' ||
      (op.opKind !== 'comment' && op.opKind !== 'update') ||
      op.targetKey === null
    ) {
      return err(
        appError('precondition_failed', 'only an unknown comment or update can be resolved'),
      );
    }
    const kind: WriteKind = op.opKind;
    const expected = hashPayload({
      kind,
      provider: op.provider,
      externalKey: op.targetKey,
      bodyMd: input.bodyMd,
    });
    if (expected !== op.payloadHash) {
      return err(appError('approval_invalid', 'the body does not match the journalled payload'));
    }
    const applied = await this.alreadyApplied(op, kind, input.bodyMd);
    if (!applied.ok) {
      return applied;
    }
    switch (input.decision.kind) {
      case 'inspect':
        return ok({
          kind: 'unknown_outcome',
          operationId: op.id,
          alreadyApplied: applied.value,
        });
      case 'confirm_applied': {
        const key = op.targetKey;
        const settled = await this.deps.uow.run(async (tx) =>
          this.ports.operations.markOutcome(tx, op.id, {
            status: 'succeeded',
            response: { confirmedByPerson: true },
            targetKey: key,
            executedAt: toIso(this.deps.clock.now()),
          }),
        );
        if (!settled.ok) {
          return settled;
        }
        return ok({ kind: 'succeeded', operationId: op.id, targetKey: key });
      }
      case 'confirm_absent_then_retry': {
        if (applied.value) {
          return err(
            appError('conflict', 'the write is already visible at the provider; confirm it instead'),
          );
        }
        const retried = await this.retry(op, kind, op.targetKey, input.bodyMd);
        if (!retried.ok) {
          return retried;
        }
        return ok(
          retried.value.kind === 'succeeded'
            ? { kind: 'succeeded', operationId: op.id, targetKey: retried.value.targetKey }
            : { kind: 'unknown_again', operationId: op.id },
        );
      }
      default:
        return assertNever(input.decision);
    }
  }

  private async postComment(
    ctx: UseCaseContext,
    input: PostCommentInput,
    purpose: CommentPurpose,
    toggle: ToggleKey,
  ): Promise<Result<ExternalWriteOutcome>> {
    const gate = this.requireToggles([toggle]);
    if (!gate.ok) {
      return gate;
    }
    return this.execute(ctx, {
      kind: 'comment',
      provider: input.provider,
      externalKey: input.externalKey,
      bodyMd: input.bodyMd,
      subjectId: `${purpose}:${input.subjectId}`,
      draftId: null,
      approvalId: input.approvalId,
      action: 'ticket.comment.create',
      approvalPayload: {
        provider: input.provider,
        externalKey: input.externalKey,
        bodyMarkdown: input.bodyMd,
        purpose,
        subjectId: input.subjectId,
      },
    });
  }

  private requireToggles(extra: readonly ToggleKey[]): Result<void> {
    const required: readonly ToggleKey[] = ['tickets.writes.enabled', ...extra];
    for (const key of required) {
      if (!this.deps.toggles.isOn(key)) {
        return err(appError('toggle_off', `toggle ${key} is off`, { toggle: key }));
      }
    }
    return ok(undefined);
  }

  private async execute(
    ctx: UseCaseContext,
    spec: WriteSpec,
  ): Promise<Result<ExternalWriteOutcome>> {
    if (this.ports.provider.provider !== spec.provider) {
      return err(
        appError('precondition_failed', 'the active provider does not match the ticket provider', {
          provider: spec.provider,
        }),
      );
    }
    const payloadHash = hashPayload({
      kind: spec.kind,
      provider: spec.provider,
      externalKey: spec.externalKey,
      bodyMd: spec.bodyMd,
    });
    const idempotencyKey = hashPayload({
      kind: spec.kind,
      subjectId: spec.subjectId,
      provider: spec.provider,
      externalKey: spec.externalKey,
      payloadHash,
    });

    const prior = await this.deps.uow.read(async (tx) =>
      this.ports.operations.findByIdempotencyKey(tx, idempotencyKey),
    );
    if (!prior.ok) {
      return prior;
    }
    if (prior.value !== null) {
      if (prior.value.status === 'succeeded') {
        return ok({
          kind: 'succeeded',
          operationId: prior.value.id,
          targetKey: prior.value.targetKey ?? spec.externalKey,
        });
      }
      if (prior.value.status === 'unknown') {
        return ok({ kind: 'unknown_outcome', operationId: prior.value.id });
      }
      return err(
        appError('conflict', 'this write was already attempted', {
          operationId: prior.value.id,
          status: prior.value.status,
        }),
      );
    }

    const started = await this.deps.uow.run(async (tx) => {
      const receipt = await this.ports.approvals.consume(tx, {
        approvalId: spec.approvalId,
        action: spec.action,
        payload: spec.approvalPayload,
        binding: { destination: ticketIssueDestination(spec.provider, spec.externalKey) },
      });
      if (!receipt.ok) {
        return receipt;
      }
      const inserted = await this.ports.operations.insertPending(tx, {
        id: this.deps.ids.next(),
        projectId: ctx.workspaceId,
        provider: spec.provider,
        planId: null,
        draftId: spec.draftId,
        opKind: spec.kind,
        step: spec.kind,
        targetKey: spec.externalKey,
        idempotencyKey,
        payloadHash,
      });
      if (!inserted.ok) {
        return inserted;
      }
      return ok({ receipt: receipt.value, op: inserted.value });
    });
    if (!started.ok) {
      return started;
    }
    const { receipt, op } = started.value;
    const outcome = await runJournaledWrite(this.deps, this.ports.operations, op, receipt, (write) =>
      this.send(spec.kind, spec.externalKey, spec.bodyMd, write),
    );
    switch (outcome.kind) {
      case 'succeeded':
        return ok({ kind: 'succeeded', operationId: op.id, targetKey: outcome.key });
      case 'unknown':
        return ok({ kind: 'unknown_outcome', operationId: op.id });
      case 'failed':
        return err(outcome.error);
      default:
        return assertNever(outcome);
    }
  }

  private async send(
    kind: WriteKind,
    externalKey: string,
    bodyMd: string,
    write: Parameters<TicketProviderPort['postComment']>[2],
  ): Promise<Result<{ key: string; response: unknown }>> {
    switch (kind) {
      case 'comment': {
        const posted = await this.ports.provider.postComment(externalKey, bodyMd, write);
        return posted.ok ? ok({ key: externalKey, response: posted.value }) : posted;
      }
      case 'update': {
        const updated = await this.ports.provider.updateIssue(externalKey, { bodyMd }, write);
        return updated.ok ? ok({ key: externalKey, response: updated.value }) : updated;
      }
      default:
        return assertNever(kind);
    }
  }

  private async alreadyApplied(
    op: TicketOperation,
    kind: WriteKind,
    bodyMd: string,
  ): Promise<Result<boolean>> {
    const key = op.targetKey ?? '';
    if (kind === 'update') {
      const issue = await this.ports.provider.getIssue(key);
      if (!issue.ok) {
        return issue;
      }
      return ok(issue.value !== null && issue.value.renderedBodyMd === bodyMd);
    }
    const comments = await this.ports.provider.listComments(key, null);
    if (!comments.ok) {
      return comments;
    }
    return ok(comments.value.comments.some((comment) => comment.bodyMd === bodyMd));
  }

  private async retry(
    op: TicketOperation,
    kind: WriteKind,
    key: string,
    bodyMd: string,
  ): Promise<Result<ExternalWriteOutcome>> {
    if (op.approvalId === null) {
      return err(appError('approval_required', 'the unknown operation has no consumed approval'));
    }
    const gate = this.requireToggles([]);
    if (!gate.ok) {
      return gate;
    }
    const outcome = await runJournaledWrite(
      this.deps,
      this.ports.operations,
      op,
      {
        approvalId: op.approvalId,
        payloadHash: op.payloadHash,
        consumedAt: op.executedAt ?? toIso(this.deps.clock.now()),
      },
      (write) => this.send(kind, key, bodyMd, write),
    );
    switch (outcome.kind) {
      case 'succeeded':
        return ok({ kind: 'succeeded', operationId: op.id, targetKey: outcome.key });
      case 'unknown':
        return ok({ kind: 'unknown_outcome', operationId: op.id });
      case 'failed':
        return err(outcome.error);
      default:
        return assertNever(outcome);
    }
  }
}
