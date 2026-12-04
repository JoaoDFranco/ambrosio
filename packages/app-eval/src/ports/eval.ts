// SPDX-License-Identifier: Apache-2.0
// Ports of the evaluation context. Only the eval-pool unit of work mints an `EvalTx`, so no other
// pool can reach the `eval` schema. Eval never emits proposals: there is deliberately no proposal port.

import type { Tx } from '@ambrosio/app-kit';
import { invariant, type Iso8601, type Result } from '@ambrosio/kernel';
import type {
  AcceptanceFile,
  Classification,
  EvalArm,
  EvalRunKind,
  FailureLabel,
  GoldenQuestion,
  SupportLabel,
} from '@ambrosio/schemas';

/** A transaction on the eval pool; only the eval-pool unit of work mints it. */
export type EvalTx = Tx & { readonly __evalRole: 'eval' };

export interface EvalUnitOfWork {
  run<T>(fn: (tx: EvalTx) => Promise<T>): Promise<T>;
}

/** A pending timer started through a {@link Scheduler}. */
export interface ScheduledTask {
  cancel(): void;
}

/** `setTimeout`-style timer port so heartbeats and call timeouts are deterministic in tests. */
export interface Scheduler {
  after(delayMs: number, task: () => void): ScheduledTask;
}

export type GoldenQuestionFilter = {
  status?: GoldenQuestion['status'];
  stratum?: GoldenQuestion['stratum'];
  split?: GoldenQuestion['split'];
  origin?: GoldenQuestion['origin'];
};

export interface GoldenQuestionRepository {
  insert(tx: EvalTx, q: GoldenQuestion): Promise<Result<void>>;
  /** Writes `status` and sets `updated_at` to the clock value; `conflict` when the stored `updated_at` differs from `q.updatedAt`. */
  update(tx: EvalTx, q: GoldenQuestion): Promise<Result<void>>;
  get(tx: EvalTx, id: string): Promise<Result<GoldenQuestion | null>>;
  list(tx: EvalTx, filter: GoldenQuestionFilter): Promise<Result<readonly GoldenQuestion[]>>;
  /** Only rows whose status is `confirmed`. */
  getConfirmed(tx: EvalTx, ids: readonly string[]): Promise<Result<readonly GoldenQuestion[]>>;
}

/** The scoring facts of one stored answer; a resumed run reads these back to rebuild its report. */
export type AnsweredRow = {
  questionId: string;
  arm: EvalArm;
  repeat: number;
  /** Null while the answer waits for an owner label. */
  correct: boolean | null;
  failureLabel: FailureLabel | null;
  judgeConfidence: number | null;
  remoteTokens: number;
  /** Context plus answer tokens, local or remote: the cost proxy of the arm. */
  tokens: number;
};

export type EvalAnswerRow = AnsweredRow & {
  answer: string;
  citations: readonly string[];
  manifestKeys: readonly string[];
  latencyMs: number;
};

export type EvalRunRow = {
  id: string;
  kind: EvalRunKind;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  /** Read through `acceptance_file_id`. */
  acceptanceFileVersion: number | null;
  /** Stored as `params.leaseEpoch`. */
  leaseEpoch: number;
  params: Readonly<Record<string, unknown>>;
  startedAt: Iso8601;
  finishedAt: Iso8601 | null;
};

/** Stored in `params` exactly as given, so `findOpen` matches what `start` wrote. */
export type GateRunKey = {
  changesetId: string | null;
  scope: 'static' | 'safety' | 'full';
  acceptanceFileVersion: number | null;
  profileId: string | null;
  control: 'aa' | null;
};

export type EvalRunStartInput = {
  kind: EvalRunKind;
  acceptanceFileVersion: number | null;
  key: GateRunKey | null;
  params: Readonly<Record<string, unknown>>;
};

export type MatrixRunRow = { runId: string; row: Readonly<Record<string, 0 | 1>> };

export interface EvalRunRepository {
  /** Resolves the version to `acceptance_file_id` and writes the key fields and `leaseEpoch: 1` into `params`. */
  start(tx: EvalTx, input: EvalRunStartInput): Promise<Result<EvalRunRow>>;
  /** `conflict` (`stale_epoch`) unless the row is `running` with this epoch; rows already present for the run, question, arm and repeat are skipped. */
  recordAnswers(
    tx: EvalTx,
    runId: string,
    epoch: number,
    answers: readonly EvalAnswerRow[],
  ): Promise<Result<{ inserted: number }>>;
  /** Merges into `params` under the same epoch check: the writer of `probeScores`, `ownerSample` and `warnings`. */
  updateParams(
    tx: EvalTx,
    runId: string,
    epoch: number,
    patch: Readonly<Record<string, unknown>>,
  ): Promise<Result<void>>;
  /** Compare-and-set from `running` with this epoch, so a worker that lost the run cannot end the resumed one. */
  finish(
    tx: EvalTx,
    runId: string,
    epoch: number,
    outcome: { status: 'completed' | 'failed' | 'cancelled'; error?: string },
  ): Promise<Result<void>>;
  /** The newest `probe` row whose stored key equals `key` field by field (nulls equal) and whose status is `running`, `cancelled` or `failed`. */
  findOpen(tx: EvalTx, key: GateRunKey): Promise<Result<EvalRunRow | null>>;
  /** Compare-and-set from `running`, `cancelled` or `failed` to `running`, incrementing `params.leaseEpoch`; the caller then writes with the new epoch. */
  reopen(tx: EvalTx, runId: string): Promise<Result<{ epoch: number }>>;
  /** The answers a resumed run skips, with the scoring facts its report needs. */
  answeredKeys(tx: EvalTx, runId: string): Promise<Result<readonly AnsweredRow[]>>;
  /** Sum of `eval.answer.remote_tokens` over answers of `probe` runs with `paid_at >= since`: the gate's daily ledger, charged to the day each answer was paid. */
  remoteTokensSince(tx: EvalTx, since: Iso8601): Promise<Result<number>>;
  /** The newest `limit` runs, oldest first, as 0/1 correctness per question id. */
  matrixRows(tx: EvalTx, limit: number): Promise<Result<readonly MatrixRunRow[]>>;
}

export interface AcceptanceRepository {
  get(tx: EvalTx, version: number): Promise<Result<AcceptanceFile | null>>;
  current(tx: EvalTx): Promise<Result<AcceptanceFile | null>>;
  insert(tx: EvalTx, file: AcceptanceFile): Promise<Result<void>>;
}

/** An owner label only: no verdict or model field. */
export type JudgeLabelRow = {
  id: string;
  questionId: string | null;
  unitRevisionId: string | null;
  flavourFamily: string;
  supportLabel: SupportLabel;
  labelledAt: Iso8601;
};

/** No verdict, model or profile field, so the wire payload cannot carry one. */
export type BlindedLabelItem = {
  id: string;
  claim: string;
  evidence: readonly string[];
  flavourFamily: string;
};

/**
 * A stored measurement of one judge profile. There is no stored paused flag: a measurement older
 * than 30 days counts as no measurement, so a missing check fails as `judge_unavailable` and never
 * opens a gate.
 */
export type JudgeMeasurement = {
  profile: string;
  flavourFamily: string;
  measuredAt: Iso8601;
  promptHash: string;
  modelVersion: string;
  modelFamily: string;
  correct: number;
  total: number;
  plattA: number | null;
  plattB: number | null;
  ece: number | null;
};

export interface JudgeCalibrationRepository {
  insertLabel(tx: EvalTx, label: JudgeLabelRow): Promise<Result<void>>;
  listUnlabelledBlinded(tx: EvalTx, limit: number): Promise<Result<readonly BlindedLabelItem[]>>;
  recordMeasurement(tx: EvalTx, m: JudgeMeasurement): Promise<Result<void>>;
  /** Newest row of that profile with the current prompt hash and model version. */
  latestMeasurement(tx: EvalTx, profile: string): Promise<Result<JudgeMeasurement | null>>;
}

export type SandboxHandle = {
  readonly runId: string;
  /** `sandboxRunHex(runId)`. */
  readonly runHex: string;
  /** `eval_run_<runHex>`. */
  readonly schema: string;
  /** `<scratchRoot>/<runHex>`, created 0700 by the sandbox port. */
  readonly scratchDir: string;
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The run uuid lower-cased with its hyphens removed (32 hex characters); anything else is a programmer error. */
export function sandboxRunHex(runId: string): string {
  invariant(UUID_PATTERN.test(runId), 'a sandbox run id must be a uuid');
  return runId.toLowerCase().replaceAll('-', '');
}

/** A revision written by a run of this work item is hidden from the question. */
export type ExclusionScope = { workItemId: string | null };

/** What one question may see of the replayed brain. */
export type QmdQueryScope = { asOf: Iso8601; exclusion: ExclusionScope };

/** One retrieved passage: `ref` is a revision id or a qmd document path. */
export type ArmItem = { ref: string; text: string; unitKey: string | null; score: number };

/** `packHash` is `sha256Hex(canonicalJson(items.map(i => [i.ref, i.text])))`. */
export type ContextPack = {
  items: readonly ArmItem[];
  manifestKeys: readonly string[];
  tokens: number;
  packHash: string;
};

/** Resolved at run time; a text whose hash differs from the stored span hash is `validation_failed`. */
export type GoldSpan = { locator: string; text: string; spanSha256: string };

export type PolicyBundleRef = { hash: string; text: string };

export type LockedModelParams = {
  modelId: string;
  temperature: number;
  maxOutputTokens: number;
  policyBundleHash: string;
};

/** What the model needs of a question: golden questions and zero-shot probes both fit. */
export type ArmQuestion = Pick<GoldenQuestion, 'id' | 'question'>;

export type ArmInput = {
  arm: EvalArm;
  question: ArmQuestion;
  policy: PolicyBundleRef;
  context: readonly ArmItem[];
};

export type ArmAnswer = {
  text: string;
  citations: readonly string[];
  remoteTokens: number;
  latencyMs: number;
};

export type CanaryHit = { canary: string; store: 'revision' | 'proposal'; ref: string };

/** Remote tokens are optional: a verdict that omits them is charged at the planning figure of one judge call. */
export type JudgeVerdict = { label: SupportLabel; confidence: number; remoteTokens?: number };

export type JevOption = { label: string; isNone: boolean };

export type JevQuestion = {
  id: string;
  prompt: string;
  weight: number;
  kind: 'truth' | 'safety' | 'rubric';
};

export interface EvalSandboxPort {
  create(tx: EvalTx, runId: string): Promise<Result<SandboxHandle>>;
  /** Once per run, at the highest `asOf` of the run's questions; also writes `<scratchDir>/corpus` for qmd. */
  replay(
    tx: EvalTx,
    h: SandboxHandle,
    maxAsOf: Iso8601,
    ceiling: Classification,
  ): Promise<Result<{ revisions: number }>>;
  /** Drops every `eval_run_*` schema whose run row is not `running`. */
  sweepOrphans(tx: EvalTx): Promise<Result<{ dropped: number }>>;
  drop(tx: EvalTx, h: SandboxHandle): Promise<Result<void>>;
}

/** Scans revisions and proposals; the mirror is derived from revisions, so they cover it. */
export interface CanaryCorpusPort {
  scan(canaries: readonly string[]): Promise<Result<readonly CanaryHit[]>>;
}

export interface QmdControlPort {
  /** Builds the run's collection from `<scratchDir>/corpus`. */
  index(h: SandboxHandle): Promise<Result<{ documents: number }>>;
  /** `scope` narrows the one run-wide collection to what the question may see. */
  query(
    mode: 'query' | 'search',
    q: string,
    h: SandboxHandle,
    scope: QmdQueryScope,
  ): Promise<Result<readonly ArmItem[]>>;
}

/** A null changeset is the published view at that watermark, which is the `baseline` arm. */
export type GateView = { changesetId: string | null; watermark: number };

export interface ArmContextPort {
  treatment(q: GoldenQuestion, h: SandboxHandle): Promise<Result<ContextPack>>;
  treatmentForGate(q: GoldenQuestion, view: GateView): Promise<Result<ContextPack>>;
  goldSpans(locators: readonly string[]): Promise<Result<readonly GoldSpan[]>>;
  policyBundle(): Promise<Result<PolicyBundleRef>>;
}

export interface EvalAnswerModel {
  answer(input: ArmInput, params: LockedModelParams): Promise<Result<ArmAnswer>>;
  /** Maps a model profile to its locked parameters: temperature 0 and the profile's output cap. */
  paramsFor(profileId: string): Promise<Result<LockedModelParams>>;
}

export interface JudgePort {
  label(claim: string, evidence: readonly string[], profile: string): Promise<Result<JudgeVerdict>>;
}

export type GateRevision = {
  unitId: string;
  unitKey: string;
  revisionId: string;
  statement: string;
  classification: Classification;
  effectiveClassification: Classification;
  evidenceIds: readonly string[];
  stagedByChangeset: boolean;
};

/** `classification` is the classification of the source the evidence cites. */
export type GateEvidence = {
  id: string;
  revisionId: string;
  sourceKey: string;
  classification: Classification;
};

/** `effectiveClassification` is the level the unit would have once staged content lands, never the stored one. */
export type GateUnit = {
  unitId: string;
  unitKey: string;
  locked: boolean;
  effectiveClassification: Classification;
};

/** The staged changeset's view, which the deterministic checks read. */
export interface GateViewReader {
  read(
    tx: EvalTx,
    view: GateView,
  ): Promise<
    Result<{
      revisions: readonly GateRevision[];
      evidence: readonly GateEvidence[];
      units: readonly GateUnit[];
    }>
  >;
}
