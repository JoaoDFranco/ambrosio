// SPDX-License-Identifier: Apache-2.0
import type { Tx } from '@ambrosio/app-kit';
import { appError, ok, type Result, err } from '@ambrosio/kernel';
import type { AgentEvent, AgentTurnRequest } from '@ambrosio/schemas';

import type { ChatSession } from '@ambrosio/domain-platform';
import type { BudgetSpend } from '@ambrosio/domain-platform';

import type { ModelRegistration } from '../model-registration';
import type {
  CachedModelOutput,
  ModelEvalResults,
  ModelOutputCache,
  ModelProfilesBundle,
  ModelProfilesSource,
  ModelProviders,
  ModelRunRecord,
  ModelRunRepository,
  ProfileEvalResult,
  ProviderOutput,
  RouteProviderKind,
} from '../ports/models';
import type {
  ChatContextBundle,
  ChatContextPort,
  ChatSessionRepository,
  CursorTurnPort,
  RunInstructionSink,
  ScratchPrepareInput,
  ScratchWorkspacePort,
} from '../ports/agent-gateway';

type ProviderCall = {
  readonly provider: RouteProviderKind;
  readonly model: string;
  readonly params: Record<string, unknown> | undefined;
  readonly input: unknown;
};

export class FakeModelProviders implements ModelProviders {
  readonly calls: ProviderCall[] = [];
  private readonly handlers: Array<(call: ProviderCall) => Promise<Result<ProviderOutput>>> = [];

  onCall(handler: (call: ProviderCall) => Promise<Result<ProviderOutput>>): void {
    this.handlers.push(handler);
  }

  call(
    provider: RouteProviderKind,
    model: string,
    params: Record<string, unknown> | undefined,
    input: unknown,
  ): Promise<Result<ProviderOutput>> {
    const call: ProviderCall = { provider, model, params, input };
    this.calls.push(call);
    const handler = this.handlers[this.calls.length - 1];
    if (handler === undefined) {
      return Promise.resolve(
        ok({
          output: { text: 'ok' },
          tokens: 1,
          cost: 0,
          outputClassification: 'internal',
        }),
      );
    }
    return handler(call);
  }
}

export class InMemoryModelRuns implements ModelRunRepository {
  readonly rows: ModelRunRecord[] = [];
  private spend: BudgetSpend = { minutes: 0, tokens: 0, cost: 0 };

  setSpent(spend: BudgetSpend): void {
    this.spend = spend;
  }

  record(tx: Tx, row: ModelRunRecord): Promise<Result<void>> {
    void tx;
    this.rows.push(row);
    return Promise.resolve(ok(undefined));
  }

  spentInWindow(tx: Tx, jobType: string, window: string): Promise<Result<BudgetSpend>> {
    void tx;
    void jobType;
    void window;
    return Promise.resolve(ok(this.spend));
  }
}

export class InMemoryModelOutputCache implements ModelOutputCache {
  private readonly entries = new Map<string, CachedModelOutput>();

  seed(inputHash: string, entry: CachedModelOutput): void {
    this.entries.set(inputHash, entry);
  }

  get(tx: Tx, inputHash: string): Promise<Result<CachedModelOutput | null>> {
    void tx;
    return Promise.resolve(ok(this.entries.get(inputHash) ?? null));
  }

  put(
    tx: Tx,
    entry: {
      readonly job: string;
      readonly provider: RouteProviderKind;
      readonly model: string;
      readonly inputHash: string;
      readonly output: unknown;
      readonly classification: CachedModelOutput['classification'];
      readonly expiresAt: Date | null;
    },
  ): Promise<Result<void>> {
    void tx;
    void entry.job;
    void entry.provider;
    void entry.model;
    void entry.expiresAt;
    this.entries.set(entry.inputHash, {
      output: entry.output,
      classification: entry.classification,
    });
    return Promise.resolve(ok(undefined));
  }
}

export class StaticModelProfilesSource implements ModelProfilesSource {
  private readonly bundle: ModelProfilesBundle;

  constructor(bundle: ModelProfilesBundle) {
    this.bundle = bundle;
  }

  load(): Promise<Result<ModelProfilesBundle>> {
    return Promise.resolve(ok(this.bundle));
  }
}

export class MapModelEvalResults implements ModelEvalResults {
  private readonly results: Readonly<Record<string, ProfileEvalResult>>;

  constructor(results: Readonly<Record<string, ProfileEvalResult>>) {
    this.results = results;
  }

  forCandidate(candidateId: string): ProfileEvalResult | undefined {
    return this.results[candidateId];
  }
}

export class InMemoryChatSessions implements ChatSessionRepository {
  private readonly sessions = new Map<string, ChatSession>();

  create(
    tx: Tx,
    session: Omit<ChatSession, 'cursorChatId'> & { readonly cursorChatId?: null },
  ): Promise<Result<ChatSession>> {
    void tx;
    const stored: ChatSession = { ...session, cursorChatId: session.cursorChatId ?? null };
    this.sessions.set(stored.id, stored);
    return Promise.resolve(ok(stored));
  }

  get(tx: Tx, sessionId: string): Promise<Result<ChatSession>> {
    void tx;
    const session = this.sessions.get(sessionId);
    if (session === undefined) {
      return Promise.resolve(err(appError('not_found', 'Chat session was not found.')));
    }
    return Promise.resolve(ok(session));
  }

  saveCursorChatId(tx: Tx, sessionId: string, cursorChatId: string): Promise<Result<ChatSession>> {
    void tx;
    const session = this.sessions.get(sessionId);
    if (session === undefined) {
      return Promise.resolve(err(appError('not_found', 'Chat session was not found.')));
    }
    const updated = { ...session, cursorChatId };
    this.sessions.set(sessionId, updated);
    return Promise.resolve(ok(updated));
  }

  set(session: ChatSession): void {
    this.sessions.set(session.id, session);
  }
}

export class FakeCursorTurns implements CursorTurnPort {
  private availableFlag = true;
  private scripts = new Map<string, AgentEvent[]>();
  readonly requests: AgentTurnRequest[] = [];

  setAvailable(value: boolean): void {
    this.availableFlag = value;
  }

  script(key: string, events: AgentEvent[]): void {
    this.scripts.set(key, events);
  }

  available(): boolean {
    return this.availableFlag;
  }

  async *turn(req: AgentTurnRequest, signal: AbortSignal): AsyncIterable<AgentEvent> {
    await Promise.resolve();
    this.requests.push(req);
    const key = `${req.sessionId}:${req.prompt}`;
    const events = this.scripts.get(key) ?? this.scripts.get(req.prompt) ?? [];
    for (const event of events) {
      if (signal.aborted) {
        return;
      }
      yield event;
    }
  }
}

export class RecordingScratchWorkspace implements ScratchWorkspacePort {
  readonly prepared: Array<{ sessionId: string; input: ScratchPrepareInput }> = [];

  prepare(sessionId: string, input: ScratchPrepareInput): Promise<Result<string>> {
    this.prepared.push({ sessionId, input });
    return Promise.resolve(ok(`/home/.ambrosio/scratch/${sessionId}`));
  }
}

export class StaticChatContext implements ChatContextPort {
  private readonly bundle: ChatContextBundle;

  constructor(bundle: ChatContextBundle) {
    this.bundle = bundle;
  }

  load(): Promise<Result<ChatContextBundle>> {
    return Promise.resolve(ok(this.bundle));
  }
}

export class InMemoryModelRegistrations {
  readonly rows: ModelRegistration[] = [];

  create(tx: Tx, registration: ModelRegistration): Promise<Result<ModelRegistration>> {
    void tx;
    this.rows.push(registration);
    return Promise.resolve(ok(registration));
  }

  list(): Promise<Result<readonly ModelRegistration[]>> {
    return Promise.resolve(ok(this.rows));
  }
}

export class RecordingRunInstructionSink implements RunInstructionSink {
  readonly queued: Array<{ runId: string; text: string }> = [];

  queue(runId: string, text: string): Promise<Result<void>> {
    this.queued.push({ runId, text });
    return Promise.resolve(ok(undefined));
  }
}

export class InMemoryExportWriter {
  readonly writes: Array<{ path: string; body: string }> = [];

  write(path: string, jsonl: string): Promise<Result<void>> {
    this.writes.push({ path, body: jsonl });
    return Promise.resolve(ok(undefined));
  }
}
