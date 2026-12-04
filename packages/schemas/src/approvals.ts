// SPDX-License-Identifier: Apache-2.0
// Approval action vocabulary and view shapes; tokens bind to the exact payload hash and the
// action's binding field (destination, head SHA) before an external write is consumed.

import { assertNever } from '@ambrosio/kernel';
import { Type, type Static } from '@sinclair/typebox';

import { GitShaSchema, Iso8601Schema, Sha256RefSchema, UuidSchema } from './common';

const objectOptions = { additionalProperties: false as const };

export const APPROVAL_ACTIONS = [
  'ticket.issue.create',
  'ticket.issue.update',
  'ticket.issue.transition',
  'ticket.comment.create',
  'github.pr.create',
  'github.review.own',
  'github.review.colleague',
  'github.comment.blockers',
  'slack.post',
  'catalogue.propose',
  'files.write_outside',
  'ecosystem.apply',
  'export.confidential',
  'sql.execute',
  'intake.confirm',
  'plan.approve',
  'agent.trust',
  'privacy.purge',
  'knowledge.accept',
  'changeset.override_quality',
  'brain.promote',
  'package.activate',
  'shell.export',
  'collab.acl.update',
] as const;

export type ApprovalAction = (typeof APPROVAL_ACTIONS)[number];
export const ApprovalActionSchema = Type.Union(
  APPROVAL_ACTIONS.map((action) => Type.Literal(action)),
);

export const APPROVAL_TTL_MINUTES = 15 as const;

export const ApprovalBindingSchema = Type.Object(
  {
    destination: Type.Optional(
      Type.String({
        description:
          'Where the write lands. Ticket create actions use <provider>:<container>; other ticket actions use <provider>:<external_key>; slack.post uses the channel or user; privacy.purge uses the source id.',
      }),
    ),
    headSha: Type.Optional(GitShaSchema),
  },
  objectOptions,
);
export type ApprovalBinding = Static<typeof ApprovalBindingSchema>;

export type RequiredBindingField = 'destination' | 'headSha';

/** Returns which binding field must be present for consume-time checks. */
export function requiredBinding(action: ApprovalAction): RequiredBindingField | null {
  switch (action) {
    case 'ticket.issue.create':
    case 'ticket.issue.update':
    case 'ticket.issue.transition':
    case 'ticket.comment.create':
    case 'slack.post':
    case 'privacy.purge':
      return 'destination';
    case 'github.review.own':
    case 'github.review.colleague':
      return 'headSha';
    case 'github.pr.create':
    case 'github.comment.blockers':
    case 'catalogue.propose':
    case 'files.write_outside':
    case 'ecosystem.apply':
    case 'export.confidential':
    case 'sql.execute':
    case 'intake.confirm':
    case 'plan.approve':
    case 'agent.trust':
    case 'knowledge.accept':
    case 'changeset.override_quality':
    case 'brain.promote':
    case 'package.activate':
    case 'shell.export':
    case 'collab.acl.update':
      return null;
    default:
      return assertNever(action);
  }
}

export const APPROVAL_STATUSES = ['issued', 'consumed', 'expired', 'revoked'] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];
export const ApprovalStatusSchema = Type.Union(
  APPROVAL_STATUSES.map((status) => Type.Literal(status)),
);

export const ApprovalViewSchema = Type.Object(
  {
    id: UuidSchema,
    action: ApprovalActionSchema,
    payloadHash: Sha256RefSchema,
    preview: Type.Unknown(),
    binding: ApprovalBindingSchema,
    status: ApprovalStatusSchema,
    issuedAt: Iso8601Schema,
    expiresAt: Iso8601Schema,
    consumedAt: Type.Union([Iso8601Schema, Type.Null()]),
  },
  objectOptions,
);
export type ApprovalView = Static<typeof ApprovalViewSchema>;
