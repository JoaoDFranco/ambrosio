// SPDX-License-Identifier: Apache-2.0
// Slack Outbox message. Posts are approval-bound to the payload hash and destination.

import { Type, type Static } from '@sinclair/typebox';

import { Iso8601Schema, Sha256RefSchema } from '../common';

const objectOptions = { additionalProperties: false as const };

export const OUTBOX_DESTINATION_TYPES = ['channel', 'thread', 'dm'] as const;
export type OutboxDestinationType = (typeof OUTBOX_DESTINATION_TYPES)[number];
const OutboxDestinationTypeSchema = Type.Union(
  OUTBOX_DESTINATION_TYPES.map((value) => Type.Literal(value)),
);

/** Default chosen: a post moves from draft through approval to sent; unknown marks a send whose outcome was not confirmed. */
export const OUTBOX_STATUSES = [
  'draft',
  'awaiting_approval',
  'approved',
  'sending',
  'sent',
  'failed',
  'unknown',
] as const;
export type OutboxStatus = (typeof OUTBOX_STATUSES)[number];
const OutboxStatusSchema = Type.Union(OUTBOX_STATUSES.map((value) => Type.Literal(value)));

const SlackOutboxDestinationSchema = Type.Object(
  {
    type: OutboxDestinationTypeSchema,
    to: Type.String({ minLength: 1 }),
    threadTs: Type.Optional(Type.String({ minLength: 1 })),
  },
  objectOptions,
);

const SlackOutboxSourceSchema = Type.Object(
  {
    kind: Type.String({ minLength: 1 }),
    id: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

const SlackOutboxScanSchema = Type.Object(
  {
    secrets: Type.Integer({ minimum: 0 }),
    pii: Type.Integer({ minimum: 0 }),
    customerIds: Type.Integer({ minimum: 0 }),
  },
  objectOptions,
);

export const SlackOutboxMessage = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    destination: SlackOutboxDestinationSchema,
    text: Type.String(),
    blocks: Type.Union([Type.Null(), Type.Array(Type.Unknown())]),
    source: SlackOutboxSourceSchema,
    scan: SlackOutboxScanSchema,
    payloadHash: Sha256RefSchema,
    status: OutboxStatusSchema,
    approvalId: Type.Optional(Type.String({ minLength: 1 })),
    permalink: Type.Optional(Type.String({ minLength: 1 })),
    postedAt: Type.Optional(Iso8601Schema),
  },
  objectOptions,
);
export type SlackOutboxMessage = Static<typeof SlackOutboxMessage>;
