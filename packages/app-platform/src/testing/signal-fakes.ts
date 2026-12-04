// SPDX-License-Identifier: Apache-2.0
// In-memory signal consumer and event store with scripted duplicates, gaps and failures.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, ok, type ErrorCode, type Iso8601, type Result } from '@ambrosio/kernel';
import { partitionKeyOf } from '@ambrosio/domain-platform';
import type {
  SignalConnectorKind,
  SignalConsumerOffset,
  SignalDlqRecord,
  SignalEnvelope,
  SignalWorkflowRule,
} from '@ambrosio/schemas';

import type {
  AttentionState,
  AuditSources,
  BagFeedback,
  ChipAnswer,
  DismissalStreak,
  NotificationRow,
  NotificationStore,
  SamplingSource,
} from '../notification-engine';
import type {
  CardStore,
  NonceSource,
  ReadOnlyPrestage,
  SignalRuleRepository,
  StoredActionCard,
  SummaryLintPort,
  TriageClassifier,
  WorkflowLauncher,
} from '../signal-triage-and-workflow-service';
import type {
  ConsumedBatch,
  SignalConnectorStatus,
  SignalConsumerPort,
  SignalDisposition,
  SignalEventRow,
  SignalEventStore,
  SignalTriageHandler,
  StoredPendingSignal,
} from '../ports/signal-consumer-port';

export class ScriptedSignalConsumer implements SignalConsumerPort {
  readonly commits: { partition: string; offset: bigint }[] = [];
  pollCount = 0;
  closed = false;
  readonly connectorId: string;
  readonly kind: SignalConnectorKind;
  private readonly batches: Result<ConsumedBatch>[];
  private commitFailures = 0;

  constructor(
    connectorId: string,
    kind: SignalConnectorKind,
    batches: readonly Result<ConsumedBatch>[],
  ) {
    this.connectorId = connectorId;
    this.kind = kind;
    this.batches = [...batches];
  }

  failNextCommits(count: number): void {
    this.commitFailures = count;
  }

  enqueue(batch: Result<ConsumedBatch>): void {
    this.batches.push(batch);
  }

  poll(input: { maxItems: number; signal?: AbortSignal }): Promise<Result<ConsumedBatch>> {
    void input;
    this.pollCount += 1;
    const next = this.batches.shift();
    return Promise.resolve(next ?? ok({ connectorId: this.connectorId, items: [] }));
  }

  commit(input: { partition: string; offset: bigint }): Promise<Result<void>> {
    if (this.commitFailures > 0) {
      this.commitFailures -= 1;
      return Promise.resolve(err(appError('unavailable', 'scripted commit failure')));
    }
    this.commits.push(input);
    return Promise.resolve(ok(undefined));
  }

  close(): Promise<Result<void>> {
    this.closed = true;
    return Promise.resolve(ok(undefined));
  }
}

interface StoredEvent extends SignalEventRow {
  status: 'pending' | 'processed' | 'dead_lettered';
  attempts: number;
  notBefore?: Iso8601;
  firstFailedAt?: Iso8601;
  disposition?: SignalDisposition;
}

export class InMemorySignalEventStore implements SignalEventStore {
  readonly events = new Map<string, StoredEvent>();
  readonly deadLetters = new Map<string, SignalDlqRecord>();
  readonly committed = new Map<string, SignalConsumerOffset>();
  private readonly seen = new Map<string, string>();
  private readonly offsetRows = new Map<string, { offset: bigint; persisted: boolean }[]>();

  /** Registers an offset the consumer saw but the store has not persisted, which models a gap. */
  seedUnpersistedOffset(connectorId: string, partition: string, offset: bigint): void {
    this.noteOffset(connectorId, partition, offset, false);
  }

  insertIfNew(_tx: Tx, row: SignalEventRow): Promise<Result<'inserted' | 'duplicate'>> {
    const dedupe = `${row.envelope.connectorId}:${row.envelope.externalEventId}`;
    const connectorId = row.envelope.connectorId;
    this.noteOffset(connectorId, row.sourcePartition, row.offset, true);
    if (this.seen.has(dedupe)) {
      return Promise.resolve(ok('duplicate'));
    }
    this.seen.set(dedupe, row.id);
    this.events.set(row.id, { ...row, status: 'pending', attempts: 0 });
    return Promise.resolve(ok('inserted'));
  }

  /** Records a source offset and whether it is persisted; a persisted flag never reverts. */
  noteOffset(connectorId: string, partition: string, offset: bigint, persisted: boolean): void {
    const key = `${connectorId}\u0000${partition}`;
    const rows = this.offsetRows.get(key) ?? [];
    const existing = rows.find((entry) => entry.offset === offset);
    if (existing === undefined) {
      rows.push({ offset, persisted });
    } else if (persisted) {
      existing.persisted = true;
    }
    this.offsetRows.set(key, rows);
  }

  pending(_tx: Tx, input: { limit: number }): Promise<Result<readonly StoredPendingSignal[]>> {
    const rows: StoredPendingSignal[] = [];
    for (const event of this.events.values()) {
      if (event.status !== 'pending') {
        continue;
      }
      rows.push({
        id: event.id,
        envelope: event.envelope,
        offset: event.offset,
        attempts: event.attempts,
        ...(event.notBefore === undefined ? {} : { notBefore: event.notBefore }),
        ...(event.firstFailedAt === undefined ? {} : { firstFailedAt: event.firstFailedAt }),
      });
    }
    return Promise.resolve(ok(rows.slice(0, input.limit)));
  }

  markProcessed(_tx: Tx, eventId: string, disposition: SignalDisposition): Promise<Result<void>> {
    const event = this.events.get(eventId);
    if (event === undefined) {
      return Promise.resolve(err(appError('not_found', 'signal event not found')));
    }
    event.status = 'processed';
    event.disposition = disposition;
    return Promise.resolve(ok(undefined));
  }

  recordAttempt(
    _tx: Tx,
    input: {
      eventId: string;
      attempts: number;
      notBefore: Iso8601;
      lastError: ErrorCode;
      firstFailedAt: Iso8601;
    },
  ): Promise<Result<void>> {
    const event = this.events.get(input.eventId);
    if (event === undefined) {
      return Promise.resolve(err(appError('not_found', 'signal event not found')));
    }
    event.attempts = input.attempts;
    event.notBefore = input.notBefore;
    event.firstFailedAt = event.firstFailedAt ?? input.firstFailedAt;
    return Promise.resolve(ok(undefined));
  }

  deadLetter(
    _tx: Tx,
    row: SignalDlqRecord,
    origin?: { connectorId: string; partition: string; offset: bigint },
  ): Promise<Result<void>> {
    this.deadLetters.set(row.id, row);
    const event = this.events.get(row.id);
    if (event !== undefined) {
      event.status = 'dead_lettered';
      event.attempts = row.attempts;
    }
    if (origin !== undefined) {
      this.noteOffset(origin.connectorId, origin.partition, origin.offset, true);
    }
    return Promise.resolve(ok(undefined));
  }

  replay(_tx: Tx, input: { ids: readonly string[] | 'all'; at: Iso8601 }): Promise<Result<number>> {
    let requeued = 0;
    const ids = input.ids === 'all' ? [...this.deadLetters.keys()] : input.ids;
    for (const id of ids) {
      const record = this.deadLetters.get(id);
      const event = this.events.get(id);
      if (record === undefined || record.replayedAt !== undefined) {
        continue;
      }
      this.deadLetters.set(id, { ...record, replayedAt: input.at });
      if (event !== undefined && event.status === 'dead_lettered') {
        event.status = 'pending';
        event.attempts = 0;
        delete event.notBefore;
        requeued += 1;
      }
    }
    return Promise.resolve(ok(requeued));
  }

  offsets(
    _tx: Tx,
    connectorId: string,
    partition: string,
  ): Promise<Result<readonly { offset: bigint; persisted: boolean }[]>> {
    const rows = this.offsetRows.get(`${connectorId}\u0000${partition}`) ?? [];
    return Promise.resolve(ok(rows.map((entry) => ({ ...entry }))));
  }

  saveCommittedOffset(_tx: Tx, row: SignalConsumerOffset): Promise<Result<void>> {
    this.committed.set(`${row.connectorId}\u0000${row.partition}`, row);
    return Promise.resolve(ok(undefined));
  }

  status(_tx: Tx, connectorId: string): Promise<Result<SignalConnectorStatus>> {
    let pending = 0;
    for (const event of this.events.values()) {
      if (event.envelope.connectorId === connectorId && event.status === 'pending') {
        pending += 1;
      }
    }
    let deadLettered = 0;
    for (const record of this.deadLetters.values()) {
      if (record.connectorId === connectorId && record.replayedAt === undefined) {
        deadLettered += 1;
      }
    }
    const offsets = [...this.committed.values()]
      .filter((row) => row.connectorId === connectorId)
      .map((row) => BigInt(row.offset));
    const highest = offsets.reduce<bigint | null>(
      (best, value) => (best === null || value > best ? value : best),
      null,
    );
    return Promise.resolve(
      ok({ committed: highest === null ? null : highest.toString(), pending, deadLettered }),
    );
  }
}

/** Triage handler that records every call and fails or succeeds as scripted. */
export class ScriptedTriageHandler implements SignalTriageHandler {
  readonly handled: { id: string; partitionKey: string; offset: bigint }[] = [];
  private readonly failuresById = new Map<string, number>();

  failTimes(eventId: string, times: number): void {
    this.failuresById.set(eventId, times);
  }

  handle(
    _ctx: UseCaseContext,
    event: { id: string; envelope: SignalEnvelope; offset: bigint },
  ): Promise<Result<SignalDisposition>> {
    this.handled.push({
      id: event.id,
      partitionKey: partitionKeyOf(event.envelope),
      offset: event.offset,
    });
    const remaining = this.failuresById.get(event.id) ?? 0;
    if (remaining > 0) {
      this.failuresById.set(event.id, remaining - 1);
      return Promise.resolve(err(appError('external_failed', 'scripted triage failure')));
    }
    return Promise.resolve(ok('ingested'));
  }
}

export class InMemoryNotificationStore implements NotificationStore {
  readonly rows: NotificationRow[] = [];
  readonly reactions: { notificationId: string; reaction: 'acted' | 'dismissed' }[] = [];
  readonly streaks = new Map<string, DismissalStreak>();

  countBannersOn(_tx: Tx, day: string, priority: 'P1'): Promise<Result<number>> {
    const shown = this.rows.filter(
      (row) =>
        row.day === day &&
        row.priority === priority &&
        (row.outcome.kind === 'banner' || row.outcome.kind === 'os_popup'),
    );
    return Promise.resolve(ok(shown.length));
  }

  record(_tx: Tx, row: NotificationRow): Promise<Result<void>> {
    this.rows.push(row);
    return Promise.resolve(ok(undefined));
  }

  find(_tx: Tx, notificationId: string): Promise<Result<NotificationRow | null>> {
    return Promise.resolve(ok(this.rows.find((row) => row.id === notificationId) ?? null));
  }

  dismissalStreak(_tx: Tx, patternKey: string): Promise<Result<DismissalStreak>> {
    return Promise.resolve(
      ok(this.streaks.get(patternKey) ?? { consecutive: 0, lastAt: null, cooldownLevel: 0 }),
    );
  }

  saveDismissalStreak(_tx: Tx, patternKey: string, streak: DismissalStreak): Promise<Result<void>> {
    this.streaks.set(patternKey, streak);
    return Promise.resolve(ok(undefined));
  }

  recordReaction(
    _tx: Tx,
    input: { notificationId: string; reaction: 'acted' | 'dismissed' },
  ): Promise<Result<void>> {
    this.reactions.push(input);
    return Promise.resolve(ok(undefined));
  }
}

export class StaticAttentionState implements AttentionState {
  state: {
    focusMode: boolean;
    activeHoursSinceDream: number;
    localDay: string;
    localMinutes: number;
  };

  constructor(state: {
    focusMode: boolean;
    activeHoursSinceDream: number;
    localDay: string;
    localMinutes: number;
  }) {
    this.state = state;
  }

  snapshot(): ReturnType<AttentionState['snapshot']> {
    return Promise.resolve(ok({ ...this.state }));
  }
}

export class StaticAuditSources implements AuditSources {
  values: {
    dreamStale: boolean;
    t3Candidates: number;
    federatedConflicts: number;
    highRiskSourceEvents: number;
  };

  constructor(values: {
    dreamStale: boolean;
    t3Candidates: number;
    federatedConflicts: number;
    highRiskSourceEvents: number;
  }) {
    this.values = values;
  }

  dreamStale(): Promise<Result<boolean>> {
    return Promise.resolve(ok(this.values.dreamStale));
  }

  t3Candidates(): Promise<Result<number>> {
    return Promise.resolve(ok(this.values.t3Candidates));
  }

  federatedConflicts(): Promise<Result<number>> {
    return Promise.resolve(ok(this.values.federatedConflicts));
  }

  highRiskSourceEvents(): Promise<Result<number>> {
    return Promise.resolve(ok(this.values.highRiskSourceEvents));
  }
}

export class RecordingBagFeedback implements BagFeedback {
  readonly answers: { packId: string; answer: ChipAnswer }[] = [];

  record(
    _ctx: UseCaseContext,
    input: { packId: string; answer: ChipAnswer },
  ): Promise<Result<void>> {
    this.answers.push(input);
    return Promise.resolve(ok(undefined));
  }
}

export class ScriptedSampling implements SamplingSource {
  value: number;

  constructor(value: number) {
    this.value = value;
  }

  next(): number {
    return this.value;
  }
}

export class InMemorySignalRuleRepository implements SignalRuleRepository {
  readonly rules: SignalWorkflowRule[] = [];
  readonly choices: { signalEventId: string; patternKey: string; action: string; at: Iso8601 }[] =
    [];

  list(): Promise<Result<readonly SignalWorkflowRule[]>> {
    return Promise.resolve(ok([...this.rules]));
  }

  insert(_tx: Tx, rule: SignalWorkflowRule): Promise<Result<void>> {
    this.rules.push(rule);
    return Promise.resolve(ok(undefined));
  }

  ignoreHistory(
    _tx: Tx,
    patternKey: string,
    limit: number,
  ): Promise<Result<readonly { patternKey: string; action: 'ignore_once' | 'other' }[]>> {
    const history = this.choices
      .filter((choice) => choice.patternKey === patternKey)
      .map((choice) => ({
        patternKey: choice.patternKey,
        action: choice.action === 'ignore_once' ? ('ignore_once' as const) : ('other' as const),
      }));
    return Promise.resolve(ok(history.slice(-limit)));
  }

  recordChoice(
    _tx: Tx,
    input: { signalEventId: string; patternKey: string; action: string; at: Iso8601 },
  ): Promise<Result<void>> {
    this.choices.push(input);
    return Promise.resolve(ok(undefined));
  }
}

export class InMemoryCardStore implements CardStore {
  readonly cards = new Map<string, StoredActionCard>();

  save(_tx: Tx, card: StoredActionCard): Promise<Result<void>> {
    this.cards.set(card.id, card);
    return Promise.resolve(ok(undefined));
  }

  get(_tx: Tx, id: string): Promise<Result<StoredActionCard | null>> {
    return Promise.resolve(ok(this.cards.get(id) ?? null));
  }

  update(_tx: Tx, id: string, status: 'decided'): Promise<Result<void>> {
    const card = this.cards.get(id);
    if (card === undefined) {
      return Promise.resolve(err(appError('not_found', 'card not found')));
    }
    this.cards.set(id, { ...card, status });
    return Promise.resolve(ok(undefined));
  }
}

export class ScriptedClassifier implements TriageClassifier {
  readonly calls: { fencedText: string; nonce: string; tier: 'L1_local' | 'L2_local' }[] = [];

  response: Result<unknown>;

  constructor(response: Result<unknown>) {
    this.response = response;
  }

  classify(input: {
    fencedText: string;
    nonce: string;
    tier: 'L1_local' | 'L2_local';
  }): Promise<Result<unknown>> {
    this.calls.push(input);
    return Promise.resolve(this.response);
  }
}

export class StaticSummaryLint implements SummaryLintPort {
  passed: boolean;

  constructor(passed: boolean) {
    this.passed = passed;
  }

  lint(): Result<{ passed: boolean }> {
    return ok({ passed: this.passed });
  }
}

export class RecordingPrestage implements ReadOnlyPrestage {
  readonly calls: { workflowKey: string; signalEventId: string }[] = [];

  prestage(
    _ctx: UseCaseContext,
    input: { workflowKey: string; signalEventId: string },
  ): Promise<Result<{ contextRef: string }>> {
    this.calls.push(input);
    return Promise.resolve(ok({ contextRef: `context:${input.signalEventId}` }));
  }
}

export class RecordingLauncher implements WorkflowLauncher {
  readonly calls: { workflowKey: string; signalEventId: string; cardId: string }[] = [];

  launch(
    _ctx: UseCaseContext,
    input: { workflowKey: string; signalEventId: string; cardId: string },
  ): Promise<Result<{ runRef: string }>> {
    this.calls.push(input);
    return Promise.resolve(ok({ runRef: `run:${input.cardId}` }));
  }
}

export class FixedNonce implements NonceSource {
  private readonly value: string;

  constructor(value: string) {
    this.value = value;
  }

  nonce(): string {
    return this.value;
  }
}
