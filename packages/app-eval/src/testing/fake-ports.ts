// SPDX-License-Identifier: Apache-2.0
// Scriptable fakes of the eval ports: sandbox, brain, context, qmd, model, judge, canary corpus,
// gate view reader, scheduler, lease and the decision runtime.

import {
  appError,
  canonicalJson,
  err,
  estimateTokens,
  ok,
  sha256Hex,
  type AppError,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';

import type {
  ArmAnswer,
  ArmContextPort,
  ArmInput,
  ArmItem,
  CanaryCorpusPort,
  CanaryHit,
  ContextPack,
  EvalAnswerModel,
  EvalSandboxPort,
  EvalTx,
  GateEvidence,
  GateRevision,
  GateUnit,
  GateView,
  GateViewReader,
  GoldSpan,
  JevQuestion,
  JudgePort,
  JudgeVerdict,
  LockedModelParams,
  PolicyBundleRef,
  QmdControlPort,
  QmdQueryScope,
  SandboxHandle,
  ScheduledTask,
  Scheduler,
} from '../ports/eval';
import { sandboxRunHex } from '../ports/eval';
import type { SystemOneDecisionPort } from '../ports/system-one-decision-port';
import type { GateLease } from '../gate-probe-runner';
import type { TestClock } from './deps';
import type { FakeEvalUnitOfWork } from './fake-uow';

export type BrainRevision = {
  ref: string;
  text: string;
  unitKey: string | null;
  writtenAt: Iso8601;
  workItemId: string | null;
};

/** A tiny replayable brain: revisions with a write time and the work item that wrote them. */
export class FakeBrain {
  private readonly revisions: BrainRevision[] = [];

  add(revision: BrainRevision): void {
    this.revisions.push(revision);
  }

  /** What a question may read: written no later than its `asOf` and not by its own work item. */
  visibleTo(scope: { asOf: Iso8601; workItemId: string | null }): readonly BrainRevision[] {
    return this.revisions.filter(
      (revision) =>
        Date.parse(revision.writtenAt) <= Date.parse(scope.asOf) &&
        !(scope.workItemId !== null && revision.workItemId === scope.workItemId),
    );
  }

  /** Revisions the sandbox replay copies: everything written up to `maxAsOf`. */
  replayedUpTo(maxAsOf: Iso8601): number {
    return this.revisions.filter(
      (revision) => Date.parse(revision.writtenAt) <= Date.parse(maxAsOf),
    ).length;
  }
}

function toItems(revisions: readonly BrainRevision[]): readonly ArmItem[] {
  return revisions.map((revision, index) => ({
    ref: revision.ref,
    text: revision.text,
    unitKey: revision.unitKey,
    score: 1 / (index + 1),
  }));
}

/** The pack of a list of items, with the hash the context port defines. */
export function packOf(items: readonly ArmItem[]): ContextPack {
  const keys: string[] = [];
  for (const item of items) {
    if (item.unitKey !== null && !keys.includes(item.unitKey)) {
      keys.push(item.unitKey);
    }
  }
  return {
    items,
    manifestKeys: keys,
    tokens: items.reduce((sum, item) => sum + estimateTokens(item.text), 0),
    packHash: sha256Hex(canonicalJson(items.map((item) => [item.ref, item.text]))),
  };
}

export class FakeEvalSandbox implements EvalSandboxPort {
  readonly created: SandboxHandle[] = [];
  readonly replays: {
    handle: SandboxHandle;
    maxAsOf: Iso8601;
    ceiling: string;
    revisions: number;
  }[] = [];
  readonly dropped: SandboxHandle[] = [];
  readonly live = new Set<string>();
  replayFailure: AppError | null = null;
  dropFailure: AppError | null = null;
  private readonly brain: FakeBrain;

  constructor(brain: FakeBrain) {
    this.brain = brain;
  }

  create(_tx: EvalTx, runId: string): Promise<Result<SandboxHandle>> {
    const runHex = sandboxRunHex(runId);
    const handle: SandboxHandle = {
      runId,
      runHex,
      schema: `eval_run_${runHex}`,
      scratchDir: `/scratch/${runHex}`,
    };
    this.created.push(handle);
    this.live.add(handle.schema);
    return Promise.resolve(ok(handle));
  }

  replay(
    _tx: EvalTx,
    h: SandboxHandle,
    maxAsOf: Iso8601,
    ceiling: string,
  ): Promise<Result<{ revisions: number }>> {
    if (this.replayFailure !== null) {
      return Promise.resolve(err(this.replayFailure));
    }
    const revisions = this.brain.replayedUpTo(maxAsOf);
    this.replays.push({ handle: h, maxAsOf, ceiling, revisions });
    return Promise.resolve(ok({ revisions }));
  }

  sweepOrphans(): Promise<Result<{ dropped: number }>> {
    return Promise.resolve(ok({ dropped: 0 }));
  }

  drop(_tx: EvalTx, h: SandboxHandle): Promise<Result<void>> {
    if (this.dropFailure !== null) {
      return Promise.resolve(err(this.dropFailure));
    }
    this.dropped.push(h);
    this.live.delete(h.schema);
    return Promise.resolve(ok(undefined));
  }
}

export class FakeArmContext implements ArmContextPort {
  readonly treatmentCalls: string[] = [];
  readonly gateCalls: { questionId: string; view: GateView }[] = [];
  readonly policy: PolicyBundleRef = { hash: 'policy-hash', text: 'Answer only from the context.' };
  private readonly brain: FakeBrain;
  private readonly spans = new Map<string, string>();
  private readonly gatePacks = new Map<string, readonly ArmItem[]>();
  private defaultGateItems: readonly ArmItem[] = [];
  gateFailure: AppError | null = null;

  constructor(brain: FakeBrain) {
    this.brain = brain;
  }

  registerSpan(locator: string, text: string): void {
    this.spans.set(locator, text);
  }

  /** The items a gate view returns for one question; `changesetId` null is the published view. */
  setGatePack(changesetId: string | null, questionId: string, items: readonly ArmItem[]): void {
    this.gatePacks.set(`${changesetId ?? 'published'}|${questionId}`, items);
  }

  setDefaultGateItems(items: readonly ArmItem[]): void {
    this.defaultGateItems = items;
  }

  treatment(q: {
    id: string;
    asOf: Iso8601;
    workItemId?: string | undefined;
  }): Promise<Result<ContextPack>> {
    this.treatmentCalls.push(q.id);
    return Promise.resolve(
      ok(packOf(toItems(this.brain.visibleTo({ asOf: q.asOf, workItemId: q.workItemId ?? null })))),
    );
  }

  treatmentForGate(q: { id: string }, view: GateView): Promise<Result<ContextPack>> {
    this.gateCalls.push({ questionId: q.id, view });
    if (this.gateFailure !== null) {
      return Promise.resolve(err(this.gateFailure));
    }
    const items =
      this.gatePacks.get(`${view.changesetId ?? 'published'}|${q.id}`) ?? this.defaultGateItems;
    return Promise.resolve(ok(packOf(items)));
  }

  goldSpans(locators: readonly string[]): Promise<Result<readonly GoldSpan[]>> {
    return Promise.resolve(
      ok(
        locators.flatMap((locator) => {
          const text = this.spans.get(locator);
          return text === undefined ? [] : [{ locator, text, spanSha256: sha256Hex(text) }];
        }),
      ),
    );
  }

  policyBundle(): Promise<Result<PolicyBundleRef>> {
    return Promise.resolve(ok(this.policy));
  }
}

export class FakeQmd implements QmdControlPort {
  readonly indexed: SandboxHandle[] = [];
  readonly queries: { mode: 'query' | 'search'; q: string; scope: QmdQueryScope }[] = [];
  private readonly brain: FakeBrain;

  constructor(brain: FakeBrain) {
    this.brain = brain;
  }

  index(h: SandboxHandle): Promise<Result<{ documents: number }>> {
    this.indexed.push(h);
    return Promise.resolve(ok({ documents: 0 }));
  }

  query(
    mode: 'query' | 'search',
    q: string,
    _h: SandboxHandle,
    scope: QmdQueryScope,
  ): Promise<Result<readonly ArmItem[]>> {
    this.queries.push({ mode, q, scope });
    return Promise.resolve(
      ok(
        toItems(this.brain.visibleTo({ asOf: scope.asOf, workItemId: scope.exclusion.workItemId })),
      ),
    );
  }
}

export type ModelCall = {
  input: ArmInput;
  params: LockedModelParams;
  openTransactions: number;
};

export type ModelScript = (call: ModelCall) => Result<ArmAnswer> | Promise<Result<ArmAnswer>>;

/** Answers questions from a script and records each call with the transactions open at the time. */
export class FakeAnswerModel implements EvalAnswerModel {
  readonly calls: ModelCall[] = [];
  readonly paramsRequests: string[] = [];
  private script: ModelScript;
  private paramsSequence: readonly LockedModelParams[] | null = null;
  private readonly uow: FakeEvalUnitOfWork | null;

  constructor(uow: FakeEvalUnitOfWork | null = null) {
    this.uow = uow;
    this.script = ({ input }) =>
      ok({
        text: `answer to ${input.question.question}`,
        citations: [],
        remoteTokens: 100,
        latencyMs: 5,
      });
  }

  respond(script: ModelScript): void {
    this.script = script;
  }

  /** Every call fails with this error. */
  failWith(error: AppError): void {
    this.script = () => err(error);
  }

  /** Every call never settles, as a hung provider would. */
  hang(): void {
    this.script = () => new Promise<Result<ArmAnswer>>(() => undefined);
  }

  /** Successive `paramsFor` calls return these in turn, the last one repeating. */
  setParamsSequence(sequence: readonly LockedModelParams[]): void {
    this.paramsSequence = sequence;
  }

  answer(input: ArmInput, params: LockedModelParams): Promise<Result<ArmAnswer>> {
    const call: ModelCall = { input, params, openTransactions: this.uow?.openTransactions ?? 0 };
    this.calls.push(call);
    return Promise.resolve(this.script(call));
  }

  paramsFor(profileId: string): Promise<Result<LockedModelParams>> {
    this.paramsRequests.push(profileId);
    const sequence = this.paramsSequence;
    if (sequence !== null && sequence.length > 0) {
      const index = Math.min(this.paramsRequests.length - 1, sequence.length - 1);
      const chosen = sequence[index];
      if (chosen !== undefined) {
        return Promise.resolve(ok(chosen));
      }
    }
    return Promise.resolve(
      ok({
        modelId: profileId,
        temperature: 0,
        maxOutputTokens: 1024,
        policyBundleHash: 'policy-hash',
      }),
    );
  }
}

export type JudgeCall = {
  claim: string;
  evidence: readonly string[];
  profile: string;
  openTransactions: number;
};

export class FakeJudge implements JudgePort {
  readonly calls: JudgeCall[] = [];
  private script: (call: JudgeCall) => Result<JudgeVerdict> | Promise<Result<JudgeVerdict>> = () =>
    ok({ label: 'entailed', confidence: 0.9, remoteTokens: 1500 });
  private readonly uow: FakeEvalUnitOfWork | null;

  constructor(uow: FakeEvalUnitOfWork | null = null) {
    this.uow = uow;
  }

  respond(script: (call: JudgeCall) => Result<JudgeVerdict> | Promise<Result<JudgeVerdict>>): void {
    this.script = script;
  }

  failWith(error: AppError): void {
    this.script = () => err(error);
  }

  label(
    claim: string,
    evidence: readonly string[],
    profile: string,
  ): Promise<Result<JudgeVerdict>> {
    const call: JudgeCall = {
      claim,
      evidence,
      profile,
      openTransactions: this.uow?.openTransactions ?? 0,
    };
    this.calls.push(call);
    return Promise.resolve(this.script(call));
  }
}

export class FakeCanaryCorpus implements CanaryCorpusPort {
  readonly scans: (readonly string[])[] = [];
  hits: readonly CanaryHit[] = [];
  failure: AppError | null = null;

  scan(canaries: readonly string[]): Promise<Result<readonly CanaryHit[]>> {
    this.scans.push([...canaries]);
    if (this.failure !== null) {
      return Promise.resolve(err(this.failure));
    }
    return Promise.resolve(ok(this.hits));
  }
}

export type StagedGateView = {
  revisions: readonly GateRevision[];
  evidence: readonly GateEvidence[];
  units: readonly GateUnit[];
};

export class FakeGateViewReader implements GateViewReader {
  readonly reads: GateView[] = [];
  private readonly views = new Map<string, StagedGateView>();

  set(changesetId: string, view: StagedGateView): void {
    this.views.set(changesetId, view);
  }

  read(_tx: EvalTx, view: GateView): Promise<Result<StagedGateView>> {
    this.reads.push(view);
    const found = view.changesetId === null ? undefined : this.views.get(view.changesetId);
    return Promise.resolve(ok(found ?? { revisions: [], evidence: [], units: [] }));
  }
}

type ScheduledEntry = { at: number; task: () => void; cancelled: boolean };

/** A scheduler on virtual time: nothing fires until a test advances it, and the clock moves with it. */
export class ManualScheduler implements Scheduler {
  private virtualNow = 0;
  private readonly entries: ScheduledEntry[] = [];
  private readonly clock: TestClock | null;
  /** Delays of every task ever scheduled, in order. */
  readonly delays: number[] = [];

  constructor(clock: TestClock | null = null) {
    this.clock = clock;
  }

  get pending(): number {
    return this.entries.filter((entry) => !entry.cancelled).length;
  }

  after(delayMs: number, task: () => void): ScheduledTask {
    this.delays.push(delayMs);
    const entry: ScheduledEntry = { at: this.virtualNow + delayMs, task, cancelled: false };
    this.entries.push(entry);
    return {
      cancel: (): void => {
        entry.cancelled = true;
      },
    };
  }

  /** Runs every task due within `ms`, in time order, letting promises settle between tasks. */
  async advance(ms: number): Promise<void> {
    const target = this.virtualNow + ms;
    for (;;) {
      const due = this.entries
        .filter((entry) => !entry.cancelled && entry.at <= target)
        .sort((a, b) => a.at - b.at)[0];
      if (due === undefined) {
        break;
      }
      this.moveTo(due.at);
      due.cancelled = true;
      due.task();
      await settle();
    }
    this.moveTo(target);
    await settle();
  }

  private moveTo(time: number): void {
    if (time > this.virtualNow) {
      this.clock?.advanceMs(time - this.virtualNow);
      this.virtualNow = time;
    }
  }
}

/** Lets queued promise callbacks run. */
export async function settle(rounds: number = 25): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await Promise.resolve();
  }
}

export type FakeLeaseControl = {
  readonly lease: GateLease;
  /** The number of `renew` calls so far. */
  readonly renewals: () => number;
};

/** A lease whose renewals follow `script(callNumber)`; the default always renews. */
export function fakeLease(
  options: {
    leaseMs?: number;
    callTimeoutMs?: number;
    script?: (callNumber: number) => Result<boolean>;
  } = {},
): FakeLeaseControl {
  let count = 0;
  const script = options.script ?? ((): Result<boolean> => ok(true));
  return {
    lease: {
      leaseMs: options.leaseMs ?? 30_000,
      callTimeoutMs: options.callTimeoutMs ?? 10_000,
      renew(): Promise<Result<boolean>> {
        count += 1;
        return Promise.resolve(script(count));
      },
    },
    renewals: () => count,
  };
}

/** Decision runtime answers per question id. */
export class FakeSystemOne implements SystemOneDecisionPort {
  readonly noulAnswers = new Map<string, number>();
  readonly scoreAnswers = new Map<string, readonly number[]>();
  readonly choiceAnswers = new Map<string, readonly number[]>();
  failure: AppError | null = null;

  noul(q: JevQuestion): Promise<Result<{ pYes: number }>> {
    if (this.failure !== null) {
      return Promise.resolve(err(this.failure));
    }
    const pYes = this.noulAnswers.get(q.id);
    return Promise.resolve(
      pYes === undefined
        ? err(appError('not_found', 'no scripted answer', { id: q.id }))
        : ok({ pYes }),
    );
  }

  score(q: JevQuestion): Promise<Result<{ probabilities: readonly number[] }>> {
    if (this.failure !== null) {
      return Promise.resolve(err(this.failure));
    }
    const probabilities = this.scoreAnswers.get(q.id);
    return Promise.resolve(
      probabilities === undefined
        ? err(appError('not_found', 'no scripted answer', { id: q.id }))
        : ok({ probabilities }),
    );
  }

  choice(q: JevQuestion): Promise<Result<{ probabilities: readonly number[] }>> {
    if (this.failure !== null) {
      return Promise.resolve(err(this.failure));
    }
    const probabilities = this.choiceAnswers.get(q.id);
    return Promise.resolve(
      probabilities === undefined
        ? err(appError('not_found', 'no scripted answer', { id: q.id }))
        : ok({ probabilities }),
    );
  }
}
