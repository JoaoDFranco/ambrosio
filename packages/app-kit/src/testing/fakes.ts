// SPDX-License-Identifier: Apache-2.0
import { err, hashPayload, invariant, ok, toIso } from '@ambrosio/kernel';
import type { Clock, DomainEvent, Result } from '@ambrosio/kernel';
import {
  TOGGLES,
  TOGGLE_KEYS,
  isLockedToggle,
  isToggleModeOn,
  settingDefault,
} from '@ambrosio/schemas';
import type { SettingKey, SettingValue, ToggleKey, ToggleMode } from '@ambrosio/schemas';

import type { ApprovalConsumeRequest, ApprovalGate, ApprovalReceipt } from '../approvals';
import type { EventSink } from '../events';
import type { Logger } from '../logger';
import type { SettingsReader, ToggleReader } from '../toggles';
import type { Tx } from '../tx';
import type { UnitOfWork } from '../unit-of-work';

type TxPhase = 'active' | 'settled';

interface TxMeta {
  phase: TxPhase;
  readonly readOnly: boolean;
  outcome: 'committed' | 'rolled_back' | null;
  bufferedEvents: DomainEvent[];
  sinks: Set<RecordingEventSink>;
}

const TX_META = new WeakMap<Tx, TxMeta>();

function createTx(readOnly: boolean): Tx {
  const tx = { __brand: 'Tx' as const } satisfies Tx;
  TX_META.set(tx, {
    phase: 'active',
    readOnly,
    outcome: null,
    bufferedEvents: [],
    sinks: new Set(),
  });
  return tx;
}

function requireActiveMeta(tx: Tx): TxMeta {
  const meta = TX_META.get(tx);
  invariant(meta !== undefined, 'unknown transaction handle');
  invariant(meta.phase === 'active', 'transaction handle is no longer active');
  return meta;
}

function settleTx(tx: Tx, outcome: 'committed' | 'rolled_back'): void {
  const meta = TX_META.get(tx);
  if (meta === undefined) {
    return;
  }
  meta.phase = 'settled';
  meta.outcome = outcome;
  if (outcome === 'committed') {
    for (const sink of meta.sinks) {
      sink.commitBuffered(meta.bufferedEvents);
    }
  }
  meta.bufferedEvents = [];
  meta.sinks.clear();
}

/** In-memory {@link UnitOfWork} with commit and rollback counters for tests. */
export class InMemoryUnitOfWork implements UnitOfWork {
  private _commits = 0;
  private _rollbacks = 0;

  get commits(): number {
    return this._commits;
  }

  get rollbacks(): number {
    return this._rollbacks;
  }

  async run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const tx = createTx(false);
    try {
      const value = await fn(tx);
      settleTx(tx, 'committed');
      this._commits += 1;
      return value;
    } catch (error) {
      settleTx(tx, 'rolled_back');
      this._rollbacks += 1;
      throw error;
    }
  }

  async read<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const tx = createTx(true);
    try {
      return await fn(tx);
    } finally {
      settleTx(tx, 'rolled_back');
    }
  }
}

/** Records appended domain events after their transaction commits. */
export class RecordingEventSink implements EventSink {
  private readonly _events: DomainEvent[] = [];

  get events(): readonly DomainEvent[] {
    return this._events;
  }

  commitBuffered(events: readonly DomainEvent[]): void {
    this._events.push(...events);
  }

  append(tx: Tx, events: readonly DomainEvent[]): Promise<void> {
    return Promise.resolve().then(() => {
      const meta = requireActiveMeta(tx);
      invariant(!meta.readOnly, 'cannot append events on a read-only transaction');
      meta.bufferedEvents.push(...events);
      meta.sinks.add(this);
    });
  }
}

/** Toggle reader seeded from {@link TOGGLES} defaults plus optional overrides. */
export class StaticToggles implements ToggleReader {
  private readonly modes: Map<ToggleKey, ToggleMode>;

  constructor(overrides: Partial<Record<ToggleKey, ToggleMode>> = {}) {
    this.modes = new Map();
    for (const key of TOGGLE_KEYS) {
      const mode = overrides[key] ?? TOGGLES[key].default;
      if (isLockedToggle(key)) {
        invariant(mode === 'locked_on', `locked toggle ${key} must stay locked_on`);
      }
      this.modes.set(key, mode);
    }
  }

  mode(key: ToggleKey): ToggleMode {
    if (!Object.hasOwn(TOGGLES, key)) {
      return 'off';
    }
    return this.modes.get(key) ?? TOGGLES[key].default;
  }

  isOn(key: ToggleKey): boolean {
    return isToggleModeOn(this.mode(key));
  }
}

/** Settings reader with registry defaults and typed overrides. */
export class StaticSettings implements SettingsReader {
  private readonly overrides: Partial<{ [K in SettingKey]: SettingValue<K> }>;

  constructor(overrides: Partial<{ [K in SettingKey]: SettingValue<K> }> = {}) {
    this.overrides = overrides;
  }

  get<K extends SettingKey>(key: K): SettingValue<K> {
    if (Object.hasOwn(this.overrides, key)) {
      return this.overrides[key] as SettingValue<K>;
    }
    return settingDefault(key);
  }
}

/**
 * Test-only approval gate that accepts any id once. Never wire this in production.
 */
export class AllowAllApprovalGate implements ApprovalGate {
  private readonly consumedIds = new Set<string>();
  private readonly _consumed: ApprovalConsumeRequest[] = [];
  private readonly clock: Clock;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  get consumed(): readonly ApprovalConsumeRequest[] {
    return this._consumed;
  }

  consume(_tx: Tx, request: ApprovalConsumeRequest): Promise<Result<ApprovalReceipt>> {
    if (request.approvalId === undefined) {
      return Promise.resolve(
        err({
          code: 'approval_required',
          message: 'approval id is required',
        }),
      );
    }
    if (this.consumedIds.has(request.approvalId)) {
      return Promise.resolve(
        err({
          code: 'approval_used',
          message: 'approval token was already consumed',
        }),
      );
    }
    this.consumedIds.add(request.approvalId);
    this._consumed.push(request);
    return Promise.resolve(
      ok({
        approvalId: request.approvalId,
        payloadHash: hashPayload(request.payload),
        consumedAt: toIso(this.clock.now()),
      }),
    );
  }
}

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  readonly level: LogLevel;
  readonly message: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

/** Logger that records entries for assertions in tests. */
export class RecordingLogger implements Logger {
  private readonly sharedEntries: LogEntry[];
  private readonly baseFields: Readonly<Record<string, unknown>>;

  constructor(sharedEntries: LogEntry[], baseFields: Readonly<Record<string, unknown>> = {}) {
    this.sharedEntries = sharedEntries;
    this.baseFields = baseFields;
  }

  get entries(): readonly LogEntry[] {
    return this.sharedEntries;
  }

  debug(message: string, fields?: Record<string, unknown>): void {
    this.record('debug', message, fields);
  }

  info(message: string, fields?: Record<string, unknown>): void {
    this.record('info', message, fields);
  }

  warn(message: string, fields?: Record<string, unknown>): void {
    this.record('warn', message, fields);
  }

  error(message: string, fields?: Record<string, unknown>): void {
    this.record('error', message, fields);
  }

  child(fields: Record<string, unknown>): Logger {
    return new RecordingLogger(this.sharedEntries, { ...this.baseFields, ...fields });
  }

  private record(level: LogLevel, message: string, fields?: Record<string, unknown>): void {
    this.sharedEntries.push({
      level,
      message,
      fields: { ...this.baseFields, ...fields },
    });
  }
}

/** Creates a {@link RecordingLogger} with its own entry buffer. */
export function newRecordingLogger(): RecordingLogger {
  const entries: LogEntry[] = [];
  return new RecordingLogger(entries);
}
