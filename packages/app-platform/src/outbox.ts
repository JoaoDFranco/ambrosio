// SPDX-License-Identifier: Apache-2.0
// Slack outbox drafts, approval-bound posts, and delivery.

import type { AppDeps, ApprovalGate, ApprovalReceipt, Tx, UseCaseContext } from '@ambrosio/app-kit';
import { appError, createEvent, type Result, err, ok } from '@ambrosio/kernel';
import {
  approvalRequirement,
  checkDestination,
  checkScan,
  classifyOutcome,
  countTowardDailyLimit,
  editOutboxContent,
  outboxPayloadHash,
  transitionOutbox,
  type OutboxDestination,
  type OutboxMessage,
  type UnknownOutboxLookup,
} from '@ambrosio/domain-platform';
import type { OutboxStatus } from '@ambrosio/schemas';

import type { ApprovalService } from './approvals';
import type {
  ContentScanner,
  OutboxListFilter,
  OutboxRepository,
  SlackAllowlistSnapshot,
  SlackAllowlistSource,
  SlackDeepLinks,
  SlackPostPayload,
  SlackPoster,
  StoredOutboxMessage,
} from './ports/outbox';

export interface OutboxDraftInput {
  readonly destination: OutboxDestination;
  readonly text: string;
  readonly blocks: readonly unknown[] | null;
  readonly source: OutboxMessage['source'];
}

export interface OutboxEditInput {
  readonly destination?: OutboxDestination;
  readonly text?: string;
  readonly blocks?: readonly unknown[] | null;
}

export type OutboxSendResult =
  | { readonly kind: 'posted'; readonly message: OutboxMessage }
  | {
      readonly kind: 'copy_and_deep_link';
      readonly text: string;
      readonly deepLink: string;
      readonly message: OutboxMessage;
    };

interface OutboxServicePorts {
  readonly outbox: OutboxRepository;
  readonly scanner: ContentScanner;
  readonly allowlist: SlackAllowlistSource;
  readonly poster: SlackPoster;
  readonly links: SlackDeepLinks;
  readonly approvals: ApprovalGate;
}

type OutboxApprovalIssuer = Pick<ApprovalService, 'issue'>;

export function slackDestinationBinding(destination: OutboxDestination): string {
  if (destination.type === 'thread' && destination.threadTs !== undefined) {
    return `thread:${destination.to}:${destination.threadTs}`;
  }
  return `${destination.type}:${destination.to}`;
}

function slackPostPayload(message: OutboxMessage): SlackPostPayload {
  return {
    destination: message.destination,
    text: message.text,
    blocks: message.blocks,
  };
}

function approvalPayload(message: OutboxMessage): {
  destination: OutboxDestination;
  text: string;
  blocks: readonly unknown[] | null;
} {
  return {
    destination: message.destination,
    text: message.text,
    blocks: message.blocks,
  };
}

function stripStored(row: StoredOutboxMessage): OutboxMessage {
  return {
    id: row.id,
    destination: row.destination,
    text: row.text,
    blocks: row.blocks,
    source: row.source,
    scan: row.scan,
    payloadHash: row.payloadHash,
    status: row.status,
    deliveryPath: row.deliveryPath,
    permalink: row.permalink,
    postedAt: row.postedAt,
    sendStartedAt: row.sendStartedAt,
    idempotencyKey: row.idempotencyKey,
    approvalId: row.approvalId,
  };
}

function mergeStored(base: StoredOutboxMessage, patch: OutboxMessage): StoredOutboxMessage {
  return {
    ...base,
    ...patch,
    approvalReceipt: base.approvalReceipt,
    auditReason: base.auditReason,
  };
}

function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function endOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1));
}

export class OutboxService {
  private readonly clock: AppDeps['clock'];
  private readonly ids: AppDeps['ids'];
  private readonly uow: AppDeps['uow'];
  private readonly events: AppDeps['events'];
  private readonly settings: AppDeps['settings'];
  private readonly toggles: AppDeps['toggles'];
  private readonly outbox: OutboxRepository;
  private readonly scanner: ContentScanner;
  private readonly allowlist: SlackAllowlistSource;
  private readonly poster: SlackPoster;
  private readonly links: SlackDeepLinks;
  private readonly approvals: ApprovalGate;
  private readonly approvalIssuer: OutboxApprovalIssuer | null;

  constructor(
    deps: AppDeps,
    ports: OutboxServicePorts,
    options: { readonly approvalIssuer?: OutboxApprovalIssuer } = {},
  ) {
    this.clock = deps.clock;
    this.ids = deps.ids;
    this.uow = deps.uow;
    this.events = deps.events;
    this.settings = deps.settings;
    this.toggles = deps.toggles;
    this.outbox = ports.outbox;
    this.scanner = ports.scanner;
    this.allowlist = ports.allowlist;
    this.poster = ports.poster;
    this.links = ports.links;
    this.approvals = ports.approvals;
    this.approvalIssuer = options.approvalIssuer ?? null;
  }

  async draft(ctx: UseCaseContext, input: OutboxDraftInput): Promise<Result<OutboxMessage>> {
    const hashResult = outboxPayloadHash(input.destination, input.text, input.blocks);
    if (!hashResult.ok) {
      return hashResult;
    }
    const id = this.ids.next();
    const base: StoredOutboxMessage = {
      id,
      destination: input.destination,
      text: input.text,
      blocks: input.blocks,
      source: input.source,
      scan: null,
      payloadHash: hashResult.value,
      status: 'draft',
      approvalReceipt: null,
      auditReason: null,
      ts: null,
    };
    return this.uow.run(async (tx) => {
      await this.outbox.insert(tx, base);
      return this.applyPreviewGate(ctx, tx, base);
    });
  }

  async edit(
    _ctx: UseCaseContext,
    id: string,
    updates: OutboxEditInput,
  ): Promise<Result<OutboxMessage>> {
    return this.uow.run(async (tx) => {
      const row = await this.outbox.findById(tx, id);
      if (row === null) {
        return err(appError('not_found', 'outbox message not found'));
      }
      const edited = editOutboxContent(stripStored(row), updates);
      if (!edited.ok) {
        return edited;
      }
      const scanned = await this.scanner.scan({
        text: edited.value.text,
        blocks: edited.value.blocks,
      });
      const stored: StoredOutboxMessage = {
        ...mergeStored(row, { ...edited.value, approvalId: undefined }),
        scan: scanned.scan,
        approvalReceipt: null,
        auditReason: null,
        ts: null,
      };
      await this.outbox.update(tx, stored);
      return ok(stripStored(stored));
    });
  }

  async requestApproval(ctx: UseCaseContext, id: string): Promise<Result<OutboxMessage>> {
    return this.uow.run(async (tx) => {
      const row = await this.requireStatus(tx, id, 'draft');
      if (!row.ok) {
        return row;
      }
      return this.applyPreviewGate(ctx, tx, row.value);
    });
  }

  async approve(
    ctx: UseCaseContext,
    id: string,
    approvalId: string | undefined,
  ): Promise<Result<OutboxMessage>> {
    return this.uow.run(async (tx) => {
      const row = await this.requireStatus(tx, id, 'awaiting_approval');
      if (!row.ok) {
        return row;
      }
      const message = stripStored(row.value);
      const binding = slackDestinationBinding(message.destination);
      const payload = approvalPayload(message);
      const toggles = {
        'slack.selfDmException': this.toggles.isOn('slack.selfDmException'),
      };
      const requirement = approvalRequirement(message, toggles);
      let receipt: Result<ApprovalReceipt>;
      let auditReason = row.value.auditReason;

      if (requirement.kind === 'auto_self_dm') {
        if (this.approvalIssuer === null) {
          return err(appError('invariant_violated', 'auto self-DM approval issuer is not wired'));
        }
        const issued = await this.approvalIssuer.issue(ctx, {
          action: 'slack.post',
          payload,
          binding: { destination: binding },
        });
        if (!issued.ok) {
          return issued;
        }
        receipt = await this.approvals.consume(tx, {
          approvalId: issued.value.id,
          action: 'slack.post',
          payload,
          binding: { destination: binding },
        });
        if (receipt.ok) {
          auditReason = 'self_dm_exception';
        }
      } else {
        receipt = await this.approvals.consume(tx, {
          approvalId,
          action: 'slack.post',
          payload,
          binding: { destination: binding },
        });
      }

      if (!receipt.ok) {
        return receipt;
      }

      const approved = transitionOutbox(
        message,
        { kind: 'approve', receipt: receipt.value },
        this.clock.now(),
      );
      if (!approved.ok) {
        return approved;
      }

      const stored: StoredOutboxMessage = {
        ...mergeStored(row.value, approved.value),
        approvalReceipt: receipt.value,
        auditReason,
      };
      await this.outbox.update(tx, stored);
      return ok(stripStored(stored));
    });
  }

  async send(ctx: UseCaseContext, id: string): Promise<Result<OutboxSendResult>> {
    const allow = await this.allowlist.load(ctx);
    const dailyLimit = this.settings.get('outbox.dailyPostLimit');
    const now = this.clock.now();
    const dayStart = startOfUtcDay(now);
    const dayEnd = endOfUtcDay(now);

    const startResult = await this.uow.run(async (tx) => {
      let row = await this.outbox.findById(tx, id);
      if (row === null) {
        return err(appError('not_found', 'outbox message not found'));
      }
      if (row.status === 'failed') {
        if (row.idempotencyKey === undefined) {
          return err(appError('conflict', 'failed message is missing idempotency key'));
        }
        const retried = transitionOutbox(
          stripStored(row),
          { kind: 'retry_failed', idempotencyKey: row.idempotencyKey },
          now,
        );
        if (!retried.ok) {
          return retried;
        }
        row = mergeStored(row, retried.value);
        await this.outbox.update(tx, row);
      }
      if (row.status !== 'approved') {
        return err(appError('conflict', 'outbox message is in an unexpected status'));
      }
      if (row.approvalReceipt === null) {
        return err(appError('approval_required', 'outbox message has no consumed approval'));
      }
      const listed = await this.outbox.list(tx, {});
      const countToday = countTowardDailyLimit(listed.map(stripStored), dayStart, dayEnd);
      const started = transitionOutbox(
        stripStored(row),
        {
          kind: 'start_send',
          countToday,
          limit: dailyLimit,
          toggles: { 'slack.post': this.toggles.isOn('slack.post') },
          allowlist: allow.allowlist,
          sharedStatus: allow.sharedStatus(row.destination),
        },
        now,
      );
      if (!started.ok) {
        return started;
      }
      const sending = mergeStored(row, started.value);
      await this.outbox.update(tx, sending);
      return ok(sending);
    });

    if (!startResult.ok) {
      return startResult;
    }

    const sending = startResult.value;
    if (sending.deliveryPath === 'copy_and_deep_link') {
      return this.finishCopySend(ctx, sending);
    }
    return this.finishSlackAppSend(ctx, sending);
  }

  async list(
    ctx: UseCaseContext,
    filter: OutboxListFilter,
  ): Promise<Result<readonly OutboxMessage[]>> {
    void ctx;
    return this.uow.read(async (tx) => {
      const rows = await this.outbox.list(tx, filter);
      return ok(rows.map(stripStored));
    });
  }

  async resolveUnknown(
    ctx: UseCaseContext,
    id: string,
    lookup: UnknownOutboxLookup,
    options: { readonly confirmed?: boolean; readonly permalink?: string | null } = {},
  ): Promise<Result<OutboxMessage>> {
    void ctx;
    return this.uow.run(async (tx) => {
      const row = await this.requireStatus(tx, id, 'unknown');
      if (!row.ok) {
        return row;
      }
      const resolved = transitionOutbox(
        stripStored(row.value),
        {
          kind: 'resolve_unknown',
          lookup,
          confirmed: options.confirmed,
          permalink: options.permalink,
        },
        this.clock.now(),
      );
      if (!resolved.ok) {
        return resolved;
      }
      const stored = mergeStored(row.value, resolved.value);
      await this.outbox.update(tx, stored);
      if (stored.status === 'sent') {
        await this.appendSentEvent(tx, ctx, stored);
      }
      return ok(stripStored(stored));
    });
  }

  private async applyPreviewGate(
    ctx: UseCaseContext,
    tx: Tx,
    row: StoredOutboxMessage,
  ): Promise<Result<OutboxMessage>> {
    const scanned = await this.scanner.scan({ text: row.text, blocks: row.blocks });
    const allow = await this.allowlist.load(ctx);
    const withScan: StoredOutboxMessage = { ...row, scan: scanned.scan };
    await this.outbox.update(tx, withScan);

    const scanCheck = checkScan(scanned.scan, scanned.peopleAssessment);
    if (!scanCheck.ok) {
      return scanCheck;
    }
    const destCheck = checkDestinationForRow(withScan, allow);
    if (!destCheck.ok) {
      return destCheck;
    }

    const transitioned = transitionOutbox(
      stripStored(withScan),
      {
        kind: 'request_approval',
        scan: scanned.scan,
        peopleAssessment: scanned.peopleAssessment,
        allowlist: allow.allowlist,
        sharedStatus: allow.sharedStatus(withScan.destination),
      },
      this.clock.now(),
    );
    if (!transitioned.ok) {
      return transitioned;
    }
    const stored = mergeStored(withScan, transitioned.value);
    await this.outbox.update(tx, stored);
    return ok(stripStored(stored));
  }

  private async finishCopySend(
    ctx: UseCaseContext,
    sending: StoredOutboxMessage,
  ): Promise<Result<OutboxSendResult>> {
    const deepLink = this.links.build(sending.destination);
    const finished = await this.uow.run(async (tx) => {
      const sent = transitionOutbox(
        stripStored(sending),
        { kind: 'mark_sent', permalink: null },
        this.clock.now(),
      );
      if (!sent.ok) {
        return sent;
      }
      const stored = mergeStored(sending, sent.value);
      await this.outbox.update(tx, stored);
      await this.appendSentEvent(tx, ctx, stored);
      return ok(stored);
    });
    if (!finished.ok) {
      return finished;
    }
    const message = stripStored(finished.value);
    return ok({
      kind: 'copy_and_deep_link',
      text: message.text,
      deepLink,
      message,
    });
  }

  private async finishSlackAppSend(
    ctx: UseCaseContext,
    sending: StoredOutboxMessage,
  ): Promise<Result<OutboxSendResult>> {
    const key = sending.idempotencyKey;
    if (key === undefined) {
      return err(appError('invariant_violated', 'sending message is missing idempotency key'));
    }
    const outcome = await this.poster.post(slackPostPayload(stripStored(sending)), key);
    const state = classifyOutcome(
      outcome.kind === 'confirmed'
        ? { kind: 'confirmed' }
        : outcome.kind === 'rejected'
          ? {
              kind: 'rejected',
              statusCode: outcome.statusCode,
              beforeSideEffect: outcome.beforeSideEffect,
            }
          : { kind: 'indeterminate', sent: outcome.sent },
    );

    return this.uow.run(async (tx) => {
      let event:
        | { kind: 'mark_sent'; permalink: string | null }
        | { kind: 'mark_failed' }
        | { kind: 'mark_unknown' };
      if (state === 'succeeded' && outcome.kind === 'confirmed') {
        event = { kind: 'mark_sent', permalink: outcome.permalink };
      } else if (state === 'failed') {
        event = { kind: 'mark_failed' };
      } else {
        event = { kind: 'mark_unknown' };
      }
      const updated = transitionOutbox(stripStored(sending), event, this.clock.now());
      if (!updated.ok) {
        return updated;
      }
      const merged = mergeStored(sending, updated.value);
      const stored: StoredOutboxMessage = {
        ...merged,
        ts: merged.status === 'sent' && outcome.kind === 'confirmed' ? outcome.ts : sending.ts,
      };
      await this.outbox.update(tx, stored);
      if (stored.status === 'sent') {
        await this.appendSentEvent(tx, ctx, stored);
      }
      if (stored.status === 'sent') {
        return ok({ kind: 'posted', message: stripStored(stored) });
      }
      return err(
        appError(
          stored.status === 'unknown' ? 'conflict' : 'validation_failed',
          'outbox delivery did not complete',
          { status: stored.status },
        ),
      );
    });
  }

  private async appendSentEvent(
    tx: Tx,
    ctx: UseCaseContext,
    row: StoredOutboxMessage,
  ): Promise<void> {
    await this.events.append(tx, [
      createEvent(
        {
          type: 'outbox.sent',
          aggregate: 'outbox',
          aggregateId: row.id,
          actor: ctx.actor,
          payload: {
            outboxId: row.id,
            destination: slackDestinationBinding(row.destination),
            payloadHash: row.payloadHash,
            deliveryPath: row.deliveryPath ?? 'copy_and_deep_link',
            permalink: row.permalink ?? null,
          },
        },
        this.clock,
      ),
    ]);
  }

  private async requireStatus(
    tx: Tx,
    id: string,
    status: OutboxStatus,
  ): Promise<Result<StoredOutboxMessage>> {
    const row = await this.outbox.findById(tx, id);
    if (row === null) {
      return err(appError('not_found', 'outbox message not found'));
    }
    if (row.status !== status) {
      return err(appError('conflict', 'outbox message is in an unexpected status'));
    }
    return ok(row);
  }
}

function checkDestinationForRow(
  row: StoredOutboxMessage,
  allow: SlackAllowlistSnapshot,
): Result<void> {
  return checkDestination(row.destination, allow.allowlist, allow.sharedStatus(row.destination));
}

export type {
  ContentScanner,
  OutboxListFilter,
  OutboxRepository,
  SlackAllowlistSource,
  SlackDeepLinks,
  SlackPoster,
};
