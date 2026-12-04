// SPDX-License-Identifier: Apache-2.0
// Domain event catalogue and envelope factory.

import { invariant } from './assert';
import type { Clock } from './clock';
import type { Iso8601 } from './time';

/** Closed event-type catalogue. */
export const EVENT_TYPES = [
  'source.ingested',
  'proposal.created',
  'proposal.decided',
  'ku.revised',
  'ticket.validated',
  'ticket.published',
  'ticket.placed',
  'ticket.drifted',
  'work.created',
  'work.imported',
  'work.state_changed',
  'intake.started',
  'intake.source_read',
  'intake.question_asked',
  'intake.answered',
  'intake.confirmed',
  'dossier.stale',
  'plan.proposed',
  'plan.approved',
  'plan.stale',
  'agent_request.recorded',
  'run.started',
  'run.step.started',
  'run.step.completed',
  'run.completed',
  'run.cancelled',
  'gate.requested',
  'gate.decided',
  'note.added',
  'pr.detected',
  'pr.synced',
  'pr.dependency_changed',
  'review.completed',
  'finding.verdict',
  'external_review.drafted',
  'external_review.posted',
  'retrospective.completed',
  'blueprint.published',
  'agent.installed',
  'agent.trusted',
  'reference.proposed',
  'reference.decided',
  'maintenance.report',
  'dream.completed',
  'digest.created',
  'claim.checked',
  'sweep.completed',
  'outbox.sent',
  'approval.issued',
  'approval.consumed',
  'ecosystem.scanned',
  'export.created',
  'proposal.discarded_invalid',
  'ku.contested',
  'changeset.staged',
  'changeset.published',
  'changeset.reverted',
  'source.event_recorded',
  'source.purged',
  'ecosystem.restored',
  'dream.stage_checkpointed',
  'signal.received',
  'brain.promoted',
  'project.created',
  'project.handoff_saved',
  'unit.classification_raised',
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

/** Data classification label carried by event payloads (mirrors the schema vocabulary). */
export type EventClassification = 'public' | 'internal' | 'confidential' | 'restricted';

/** Kinds of source change recorded by `source.event_recorded`. */
export type SourceEventKind = 'deleted' | 'corrected' | 'reclassified' | 'access_narrowed';

/** Signal handling policies carried by `signal.received`. */
export type SignalPolicy = 'P0_interrupt' | 'P1_banner' | 'P2_queue_draft' | 'P3_digest';

/** Outcome of an ecosystem restore recorded by `ecosystem.restored`. */
export type EcosystemRestoreOutcome = 'restored' | 'partial' | 'failed';

/** Payloads of the events whose shape is part of the shared vocabulary; every one names its workspace. */
export interface EventPayloadMap {
  readonly 'proposal.discarded_invalid': {
    readonly workspaceId: string;
    readonly originKey: string;
    readonly reasons: readonly string[];
  };
  readonly 'ku.contested': {
    readonly workspaceId: string;
    readonly unitId: string;
    readonly contestId: string;
    readonly challengerOriginKeys: readonly string[];
  };
  readonly 'changeset.staged': {
    readonly workspaceId: string;
    readonly changesetId: string;
    readonly batchHash: string;
    readonly proposalIds: readonly string[];
  };
  readonly 'changeset.published': {
    readonly workspaceId: string;
    readonly changesetId: string;
    readonly watermark: number;
    readonly batchHash: string;
    readonly overridden: boolean;
  };
  readonly 'changeset.reverted': {
    readonly workspaceId: string;
    readonly changesetId: string;
    readonly revertWatermark: number;
  };
  readonly 'unit.classification_raised': {
    readonly workspaceId: string;
    readonly unitKey: string;
    readonly from: EventClassification;
    readonly to: EventClassification;
    readonly reason: string;
  };
  readonly 'source.event_recorded': {
    readonly workspaceId: string;
    readonly sourceEventId: string;
    readonly sourceId: string | null;
    readonly kind: SourceEventKind;
  };
  readonly 'source.purged': {
    readonly workspaceId: string;
    readonly sourceKey: string;
    readonly unitsAffected: number;
  };
  readonly 'ecosystem.restored': {
    readonly workspaceId: string;
    readonly date: string;
    readonly archivePath: string;
    readonly items: readonly string[];
    readonly mismatches: readonly { readonly path: string; readonly detail: string }[];
    readonly outcome: EcosystemRestoreOutcome;
    readonly actor: string;
  };
  readonly 'dream.stage_checkpointed': {
    readonly workspaceId: string;
    readonly dreamRunId: string;
    readonly stage: 1 | 2 | 3 | 4 | 5 | 6 | 7;
    readonly lastSourceId: string | null;
    readonly outputHash: string;
  };
  readonly 'signal.received': {
    readonly workspaceId: string;
    readonly signalId: string;
    readonly kind: string;
    readonly policy: SignalPolicy;
  };
  readonly 'brain.promoted': {
    readonly workspaceId: string;
    readonly unitKey: string;
    readonly fromScope: string;
    readonly toScope: string;
    readonly approvalId: string;
  };
  readonly 'project.created': {
    readonly workspaceId: string;
    readonly projectId: string;
    readonly slug: string;
    readonly template: string;
  };
  readonly 'project.handoff_saved': {
    readonly workspaceId: string;
    readonly projectId: string;
    readonly packetId: string;
  };
}

/** Event types that have a declared payload shape in {@link EventPayloadMap}. */
export type TypedEventType = keyof EventPayloadMap;

/** Payload type of an event type; events without a declared shape carry `unknown`. */
export type EventPayloadOf<TType extends EventType> = TType extends TypedEventType
  ? EventPayloadMap[TType]
  : unknown;

const EVENT_TYPE_SET: ReadonlySet<string> = new Set(EVENT_TYPES);

/** Event envelope before persistence assigns the log id. */
export interface DomainEvent<TType extends EventType = EventType, TPayload = unknown> {
  readonly type: TType;
  readonly aggregate: string;
  readonly aggregateId: string;
  readonly payload: TPayload;
  readonly actor: string;
  readonly occurredAt: Iso8601;
}

/** Returns true when {@code x} is a known {@link EventType}. */
export function isEventType(x: unknown): x is EventType {
  return typeof x === 'string' && EVENT_TYPE_SET.has(x);
}

export interface CreateEventInput<TType extends EventType, TPayload> {
  readonly type: TType;
  readonly aggregate: string;
  readonly aggregateId: string;
  readonly payload: TPayload;
  readonly actor: string;
}

/** Builds a frozen {@link DomainEvent}; unknown types and empty identity fields are programmer errors. */
export function createEvent<TType extends EventType, TPayload>(
  input: CreateEventInput<TType, TPayload>,
  clock: Clock,
): DomainEvent<TType, TPayload> {
  invariant(isEventType(input.type), `unknown event type: ${String(input.type)}`);
  invariant(input.aggregate.length > 0, 'aggregate must not be empty');
  invariant(input.aggregateId.length > 0, 'aggregateId must not be empty');
  invariant(input.actor.length > 0, 'actor must not be empty');

  const event: DomainEvent<TType, TPayload> = {
    type: input.type,
    aggregate: input.aggregate,
    aggregateId: input.aggregateId,
    payload: input.payload,
    actor: input.actor,
    occurredAt: clock.now().toISOString(),
  };
  return Object.freeze(event);
}
