// SPDX-License-Identifier: Apache-2.0
// Signal bus vocabulary: envelopes, consumer offsets, dead letters, triage results and action cards.

import { Type, type Static, type TLiteral, type TUnion } from '@sinclair/typebox';

import { ClassificationSchema, Iso8601Schema, NamespacedKeySchema } from '../common';

const objectOptions = { additionalProperties: false as const };

function literalUnion<const V extends readonly string[]>(values: V): TUnion<TLiteral<V[number]>[]> {
  return Type.Union(values.map((value) => Type.Literal(value)));
}

export const SIGNAL_CONNECTOR_KINDS = [
  'slack-socket',
  'incident-io',
  'pagerduty',
  'alertmanager',
  'kafka',
  'nats-jetstream',
  'git-ci-events',
  'local-replay-jsonl',
] as const;
export type SignalConnectorKind = (typeof SIGNAL_CONNECTOR_KINDS)[number];
export const SignalConnectorKindSchema = literalUnion(SIGNAL_CONNECTOR_KINDS);

export const SIGNAL_LANES = ['live', 'backfill'] as const;
export type SignalLane = (typeof SIGNAL_LANES)[number];
export const SignalLaneSchema = literalUnion(SIGNAL_LANES);

/** Sources are polled or subscribed outbound; no listener configuration is representable. */
export const SignalEnvelopeSchema = Type.Object(
  {
    connectorId: Type.String({ minLength: 1 }),
    connectorKind: SignalConnectorKindSchema,
    externalEventId: Type.String({ minLength: 1 }),
    externalEntityId: Type.String({ minLength: 1 }),
    topicOrChannel: Type.String({ minLength: 1 }),
    eventType: Type.String({ minLength: 1 }),
    severity: Type.Optional(Type.String({ minLength: 1 })),
    serviceTag: Type.Optional(Type.String({ minLength: 1 })),
    repoSlug: Type.Optional(Type.String({ minLength: 1 })),
    senderIsBot: Type.Boolean(),
    lane: SignalLaneSchema,
    occurredAt: Iso8601Schema,
    receivedAt: Iso8601Schema,
    payload: Type.Unknown(),
    classification: ClassificationSchema,
  },
  { ...objectOptions, $id: 'SignalEnvelope' },
);
export type SignalEnvelope = Static<typeof SignalEnvelopeSchema>;

export const SignalConsumerOffsetSchema = Type.Object(
  {
    connectorId: Type.String({ minLength: 1 }),
    partition: Type.String({ minLength: 1 }),
    offset: Type.String({ pattern: '^[0-9]+$' }),
    committedAt: Iso8601Schema,
  },
  { ...objectOptions, $id: 'SignalConsumerOffset' },
);
export type SignalConsumerOffset = Static<typeof SignalConsumerOffsetSchema>;

export const SignalDlqRecordSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    kind: Type.Union([Type.Literal('signal'), Type.Literal('ingest')]),
    connectorId: Type.String({ minLength: 1 }),
    externalEventId: Type.String({ minLength: 1 }),
    attempts: Type.Integer({ minimum: 3 }),
    lastError: Type.String(),
    firstFailedAt: Iso8601Schema,
    lastFailedAt: Iso8601Schema,
    replayedAt: Type.Optional(Iso8601Schema),
  },
  { ...objectOptions, $id: 'SignalDlqRecord' },
);
export type SignalDlqRecord = Static<typeof SignalDlqRecordSchema>;

export const SIGNAL_URGENCIES = ['P0_critical', 'P1_high', 'P2_normal', 'P3_low', 'noise'] as const;
export type SignalUrgency = (typeof SIGNAL_URGENCIES)[number];
export const SignalUrgencySchema = literalUnion(SIGNAL_URGENCIES);

export const SignalTriageResultSchema = Type.Object(
  {
    classifierTier: Type.Union([
      Type.Literal('L0_rule'),
      Type.Literal('L1_local'),
      Type.Literal('L2_local'),
    ]),
    urgency: SignalUrgencySchema,
    matchedProjectSlug: Type.String({ minLength: 1 }),
    summarySte100: Type.String({ maxLength: 280 }),
    recommendedWorkflowKey: NamespacedKeySchema,
    cMin: Type.Number({ minimum: 0, maximum: 1 }),
    uncertain: Type.Boolean(),
  },
  { ...objectOptions, $id: 'SignalTriageResult' },
);
export type SignalTriageResult = Static<typeof SignalTriageResultSchema>;

export const SIGNAL_MUTE_CHOICES = ['24h', '7d', 'always'] as const;
export type SignalMuteChoice = (typeof SIGNAL_MUTE_CHOICES)[number];

export const SIGNAL_FIXED_ACTIONS = ['choose_workflow', 'park_in_hub', 'ignore_once'] as const;

export const SIGNAL_ACTIONS = [
  'run',
  'choose_workflow',
  'park_in_hub',
  'ignore_once',
  'mute_rule',
] as const;

export type SignalAction =
  | `run:${string}`
  | 'choose_workflow'
  | 'park_in_hub'
  | 'ignore_once'
  | `mute_rule:${SignalMuteChoice}`;

const namespacedKeyPattern = NamespacedKeySchema.pattern;
if (namespacedKeyPattern === undefined) {
  throw new Error('NamespacedKeySchema must declare pattern');
}
const NAMESPACED_KEY_BODY = namespacedKeyPattern.slice(1, -1);

export const SignalActionSchema = Type.Unsafe<SignalAction>(
  Type.String({
    pattern: `^(run:${NAMESPACED_KEY_BODY}|choose_workflow|park_in_hub|ignore_once|mute_rule:(24h|7d|always))$`,
  }),
);

export const SignalActionCardSchema = Type.Object(
  {
    signalEventId: Type.String({ minLength: 1 }),
    connectorId: Type.String({ minLength: 1 }),
    topicOrChannel: Type.String({ minLength: 1 }),
    partitionKey: Type.String({ minLength: 1 }),
    triage: SignalTriageResultSchema,
    promptQuestion: Type.String({ minLength: 1 }),
    actions: Type.Array(SignalActionSchema, { minItems: 1 }),
  },
  { ...objectOptions, $id: 'SignalActionCard' },
);
export type SignalActionCard = Static<typeof SignalActionCardSchema>;

export const SIGNAL_POLICIES = [
  'P0_ask_now',
  'P1_ask_budgeted',
  'P2_queue_draft',
  'P3_ingest_only',
  'ignore',
] as const;
export type SignalPolicy = (typeof SIGNAL_POLICIES)[number];
export const SignalPolicySchema = literalUnion(SIGNAL_POLICIES);

export const SignalWorkflowRuleSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    priorityOrder: Type.Integer(),
    match: Type.Object(
      {
        connectorKind: Type.Optional(SignalConnectorKindSchema),
        topicGlob: Type.Optional(Type.String({ minLength: 1 })),
        eventTypes: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
        severities: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
        serviceTags: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
        repoSlugs: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
        excludeBots: Type.Optional(Type.Boolean()),
      },
      objectOptions,
    ),
    policy: SignalPolicySchema,
    muteUntil: Type.Optional(Iso8601Schema),
    allowFocusBreak: Type.Boolean(),
    recommendedWorkflowKey: Type.Optional(NamespacedKeySchema),
    createdBy: Type.Union([Type.Literal('user'), Type.Literal('auto_proposal')]),
  },
  { ...objectOptions, $id: 'SignalWorkflowRule' },
);
export type SignalWorkflowRule = Static<typeof SignalWorkflowRuleSchema>;
