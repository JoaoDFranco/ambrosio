// SPDX-License-Identifier: Apache-2.0
/**
 * Canonical approval payloads for ticket write actions shared by the server and the web app.
 * Payloads are provider-neutral: the provider-specific body is produced inside the provider
 * adapter from the neutral content, and the hash covers only the neutral payload.
 */

import { hashPayload } from '@ambrosio/kernel';

import type {
  PublishTicketDraftRequest,
  TicketDraftResponse,
  TicketPreviewResponse,
} from './tickets';

export type TicketIssueCreateChildIssue = {
  readonly spec: TicketDraftResponse['spec'];
  readonly fieldMap: TicketPreviewResponse['fieldMap'];
  readonly createPayload: unknown;
  readonly title: string;
};

/** Where a create lands: the provider, its container and the optional iteration (board or sprint scope). */
export type TicketIssueCreateBinding = {
  readonly provider: string;
  readonly container: string;
  readonly iterationId?: string;
};

/** Payload bound to a ticket.issue.create approval for a root draft and optional epic-tree children. */
export type TicketIssueCreateApprovalPayload = {
  readonly spec: TicketDraftResponse['spec'];
  readonly fieldMap: TicketPreviewResponse['fieldMap'];
  readonly parent: TicketPreviewResponse['parent'];
  readonly createPayload: unknown;
  readonly placement: PublishTicketDraftRequest['placement'];
  readonly saveIterationAsDefault: boolean;
  readonly binding: TicketIssueCreateBinding;
  readonly childDraftIds?: readonly string[];
  readonly children?: Readonly<Record<string, TicketIssueCreateChildIssue>>;
};

/** Payload bound to a ticket.issue.update approval that rewrites an issue body. */
export type TicketIssueUpdateApprovalPayload = {
  readonly bodyMarkdown: string;
  readonly externalKey: string;
  readonly provider: string;
};

/** Assembles the create approval object shown in ConfirmWriteDialog and hashed for consume. */
export function buildTicketIssueCreateApprovalPayload(input: {
  readonly draft: TicketDraftResponse;
  readonly preview: TicketPreviewResponse;
  readonly provider: string;
  readonly container: string;
  readonly iterationId?: string;
  readonly placement: PublishTicketDraftRequest['placement'];
  readonly childDraftIds: readonly string[];
  readonly saveIterationAsDefault: boolean;
  readonly children?: Readonly<Record<string, TicketIssueCreateChildIssue>>;
}): TicketIssueCreateApprovalPayload {
  return {
    spec: input.draft.spec,
    fieldMap: input.preview.fieldMap,
    parent: input.preview.parent,
    createPayload: input.preview.payload,
    placement: input.placement,
    saveIterationAsDefault: input.saveIterationAsDefault,
    binding: {
      provider: input.provider,
      container: input.container,
      ...(input.iterationId !== undefined ? { iterationId: input.iterationId } : {}),
    },
    ...(input.childDraftIds.length > 0 ? { childDraftIds: [...input.childDraftIds] } : {}),
    ...(input.children !== undefined && Object.keys(input.children).length > 0
      ? { children: input.children }
      : {}),
  };
}

/** Stable hash of the create approval payload for binding and replay checks. */
export function ticketIssueCreateApprovalPayloadHash(
  payload: TicketIssueCreateApprovalPayload,
): string {
  return hashPayload(payload);
}

/** Assembles the body-update approval payload for ticket.issue.update. */
export function buildTicketIssueUpdateApprovalPayload(input: {
  readonly bodyMarkdown: string;
  readonly externalKey: string;
  readonly provider: string;
}): TicketIssueUpdateApprovalPayload {
  return {
    bodyMarkdown: input.bodyMarkdown,
    externalKey: input.externalKey,
    provider: input.provider,
  };
}

/** Stable hash of the body-update approval payload. */
export function ticketIssueUpdateApprovalPayloadHash(
  payload: TicketIssueUpdateApprovalPayload,
): string {
  return hashPayload(payload);
}
