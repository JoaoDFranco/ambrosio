// SPDX-License-Identifier: Apache-2.0
// In-memory learning ports for deterministic tests.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import { appError, hashPayload, type AppError, type Result, err, ok } from '@ambrosio/kernel';
import type { LearningMetricCounts } from '@ambrosio/domain-learning';
import {
  validateRetroProposal,
  type RetroProposalIntent,
} from '@ambrosio/domain-learning';
import type {
  LearningTopic,
  LiteratureNoteIntent,
  ReviewSignal,
  StudyCandidate,
  StudyItem,
} from '@ambrosio/domain-learning';

import type {
  BenchmarkRequest,
  BenchmarkResult,
  CapabilityBenchmarks,
  CapabilityEvaluation,
  CapabilityEvaluationRequest,
  CapabilityManifest,
  CapabilityProposalInput,
  CapabilityProposals,
  CapabilityVerifier,
  ImproverAgents,
  ImproverBenchmarks,
  LearningRepository,
  LearningSources,
  ModelJobRequest,
  ModelJobs,
  ProposalDecision,
  ProposalOrigin,
  ProposalSink,
  RetrospectiveGapsEnvelope,
  RetrospectiveInputs,
  StartRetrospectiveResult,
  StoredRetrospective,
  SubmittedProposalRecord,
} from '../ports/learning';

const emptyGaps = (): RetrospectiveGapsEnvelope => ({
  knowledgeUsed: [],
  knowledgeMissing: [],
  gapQuestions: [],
  followUpDrafts: [],
  humanReflections: [],
  jobError: null,
});

export class InMemoryLearningRepository implements LearningRepository {
  private readonly retrospectives = new Map<string, StoredRetrospective>();
  private readonly retrospectivesByWorkItem = new Map<string, string>();
  private readonly topics = new Map<string, LearningTopic>();
  private readonly studyItems = new Map<string, StudyItem>();

  allRetrospectives(): readonly StoredRetrospective[] {
    return [...this.retrospectives.values()];
  }

  allTopics(): readonly LearningTopic[] {
    return [...this.topics.values()];
  }

  allStudyItems(): readonly StudyItem[] {
    return [...this.studyItems.values()];
  }

  findRetrospectiveByWorkItem(
    tx: Tx,
    workspaceId: string,
    workItemId: string,
  ): Promise<StoredRetrospective | null> {
    void tx;
    const id = this.retrospectivesByWorkItem.get(`${workspaceId}\0${workItemId}`);
    if (id === undefined) {
      return Promise.resolve(null);
    }
    return Promise.resolve(this.retrospectives.get(id) ?? null);
  }

  startRetrospectiveIfAbsent(
    tx: Tx,
    placeholder: StoredRetrospective,
  ): Promise<Result<StartRetrospectiveResult, AppError>> {
    void tx;
    const existing = this.retrospectivesByWorkItem.get(
      `${placeholder.workspaceId}\0${placeholder.workItemId}`,
    );
    if (existing !== undefined) {
      const row = this.retrospectives.get(existing);
      if (row !== undefined) {
        return Promise.resolve(ok({ row, created: false }));
      }
    }
    this.retrospectives.set(placeholder.id, placeholder);
    this.retrospectivesByWorkItem.set(
      `${placeholder.workspaceId}\0${placeholder.workItemId}`,
      placeholder.id,
    );
    return Promise.resolve(ok({ row: placeholder, created: true }));
  }

  getRetrospective(
    tx: Tx,
    workspaceId: string,
    id: string,
  ): Promise<Result<StoredRetrospective | null, AppError>> {
    void tx;
    const row = this.retrospectives.get(id);
    if (row === undefined || row.workspaceId !== workspaceId) {
      return Promise.resolve(ok(null));
    }
    return Promise.resolve(ok(row));
  }

  saveRetrospective(tx: Tx, row: StoredRetrospective): Promise<void> {
    void tx;
    this.retrospectives.set(row.id, row);
    this.retrospectivesByWorkItem.set(`${row.workspaceId}\0${row.workItemId}`, row.id);
    return Promise.resolve();
  }

  listRetrospectives(
    tx: Tx,
    workspaceId: string,
  ): Promise<Result<readonly StoredRetrospective[], AppError>> {
    void tx;
    const rows = [...this.retrospectives.values()].filter((row) => row.workspaceId === workspaceId);
    rows.sort((left, right) => left.id.localeCompare(right.id));
    return Promise.resolve(ok(rows));
  }

  listTopics(tx: Tx, workspaceId: string): Promise<Result<readonly LearningTopic[], AppError>> {
    void tx;
    void workspaceId;
    const rows = [...this.topics.values()];
    rows.sort((left, right) => left.id.localeCompare(right.id));
    return Promise.resolve(ok(rows));
  }

  getTopic(
    tx: Tx,
    workspaceId: string,
    id: string,
  ): Promise<Result<LearningTopic | null, AppError>> {
    void tx;
    void workspaceId;
    return Promise.resolve(ok(this.topics.get(id) ?? null));
  }

  saveTopic(tx: Tx, topic: LearningTopic): Promise<void> {
    void tx;
    this.topics.set(topic.id, topic);
    return Promise.resolve();
  }

  listStudyItems(tx: Tx, workspaceId: string): Promise<Result<readonly StudyItem[], AppError>> {
    void tx;
    void workspaceId;
    const rows = [...this.studyItems.values()];
    rows.sort((left, right) => left.id.localeCompare(right.id));
    return Promise.resolve(ok(rows));
  }

  getStudyItem(
    tx: Tx,
    workspaceId: string,
    id: string,
  ): Promise<Result<StudyItem | null, AppError>> {
    void tx;
    void workspaceId;
    return Promise.resolve(ok(this.studyItems.get(id) ?? null));
  }

  saveStudyItem(tx: Tx, item: StudyItem): Promise<void> {
    void tx;
    this.studyItems.set(item.id, item);
    return Promise.resolve();
  }

  seedRetrospective(row: StoredRetrospective): void {
    this.retrospectives.set(row.id, row);
    this.retrospectivesByWorkItem.set(`${row.workspaceId}\0${row.workItemId}`, row.id);
  }

  seedTopic(topic: LearningTopic): void {
    this.topics.set(topic.id, topic);
  }

  seedStudyItem(item: StudyItem): void {
    this.studyItems.set(item.id, item);
  }
}

export class FakeLearningSources implements LearningSources {
  private retrospectiveInputs = new Map<string, RetrospectiveInputs>();
  private studyCandidates: readonly StudyCandidate[] = [];
  private reviewSignals: readonly ReviewSignal[] = [];
  private metricCounts: LearningMetricCounts | null = null;
  private internalSearchConfigured = false;

  setRetrospectiveInputs(workItemId: string, inputs: RetrospectiveInputs): void {
    this.retrospectiveInputs.set(workItemId, inputs);
  }

  setStudyCandidates(candidates: readonly StudyCandidate[]): void {
    this.studyCandidates = candidates;
  }

  setReviewSignals(signals: readonly ReviewSignal[]): void {
    this.reviewSignals = signals;
  }

  setMetricCounts(counts: LearningMetricCounts): void {
    this.metricCounts = counts;
  }

  setInternalSearchConfigured(configured: boolean): void {
    this.internalSearchConfigured = configured;
  }

  loadRetrospectiveInputs(
    tx: Tx,
    ctx: UseCaseContext,
    workItemId: string,
  ): Promise<Result<RetrospectiveInputs, AppError>> {
    void tx;
    void ctx;
    const inputs = this.retrospectiveInputs.get(workItemId);
    if (inputs === undefined) {
      return Promise.resolve(err(appError('not_found', 'retrospective inputs not found')));
    }
    return Promise.resolve(ok(inputs));
  }

  loadStudyCandidates(
    tx: Tx,
    ctx: UseCaseContext,
  ): Promise<Result<readonly StudyCandidate[], AppError>> {
    void tx;
    void ctx;
    return Promise.resolve(ok(this.studyCandidates));
  }

  loadReviewSignals(
    tx: Tx,
    ctx: UseCaseContext,
  ): Promise<Result<readonly ReviewSignal[], AppError>> {
    void tx;
    void ctx;
    return Promise.resolve(ok(this.reviewSignals));
  }

  loadMetricCounts(
    tx: Tx,
    ctx: UseCaseContext,
    range: { readonly from: Date; readonly to: Date },
  ): Promise<Result<LearningMetricCounts, AppError>> {
    void tx;
    void ctx;
    void range;
    if (this.metricCounts === null) {
      return Promise.resolve(err(appError('not_found', 'metric counts not configured')));
    }
    return Promise.resolve(ok(this.metricCounts));
  }

  isInternalSearchConfigured(): boolean {
    return this.internalSearchConfigured;
  }
}

type RecordedProposalDecision = {
  readonly proposalId: string;
  readonly decision: ProposalDecision;
  readonly actor: string;
};

export class RecordingProposalSink implements ProposalSink {
  readonly submissions: SubmittedProposalRecord[] = [];
  readonly decisions: RecordedProposalDecision[] = [];
  private nextProposalId = 1;
  private readonly applied = new Set<string>();

  submit(
    tx: Tx,
    ctx: UseCaseContext,
    input: {
      readonly intent: RetroProposalIntent | LiteratureNoteIntent;
      readonly origin: ProposalOrigin;
    },
  ): Promise<Result<SubmittedProposalRecord, AppError>> {
    void tx;
    if ('topicId' in input.intent) {
      const proposalId = `proposal-${String(this.nextProposalId)}`;
      this.nextProposalId += 1;
      const record: SubmittedProposalRecord = {
        proposalId,
        intent: input.intent,
        origin: input.origin,
        route: 'proposal_table',
      };
      this.submissions.push(record);
      return Promise.resolve(ok(record));
    }
    const validated = validateRetroProposal(input.intent);
    if (!validated.ok) {
      return Promise.resolve(validated);
    }
    const proposalId = `proposal-${String(this.nextProposalId)}`;
    this.nextProposalId += 1;
    const record: SubmittedProposalRecord = {
      proposalId,
      intent: input.intent,
      origin: input.origin,
      route: validated.value.route,
    };
    this.submissions.push(record);
    return Promise.resolve(ok(record));
  }

  decide(
    tx: Tx,
    ctx: UseCaseContext,
    input: { readonly proposalId: string; readonly decision: ProposalDecision },
  ): Promise<Result<void, AppError>> {
    void tx;
    this.decisions.push({
      proposalId: input.proposalId,
      decision: input.decision,
      actor: ctx.actor,
    });
    if (input.decision === 'accept') {
      this.applied.add(input.proposalId);
    }
    return Promise.resolve(ok(undefined));
  }

  wasApplied(proposalId: string): boolean {
    return this.applied.has(proposalId);
  }
}

export class FakeModelJobs implements ModelJobs {
  private readonly scripts = new Map<string, Result<unknown, AppError>>();
  private failNext = false;
  readonly calls: ModelJobRequest[] = [];

  script(key: string, output: unknown): void {
    this.scripts.set(key, ok(output));
  }

  scriptFailure(key: string, error: AppError): void {
    this.scripts.set(key, err(error));
  }

  setFailNext(fail: boolean): void {
    this.failNext = fail;
  }

  run(ctx: UseCaseContext, request: ModelJobRequest): Promise<Result<unknown, AppError>> {
    void ctx;
    this.calls.push(request);
    if (this.failNext) {
      this.failNext = false;
      return Promise.resolve(err(appError('external_failed', 'model job failed')));
    }
    const key = `${request.job}\0${request.inputHash}`;
    const scripted = this.scripts.get(key);
    if (scripted !== undefined) {
      return Promise.resolve(scripted);
    }
    return Promise.resolve(err(appError('not_found', 'no scripted model job output')));
  }
}

export function emptyStoredRetrospective(
  overrides: Partial<StoredRetrospective> &
    Pick<StoredRetrospective, 'id' | 'workspaceId' | 'workItemId'>,
): StoredRetrospective {
  return {
    summary: '',
    deviations: [],
    gaps: emptyGaps(),
    proposalIds: [],
    studyItemIds: [],
    status: 'draft',
    decided: false,
    ...overrides,
  };
}

export function scriptKey(job: string, input: unknown): string {
  return `${job}\0${hashPayload(input)}`;
}

export class FakeImproverBenchmarks implements ImproverBenchmarks {
  readonly requests: BenchmarkRequest[] = [];
  private readonly results = new Map<string, BenchmarkResult>();
  private fallback: BenchmarkResult | null = null;

  setDefault(result: BenchmarkResult): void {
    this.fallback = result;
  }

  script(arm: BenchmarkRequest['arm'], agentProfile: string, result: BenchmarkResult): void {
    this.results.set(`${arm}\0${agentProfile}`, result);
  }

  run(tx: Tx | null, request: BenchmarkRequest): Promise<Result<BenchmarkResult, AppError>> {
    void tx;
    this.requests.push(request);
    const result = this.results.get(`${request.arm}\0${request.agentProfile}`) ?? this.fallback;
    if (result === null) {
      return Promise.resolve(err(appError('not_found', 'no scripted benchmark result')));
    }
    return Promise.resolve(ok(result));
  }
}

export class FakeImproverAgents implements ImproverAgents {
  readonly queries: string[] = [];
  private readonly consumers = new Map<string, readonly string[]>();

  setConsumers(referenceId: string, profiles: readonly string[]): void {
    this.consumers.set(referenceId, profiles);
  }

  consumersOf(referenceId: string): Promise<Result<readonly string[], AppError>> {
    this.queries.push(referenceId);
    return Promise.resolve(ok(this.consumers.get(referenceId) ?? []));
  }
}

export class FakeCapabilityBenchmarks implements CapabilityBenchmarks {
  readonly requests: CapabilityEvaluationRequest[] = [];
  private readonly evaluations = new Map<string, CapabilityEvaluation>();

  script(
    split: CapabilityEvaluationRequest['split'],
    manifestSha256: string | null,
    evaluation: CapabilityEvaluation,
  ): void {
    this.evaluations.set(`${split}\0${manifestSha256 ?? 'current'}`, evaluation);
  }

  evaluate(request: CapabilityEvaluationRequest): Promise<Result<CapabilityEvaluation, AppError>> {
    this.requests.push(request);
    const key = `${request.split}\0${request.manifest?.manifestSha256 ?? 'current'}`;
    const evaluation = this.evaluations.get(key);
    if (evaluation === undefined) {
      return Promise.resolve(err(appError('not_found', 'no scripted capability evaluation')));
    }
    return Promise.resolve(ok(evaluation));
  }
}

export class RecordingCapabilityProposals implements CapabilityProposals {
  readonly proposals: CapabilityProposalInput[] = [];

  propose(
    ctx: UseCaseContext,
    input: CapabilityProposalInput,
  ): Promise<Result<{ readonly proposalId: string }, AppError>> {
    void ctx;
    this.proposals.push(input);
    return Promise.resolve(ok({ proposalId: `capability-proposal-${this.proposals.length}` }));
  }
}

/** Benchmarks that pass every arm so legacy improver tests keep flowing through v2. */
export function passingImproverV2Ports(): {
  readonly benchmarks: FakeImproverBenchmarks;
  readonly agents: FakeImproverAgents;
  readonly capabilityBenchmarks: FakeCapabilityBenchmarks;
  readonly capabilityProposals: RecordingCapabilityProposals;
  readonly capabilityVerifier: FakeCapabilityVerifier;
} {
  const benchmarks = new FakeImproverBenchmarks();
  const passing: BenchmarkResult = {
    score: 0.9,
    tokens: 1000,
    referenceCoverage: 0.7,
    candidateScore: 0.95,
    candidateTokens: 1100,
    candidateReferenceCoverage: 0.75,
    targetFailuresFixedShare: 0.6,
    previouslyPassing: [{ repeats: [true, true, true] }],
    safetyRegression: false,
  };
  for (const arm of ['baseline', 'equal_token', 'no_bag'] as const) {
    benchmarks.script(arm, 'pr-writer', passing);
    benchmarks.script(arm, 'candidate-1', passing);
  }
  return {
    benchmarks,
    agents: new FakeImproverAgents(),
    capabilityBenchmarks: new FakeCapabilityBenchmarks(),
    capabilityProposals: new RecordingCapabilityProposals(),
    capabilityVerifier: new FakeCapabilityVerifier(),
  };
}

export class FakeCapabilityVerifier implements CapabilityVerifier {
  readonly verified: CapabilityManifest[] = [];
  private readonly rejected = new Set<string>();

  reject(manifestSha256: string): void {
    this.rejected.add(manifestSha256);
  }

  verify(manifest: CapabilityManifest): Result<void, AppError> {
    this.verified.push(manifest);
    if (this.rejected.has(manifest.manifestSha256)) {
      return err(appError('invariant_violated', 'capability manifest digest mismatch'));
    }
    return ok(undefined);
  }
}
