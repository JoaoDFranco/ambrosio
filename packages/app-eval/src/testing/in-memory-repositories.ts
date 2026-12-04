// SPDX-License-Identifier: Apache-2.0
// In-memory repositories of the eval ports, with the compare-and-set and epoch semantics the
// database adapters provide.

import {
  appError,
  err,
  ok,
  toIso,
  type Clock,
  type IdGenerator,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import type { AcceptanceFile, GoldenQuestion } from '@ambrosio/schemas';

import type {
  AcceptanceRepository,
  AnsweredRow,
  BlindedLabelItem,
  EvalAnswerRow,
  EvalRunRepository,
  EvalRunRow,
  EvalRunStartInput,
  EvalTx,
  GateRunKey,
  GoldenQuestionFilter,
  GoldenQuestionRepository,
  JudgeCalibrationRepository,
  JudgeLabelRow,
  JudgeMeasurement,
  MatrixRunRow,
} from '../ports/eval';

export class InMemoryGoldenQuestionRepository implements GoldenQuestionRepository {
  private readonly rows = new Map<string, GoldenQuestion>();
  private readonly clock: Clock;
  readonly getConfirmedCalls: (readonly string[])[] = [];

  constructor(clock: Clock) {
    this.clock = clock;
  }

  /** Stores a question as it is, bypassing the insert checks. */
  seed(question: GoldenQuestion): void {
    this.rows.set(question.id, question);
  }

  all(): readonly GoldenQuestion[] {
    return [...this.rows.values()];
  }

  find(id: string): GoldenQuestion | undefined {
    return this.rows.get(id);
  }

  insert(_tx: EvalTx, q: GoldenQuestion): Promise<Result<void>> {
    if (this.rows.has(q.id)) {
      return Promise.resolve(
        err(appError('conflict', 'golden question id already exists', { id: q.id })),
      );
    }
    for (const stored of this.rows.values()) {
      if (stored.canary === q.canary) {
        return Promise.resolve(
          err(appError('conflict', 'canary already exists', { canary: q.canary })),
        );
      }
    }
    this.rows.set(q.id, q);
    return Promise.resolve(ok(undefined));
  }

  update(_tx: EvalTx, q: GoldenQuestion): Promise<Result<void>> {
    const stored = this.rows.get(q.id);
    if (stored === undefined) {
      return Promise.resolve(err(appError('not_found', 'golden question not found', { id: q.id })));
    }
    if (stored.updatedAt !== q.updatedAt) {
      return Promise.resolve(
        err(appError('conflict', 'golden question changed since it was read', { id: q.id })),
      );
    }
    this.rows.set(q.id, { ...q, updatedAt: toIso(this.clock.now()) });
    return Promise.resolve(ok(undefined));
  }

  get(_tx: EvalTx, id: string): Promise<Result<GoldenQuestion | null>> {
    return Promise.resolve(ok(this.rows.get(id) ?? null));
  }

  list(_tx: EvalTx, filter: GoldenQuestionFilter): Promise<Result<readonly GoldenQuestion[]>> {
    return Promise.resolve(
      ok(
        [...this.rows.values()].filter(
          (q) =>
            (filter.status === undefined || q.status === filter.status) &&
            (filter.stratum === undefined || q.stratum === filter.stratum) &&
            (filter.split === undefined || q.split === filter.split) &&
            (filter.origin === undefined || q.origin === filter.origin),
        ),
      ),
    );
  }

  getConfirmed(_tx: EvalTx, ids: readonly string[]): Promise<Result<readonly GoldenQuestion[]>> {
    this.getConfirmedCalls.push([...ids]);
    return Promise.resolve(
      ok(
        ids.flatMap((id) => {
          const q = this.rows.get(id);
          return q !== undefined && q.status === 'confirmed' ? [q] : [];
        }),
      ),
    );
  }
}

export class InMemoryAcceptanceRepository implements AcceptanceRepository {
  private readonly files = new Map<number, AcceptanceFile>();
  readonly getCalls: number[] = [];

  seed(file: AcceptanceFile): void {
    this.files.set(file.version, file);
  }

  versions(): readonly AcceptanceFile[] {
    return [...this.files.values()].sort((a, b) => a.version - b.version);
  }

  get(_tx: EvalTx, version: number): Promise<Result<AcceptanceFile | null>> {
    this.getCalls.push(version);
    return Promise.resolve(ok(this.files.get(version) ?? null));
  }

  current(): Promise<Result<AcceptanceFile | null>> {
    const all = this.versions();
    return Promise.resolve(ok(all[all.length - 1] ?? null));
  }

  insert(_tx: EvalTx, file: AcceptanceFile): Promise<Result<void>> {
    if (this.files.has(file.version)) {
      return Promise.resolve(
        err(appError('conflict', 'acceptance version exists', { version: file.version })),
      );
    }
    this.files.set(file.version, file);
    return Promise.resolve(ok(undefined));
  }
}

type StoredAnswer = EvalAnswerRow & { paidAt: Iso8601 };

type StoredRun = {
  row: EvalRunRow;
  key: GateRunKey | null;
  answers: Map<string, StoredAnswer>;
};

function tripleKey(row: { questionId: string; arm: string; repeat: number }): string {
  return `${row.questionId}\u0000${row.arm}\u0000${row.repeat}`;
}

function sameKey(a: GateRunKey, b: GateRunKey): boolean {
  return (
    a.changesetId === b.changesetId &&
    a.scope === b.scope &&
    a.acceptanceFileVersion === b.acceptanceFileVersion &&
    a.profileId === b.profileId &&
    a.control === b.control
  );
}

export class InMemoryEvalRunRepository implements EvalRunRepository {
  private readonly runs = new Map<string, StoredRun>();
  private readonly clock: Clock;
  private readonly ids: IdGenerator;
  private matrix: readonly MatrixRunRow[] = [];
  /** Every `recordAnswers` call with the epoch it carried, including rejected ones. */
  readonly recordCalls: { runId: string; epoch: number; count: number }[] = [];
  /** Every `finish` call with the epoch it carried, including rejected ones. */
  readonly finishCalls: { runId: string; epoch: number; status: string }[] = [];

  constructor(clock: Clock, ids: IdGenerator) {
    this.clock = clock;
    this.ids = ids;
  }

  seedMatrix(rows: readonly MatrixRunRow[]): void {
    this.matrix = rows;
  }

  rows(): readonly EvalRunRow[] {
    return [...this.runs.values()].map((run) => run.row);
  }

  row(runId: string): EvalRunRow | undefined {
    return this.runs.get(runId)?.row;
  }

  answerRows(runId: string): readonly EvalAnswerRow[] {
    return [...(this.runs.get(runId)?.answers.values() ?? [])].map((stored) => ({
      questionId: stored.questionId,
      arm: stored.arm,
      repeat: stored.repeat,
      correct: stored.correct,
      failureLabel: stored.failureLabel,
      judgeConfidence: stored.judgeConfidence,
      remoteTokens: stored.remoteTokens,
      tokens: stored.tokens,
      answer: stored.answer,
      citations: stored.citations,
      manifestKeys: stored.manifestKeys,
      latencyMs: stored.latencyMs,
    }));
  }

  /** Moves the payment time of every answer of a run, as if it had been paid on another day. */
  repay(runId: string, paidAt: Iso8601): void {
    for (const answer of this.runs.get(runId)?.answers.values() ?? []) {
      answer.paidAt = paidAt;
    }
  }

  private guarded(runId: string, epoch: number): Result<StoredRun> {
    const run = this.runs.get(runId);
    if (run === undefined) {
      return err(appError('not_found', 'eval run not found', { runId }));
    }
    if (run.row.status !== 'running' || run.row.leaseEpoch !== epoch) {
      return err(
        appError('conflict', 'stale_epoch', { runId, epoch, current: run.row.leaseEpoch }),
      );
    }
    return ok(run);
  }

  start(_tx: EvalTx, input: EvalRunStartInput): Promise<Result<EvalRunRow>> {
    const id = this.ids.next();
    const row: EvalRunRow = {
      id,
      kind: input.kind,
      status: 'running',
      acceptanceFileVersion: input.acceptanceFileVersion,
      leaseEpoch: 1,
      params: { ...input.params, ...(input.key ?? {}), leaseEpoch: 1 },
      startedAt: toIso(this.clock.now()),
      finishedAt: null,
    };
    this.runs.set(id, { row, key: input.key, answers: new Map() });
    return Promise.resolve(ok(row));
  }

  recordAnswers(
    _tx: EvalTx,
    runId: string,
    epoch: number,
    answers: readonly EvalAnswerRow[],
  ): Promise<Result<{ inserted: number }>> {
    this.recordCalls.push({ runId, epoch, count: answers.length });
    const run = this.guarded(runId, epoch);
    if (!run.ok) {
      return Promise.resolve(run);
    }
    let inserted = 0;
    const paidAt = toIso(this.clock.now());
    for (const answer of answers) {
      const key = tripleKey(answer);
      if (!run.value.answers.has(key)) {
        run.value.answers.set(key, { ...answer, paidAt });
        inserted += 1;
      }
    }
    return Promise.resolve(ok({ inserted }));
  }

  updateParams(
    _tx: EvalTx,
    runId: string,
    epoch: number,
    patch: Readonly<Record<string, unknown>>,
  ): Promise<Result<void>> {
    const run = this.guarded(runId, epoch);
    if (!run.ok) {
      return Promise.resolve(run);
    }
    run.value.row = { ...run.value.row, params: { ...run.value.row.params, ...patch } };
    return Promise.resolve(ok(undefined));
  }

  finish(
    _tx: EvalTx,
    runId: string,
    epoch: number,
    outcome: { status: 'completed' | 'failed' | 'cancelled'; error?: string },
  ): Promise<Result<void>> {
    this.finishCalls.push({ runId, epoch, status: outcome.status });
    const run = this.guarded(runId, epoch);
    if (!run.ok) {
      return Promise.resolve(run);
    }
    const params =
      outcome.error === undefined
        ? run.value.row.params
        : { ...run.value.row.params, error: outcome.error };
    run.value.row = {
      ...run.value.row,
      status: outcome.status,
      params,
      finishedAt: toIso(this.clock.now()),
    };
    return Promise.resolve(ok(undefined));
  }

  findOpen(_tx: EvalTx, key: GateRunKey): Promise<Result<EvalRunRow | null>> {
    const open = [...this.runs.values()]
      .filter(
        (run) =>
          run.row.kind === 'probe' &&
          run.key !== null &&
          sameKey(run.key, key) &&
          run.row.status !== 'completed',
      )
      .map((run) => run.row);
    return Promise.resolve(ok(open[open.length - 1] ?? null));
  }

  reopen(_tx: EvalTx, runId: string): Promise<Result<{ epoch: number }>> {
    const run = this.runs.get(runId);
    if (run === undefined) {
      return Promise.resolve(err(appError('not_found', 'eval run not found', { runId })));
    }
    if (run.row.status === 'completed') {
      return Promise.resolve(
        err(appError('conflict', 'a completed run cannot be reopened', { runId })),
      );
    }
    const epoch = run.row.leaseEpoch + 1;
    run.row = {
      ...run.row,
      status: 'running',
      leaseEpoch: epoch,
      params: { ...run.row.params, leaseEpoch: epoch },
      finishedAt: null,
    };
    return Promise.resolve(ok({ epoch }));
  }

  answeredKeys(_tx: EvalTx, runId: string): Promise<Result<readonly AnsweredRow[]>> {
    return Promise.resolve(
      ok(
        this.answerRows(runId).map((row) => ({
          questionId: row.questionId,
          arm: row.arm,
          repeat: row.repeat,
          correct: row.correct,
          failureLabel: row.failureLabel,
          judgeConfidence: row.judgeConfidence,
          remoteTokens: row.remoteTokens,
          tokens: row.tokens,
        })),
      ),
    );
  }

  remoteTokensSince(_tx: EvalTx, since: Iso8601): Promise<Result<number>> {
    let total = 0;
    for (const run of this.runs.values()) {
      if (run.row.kind !== 'probe') {
        continue;
      }
      for (const answer of run.answers.values()) {
        if (Date.parse(answer.paidAt) >= Date.parse(since)) {
          total += answer.remoteTokens;
        }
      }
    }
    return Promise.resolve(ok(total));
  }

  matrixRows(_tx: EvalTx, limit: number): Promise<Result<readonly MatrixRunRow[]>> {
    return Promise.resolve(ok(this.matrix.slice(-limit)));
  }
}

export class InMemoryJudgeCalibrationRepository implements JudgeCalibrationRepository {
  readonly labels: JudgeLabelRow[] = [];
  readonly measurements: JudgeMeasurement[] = [];
  private queue: readonly BlindedLabelItem[] = [];

  seedQueue(items: readonly BlindedLabelItem[]): void {
    this.queue = items;
  }

  seedMeasurement(measurement: JudgeMeasurement): void {
    this.measurements.push(measurement);
  }

  insertLabel(_tx: EvalTx, label: JudgeLabelRow): Promise<Result<void>> {
    this.labels.push(label);
    return Promise.resolve(ok(undefined));
  }

  listUnlabelledBlinded(_tx: EvalTx, limit: number): Promise<Result<readonly BlindedLabelItem[]>> {
    const labelled = new Set(
      this.labels.flatMap((label) =>
        [label.questionId, label.unitRevisionId].flatMap((id) => (id === null ? [] : [id])),
      ),
    );
    return Promise.resolve(ok(this.queue.filter((item) => !labelled.has(item.id)).slice(0, limit)));
  }

  recordMeasurement(_tx: EvalTx, m: JudgeMeasurement): Promise<Result<void>> {
    this.measurements.push(m);
    return Promise.resolve(ok(undefined));
  }

  latestMeasurement(_tx: EvalTx, profile: string): Promise<Result<JudgeMeasurement | null>> {
    const own = this.measurements.filter((m) => m.profile === profile);
    return Promise.resolve(ok(own[own.length - 1] ?? null));
  }
}
