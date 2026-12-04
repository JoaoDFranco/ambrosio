// SPDX-License-Identifier: Apache-2.0
// Shared wiring for the invariant suite. Every service is the real application service; only
// ports are in-memory fakes. The real approval service is the gate for every external write, so
// no test can pass through a gate that accepts anything.

import { SecretValue, type SecretStore } from '@ambrosio/adapters/secrets';
import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import {
  ApprovalService,
  ExportService,
  OutboxService,
  SqlService,
  slackDestinationBinding,
  type ApprovalPreview,
  type ApprovalRecord,
  type ApprovalRepository,
  type ContentScanner,
  type PersistedApprovalToken,
  type SqlDrafter,
  type VerifiedQuerySink,
} from '@ambrosio/app-platform';
import {
  FakeExportRepository,
  FakeExportSource,
  FakeExportWriter,
  FakeIdentifierScanner,
  FakeImportReader,
  FakeImportSink,
} from '@ambrosio/app-platform/testing';
import {
  FakeSlackPoster,
  FakeSqlExecutor,
  InMemoryApprovalRepository,
  InMemoryOutboxRepository,
  InMemorySqlQueryRepository,
  fixedSharedStatus,
} from '@ambrosio/app-platform/testing';
import {
  IntakeService,
  OrchestratorService,
  RunService,
  WorktreeService,
} from '@ambrosio/app-work';
import {
  buildIntakeHarness,
  buildRunHarness,
  type IntakeHarness,
  type RunHarness,
} from '@ambrosio/app-work/testing';
import { ExactAcceptService, KnowledgeService } from '@ambrosio/app-knowledge';
import {
  acceptApprovalPayload,
  buildContextHarness,
  buildKnowledgeHarness,
  type ContextHarness,
  type KnowledgeHarness,
} from '@ambrosio/app-knowledge/testing';
import {
  POSTED_REVIEW_BODY,
  ReviewService,
  type BagSignals,
  type FixerLauncher,
  type GitHubPort,
  type LensRequest,
  type ReviewAgents,
  type ReviewBundle,
  type ReviewBundleSource,
  type ReviewRepository,
  type StoredFinding,
  type StoredReview,
  type StoredReviewInstruction,
} from '@ambrosio/app-reviews';
import {
  TicketPublishService,
  type PreparedPublish,
  type PublishOutcome,
} from '@ambrosio/app-tickets';
import {
  FakeTicketProvider,
  FakeTicketRenderer,
  InMemoryTicketDraftRepository,
  InMemoryTicketLinkRepository,
  InMemoryTicketOperationRepository,
  InMemoryTicketSpecVersionRepository,
  RecordingBoardDefaultSink,
  StaticFlavourSource,
} from '@ambrosio/app-tickets/testing';
import type { SqlTarget } from '@ambrosio/domain-platform';
import type { ProposalV2 } from '@ambrosio/schemas';
import type { PlanPlacementChoice } from '@ambrosio/domain-tickets';
import {
  appError,
  err,
  hashPayload,
  ok,
  type AppError,
  type Clock,
  type IdGenerator,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import {
  LOCKED_POLICY_KEYS,
  TOGGLES,
  isLockedToggle,
  type ApprovalAction,
  type ApprovalBinding,
  type PostedReviewPayload,
  type ReviewFinding,
  type LockedPolicyKey,
  type SettingKey,
  type SettingValue,
  type TicketFlavour,
  type TicketSpec,
  type ToggleKey,
  type ToggleMode,
} from '@ambrosio/schemas';

export const INVARIANT_WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';
export const INVARIANT_REQUEST_ID = '33333333-3333-4333-8333-333333333333';
export const INVARIANT_ACTOR = 'person.reviewer';
export const TICKET_DESTINATION = 'local_md:DEMO';
export const SLACK_ALLOWLIST = [
  { type: 'channel' as const, to: 'C-internal' },
  { type: 'dm' as const, to: 'self' },
] as const;

/** Deterministic clock that only moves when a test advances it. */
export class FakeClock implements Clock {
  private current: Date;

  constructor(start: string = '2026-01-15T12:00:00.000Z') {
    this.current = new Date(start);
  }

  now(): Date {
    return new Date(this.current.getTime());
  }

  advance(delta: { readonly seconds?: number; readonly minutes?: number }): void {
    const ms = (delta.seconds ?? 0) * 1_000 + (delta.minutes ?? 0) * 60_000;
    this.current = new Date(this.current.getTime() + ms);
  }
}

/** Uuid-shaped ids that count up from one. */
export class SequentialIdGenerator implements IdGenerator {
  private counter = 0;

  next(): string {
    this.counter += 1;
    return `00000000-0000-4000-8000-${String(this.counter).padStart(12, '0')}`;
  }
}

export type HarnessOverrides = {
  readonly toggles?: Partial<Record<ToggleKey, ToggleMode>>;
  readonly settings?: Partial<{ [K in SettingKey]: SettingValue<K> }>;
  /** Locked policy keys cannot be overridden; any entry here makes the harness throw. */
  readonly policies?: Partial<Record<LockedPolicyKey, boolean>>;
};

/** Throws when an override tries to change a locked toggle or a locked policy key. */
export function assertOverridesAllowed(overrides: HarnessOverrides): void {
  for (const key of Object.keys(overrides.toggles ?? {})) {
    if (!Object.hasOwn(TOGGLES, key)) {
      throw new Error(`unknown toggle ${key}`);
    }
    if (isLockedToggle(key as ToggleKey)) {
      throw new Error(`locked toggle ${key} cannot be overridden`);
    }
  }
  for (const key of Object.keys(overrides.policies ?? {})) {
    if ((LOCKED_POLICY_KEYS as readonly string[]).includes(key)) {
      throw new Error(`locked policy ${key} cannot be overridden`);
    }
    throw new Error(`unknown policy ${key}`);
  }
}

export type KeychainFake = SecretStore & {
  setReachable(reachable: boolean): void;
  seed(name: string, value: string): void;
  readonly reads: string[];
};

function createKeychainFake(): KeychainFake {
  const values = new Map<string, string>();
  const reads: string[] = [];
  let reachable = true;
  const unavailable = <T>(): Result<T> =>
    err(appError('unavailable', 'the keychain is not reachable'));
  return {
    reads,
    setReachable: (next) => {
      reachable = next;
    },
    seed: (name, value) => {
      values.set(name, value);
    },
    get: (name) => {
      reads.push(name);
      if (!reachable) {
        return Promise.resolve(unavailable());
      }
      const value = values.get(name);
      return Promise.resolve(ok(value === undefined ? null : new SecretValue(value)));
    },
    has: (name) => Promise.resolve(reachable ? ok(values.has(name)) : unavailable<boolean>()),
    set: (name, value) => {
      if (!reachable) {
        return Promise.resolve(unavailable<void>());
      }
      values.set(name, value);
      return Promise.resolve(ok(undefined));
    },
    delete: (name) => {
      if (!reachable) {
        return Promise.resolve(unavailable<void>());
      }
      values.delete(name);
      return Promise.resolve(ok(undefined));
    },
  };
}

export type TicketSet = {
  readonly provider: FakeTicketProvider;
  readonly drafts: InMemoryTicketDraftRepository;
  readonly operations: InMemoryTicketOperationRepository;
  readonly links: InMemoryTicketLinkRepository;
  readonly publish: TicketPublishService;
  seedDraft(id: string, title?: string): string;
  prepare(draftId: string, placement?: PlanPlacementChoice): Promise<ReadyPublish>;
};

export type ReadyPublish = Extract<PreparedPublish, { kind: 'ready' }>;

export type ScanCounts = {
  secrets: number;
  pii: number;
  customerIds: number;
  peopleAssessment: number;
};

export type OutboxSet = {
  /** Findings the content scanner reports for every draft; all zero by default. */
  readonly scan: ScanCounts;
  readonly service: OutboxService;
  readonly poster: FakeSlackPoster;
  readonly repository: InMemoryOutboxRepository;
};

export type SqlSet = {
  readonly service: SqlService;
  readonly executor: FakeSqlExecutor;
  readonly repository: InMemorySqlQueryRepository;
  readonly verified: { readonly proposals: { question: string; sql: string; target: string }[] };
};

export type KnowledgeSet = {
  readonly h: KnowledgeHarness;
  readonly accept: ExactAcceptService;
  readonly service: KnowledgeService;
  readonly approvals: ApprovalService;
  /** Issues a real approval bound to exactly these proposals and returns its id. */
  approve(proposals: readonly ProposalV2[]): Promise<string>;
};

export const REVIEW_HEAD = 'a'.repeat(40);
export const REVIEW_NEW_HEAD = 'b'.repeat(40);
export const REVIEW_POLICY_HASH = `sha256:${'c'.repeat(64)}`;
export const REVIEW_PR_ID = 'pr-1';

export type ReviewSet = {
  readonly service: ReviewService;
  readonly repository: InMemoryReviews;
  readonly github: RecordingGitHub;
  readonly lensRequests: LensRequest[];
  /** Seeds a completed review on the current head with one verified finding. */
  seedReviewWithFinding(): Promise<{
    readonly review: StoredReview;
    readonly finding: StoredFinding;
  }>;
  /** Moves the pull request head the bundle source reports. */
  moveHead(headSha: string): void;
  /** The exact payload the service posts for a finding selection. */
  postedPayload(headSha: string, findings: readonly StoredFinding[]): PostedReviewPayload;
};

export type WorkSet = {
  readonly h: IntakeHarness;
  readonly approvals: ApprovalService;
  readonly intake: IntakeService;
  readonly orchestrator: OrchestratorService;
  /** Issues a real approval for confirming the dossier of a started intake. */
  confirmApproval(dossier: { readonly spec: unknown; readonly hash: string }): Promise<string>;
  /** Issues a real approval bound to the plan hash. */
  planApproval(planHash: string): Promise<string>;
};

export type RunSet = RunHarness & {
  /** The approval service the run services receive as their approval port. */
  readonly approvals: ApprovalService;
};

export type ExportSet = {
  readonly service: ExportService;
  readonly source: FakeExportSource;
  readonly writer: FakeExportWriter;
  readonly repository: FakeExportRepository;
};

export type InvariantHarness = {
  readonly clock: FakeClock;
  readonly ids: SequentialIdGenerator;
  readonly events: RecordingEventSink;
  readonly uow: InMemoryUnitOfWork;
  readonly toggles: StaticToggles;
  readonly settings: StaticSettings;
  readonly deps: AppDeps;
  readonly ctx: UseCaseContext;
  readonly keychain: KeychainFake;
  readonly approvals: ApprovalService;
  /** Captures and restores every approval row, so a rolled back transaction un-consumes tokens. */
  readonly approvalStore: { snapshot(): () => void };
  readonly overrides: HarnessOverrides;
  readonly tickets: TicketSet;
  readonly outbox: OutboxSet;
  readonly sql: SqlSet;
  readonly reviews: ReviewSet;
  readonly exports: ExportSet;
  /** Intake and planning services gated by the real approval service. */
  work(): WorkSet;
  /** Run services over the shared toggles, gated by the real approval service. */
  runs(): RunSet;
  /** Knowledge services whose accept path is gated by the real approval service. */
  knowledge(): KnowledgeSet;
  /** Retrieval and context compilation over the shared toggles. */
  contexts(): ContextHarness;
  /** Issues a single-use approval through the real approval service and returns its id. */
  issueApproval(
    action: ApprovalAction,
    payload: unknown,
    binding?: ApprovalBinding,
  ): Promise<string>;
  /** Event types recorded so far, in order. */
  eventTypes(): readonly string[];
  /** Publishes a prepared plan with a freshly issued, correctly bound approval. */
  publishReady(
    draftId: string,
    ready: ReadyPublish,
    placement?: PlanPlacementChoice,
  ): Promise<Result<PublishOutcome>>;
};

const ITERATION: PlanPlacementChoice = { kind: 'iteration', iterationId: 'it-1' };

function taskFlavour(): TicketFlavour {
  return {
    apiVersion: 'ambrosio/v1',
    kind: 'TicketFlavour',
    metadata: { key: 'core/task', version: '1.0.0', description: 'Task flavour' },
    spec: {
      target: { kind: 'Task', board: { id: 'b1' }, iteration: { allowBacklog: true } },
      title: { style: 'imperative', maxLength: 120 },
      sections: [{ key: 'goal', heading: 'Goal', required: false, format: 'paragraph' }],
      rules: [],
      writer: { blueprint: 'ticket-writer', exemplars: [] },
      workflow: 'feature-task',
    },
  };
}

/** Builds the invariant harness. Toggles default to the registry defaults. */
/**
 * The in-memory approval repository with a snapshot, so units of work that restore their stores on
 * failure also restore consumed approvals, as a database transaction would.
 */
class RestorableApprovalRepository implements ApprovalRepository {
  private rows = new Map<string, ApprovalRecord>();

  insert(_tx: Tx, token: PersistedApprovalToken, preview: ApprovalPreview): Promise<void> {
    this.rows.set(token.id, { token, preview });
    return Promise.resolve();
  }

  findById(_tx: Tx, id: string): Promise<ApprovalRecord | null> {
    return Promise.resolve(this.rows.get(id) ?? null);
  }

  findForUpdate(tx: Tx, id: string): Promise<ApprovalRecord | null> {
    return this.findById(tx, id);
  }

  markConsumed(_tx: Tx, id: string, consumedAt: Iso8601): Promise<boolean> {
    const row = this.rows.get(id);
    if (row === undefined || row.token.status !== 'issued') {
      return Promise.resolve(false);
    }
    this.rows.set(id, { ...row, token: { ...row.token, status: 'consumed', consumedAt } });
    return Promise.resolve(true);
  }

  markExpired(_tx: Tx, id: string): Promise<void> {
    const row = this.rows.get(id);
    if (row !== undefined && row.token.status === 'issued') {
      this.rows.set(id, { ...row, token: { ...row.token, status: 'expired' } });
    }
    return Promise.resolve();
  }

  snapshot(): () => void {
    const captured = new Map(this.rows);
    return () => {
      this.rows = new Map(captured);
    };
  }
}

export function createInvariantHarness(overrides: HarnessOverrides = {}): InvariantHarness {
  assertOverridesAllowed(overrides);
  const clock = new FakeClock();
  const ids = new SequentialIdGenerator();
  const events = new RecordingEventSink();
  const uow = new InMemoryUnitOfWork();
  const toggles = new StaticToggles(overrides.toggles ?? {});
  const settings = new StaticSettings(overrides.settings ?? {});
  const deps: AppDeps = {
    clock,
    ids,
    uow,
    events,
    toggles,
    settings,
    logger: newRecordingLogger(),
  };
  const ctx: UseCaseContext = {
    actor: INVARIANT_ACTOR,
    workspaceId: INVARIANT_WORKSPACE_ID,
    requestId: INVARIANT_REQUEST_ID,
  };
  const approvalRepository = new RestorableApprovalRepository();
  const approvals = new ApprovalService(deps, { approvals: approvalRepository });
  const keychain = createKeychainFake();

  const issueApproval = async (
    action: ApprovalAction,
    payload: unknown,
    binding: ApprovalBinding = {},
  ): Promise<string> => {
    const issued = await approvals.issue(ctx, { action, payload, binding });
    if (!issued.ok) {
      throw new Error(`approval was not issued: ${issued.error.code}`);
    }
    return issued.value.id;
  };

  const tickets = buildTickets(deps, ctx, approvals);
  const outbox = buildOutbox(deps, approvals);
  const sql = buildSql(deps, approvals);
  const reviews = buildReviews(deps, approvals);
  const exports = buildExports(deps, approvals);

  return {
    clock,
    ids,
    events,
    uow,
    toggles,
    settings,
    deps,
    ctx,
    keychain,
    approvals,
    approvalStore: approvalRepository,
    overrides,
    tickets,
    outbox,
    sql,
    reviews,
    exports,
    work: () => buildWork(overrides),
    runs: () => buildRuns(overrides),
    issueApproval,
    knowledge: () => buildKnowledge(),
    contexts: () => buildContextHarness(overrides.toggles ?? {}),
    eventTypes: () => events.events.map((event) => event.type),
    publishReady: async (draftId, ready, placement = ITERATION) => {
      const approvalId = await issueApproval('ticket.issue.create', ready.payload, {
        destination: TICKET_DESTINATION,
      });
      return tickets.publish.publish(ctx, draftId, {
        approvalId,
        payloadHash: ready.planPayloadHash,
        placement,
      });
    },
  };
}

function buildTickets(deps: AppDeps, ctx: UseCaseContext, approvals: ApprovalService): TicketSet {
  const now = (): Date => deps.clock.now();
  const provider = new FakeTicketProvider({ now });
  provider.addBoard({ id: 'b1', name: 'Team board', kind: 'scrum', containers: ['DEMO'] });
  provider.setIterations('b1', [
    { id: 'it-1', name: 'Iteration 1', state: 'active' },
    { id: 'it-2', name: 'Iteration 2', state: 'future' },
  ]);
  provider.setFieldMap({
    provider: 'local_md',
    container: 'DEMO',
    kind: 'Task',
    fields: [
      { id: 'summary', name: 'Summary', required: true, schemaType: 'title' },
      { id: 'description', name: 'Description', required: true, schemaType: 'body' },
    ],
    fetchedAt: '2026-01-15T11:00:00.000Z',
  });
  const drafts = new InMemoryTicketDraftRepository();
  const operations = new InMemoryTicketOperationRepository();
  const links = new InMemoryTicketLinkRepository();
  const publish = new TicketPublishService(deps, {
    drafts,
    flavours: new StaticFlavourSource([taskFlavour()]),
    renderer: new FakeTicketRenderer(),
    provider,
    boards: provider,
    fieldMaps: provider,
    operations,
    links,
    specVersions: new InMemoryTicketSpecVersionRepository(),
    approvals,
    boardDefaults: new RecordingBoardDefaultSink(),
  });

  const seedDraft = (id: string, title = 'Add streaming support'): string => {
    const spec: TicketSpec = {
      schema: 'ambrosio.ticket/task@1',
      draftId: id,
      origin: 'studio',
      flavour: { key: 'core/task', version: '1.0.0' },
      target: { provider: 'local_md', container: 'DEMO', kind: 'Task' },
      title,
      sections: {},
      references: [],
      classification: 'internal',
    };
    drafts.seed({
      id,
      workspaceId: ctx.workspaceId,
      flavourKey: 'core/task',
      flavourVersion: '1.0.0',
      parentDraftId: null,
      status: 'validated',
      createdBy: ctx.actor,
      createdAt: now(),
      updatedAt: now(),
      spec,
      bodyMd: null,
      providerBody: null,
      validation: {
        flavour: 'core/task',
        specHash: `sha256:${'0'.repeat(64)}`,
        results: [],
        ready: true,
      },
      intent: null,
      links: [],
      unitRefs: [],
      codePointers: [],
      classification: 'internal',
      estimate: null,
      agentSessionId: null,
      parentEpicKey: null,
      ticketSite: 'default',
    });
    return id;
  };

  const prepare = async (
    draftId: string,
    placement: PlanPlacementChoice = ITERATION,
  ): Promise<ReadyPublish> => {
    const prepared = await publish.preparePublish(ctx, draftId, placement);
    if (!prepared.ok || prepared.value.kind !== 'ready') {
      throw new Error('the publish plan was not ready');
    }
    return prepared.value;
  };

  return { provider, drafts, operations, links, publish, seedDraft, prepare };
}

function buildOutbox(deps: AppDeps, approvals: ApprovalService): OutboxSet {
  const repository = new InMemoryOutboxRepository();
  const poster = new FakeSlackPoster();
  const scan: ScanCounts = { secrets: 0, pii: 0, customerIds: 0, peopleAssessment: 0 };
  const scanner: ContentScanner = {
    scan: () =>
      Promise.resolve({
        scan: { secrets: scan.secrets, pii: scan.pii, customerIds: scan.customerIds },
        peopleAssessment: scan.peopleAssessment,
      }),
  };
  const service = new OutboxService(
    deps,
    {
      outbox: repository,
      scanner,
      allowlist: {
        load: () =>
          Promise.resolve({
            allowlist: SLACK_ALLOWLIST,
            sharedStatus: fixedSharedStatus('internal'),
          }),
      },
      poster,
      links: {
        build: (destination) => `slack://open?dest=${slackDestinationBinding(destination)}`,
      },
      approvals,
    },
    { approvalIssuer: approvals },
  );
  return { scan, service, poster, repository };
}

export const SQL_TARGET: SqlTarget = {
  key: 'ambrosio_dev',
  kind: 'non_production',
  allowedTables: ['public.metrics', 'public.runs'],
  maxRows: 100,
  approved: true,
  holdsCustomerData: false,
};

function buildSql(deps: AppDeps, approvals: ApprovalService): SqlSet {
  const executor = new FakeSqlExecutor();
  const repository = new InMemorySqlQueryRepository();
  const proposals: { question: string; sql: string; target: string }[] = [];
  const verified: VerifiedQuerySink = {
    propose: (input) => {
      proposals.push(input);
      return Promise.resolve(ok({ id: '11111111-1111-4111-8111-111111111111' }));
    },
  };
  const drafter: SqlDrafter = {
    draft: (_ctx, input) =>
      Promise.resolve(
        ok(
          input.question.includes('drop')
            ? 'DROP TABLE public.metrics'
            : 'SELECT id FROM public.metrics LIMIT 10',
        ),
      ),
  };
  const service = new SqlService(deps, {
    queries: repository,
    drafter,
    examples: { similar: () => Promise.resolve([]) },
    targets: {
      list: () => [SQL_TARGET],
      resolve: (key) => (key === SQL_TARGET.key ? SQL_TARGET : null),
    },
    executor,
    verified,
    approvals,
  });
  return { service, executor, repository, verified: { proposals } };
}

function buildKnowledge(): KnowledgeSet {
  const h = buildKnowledgeHarness();
  const approvals = new ApprovalService(h.deps, { approvals: new InMemoryApprovalRepository() });
  const accept = new ExactAcceptService(h.deps, {
    review: h.review,
    approvals,
    changesets: h.changesetService,
    units: h.units,
    proposals: h.proposals,
    validate: h.pipeline,
  });
  const service = new KnowledgeService(h.deps, {
    units: h.units,
    proposals: h.proposals,
    mirror: h.mirrorPort,
    accept,
    submitter: h.pipeline,
    rejector: h.rejector,
  });
  return {
    h,
    accept,
    service,
    approvals,
    approve: async (proposals) => {
      const issued = await approvals.issue(h.ctx(), {
        action: 'knowledge.accept',
        payload: acceptApprovalPayload(proposals),
      });
      if (!issued.ok) {
        throw new Error(`approval was not issued: ${issued.error.code}`);
      }
      return issued.value.id;
    },
  };
}

export class InMemoryReviews implements ReviewRepository {
  private readonly reviews = new Map<string, StoredReview>();
  private readonly findings = new Map<string, StoredFinding>();
  private readonly instructions = new Map<string, StoredReviewInstruction>();
  private sequence = 0;

  private nextId(prefix: string): string {
    this.sequence += 1;
    return `${prefix}-${this.sequence}`;
  }

  insertReview(_tx: Tx, review: Omit<StoredReview, 'id' | 'createdAt'>): Promise<StoredReview> {
    const row: StoredReview = {
      ...review,
      id: this.nextId('review'),
      createdAt: new Date('2026-01-15T12:00:00.000Z'),
    };
    this.reviews.set(row.id, row);
    return Promise.resolve(row);
  }

  updateReview(_tx: Tx, reviewId: string, patch: Partial<StoredReview>): Promise<void> {
    const current = this.reviews.get(reviewId);
    if (current !== undefined) {
      this.reviews.set(reviewId, { ...current, ...patch });
    }
    return Promise.resolve();
  }

  findReview(_tx: Tx, reviewId: string): Promise<StoredReview | null> {
    return Promise.resolve(this.reviews.get(reviewId) ?? null);
  }

  listRounds(_tx: Tx, prId: string): Promise<readonly StoredReview[]> {
    return Promise.resolve([...this.reviews.values()].filter((row) => row.prId === prId));
  }

  insertFinding(_tx: Tx, finding: Omit<StoredFinding, 'id'>): Promise<StoredFinding> {
    const row: StoredFinding = { ...finding, id: this.nextId('finding') };
    this.findings.set(row.id, row);
    return Promise.resolve(row);
  }

  updateFinding(_tx: Tx, findingId: string, patch: Partial<StoredFinding>): Promise<void> {
    const current = this.findings.get(findingId);
    if (current !== undefined) {
      this.findings.set(findingId, { ...current, ...patch });
    }
    return Promise.resolve();
  }

  findFinding(_tx: Tx, findingId: string): Promise<StoredFinding | null> {
    return Promise.resolve(this.findings.get(findingId) ?? null);
  }

  listFindings(_tx: Tx, reviewId: string): Promise<readonly StoredFinding[]> {
    return Promise.resolve([...this.findings.values()].filter((row) => row.reviewId === reviewId));
  }

  insertInstruction(
    _tx: Tx,
    instruction: Omit<StoredReviewInstruction, 'id' | 'createdAt'>,
  ): Promise<StoredReviewInstruction> {
    const row: StoredReviewInstruction = {
      ...instruction,
      id: this.nextId('instruction'),
      createdAt: new Date('2026-01-15T12:00:00.000Z'),
    };
    this.instructions.set(row.id, row);
    return Promise.resolve(row);
  }

  listInstructions(_tx: Tx, reviewId: string): Promise<readonly StoredReviewInstruction[]> {
    return Promise.resolve(
      [...this.instructions.values()].filter((row) => row.reviewId === reviewId),
    );
  }

  updateInstruction(
    _tx: Tx,
    instructionId: string,
    patch: Partial<StoredReviewInstruction>,
  ): Promise<void> {
    const current = this.instructions.get(instructionId);
    if (current !== undefined) {
      this.instructions.set(instructionId, { ...current, ...patch });
    }
    return Promise.resolve();
  }

  allFindings(): readonly StoredFinding[] {
    return [...this.findings.values()];
  }
}

/** GitHub port that records every call; its only write is the comment review. */
export class RecordingGitHub implements GitHubPort {
  readonly calls: { readonly method: string; readonly args: readonly unknown[] }[] = [];

  private record(method: string, args: readonly unknown[]): void {
    this.calls.push({ method, args });
  }

  private unavailable<T>(method: string): Promise<Result<T, AppError>> {
    this.record(method, []);
    return Promise.resolve(err(appError('unavailable', `${method} is not used here`)));
  }

  fetchSnapshotBatch(): ReturnType<GitHubPort['fetchSnapshotBatch']> {
    return this.unavailable('fetchSnapshotBatch');
  }

  fetchPr(repo: string, number: number): ReturnType<GitHubPort['fetchPr']> {
    this.record('fetchPr', [repo, number]);
    return Promise.resolve(
      ok({ reviews: [] } as unknown as Awaited<ReturnType<GitHubPort['fetchPr']>> extends {
        value: infer V;
      }
        ? V
        : never),
    );
  }

  listOpenPrs(): ReturnType<GitHubPort['listOpenPrs']> {
    return this.unavailable('listOpenPrs');
  }

  findIssueCommentByMarker(): ReturnType<GitHubPort['findIssueCommentByMarker']> {
    return this.unavailable('findIssueCommentByMarker');
  }

  postIssueComment(): ReturnType<GitHubPort['postIssueComment']> {
    return this.unavailable('postIssueComment');
  }

  addLabel(): ReturnType<GitHubPort['addLabel']> {
    return this.unavailable('addLabel');
  }

  createCommentReview(
    ref: Parameters<GitHubPort['createCommentReview']>[0],
    payload: PostedReviewPayload,
    receipt: Parameters<GitHubPort['createCommentReview']>[2],
  ): ReturnType<GitHubPort['createCommentReview']> {
    this.record('createCommentReview', [ref, payload, receipt]);
    return Promise.resolve(ok({ reviewId: 99 }));
  }

  get reviewPayloads(): readonly PostedReviewPayload[] {
    return this.calls
      .filter((call) => call.method === 'createCommentReview')
      .map((call) => call.args[1] as PostedReviewPayload);
  }
}

function sampleFinding(): ReviewFinding {
  return {
    fingerprint: `sha256:${'f'.repeat(64)}`,
    round: 1,
    headSha: REVIEW_HEAD,
    policyVersion: 'policy@1',
    dimension: 'correctness',
    severity: 'important',
    class: 'logic-error',
    location: { path: 'src/a.ts', startLine: 10, endLine: 12 },
    claim: 'Possible logic issue',
    scenario: 'Inputs are empty and the guard is skipped',
    references: [{ kind: 'ku', ref: 'demo/rule@r1' }],
    status: 'verified',
    humanVerdict: null,
    verifier: { votes: 3, agree: 3, checkedBy: ['reading'] },
  };
}

function buildReviews(deps: AppDeps, approvals: ApprovalService): ReviewSet {
  const repository = new InMemoryReviews();
  const github = new RecordingGitHub();
  const lensRequests: LensRequest[] = [];
  let head = REVIEW_HEAD;
  const bundle = (): ReviewBundle => ({
    prId: REVIEW_PR_ID,
    repo: 'acme/app',
    number: 10,
    headSha: head,
    baseSha: 'd'.repeat(40),
    title: '[DEMO-1] Example change',
    prBody: ['## Summary', '## Test plan', '## Agent Summary', 'Details'].join('\n'),
    policyVersion: 'policy@1',
    diffText: '+const value = 1;\n',
    changedPaths: ['src/a.ts'],
    diffLineCount: 1,
    ciState: { state: 'passing', failing: [] },
    ticketSpec: 'ticket spec text',
    planSummary: 'plan summary',
    runManifest: [{ kind: 'ku', ref: 'demo/rule@r1' }],
    acceptanceCriteria: [{ id: 'ac-1', text: 'behaviour works' }],
    writerSelfAssessment: [{ ruleId: 'rule-a', verdict: 'pass' }],
    reviewerRuleVerdicts: [{ ruleId: 'rule-a', verdict: 'fail' }],
  });
  const bundles: ReviewBundleSource = {
    loadWriterStep: () =>
      Promise.resolve({ policyBundleHash: REVIEW_POLICY_HASH, brainWatermark: 'brain-a' }),
    loadBundle: () => Promise.resolve(bundle()),
    loadRangeDiff: () => Promise.resolve('+incremental change\n'),
  };
  const agents: ReviewAgents = {
    runLens: (request) => {
      lensRequests.push(request);
      return Promise.resolve(ok([] as readonly ReviewFinding[]));
    },
    verify: (finding) =>
      Promise.resolve(
        ok({ votes: 3, agree: 3, checkedBy: finding.verifier?.checkedBy ?? ['reading'] }),
      ),
    explain: () =>
      Promise.resolve(
        ok({
          explainerId: '00000000-0000-4000-8000-000000000001',
          subject: { kind: 'pr' as const, ref: 'acme/app#10' },
          blocks: [{ type: 'paragraph' as const, text: 'walkthrough' }],
          freeform: false,
        }),
      ),
    classifyComment: () => Promise.resolve(ok('one_off_fix' as const)),
    designReview: () => Promise.resolve(ok({ summary: 'design ok' })),
  };
  const fixer: FixerLauncher = {
    startFixerStep: () => Promise.resolve(ok({ stepId: 'fixer-step' })),
  };
  const signals: BagSignals = { record: () => Promise.resolve() };
  const service = new ReviewService(deps, {
    agents,
    reviews: repository,
    bundles,
    fixer,
    signals,
    github,
    approvals,
  });
  return {
    service,
    repository,
    github,
    lensRequests,
    moveHead: (headSha) => {
      head = headSha;
    },
    postedPayload: (headSha, findings) => ({
      event: 'COMMENT',
      commit_id: headSha,
      body: POSTED_REVIEW_BODY,
      comments: findings.map((row) => ({
        path: row.finding.location.path,
        line: row.finding.location.startLine,
        side: 'RIGHT' as const,
        body: row.finding.claim,
      })),
    }),
    seedReviewWithFinding: async () => {
      const tx = { __brand: 'Tx' } as Tx;
      const review = await repository.insertReview(tx, {
        prId: REVIEW_PR_ID,
        round: 1,
        headSha: REVIEW_HEAD,
        policyVersion: 'policy@1',
        riskTier: 'small',
        status: 'complete',
        roundCap: 3,
        walkthrough: null,
        githubPostState: 'local',
      });
      const finding = await repository.insertFinding(tx, {
        reviewId: review.id,
        finding: sampleFinding(),
        humanVerdict: null,
        verdictReason: null,
        posted: false,
      });
      return { review, finding };
    },
  };
}

function buildExports(deps: AppDeps, approvals: ApprovalService): ExportSet {
  const source = new FakeExportSource();
  const writer = new FakeExportWriter();
  const repository = new FakeExportRepository();
  const service = new ExportService(deps, {
    exports: repository,
    source,
    writer,
    importReader: new FakeImportReader(),
    importSink: new FakeImportSink(),
    approvals,
    identifierScanner: new FakeIdentifierScanner(),
  });
  return { service, source, writer, repository };
}

function buildWork(overrides: HarnessOverrides): WorkSet {
  const h = buildIntakeHarness({
    toggles: overrides.toggles ?? {},
    settings: overrides.settings ?? {},
  });
  const approvals = new ApprovalService(h.deps, { approvals: new InMemoryApprovalRepository() });
  const intake = new IntakeService(h.deps, { ...h.intakePorts, approvals });
  const orchestrator = new OrchestratorService(h.deps, { ...h.orchestratorPorts, approvals });
  const issue = async (action: ApprovalAction, payload: unknown): Promise<string> => {
    const issued = await approvals.issue(h.ctx, { action, payload });
    if (!issued.ok) {
      throw new Error(`approval was not issued: ${issued.error.code}`);
    }
    return issued.value.id;
  };
  return {
    h,
    approvals,
    intake,
    orchestrator,
    confirmApproval: (dossier) =>
      issue('intake.confirm', { specHash: hashPayload(dossier.spec), dossierHash: dossier.hash }),
    planApproval: (planHash) => issue('plan.approve', { planHash }),
  };
}

function buildRuns(overrides: HarnessOverrides): RunSet {
  const packaged = buildRunHarness({
    toggles: overrides.toggles ?? {},
    settings: overrides.settings ?? {},
  });
  const approvals = new ApprovalService(packaged.base.deps, {
    approvals: new InMemoryApprovalRepository(),
  });
  const ports = { ...packaged.ports, approvals };
  return {
    ...packaged,
    ports,
    approvals,
    service: new RunService(packaged.base.deps, ports),
    worktreeService: new WorktreeService(packaged.base.deps, ports),
  };
}
