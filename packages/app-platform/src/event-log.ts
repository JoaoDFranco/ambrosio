// SPDX-License-Identifier: Apache-2.0
// Append-only platform event log queries, SSE feed, and audit view.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  appError,
  clampLimit,
  isEventType,
  type Page,
  type Result,
  err,
  ok,
} from '@ambrosio/kernel';
import type { EventType } from '@ambrosio/schemas';

import type { EventLogFilter, EventLogRepository, EventRecord } from './ports/events';

// The audit view lists these types; a caller type filter may only narrow this list.
export const AUDIT_EVENT_TYPES = [
  'approval.issued',
  'approval.consumed',
  'ticket.published',
  'ticket.placed',
  'outbox.sent',
  'external_review.posted',
  'export.created',
  'gate.decided',
  'plan.approved',
  'intake.confirmed',
  'agent.trusted',
  'changeset.published',
  'changeset.reverted',
  'source.purged',
  'ecosystem.restored',
  'brain.promoted',
  'unit.classification_raised',
] as const satisfies readonly EventType[];

type AuditEventType = (typeof AUDIT_EVENT_TYPES)[number];

interface QueryFilter extends EventLogFilter {
  readonly cursor?: string;
  readonly limit?: number;
}

interface EventLogServicePorts {
  readonly events: EventLogRepository;
}

export class EventLogService {
  private readonly uow: AppDeps['uow'];
  private readonly events: EventLogRepository;

  constructor(deps: AppDeps, ports: EventLogServicePorts) {
    this.uow = deps.uow;
    this.events = ports.events;
  }

  async query(ctx: UseCaseContext, filter: QueryFilter): Promise<Result<Page<EventRecord>>> {
    void ctx;
    const limit = clampLimit(filter.limit);
    if (filter.types !== undefined) {
      for (const type of filter.types) {
        if (!isEventType(type)) {
          return err(appError('validation_failed', 'unknown event type'));
        }
      }
    }
    return this.uow.read((tx) =>
      this.events.list(
        tx,
        {
          aggregate: filter.aggregate,
          aggregateId: filter.aggregateId,
          types: filter.types,
        },
        filter.cursor ?? null,
        limit,
      ),
    );
  }

  async feed(afterId: string | null, limit: number): Promise<Result<readonly EventRecord[]>> {
    const capped = clampLimit(limit);
    if (afterId === null) {
      return ok([]);
    }
    return this.uow.read(async (tx) => {
      const known = await this.events.exists(tx, afterId);
      if (!known) {
        return err(appError('not_found', 'event id not found'));
      }
      return this.events.after(tx, afterId, capped);
    });
  }

  async audit(ctx: UseCaseContext, filter: QueryFilter): Promise<Result<Page<EventRecord>>> {
    void ctx;
    const limit = clampLimit(filter.limit);
    let types: readonly EventType[] = AUDIT_EVENT_TYPES;
    if (filter.types !== undefined && filter.types.length > 0) {
      for (const type of filter.types) {
        if (!isAuditEventType(type)) {
          return err(appError('validation_failed', 'event type is not part of the audit view'));
        }
      }
      types = filter.types;
    }
    return this.uow.read((tx) =>
      this.events.listNewestFirst(
        tx,
        {
          aggregate: filter.aggregate,
          aggregateId: filter.aggregateId,
          types,
        },
        filter.cursor ?? null,
        limit,
      ),
    );
  }
}

function isAuditEventType(type: string): type is AuditEventType {
  return AUDIT_EVENT_TYPES.some((auditType) => auditType === type);
}

export type { EventLogFilter, EventRecord };
