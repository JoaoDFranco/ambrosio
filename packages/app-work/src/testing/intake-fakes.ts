// SPDX-License-Identifier: Apache-2.0
// In-memory intake and orchestration ports for deterministic tests.

import type {
  AppDeps,
  ApprovalConsumeRequest,
  ApprovalGate,
  ApprovalReceipt,
  Tx,
  UseCaseContext,
} from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import {
  appError,
  err,
  hashPayload,
  ok,
  toIso,
  type Clock,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import {
  createWorkItem,
  type InstalledAgentInput,
  type IntakeToolEntry,
  type WorkItem,
  type WorkItemReadiness,
} from '@ambrosio/domain-work';
import type {
  ApprovalAction,
  IntakeDossier,
  SettingKey,
  SettingValue,
  ToggleKey,
  ToggleMode,
} from '@ambrosio/schemas';

import { IntakeService, type IntakeResearchOutput } from '../intake';
import { IntakeToolService } from '../intake-tools';
import { OrchestratorService } from '../orchestrator';
import type {
  AgentTurnOutput,
  AgentTurns,
  CodeHit,
  CodeSearch,
  EcosystemLockfile,
  EvalCaseProposals,
  IntakePrLookup,
  IntakeRepository,
  IntakeRunRow,
  IntakeSourceRow,
  IntakeToolRepository,
  IntakeToolRow,
  KnowledgeHit,
  KnowledgeLookup,
  McpToolDiscovery,
  OutboxDrafts,
  PrRef,
  QuestionWithTopic,
  StoredDossier,
  StoredQuestion,
  StoredSnapshot,
  TicketLookup,
} from '../ports/intake';
import type { IntakePorts } from '../ports/intake';
import type {
  AgentRequestRepository,
  AgentRequestRow,
  BlueprintLookup,
  DiscoveryLookup,
  OrchestratorPorts,
  PlanRepository,
  PolicyLookup,
  PrGraphLookup,
  PrGraphSnapshot,
  RosterCard,
  StoredPlan,
  WorkflowTemplate,
} from '../ports/orchestrator';

import { FakeTicketReader, InMemoryWorkItemRepository } from './work-fakes';

export const FAKE_REPO_SHA = 'a'.repeat(40);

/** Approval gate whose tokens bind to one action and payload hash and can be consumed once. */
export class HashBoundApprovalGate implements ApprovalGate {
  private readonly issued = new Map<string, { action: ApprovalAction; hash: string }>();
  private readonly consumedIds = new Set<string>();
  private readonly clock: Clock;
  private counter = 0;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  issue(action: ApprovalAction, payload: unknown): string {
    this.counter += 1;
    const id = `approval-${String(this.counter).padStart(4, '0')}`;
    this.issued.set(id, { action, hash: hashPayload(payload) });
    return id;
  }

  consume(_tx: Tx, request: ApprovalConsumeRequest): Promise<Result<ApprovalReceipt>> {
    if (request.approvalId === undefined) {
      return Promise.resolve(err(appError('approval_required', 'approval id is required')));
    }
    const entry = this.issued.get(request.approvalId);
    if (entry === undefined) {
      return Promise.resolve(err(appError('approval_invalid', 'unknown approval')));
    }
    if (this.consumedIds.has(request.approvalId)) {
      return Promise.resolve(err(appError('approval_used', 'approval was already consumed')));
    }
    const hash = hashPayload(request.payload);
    if (entry.action !== request.action || entry.hash !== hash) {
      return Promise.resolve(
        err(appError('approval_invalid', 'approval does not match the action payload')),
      );
    }
    this.consumedIds.add(request.approvalId);
    return Promise.resolve(
      ok({
        approvalId: request.approvalId,
        payloadHash: hash,
        consumedAt: toIso(this.clock.now()),
      }),
    );
  }
}

export class InMemoryIntakeRepository implements IntakeRepository {
  private readonly runs = new Map<string, IntakeRunRow>();
  private readonly snapshots = new Map<string, StoredSnapshot>();
  private readonly sources = new Map<string, IntakeSourceRow[]>();
  private readonly questions = new Map<string, Map<string, StoredQuestion>>();
  private readonly dossiers = new Map<string, StoredDossier>();

  createRun(tx: Tx, row: IntakeRunRow): Promise<Result<void>> {
    void tx;
    this.runs.set(row.id, row);
    return Promise.resolve(ok(undefined));
  }

  getRun(tx: Tx, id: string): Promise<Result<IntakeRunRow | null>> {
    void tx;
    return Promise.resolve(ok(this.runs.get(id) ?? null));
  }

  latestForWorkItem(tx: Tx, workItemId: string): Promise<Result<IntakeRunRow | null>> {
    void tx;
    const rows = [...this.runs.values()].filter((row) => row.workItemId === workItemId);
    return Promise.resolve(ok(rows[rows.length - 1] ?? null));
  }

  updateRun(tx: Tx, row: IntakeRunRow, expectedVersion: number): Promise<Result<void>> {
    void tx;
    const current = this.runs.get(row.id);
    if (current === undefined) {
      return Promise.resolve(err(appError('not_found', 'intake run not found')));
    }
    if (current.version !== expectedVersion) {
      return Promise.resolve(err(appError('conflict', 'intake run changed concurrently')));
    }
    this.runs.set(row.id, row);
    return Promise.resolve(ok(undefined));
  }

  saveSnapshot(tx: Tx, row: StoredSnapshot): Promise<Result<void>> {
    void tx;
    this.snapshots.set(row.intakeRunId, row);
    return Promise.resolve(ok(undefined));
  }

  getSnapshot(tx: Tx, intakeRunId: string): Promise<Result<StoredSnapshot | null>> {
    void tx;
    return Promise.resolve(ok(this.snapshots.get(intakeRunId) ?? null));
  }

  addSource(tx: Tx, row: IntakeSourceRow): Promise<Result<void>> {
    void tx;
    const rows = this.sources.get(row.intakeRunId) ?? [];
    rows.push(row);
    this.sources.set(row.intakeRunId, rows);
    return Promise.resolve(ok(undefined));
  }

  listSources(tx: Tx, intakeRunId: string): Promise<Result<readonly IntakeSourceRow[]>> {
    void tx;
    return Promise.resolve(ok([...(this.sources.get(intakeRunId) ?? [])]));
  }

  saveQuestions(
    tx: Tx,
    intakeRunId: string,
    round: number,
    qs: readonly QuestionWithTopic[],
  ): Promise<Result<void>> {
    void tx;
    const byId = this.questions.get(intakeRunId) ?? new Map<string, StoredQuestion>();
    for (const question of qs) {
      byId.set(question.id, { ...question, round });
    }
    this.questions.set(intakeRunId, byId);
    return Promise.resolve(ok(undefined));
  }

  listQuestions(tx: Tx, intakeRunId: string): Promise<Result<readonly StoredQuestion[]>> {
    void tx;
    return Promise.resolve(ok([...(this.questions.get(intakeRunId)?.values() ?? [])]));
  }

  saveDossier(
    tx: Tx,
    intakeRunId: string,
    dossier: IntakeDossier,
    hash: string,
  ): Promise<Result<void>> {
    void tx;
    this.dossiers.set(intakeRunId, { dossier, hash });
    return Promise.resolve(ok(undefined));
  }

  getDossier(tx: Tx, intakeRunId: string): Promise<Result<StoredDossier | null>> {
    void tx;
    return Promise.resolve(ok(this.dossiers.get(intakeRunId) ?? null));
  }

  /** Test hook: rewrites a stored run without version checks. */
  forceRun(row: IntakeRunRow): void {
    this.runs.set(row.id, row);
  }
}

export class InMemoryIntakeToolRepository implements IntakeToolRepository {
  private readonly rows = new Map<string, IntakeToolRow>();

  seed(row: IntakeToolRow): void {
    this.rows.set(row.id, row);
  }

  list(tx: Tx, projectId: string): Promise<Result<readonly IntakeToolRow[]>> {
    void tx;
    return Promise.resolve(
      ok([...this.rows.values()].filter((row) => row.projectId === projectId)),
    );
  }

  get(tx: Tx, id: string): Promise<Result<IntakeToolRow | null>> {
    void tx;
    return Promise.resolve(ok(this.rows.get(id) ?? null));
  }

  upsertSuggested(tx: Tx, row: IntakeToolRow): Promise<Result<void>> {
    void tx;
    const existing = [...this.rows.values()].find(
      (entry) =>
        entry.projectId === row.projectId && entry.server === row.server && entry.tool === row.tool,
    );
    if (existing === undefined) {
      this.rows.set(row.id, row);
    } else {
      this.rows.set(existing.id, { ...existing, lastSeenAt: row.lastSeenAt });
    }
    return Promise.resolve(ok(undefined));
  }

  decide(tx: Tx, id: string, status: 'approved' | 'denied', at: Iso8601): Promise<Result<void>> {
    void tx;
    const row = this.rows.get(id);
    if (row === undefined) {
      return Promise.resolve(err(appError('not_found', 'intake tool not found')));
    }
    this.rows.set(id, { ...row, status, lastSeenAt: at });
    return Promise.resolve(ok(undefined));
  }

  approvedFor(tx: Tx, projectId: string): Promise<Result<readonly IntakeToolEntry[]>> {
    void tx;
    const entries = [...this.rows.values()]
      .filter((row) => row.projectId === projectId && row.status === 'approved')
      .map((row) => ({
        server: row.server,
        tool: row.tool,
        capability: row.capability,
        status: row.status,
        profileKey: row.projectId,
      }));
    return Promise.resolve(ok(entries));
  }
}

export class FakeMcpToolDiscovery implements McpToolDiscovery {
  private raw: unknown = [];

  setOutput(raw: unknown): void {
    this.raw = raw;
  }

  listTools(projectId: string): Promise<Result<unknown>> {
    void projectId;
    return Promise.resolve(ok(this.raw));
  }
}

export class FakeEcosystemLockfile implements EcosystemLockfile {
  private tools: readonly { server: string; tool: string }[] = [];

  setLocked(tools: readonly { server: string; tool: string }[]): void {
    this.tools = tools;
  }

  lockedTools(projectId: string): Promise<Result<readonly { server: string; tool: string }[]>> {
    void projectId;
    return Promise.resolve(ok(this.tools));
  }
}

type TurnInput = Parameters<AgentTurns['run']>[0];
type TurnResponder = (input: TurnInput) => Result<AgentTurnOutput>;

export function defaultResearchOutput(ticketKey: string): IntakeResearchOutput {
  const ref = `ticket:${ticketKey}`;
  return {
    spec: {
      flavour: 'standard',
      status: 'refreshed',
      sections: { summary: { text: 'Add the requested behaviour.', sources: [ref] } },
    },
    facts: [
      {
        id: 'fact-1',
        claim: 'The ticket asks for the behaviour.',
        type: 'product-intent',
        confidence: 'supported',
        sources: [ref],
      },
    ],
    conflicts: [],
    relatedWork: [],
    gaps: [],
    recommendation: { workKind: 'feature', profiles: [], repos: [] },
    questions: [],
    escalations: [],
    checklistAnswered: true,
  };
}

/** Scriptable agent runtime; responders are chosen by prompt role. */
export class FakeAgentTurns implements AgentTurns {
  readonly calls: TurnInput[] = [];
  private inFlight = 0;
  private peak = 0;
  private readonly responders = new Map<string, TurnResponder>();

  get maxConcurrent(): number {
    return this.peak;
  }

  respond(role: TurnInput['prompt']['role'], responder: TurnResponder): void {
    this.responders.set(role, responder);
  }

  async run(input: TurnInput): Promise<Result<AgentTurnOutput>> {
    this.calls.push(input);
    this.inFlight += 1;
    this.peak = Math.max(this.peak, this.inFlight);
    await Promise.resolve();
    try {
      const responder = this.responders.get(input.prompt.role) ?? defaultResponder;
      return responder(input);
    } finally {
      this.inFlight -= 1;
    }
  }
}

function contextRecord(input: TurnInput): Record<string, unknown> {
  return typeof input.prompt.context === 'object' && input.prompt.context !== null
    ? (input.prompt.context as Record<string, unknown>)
    : {};
}

function text(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function defaultResponder(input: TurnInput): Result<AgentTurnOutput> {
  const context = contextRecord(input);
  switch (input.prompt.role) {
    case 'intake-researcher':
      return ok({
        output: defaultResearchOutput(text(context['ticketKey'], 'UNKNOWN')),
        toolCalls: [],
        minutes: 1,
      });
    case 'intake-clarifier':
      return ok({
        output: { facts: [], conflicts: [], questions: [], escalations: [] },
        toolCalls: [],
        minutes: 1,
      });
    case 'orchestrator': {
      const template = context['template'] as WorkflowTemplate;
      const dossier = context['dossier'] as IntakeDossier;
      return ok({
        output: {
          planId: 'agent-plan',
          workItem: dossier.workItem,
          profile: template.profile,
          variant: text(context['variant'], 'balanced'),
          intake: {
            id: dossier.intakeId,
            origin: dossier.origin,
            depth: dossier.depth,
            dossierHash: dossier.hash,
            openBlockingQuestions: 0,
            assumptions: [],
          },
          steps: template.steps,
          expectedPrs: template.expectedPrs,
          prEdges: template.prEdges,
          policyBundleHash: text(context['policyBundleHash'], `sha256:${'0'.repeat(64)}`),
          risks: [],
          questions: [],
          estimate: { minutes: template.estimateMinutes, cursorUsage: template.cursorUsage },
        },
        toolCalls: [],
        minutes: 1,
      });
    }
  }
}

export class FakeKnowledgeLookup implements KnowledgeLookup {
  hits: readonly KnowledgeHit[] = [];
  watermarkValue = 1;
  readonly lookups: { keys: readonly string[]; codeAreas: readonly string[] }[] = [];
  readonly decisions: { intakeRunId: string; question: string; answer: string }[] = [];

  lookup(
    ctx: UseCaseContext,
    input: { keys: readonly string[]; codeAreas: readonly string[] },
  ): Promise<Result<readonly KnowledgeHit[]>> {
    void ctx;
    this.lookups.push(input);
    return Promise.resolve(ok(this.hits));
  }

  proposeDecision(
    ctx: UseCaseContext,
    input: { intakeRunId: string; question: string; answer: string },
  ): Promise<Result<{ proposalId: string }>> {
    void ctx;
    this.decisions.push(input);
    return Promise.resolve(ok({ proposalId: `proposal-${this.decisions.length}` }));
  }

  watermark(ctx: UseCaseContext): Promise<Result<number>> {
    void ctx;
    return Promise.resolve(ok(this.watermarkValue));
  }
}

export class FakeIntakePrLookup implements IntakePrLookup {
  refs: readonly PrRef[] = [];

  mentioning(
    ctx: UseCaseContext,
    key: string,
    likelyPaths: readonly string[],
  ): Promise<Result<readonly PrRef[]>> {
    void ctx;
    void key;
    void likelyPaths;
    return Promise.resolve(ok(this.refs));
  }
}

export class FakeCodeSearch implements CodeSearch {
  hits: readonly CodeHit[] = [];
  repoShas: Readonly<Record<string, string>> = { 'acme/app': FAKE_REPO_SHA };

  resolveAnchors(
    ctx: UseCaseContext,
    input: { keys: readonly string[] },
  ): Promise<Result<{ hits: readonly CodeHit[]; repoShas: Readonly<Record<string, string>> }>> {
    void ctx;
    void input;
    return Promise.resolve(ok({ hits: this.hits, repoShas: this.repoShas }));
  }
}

export class FakeOutboxDrafts implements OutboxDrafts {
  readonly drafts: {
    channel: 'ticket_comment' | 'slack_outbox';
    to: string;
    body: string;
    intakeRunId: string;
  }[] = [];

  draft(
    ctx: UseCaseContext,
    input: {
      channel: 'ticket_comment' | 'slack_outbox';
      to: string;
      body: string;
      intakeRunId: string;
    },
  ): Promise<Result<{ draftId: string }>> {
    void ctx;
    this.drafts.push(input);
    return Promise.resolve(ok({ draftId: `draft-${this.drafts.length}` }));
  }
}

export class FakeTicketLookup implements TicketLookup {
  confirmation: { approvalId: string; specHash: string } | null = null;

  publishConfirmation(
    ctx: UseCaseContext,
    issueKey: string,
  ): Promise<Result<{ approvalId: string; specHash: string } | null>> {
    void ctx;
    void issueKey;
    return Promise.resolve(ok(this.confirmation));
  }
}

export class FakeEvalCaseProposals implements EvalCaseProposals {
  readonly proposals: { intakeRunId: string; questionId: string }[] = [];

  proposeClarifierCase(
    ctx: UseCaseContext,
    input: { intakeRunId: string; questionId: string },
  ): Promise<Result<void>> {
    void ctx;
    this.proposals.push(input);
    return Promise.resolve(ok(undefined));
  }
}

export class InMemoryPlanRepository implements PlanRepository {
  private readonly rows = new Map<string, StoredPlan>();

  all(): readonly StoredPlan[] {
    return [...this.rows.values()];
  }

  insert(tx: Tx, plan: StoredPlan): Promise<Result<void>> {
    void tx;
    this.rows.set(plan.planId, plan);
    return Promise.resolve(ok(undefined));
  }

  get(tx: Tx, id: string): Promise<Result<StoredPlan | null>> {
    void tx;
    return Promise.resolve(ok(this.rows.get(id) ?? null));
  }

  latestForWorkItem(tx: Tx, workItemId: string): Promise<Result<StoredPlan | null>> {
    void tx;
    const rows = [...this.rows.values()].filter((row) => row.workItemId === workItemId);
    return Promise.resolve(ok(rows[rows.length - 1] ?? null));
  }

  listForWorkItem(tx: Tx, workItemId: string): Promise<Result<readonly StoredPlan[]>> {
    void tx;
    return Promise.resolve(
      ok([...this.rows.values()].filter((row) => row.workItemId === workItemId)),
    );
  }

  listOpenForIntake(tx: Tx, intakeRunId: string): Promise<Result<readonly StoredPlan[]>> {
    void tx;
    return Promise.resolve(
      ok(
        [...this.rows.values()].filter(
          (row) =>
            row.intakeRunId === intakeRunId &&
            (row.status === 'proposed' || row.status === 'approved'),
        ),
      ),
    );
  }

  update(tx: Tx, plan: StoredPlan, expectedVersion: number): Promise<Result<void>> {
    void tx;
    const current = this.rows.get(plan.planId);
    if (current === undefined) {
      return Promise.resolve(err(appError('not_found', 'plan not found')));
    }
    if (current.version !== expectedVersion) {
      return Promise.resolve(err(appError('conflict', 'plan changed concurrently')));
    }
    this.rows.set(plan.planId, plan);
    return Promise.resolve(ok(undefined));
  }
}

export class InMemoryAgentRequestRepository implements AgentRequestRepository {
  private readonly rows = new Map<string, AgentRequestRow>();

  all(): readonly AgentRequestRow[] {
    return [...this.rows.values()];
  }

  insert(tx: Tx, row: AgentRequestRow): Promise<Result<void>> {
    void tx;
    this.rows.set(row.id, row);
    return Promise.resolve(ok(undefined));
  }

  forWorkItem(
    tx: Tx,
    workItemId: string,
    projectId: string,
  ): Promise<Result<readonly AgentRequestRow[]>> {
    void tx;
    return Promise.resolve(
      ok(
        [...this.rows.values()].filter(
          (row) => row.workItemId === workItemId && row.projectId === projectId,
        ),
      ),
    );
  }

  recordWaiver(tx: Tx, id: string, planId: string, reason: string): Promise<Result<void>> {
    void tx;
    const row = this.rows.get(id);
    if (row === undefined) {
      return Promise.resolve(err(appError('not_found', 'agent request not found')));
    }
    this.rows.set(id, { ...row, waivedByPlanId: planId, waiverReason: reason });
    return Promise.resolve(ok(undefined));
  }
}

export const DEFAULT_TEMPLATE: WorkflowTemplate = {
  key: 'standard',
  profile: 'default',
  steps: [
    {
      id: 'implement',
      role: 'Implementer',
      blueprint: 'implementer@1',
      modelClass: 'fast-coder',
      dependsOn: [],
    },
    {
      id: 'review',
      role: 'Reviewer',
      blueprint: 'reviewer@1',
      modelClass: 'reviewer',
      dependsOn: ['implement'],
    },
  ],
  mandatoryGates: ['review'],
  expectedPrs: [],
  prEdges: [],
  estimateMinutes: 60,
  cursorUsage: 'medium',
  budgetLimitMinutes: 240,
  maxConcurrent: 2,
};

export class FakeDiscoveryLookup implements DiscoveryLookup {
  cards: readonly RosterCard[] = [];
  installed: readonly InstalledAgentInput[] = [
    { agentKey: 'implementer', status: 'trusted' },
    { agentKey: 'reviewer', status: 'trusted' },
  ];
  readonly rosterRequests: Parameters<DiscoveryLookup['rosterCards']>[1][] = [];

  rosterCards(
    ctx: UseCaseContext,
    input: Parameters<DiscoveryLookup['rosterCards']>[1],
  ): Promise<Result<readonly RosterCard[]>> {
    void ctx;
    this.rosterRequests.push(input);
    return Promise.resolve(ok(this.cards));
  }

  installedAgents(
    ctx: UseCaseContext,
    projectId: string,
  ): Promise<Result<readonly InstalledAgentInput[]>> {
    void ctx;
    void projectId;
    return Promise.resolve(ok(this.installed));
  }
}

export class FakeBlueprintLookup implements BlueprintLookup {
  current: WorkflowTemplate = DEFAULT_TEMPLATE;
  readonly requests: { flavour?: string; workKind?: string }[] = [];

  template(
    ctx: UseCaseContext,
    input: { flavour?: string; workKind?: string },
  ): Promise<Result<WorkflowTemplate>> {
    void ctx;
    this.requests.push(input);
    return Promise.resolve(ok(this.current));
  }
}

export class FakePolicyLookup implements PolicyLookup {
  hash = hashPayload({ policy: 'bundle' });

  bundleHash(ctx: UseCaseContext, projectId: string): Promise<Result<string>> {
    void ctx;
    void projectId;
    return Promise.resolve(ok(this.hash));
  }
}

export class FakePrGraphLookup implements PrGraphLookup {
  snapshot: PrGraphSnapshot = { edges: [] };

  graph(ctx: UseCaseContext, workItemId: string): Promise<Result<PrGraphSnapshot>> {
    void ctx;
    void workItemId;
    return Promise.resolve(ok(this.snapshot));
  }
}

export const FAKE_START = new Date('2026-03-01T09:00:00.000Z');

export const FAKE_CTX: UseCaseContext = {
  actor: 'person.owner',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

export class MutableClock implements Clock {
  private current = new Date(FAKE_START);

  now(): Date {
    return new Date(this.current);
  }

  advanceMinutes(minutes: number): void {
    this.current = new Date(this.current.getTime() + minutes * 60_000);
  }
}

export type IntakeHarnessOptions = {
  readonly toggles?: Partial<Record<ToggleKey, ToggleMode>>;
  readonly settings?: Partial<{ [K in SettingKey]: SettingValue<K> }>;
};

export type SeedItemInput = {
  readonly id?: string;
  readonly key?: string;
  readonly origin?: 'studio' | 'imported';
  readonly readiness?: WorkItemReadiness;
  readonly snapshot?: Parameters<FakeTicketReader['seedIssue']>[1]['snapshot'];
};

export type IntakeHarness = {
  readonly ctx: UseCaseContext;
  readonly clock: MutableClock;
  readonly deps: AppDeps;
  readonly events: RecordingEventSink;
  readonly uow: InMemoryUnitOfWork;
  readonly workItems: InMemoryWorkItemRepository;
  readonly tickets: FakeTicketReader;
  readonly approvals: HashBoundApprovalGate;
  readonly intake: InMemoryIntakeRepository;
  readonly tools: InMemoryIntakeToolRepository;
  readonly discovery: FakeMcpToolDiscovery;
  readonly lockfile: FakeEcosystemLockfile;
  readonly turns: FakeAgentTurns;
  readonly knowledge: FakeKnowledgeLookup;
  readonly prs: FakeIntakePrLookup;
  readonly code: FakeCodeSearch;
  readonly outbox: FakeOutboxDrafts;
  readonly evalCases: FakeEvalCaseProposals;
  readonly ticketLookup: FakeTicketLookup;
  readonly plans: InMemoryPlanRepository;
  readonly requests: InMemoryAgentRequestRepository;
  readonly roster: FakeDiscoveryLookup;
  readonly blueprints: FakeBlueprintLookup;
  readonly policy: FakePolicyLookup;
  readonly prGraph: FakePrGraphLookup;
  readonly intakePorts: IntakePorts;
  readonly orchestratorPorts: OrchestratorPorts;
  readonly intakeService: IntakeService;
  readonly toolService: IntakeToolService;
  readonly orchestrator: OrchestratorService;
  readonly seedItem: (input?: SeedItemInput) => Promise<WorkItem>;
};

/** Wires every intake and orchestration fake behind the real services. */
export function buildIntakeHarness(options: IntakeHarnessOptions = {}): IntakeHarness {
  const clock = new MutableClock();
  let counter = 0;
  const ids = {
    next: (): string => {
      counter += 1;
      return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
    },
  };
  const events = new RecordingEventSink();
  const uow = new InMemoryUnitOfWork();
  const deps: AppDeps = {
    clock,
    ids,
    uow,
    events,
    toggles: new StaticToggles(options.toggles ?? {}),
    settings: new StaticSettings(options.settings ?? {}),
    logger: newRecordingLogger(),
  };
  const workItems = new InMemoryWorkItemRepository();
  const tickets = new FakeTicketReader();
  const approvals = new HashBoundApprovalGate(clock);
  const intake = new InMemoryIntakeRepository();
  const tools = new InMemoryIntakeToolRepository();
  const discovery = new FakeMcpToolDiscovery();
  const lockfile = new FakeEcosystemLockfile();
  const turns = new FakeAgentTurns();
  const knowledge = new FakeKnowledgeLookup();
  const prs = new FakeIntakePrLookup();
  const code = new FakeCodeSearch();
  const outbox = new FakeOutboxDrafts();
  const evalCases = new FakeEvalCaseProposals();
  const ticketLookup = new FakeTicketLookup();
  const intakePorts: IntakePorts = {
    intake,
    tools,
    discovery,
    lockfile,
    tickets,
    ticketLookup,
    turns,
    knowledge,
    prs,
    code,
    outbox,
    evalCases,
    workItems,
    approvals,
  };
  const plans = new InMemoryPlanRepository();
  const requests = new InMemoryAgentRequestRepository();
  const roster = new FakeDiscoveryLookup();
  const blueprints = new FakeBlueprintLookup();
  const policy = new FakePolicyLookup();
  const prGraph = new FakePrGraphLookup();
  const orchestratorPorts: OrchestratorPorts = {
    plans,
    requests,
    discovery: roster,
    blueprints,
    policy,
    prGraph,
    intake,
    turns,
    workItems,
    approvals,
  };

  async function seedItem(input: SeedItemInput = {}): Promise<WorkItem> {
    const key = input.key ?? 'ABC-1';
    tickets.seedIssue(key, {
      title: 'Add the thing',
      ...(input.snapshot === undefined ? {} : { snapshot: input.snapshot }),
    });
    const created = createWorkItem(
      {
        kind: 'ticket',
        provider: 'local_md',
        id: input.id ?? `item-${key}`,
        workspaceId: FAKE_CTX.workspaceId,
        origin: input.origin ?? 'imported',
        externalKey: key,
        importedVia: input.origin === 'studio' ? null : 'key',
        title: 'Add the thing',
        readiness: input.readiness ?? { definitionOfReady: 'passes', missing: [], blocking: [] },
      },
      {},
      clock,
      FAKE_CTX.actor,
    );
    if (!created.ok) {
      throw new Error(created.error.message);
    }
    await uow.run((tx) => workItems.save(tx, created.value.item));
    return created.value.item;
  }

  return {
    ctx: FAKE_CTX,
    clock,
    deps,
    events,
    uow,
    workItems,
    tickets,
    approvals,
    intake,
    tools,
    discovery,
    lockfile,
    turns,
    knowledge,
    prs,
    code,
    outbox,
    evalCases,
    ticketLookup,
    plans,
    requests,
    roster,
    blueprints,
    policy,
    prGraph,
    intakePorts,
    orchestratorPorts,
    intakeService: new IntakeService(deps, intakePorts),
    toolService: new IntakeToolService(deps, intakePorts),
    orchestrator: new OrchestratorService(deps, orchestratorPorts),
    seedItem,
  };
}
