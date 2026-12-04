// SPDX-License-Identifier: Apache-2.0
// Shared wiring for the second half of the invariant suite. It composes the first harness and adds
// the knowledge, ingestion, Dream, evaluation and ticket-provider stacks over their in-memory
// fakes, plus a seeded fault injector. Every stack that gates an external write receives the one
// real approval service built by the first harness, so no test can pass through a gate that
// accepts anything.

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { databaseTestsConfigured, rolledBackAs, txOf } from '@ambrosio/adapters/postgres';
import { SecretValue, type SecretStore } from '@ambrosio/adapters/secrets';
import { AgeExternalSidecarStore } from '@ambrosio/adapters/sidecar';
import {
  createTicketProviderRegistry,
  type TicketProviderRegistry,
} from '@ambrosio/adapters/tickets';
import { createLoopbackGuard, type LoopbackGuard } from '@ambrosio/adapters/local-models';
import { isLoopbackBaseUrl } from '@ambrosio/adapters/models';
import {
  CollaborativeProjectService,
  type CollabScope,
  type ProjectMember,
} from '@ambrosio/app-collab';
import {
  InMemoryCollabRepository,
  StaticMultiplayerFlag,
  TEST_CTX as COLLAB_CTX,
  createTestDeps as createCollabDeps,
  type TestDeps as CollabDeps,
} from '@ambrosio/app-collab/testing';
import { createEvalHarness, type EvalHarness } from '@ambrosio/app-eval/testing';
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import { KnowledgeTransferBookService, type TransferBundleRow } from '@ambrosio/app-knowledge';
import {
  InMemoryTransferBooks,
  InMemoryTransferBundles,
  MutableClock as TransferClock,
  RecordingTransferInjection,
  ScriptedPromotionGate,
  ScriptedTransferDrafter,
  SnapshotUnitOfWork,
  StaticTransferBrains,
  StaticTransferSource,
  StaticTransferTargets,
  sequentialIds,
  testContext,
} from '@ambrosio/app-knowledge/testing';
import type { TransferSourceUnit } from '@ambrosio/domain-knowledge';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import {
  NotificationEngine,
  SignalTriageAndWorkflowService,
  WorkspaceSupervisor,
  type ApprovalService,
  type VersionedWorkspaceRegistry,
  type WorkspacePoolHandle,
} from '@ambrosio/app-platform';
import {
  FixedNonce,
  InMemoryCardStore,
  InMemoryNotificationStore,
  InMemorySignalRuleRepository,
  RecordingLauncher,
  RecordingPrestage,
  ScriptedClassifier,
  StaticSummaryLint,
  RecordingBagFeedback,
  ScriptedSampling,
  StaticAttentionState,
  StaticAuditSources,
} from '@ambrosio/app-platform/testing';
import {
  FederationSyncAndFlywheelService,
  type FederationPorts,
  type PromoteInput,
} from '@ambrosio/app-federation';
import {
  FixedJitter,
  InMemoryMountReplicas,
  InMemoryTeamOutbox,
  PrefixHumanActors,
  ScriptedBlindReplay,
  ScriptedCorrections,
  ScriptedFlywheelModels,
  ScriptedSyncPort,
  StaticLineage,
  StaticProjectBindings,
  StaticScreening,
  TEST_CTX as FEDERATION_CTX,
  createTestDeps as createFederationDeps,
  type TestDeps as FederationDeps,
} from '@ambrosio/app-federation/testing';
import {
  buildDreamHarness,
  buildIngestHarness,
  buildRetrievalHarness,
  type DreamHarness,
  type IngestHarness,
  type RetrievalHarness,
} from '@ambrosio/app-knowledge/testing';
import { FakeRunCage } from '@ambrosio/app-work/testing';
import { deriveToolPolicy, type ToolPolicyInput } from '@ambrosio/domain-work';
import { buildTicketHarness, type TicketHarness } from '@ambrosio/app-tickets/testing';
import {
  promotionPayloadHash,
  type LineageNode,
  type OkfBundle,
  type OkfDocument,
  type PromotionPayload,
} from '@ambrosio/domain-federation';
import type { Clock, Iso8601 } from '@ambrosio/kernel';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { requiredBinding, type ToolPolicy } from '@ambrosio/schemas';
import type {
  FederatedBrainMount,
  SettingKey,
  SettingValue,
  WorkspaceRegistry,
  WorkspaceSlug,
} from '@ambrosio/schemas';

import {
  assertOverridesAllowed,
  createInvariantHarness,
  type FakeClock,
  type HarnessOverrides,
  type InvariantHarness,
} from './harness';

export { FakeClock, SequentialIdGenerator, type HarnessOverrides } from './harness';

/** Small deterministic generator (mulberry32) so a failing seed reproduces exactly. */
export class SeededRandom {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  /** A float in [0, 1). */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  }

  /** An integer in [min, max] inclusive. */
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
}

export type CheckpointCrash = {
  readonly stage: number;
  /** The batch whose commit triggers the crash. */
  readonly batchIndex: number;
  readonly signal: AbortSignal;
  /** Wire into a repository hook that runs after every committed checkpoint. */
  afterCommit(checkpoint: { readonly stage: number; readonly batchIndex: number }): void;
  fired(): boolean;
};

export type LeaseFence = {
  /** The lease epoch the holder believes it owns. */
  current(): number;
  /** Another worker takes over: returns the new epoch and leaves the holder stale. */
  bump(): number;
  isStale(holderEpoch: number): boolean;
};

export type DuplicateDelivery = {
  /** Delivery positions in the order the transport redelivers them. */
  readonly order: readonly number[];
  readonly copies: number;
};

export type FailingConsumer<T> = {
  (item: T): Promise<void>;
  readonly attempts: () => number;
  readonly failures: () => number;
};

export type RefusingConnector = {
  connect(host: string): Promise<void>;
  readonly refused: readonly string[];
  readonly connected: readonly string[];
};

export type FaultInjector = {
  readonly seed: number;
  random(): SeededRandom;
  crashAtCheckpoint(stage: number, batches?: number): CheckpointCrash;
  bumpLeaseEpoch(start?: number): LeaseFence;
  duplicateDelivery(copies: number): DuplicateDelivery;
  failConsumer<T>(times: number, handler?: (item: T) => Promise<void>): FailingConsumer<T>;
  refuseConnection(host: string): RefusingConnector;
  jumpClock(clock: FakeClock, ms: number): Date;
  sleepWake(clock: FakeClock, ms: number): { readonly slept: Date; readonly woke: Date };
};

/** Every fault is a pure function of the seed and the call order, never of wall time. */
export function createFaultInjector(seed: number): FaultInjector {
  const rng = new SeededRandom(seed);

  const advance = (clock: FakeClock, ms: number): Date => {
    clock.advance({ seconds: ms / 1_000 });
    return clock.now();
  };

  return {
    seed,
    random: () => new SeededRandom(seed),
    crashAtCheckpoint: (stage, batches = 5) => {
      const batchIndex = rng.int(0, Math.max(0, batches - 2));
      const controller = new AbortController();
      let fired = false;
      return {
        stage,
        batchIndex,
        signal: controller.signal,
        afterCommit: (checkpoint) => {
          if (checkpoint.stage === stage && checkpoint.batchIndex === batchIndex && !fired) {
            fired = true;
            controller.abort();
          }
        },
        fired: () => fired,
      };
    },
    bumpLeaseEpoch: (start = 1) => {
      let epoch = start;
      return {
        current: () => epoch,
        bump: () => {
          epoch += 1;
          return epoch;
        },
        isStale: (holderEpoch) => holderEpoch !== epoch,
      };
    },
    duplicateDelivery: (copies) => {
      if (!Number.isInteger(copies) || copies < 2) {
        throw new Error('a duplicate delivery needs at least two copies');
      }
      const order = Array.from({ length: copies }, (_, index) => index);
      for (let index = order.length - 1; index > 0; index -= 1) {
        const other = rng.int(0, index);
        const held = order[index] as number;
        order[index] = order[other] as number;
        order[other] = held;
      }
      return { order, copies };
    },
    failConsumer: <T>(times: number, handler?: (item: T) => Promise<void>) => {
      let attempts = 0;
      let failures = 0;
      const consumer = (item: T): Promise<void> => {
        attempts += 1;
        if (failures < times) {
          failures += 1;
          return Promise.reject(new Error(`consumer failure ${failures} of ${times}`));
        }
        return handler === undefined ? Promise.resolve() : handler(item);
      };
      return Object.assign(consumer, {
        attempts: () => attempts,
        failures: () => failures,
      });
    },
    refuseConnection: (host) => {
      const refused: string[] = [];
      const connected: string[] = [];
      return {
        refused,
        connected,
        connect: (target) => {
          if (target === host) {
            refused.push(target);
            return Promise.reject(new Error(`connection to ${target} refused`));
          }
          connected.push(target);
          return Promise.resolve();
        },
      };
    },
    jumpClock: (clock, ms) => advance(clock, ms),
    sleepWake: (clock, ms) => {
      const slept = clock.now();
      const woke = advance(clock, ms);
      return { slept, woke };
    },
  };
}

async function approvalConsumed(base: InvariantHarness, approvalId: string): Promise<boolean> {
  const view = await base.approvals.get(base.ctx, approvalId);
  return view.ok && view.value.status === 'consumed';
}

type CollabRules = Parameters<CollaborativeProjectService['updateAcl']>[2];

export type CollabSet = CollabDeps & {
  readonly ctx: UseCaseContext;
  readonly collab: InMemoryCollabRepository;
  readonly flag: StaticMultiplayerFlag;
  readonly approvals: ApprovalService;
  readonly service: CollaborativeProjectService;
  /** Issues a real approval bound to exactly this rule set and returns its id. */
  approve(rules: CollabRules): Promise<string>;
  /** Whether the real approval service has consumed this approval. */
  isConsumed(approvalId: string): Promise<boolean>;
  /** The scope of one project member. */
  as(memberId: string): CollabScope;
};

export const COLLAB_PROJECT = 'prj_1';

function projectMember(
  memberId: string,
  userId: string,
  role: ProjectMember['role'],
): ProjectMember {
  return { memberId, userId, role, addedAt: '2026-01-01T00:00:00.000Z' };
}

const FEDERATION_NOW = '2026-01-15T12:00:00.000Z' as Iso8601;

export const FEDERATION_MOUNTS: readonly FederatedBrainMount[] = [
  {
    brainId: 'personal',
    accessMode: 'read_write',
    classificationCeiling: 'confidential',
    mountedAt: FEDERATION_NOW,
  },
  {
    brainId: 'team:alpha',
    accessMode: 'read_write',
    classificationCeiling: 'internal',
    mountedAt: FEDERATION_NOW,
  },
  {
    brainId: 'team:beta',
    accessMode: 'read_only_archive',
    classificationCeiling: 'internal',
    mountedAt: FEDERATION_NOW,
  },
];

export const FEDERATION_PAYLOAD: PromotionPayload = {
  statement: 'Retry idempotent writes with a stable key.',
  body: 'Every retry reuses the first attempt key so the server collapses duplicates.',
  tags: ['reliability'],
};

export function lineageNode(overrides: Partial<LineageNode> & { id: string }): LineageNode {
  return {
    kind: 'unit',
    classification: 'internal',
    visibility: 'shared',
    storageScope: 'brain',
    derivedFrom: [],
    ...overrides,
  };
}

function okfDocument(unitKey: string, body: string, rev: number): OkfDocument {
  return {
    path: `units/decision/${unitKey}.md`,
    frontmatter: {
      type: 'decision',
      title: unitKey,
      description: `Statement of ${unitKey}`,
      tags: ['edit'],
      timestamp: FEDERATION_NOW,
      tier: 'T1',
      originBrainId: 'team:alpha',
      unitKey,
      rev,
      dependsOn: [],
      referencedBy: [],
      classification: 'internal',
    },
    body,
  };
}

export function teamBundle(unitKey: string, body: string, rev: number): OkfBundle {
  return {
    brainId: 'team:alpha',
    generatedAt: FEDERATION_NOW,
    documents: [okfDocument(unitKey, body, rev)],
    logEntries: [],
  };
}

export function federationPromoteInput(overrides: Partial<PromoteInput> = {}): PromoteInput {
  return {
    projectId: 'project-1',
    unitKey: 'unit-a',
    targetBrainId: 'team:alpha',
    baseRev: 4,
    payload: FEDERATION_PAYLOAD,
    approvalId: 'approval-1',
    ...overrides,
  };
}

export function federationApprovalPayload(input: PromoteInput): Record<string, unknown> {
  return {
    entries: [
      {
        unitKey: input.unitKey,
        fromScope: 'personal',
        toScope: input.targetBrainId,
        baseRev: input.baseRev,
        payloadHash: promotionPayloadHash(input.payload),
      },
    ],
  };
}

export type FederationSet = FederationDeps & {
  readonly ctx: UseCaseContext;
  readonly ports: FederationPorts;
  readonly sync: ScriptedSyncPort;
  readonly replicas: InMemoryMountReplicas;
  readonly bindings: StaticProjectBindings;
  readonly lineage: StaticLineage;
  readonly screening: StaticScreening;
  readonly outbox: InMemoryTeamOutbox;
  readonly approvals: ApprovalService;
  readonly service: FederationSyncAndFlywheelService;
  /** Issues a real approval bound to exactly this promotion and returns the input carrying its id. */
  approve(input: PromoteInput): Promise<PromoteInput>;
  /** Whether the real approval service has consumed this approval. */
  isConsumed(approvalId: string): Promise<boolean>;
  /** A service over the same ports with another lineage reader. */
  withLineage(lineage: StaticLineage): FederationSyncAndFlywheelService;
};

export type NotificationSet = {
  readonly engine: NotificationEngine;
  readonly store: InMemoryNotificationStore;
  readonly attention: StaticAttentionState;
  readonly audits: StaticAuditSources;
  readonly feedback: RecordingBagFeedback;
  readonly sampling: ScriptedSampling;
  readonly events: RecordingEventSink;
  readonly clock: { current: Date };
};

export type SignalOptions = {
  readonly classification?: ConstructorParameters<typeof ScriptedClassifier>[0];
  readonly nonce?: string;
  readonly l1Available?: boolean;
};

export type TrackerFreeOptions = {
  /** Keychain entries the providers may read, for tests that also exercise a remote tracker. */
  readonly secrets?: Readonly<Record<string, string>>;
  /** Routes every outbound request through this connector, which can refuse it. */
  readonly connector?: RefusingConnector;
};

export type TrackerFreeSet = {
  readonly registry: TicketProviderRegistry;
  /** Every outbound request, secret read and sleep attempted while using a provider. */
  readonly outbound: {
    readonly fetches: string[];
    readonly secretReads: string[];
    readonly sleeps: number[];
  };
  /** The workspace root that local Markdown tasks live under. */
  readonly workspaceRoot: string;
};

export type CageSet = {
  readonly cage: FakeRunCage;
  /** The tool policy derived from the real policy rules for a step. */
  policy(overrides?: Partial<ToolPolicyInput>): ToolPolicy;
  /** Whether a shell command may run under the policy; a deny entry always wins. */
  allows(policy: ToolPolicy, command: string): boolean;
};

export type LocalRuntimeSet = {
  isLoopback(url: string): boolean;
  /** The guard that runs before every local model request, over an environment you supply. */
  guard(env?: Readonly<Record<string, string | undefined>>): LoopbackGuard;
};

export type SidecarSet = {
  readonly store: AgeExternalSidecarStore;
  readonly slug: WorkspaceSlug;
  readonly home: string;
  /** Keychain entries written by the store, by name. */
  readonly secrets: ReadonlyMap<string, string>;
};

export type SignalSet = {
  readonly service: SignalTriageAndWorkflowService;
  readonly notifications: NotificationSet;
  readonly classifier: ScriptedClassifier;
  readonly rules: InMemorySignalRuleRepository;
  readonly cards: InMemoryCardStore;
  readonly prestage: RecordingPrestage;
  readonly launcher: RecordingLauncher;
  readonly nonce: string;
};

export type NotificationOptions = {
  readonly settings?: Partial<{ [K in SettingKey]: SettingValue<K> }>;
  readonly attention?: Partial<{
    focusMode: boolean;
    activeHoursSinceDream: number;
    localDay: string;
    localMinutes: number;
  }>;
};

export type TransferBookSet = {
  readonly ctx: UseCaseContext;
  readonly service: KnowledgeTransferBookService;
  readonly books: InMemoryTransferBooks;
  readonly bundles: InMemoryTransferBundles;
  readonly injection: RecordingTransferInjection;
  readonly approvals: ApprovalService;
  readonly drafter: ScriptedTransferDrafter;
  readonly gate: ScriptedPromotionGate;
  readonly targets: StaticTransferTargets;
  draft(overrides?: {
    readonly target?: string;
    readonly mode?: 'team_to_personal_onboarding' | 'team_to_team_inject';
  }): Promise<{
    readonly transferId: string;
    readonly bookId: string;
    readonly bookAstSha256: string;
    readonly citedUnitRevs: readonly string[];
  }>;
  /** Whether the real approval service has consumed this approval. */
  isConsumed(approvalId: string): Promise<boolean>;
  review(transferId: string, refs: readonly string[]): Promise<TransferBundleRow>;
  approve(row: TransferBundleRow): Promise<string>;
};

export type TransferBookOptions = {
  readonly units?: readonly TransferSourceUnit[];
  readonly callerCeiling?: 'public' | 'internal' | 'confidential' | 'restricted';
};

/** A source unit with one independent, quotable piece of evidence. */
export function transferUnit(
  unitKey: string,
  overrides: Partial<TransferSourceUnit> = {},
): TransferSourceUnit {
  return {
    originBrainId: 'team:alpha',
    unitKey,
    rev: 1,
    flavour: 'architecture',
    status: 'accepted',
    withdrawn: false,
    effectiveClassification: 'internal',
    statement: `Statement of ${unitKey}`,
    evidence: [
      {
        originKey: `origin-${unitKey}`,
        synthetic: false,
        quote: `Quote for ${unitKey}`,
        quoteHash: `hash-${unitKey}`,
      },
    ],
    ...overrides,
  };
}

export type WorkspaceSet = {
  readonly supervisor: WorkspaceSupervisor;
  readonly registry: { registry: WorkspaceRegistry; revision: number };
  readonly opens: string[];
  readonly closes: string[];
};

class MemoryRegistry {
  registry: WorkspaceRegistry = { version: 1, defaultSlug: null, workspaces: [] };
  revision = 0;

  read(): Promise<Result<VersionedWorkspaceRegistry>> {
    return Promise.resolve(ok({ registry: this.registry, revision: this.revision }));
  }

  write(next: WorkspaceRegistry, expectedRevision: number): Promise<Result<void>> {
    if (expectedRevision !== this.revision) {
      return Promise.resolve(err(appError('stale', 'revision changed')));
    }
    this.registry = next;
    this.revision += 1;
    return Promise.resolve(ok(undefined));
  }
}

export type InvariantHarnessV2Options = {
  readonly seed: number;
  readonly overrides?: HarnessOverrides;
};

export type InvariantHarnessV2 = {
  readonly seed: number;
  readonly base: InvariantHarness;
  readonly clock: Clock & FakeClock;
  readonly faults: FaultInjector;
  readonly overrides: HarnessOverrides;
  /** Ingestion, contest, source-event and purge services over the knowledge stores. */
  ingest(): IngestHarness;
  /** Dream core, orchestrator and retirement services. */
  dream(): DreamHarness;
  /** Retrieval channels and cache. */
  retrieval(): RetrievalHarness;
  /** Evaluation, gate probes and golden-set services. */
  evaluation(): EvalHarness;
  /** Ticket publish, drift and external-write services over the fake provider. */
  ticketProviders(): TicketHarness;
  /** Notification engine over an in-memory store and a settable attention state. */
  notifications(options?: NotificationOptions): NotificationSet;
  /** Transfer-book service over in-memory books, bundles, approvals and brains. */
  transferBook(options?: TransferBookOptions): TransferBookSet;
  /** Workspace supervisor over an in-memory registry; every slug is initialised first. */
  workspaces(slugs: readonly string[]): Promise<WorkspaceSet>;
  /** Mounted-brain sync, promotion and flywheel over one personal and two team brains. */
  federation(): FederationSet;
  /** Collaborative project service with an owner, a maintainer, a contributor and a reviewer. */
  collab(): CollabSet;
  /** Ticket providers `none` and `local_md` behind the real registry with recorded outbound calls. */
  trackerFree(options?: TrackerFreeOptions): TrackerFreeSet;
  /** Run cage fake plus the real tool-policy derivation. */
  cage(): CageSet;
  /** Loopback-only guard for local model endpoints. */
  localRuntime(): LocalRuntimeSet;
  /** Encrypted external sidecar store over a temporary home and an in-memory keychain. */
  sidecar(): SidecarSet;
  /** Signal triage and workflow service over a notification engine and recording fakes. */
  signals(options?: SignalOptions): SignalSet;
  /** A directory that exists only for this test; removed by dispose. */
  tempDir(name: string): string;
  dispose(): void;
};

/** Builds the V2 invariant harness on top of the first one. */
export function createInvariantHarnessV2(options: InvariantHarnessV2Options): InvariantHarnessV2 {
  const overrides = options.overrides ?? {};
  assertOverridesAllowed(overrides);
  if (!Number.isInteger(options.seed)) {
    throw new Error('the harness seed must be an integer');
  }
  const base = createInvariantHarness(overrides);
  const toggles = overrides.toggles ?? {};
  let root: string | null = null;
  const tempRoot = (): string => {
    if (root === null) {
      root = mkdtempSync(path.join(tmpdir(), 'ambrosio-invariants-'));
    }
    return root;
  };
  const buildNotifications = (notificationOptions: NotificationOptions = {}): NotificationSet => {
    const clock = { current: new Date('2026-03-01T12:00:00.000Z') };
    let tick = 0;
    const events = new RecordingEventSink();
    const deps: AppDeps = {
      clock: { now: () => clock.current },
      ids: { next: () => `n-${(tick += 1)}` },
      uow: new InMemoryUnitOfWork(),
      events,
      settings: new StaticSettings({
        'notification.quietHours': { startMinutes: 0, endMinutes: 0 },
        ...notificationOptions.settings,
      }),
      toggles: new StaticToggles(toggles),
      logger: newRecordingLogger(),
    };
    const store = new InMemoryNotificationStore();
    const attention = new StaticAttentionState({
      focusMode: false,
      activeHoursSinceDream: 1,
      localDay: '2026-03-01',
      localMinutes: 720,
      ...notificationOptions.attention,
    });
    const audits = new StaticAuditSources({
      dreamStale: false,
      t3Candidates: 0,
      federatedConflicts: 0,
      highRiskSourceEvents: 0,
    });
    const feedback = new RecordingBagFeedback();
    const sampling = new ScriptedSampling(0.5);
    const engine = new NotificationEngine(deps, {
      store,
      attention,
      audits,
      bagFeedback: feedback,
      sampling,
    });
    return { engine, store, attention, audits, feedback, sampling, events, clock };
  };

  return {
    seed: options.seed,
    base,
    clock: base.clock,
    faults: createFaultInjector(options.seed),
    overrides,
    ingest: () =>
      buildIngestHarness(overrides.settings === undefined ? {} : { settings: overrides.settings }),
    dream: () => buildDreamHarness({ toggles }),
    retrieval: () => buildRetrievalHarness(toggles),
    evaluation: () => createEvalHarness(),
    ticketProviders: () => buildTicketHarness({ toggles }),
    notifications: buildNotifications,
    transferBook: (transferOptions = {}) => {
      const units = transferOptions.units ?? [
        transferUnit('arch-1'),
        transferUnit('secret-1', { effectiveClassification: 'confidential' }),
      ];
      const transferClock = new TransferClock();
      const books = new InMemoryTransferBooks();
      const bundles = new InMemoryTransferBundles();
      const injection = new RecordingTransferInjection();
      const approvals = base.approvals;
      const deps: AppDeps = {
        clock: transferClock,
        ids: sequentialIds('cccccccc'),
        uow: new SnapshotUnitOfWork([books, bundles, injection, base.approvalStore]),
        events: new RecordingEventSink(),
        toggles: new StaticToggles(toggles),
        settings: new StaticSettings(),
        logger: newRecordingLogger(),
      };
      const drafter = new ScriptedTransferDrafter();
      const gate = new ScriptedPromotionGate();
      const targets = new StaticTransferTargets();
      const service = new KnowledgeTransferBookService(deps, {
        brains: new StaticTransferBrains(
          [
            { brainId: 'personal', classificationCeiling: 'confidential' },
            { brainId: 'team:alpha', classificationCeiling: 'confidential' },
            { brainId: 'team:beta', classificationCeiling: 'internal' },
          ],
          transferOptions.callerCeiling ?? 'confidential',
        ),
        source: new StaticTransferSource({
          seeds: units.map((candidate) => candidate.unitKey),
          units,
          edges: [],
        }),
        drafter,
        books,
        bundles,
        targets,
        injection,
        gate,
        approvals,
      });
      const ctx = testContext();
      const unwrap = <T>(result: Result<T>): T => {
        if (!result.ok) {
          throw new Error(`${result.error.code}: ${result.error.message}`);
        }
        return result.value;
      };
      return {
        ctx,
        service,
        books,
        bundles,
        injection,
        approvals,
        drafter,
        gate,
        targets,
        draft: async (overrides = {}) => {
          const mode = overrides.mode ?? 'team_to_team_inject';
          return unwrap(
            await service.draft(ctx, {
              sourceBrainId: 'team:alpha',
              targetBrainId:
                overrides.target ??
                (mode === 'team_to_personal_onboarding' ? 'personal' : 'team:beta'),
              topicQuery: 'architecture',
              mode,
              generateOnboardingFsrsCards: false,
            }),
          );
        },
        review: async (transferId, refs) =>
          unwrap(
            await service.review(
              ctx,
              transferId,
              refs.map((unitRef) => ({ unitRef, decision: 'inject' as const })),
              bundles.rows.get(transferId)?.draftBookAstSha256 ?? '',
            ),
          ),
        approve: async (row) => {
          const payload = unwrap(await service.injectionApprovalPayload(ctx, row.transferId));
          return base.issueApproval('brain.promote', payload, {});
        },
        isConsumed: (approvalId) => approvalConsumed(base, approvalId),
      };
    },
    workspaces: async (slugs) => {
      const registry = new MemoryRegistry();
      const opens: string[] = [];
      const closes: string[] = [];
      const supervisor = new WorkspaceSupervisor(
        {
          clock: base.clock,
          ids: base.ids,
          logger: newRecordingLogger(),
          toggles: new StaticToggles({ 'supervisor.concurrentWorkspaces': 'on', ...toggles }),
        },
        {
          registry,
          provisioner: {
            provision: (slug) =>
              Promise.resolve(ok({ database: `db_${slug}`, root: `/r/${slug}` })),
            migrate: () => Promise.resolve(ok(undefined)),
          },
          pools: {
            open: (slug: WorkspaceSlug) => {
              opens.push(slug);
              const handle: WorkspacePoolHandle = {
                slug,
                close: () => {
                  closes.push(slug);
                  return Promise.resolve(ok(undefined));
                },
              };
              return Promise.resolve(ok(handle));
            },
          },
        },
        { home: '/home/amb' },
      );
      for (const slug of slugs) {
        const created = await supervisor.init({ slug, displayName: slug });
        if (!created.ok) {
          throw new Error(`workspace ${slug} was not created: ${created.error.code}`);
        }
      }
      return { supervisor, registry, opens, closes };
    },
    federation: () => {
      const deps = createFederationDeps({ 'brain.federation.enabled': 'on', ...toggles });
      const sync = new ScriptedSyncPort();
      const replicas = new InMemoryMountReplicas(FEDERATION_MOUNTS);
      replicas.setBundle('team:alpha', teamBundle('unit-a', 'current body', 4));
      const bindings = new StaticProjectBindings({ 'project-1': ['team:alpha'] });
      const lineage = new StaticLineage({
        'unit-a': {
          sourceBrain: 'personal',
          rootLineageIds: ['unit-a'],
          nodes: [lineageNode({ id: 'unit-a' })],
        },
      });
      const screening = new StaticScreening();
      const outbox = new InMemoryTeamOutbox();
      const approvals = base.approvals;
      const ports: FederationPorts = {
        sync,
        replicas,
        bindings,
        lineage,
        screening,
        outbox,
        approvals,
        jitter: new FixedJitter([0.5]),
        actors: new PrefixHumanActors(),
        corrections: new ScriptedCorrections(),
        models: new ScriptedFlywheelModels(),
        replay: new ScriptedBlindReplay(),
      };
      return {
        ...deps,
        ctx: FEDERATION_CTX,
        ports,
        sync,
        replicas,
        bindings,
        lineage,
        screening,
        outbox,
        approvals,
        service: new FederationSyncAndFlywheelService(deps.deps, ports),
        approve: async (input) => {
          const approvalId = await base.issueApproval(
            'brain.promote',
            federationApprovalPayload(input),
            {},
          );
          return { ...input, approvalId };
        },
        isConsumed: (approvalId) => approvalConsumed(base, approvalId),
        withLineage: (next) =>
          new FederationSyncAndFlywheelService(deps.deps, { ...ports, lineage: next }),
      };
    },
    collab: () => {
      const deps = createCollabDeps({ 'collab.multiplayerEnabled': 'on', ...toggles });
      const collab = new InMemoryCollabRepository();
      const flag = new StaticMultiplayerFlag(true);
      const approvals = base.approvals;
      const service = new CollaborativeProjectService(deps.deps, { collab, flag, approvals });
      for (const member of [
        projectMember('m-owner', 'u-owner', 'owner'),
        projectMember('m-maint', 'u-maint', 'maintainer'),
        projectMember('m-contrib', 'u-contrib', 'contributor'),
        projectMember('m-reviewer', 'u-reviewer', 'reviewer'),
      ]) {
        collab.members.set(member.memberId, member);
      }
      return {
        ...deps,
        ctx: COLLAB_CTX,
        collab,
        flag,
        approvals,
        service,
        approve: (rules) =>
          base.issueApproval(
            'collab.acl.update',
            { projectId: COLLAB_PROJECT, rules },
            requiredBinding('collab.acl.update') === 'destination'
              ? { destination: COLLAB_PROJECT }
              : {},
          ),
        isConsumed: (approvalId) => approvalConsumed(base, approvalId),
        as: (memberId) => ({ projectId: COLLAB_PROJECT, memberId }),
      };
    },
    trackerFree: (trackerOptions = {}) => {
      const outbound = {
        fetches: [] as string[],
        secretReads: [] as string[],
        sleeps: [] as number[],
      };
      const secrets: SecretStore = {
        get: (name) => {
          outbound.secretReads.push(name);
          const found = trackerOptions.secrets?.[name];
          return Promise.resolve(ok(found === undefined ? null : new SecretValue(found)));
        },
        has: (name) => {
          outbound.secretReads.push(name);
          return Promise.resolve(ok(trackerOptions.secrets?.[name] !== undefined));
        },
        set: (name) => {
          outbound.secretReads.push(name);
          return Promise.resolve(ok(undefined));
        },
        delete: (name) => {
          outbound.secretReads.push(name);
          return Promise.resolve(ok(undefined));
        },
      };
      const workspaceRoot = path.join(tempRoot(), 'tracker-free');
      mkdirSync(workspaceRoot, { recursive: true });
      const registry = createTicketProviderRegistry({
        clock: base.clock,
        ids: base.ids,
        toggles: { isOn: () => false },
        logger: newRecordingLogger(),
        workspaceSlug: 'invariants',
        workspaceRoot,
        repoRoots: [],
        secrets,
        fetchFn: async (input) => {
          const target =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          outbound.fetches.push(target);
          if (trackerOptions.connector !== undefined) {
            await trackerOptions.connector.connect(new URL(target).host);
          }
          throw new Error('the harness has no network');
        },
        sleep: (ms) => {
          outbound.sleeps.push(ms);
          return Promise.resolve();
        },
      });
      return { registry, outbound, workspaceRoot };
    },
    cage: () => {
      const defaultShell = {
        allow: ['rg', 'git push', 'gh pr create', 'gh pr merge', 'gh pr review'],
        deny: [] as string[],
      };
      const input: ToolPolicyInput = {
        runId: 'run-1',
        stepId: 'implement',
        phase: 'run',
        hasApprovedPlan: true,
        worktreePath: '/work/repo-run-1',
        blueprint: { shell: defaultShell, mcp: [], network: false },
        lockedPolicy: { shell: defaultShell, mcp: [], network: false },
        userAllowlists: { shell: defaultShell, mcp: [], network: false },
        intakeTools: null,
        activeProfileKey: 'profile',
        passedGateKinds: [],
      };
      return {
        cage: new FakeRunCage(),
        policy: (policyOverrides = {}) => deriveToolPolicy({ ...input, ...policyOverrides }),
        allows: (policy, command) => {
          const matches = (entry: string): boolean =>
            command === entry || command.startsWith(`${entry} `);
          return !policy.shell.deny.some(matches) && policy.shell.allow.some(matches);
        },
      };
    },
    localRuntime: () => ({
      isLoopback: (url) => isLoopbackBaseUrl(url),
      guard: (env = {}) =>
        createLoopbackGuard({
          env,
          fsProbe: {
            lstat: () => Promise.resolve(err(appError('not_found', 'no socket in the harness'))),
            currentUid: () => 0,
          },
        }),
    }),
    sidecar: () => {
      const home = path.join(tempRoot(), 'sidecar-home');
      mkdirSync(home, { recursive: true });
      const values = new Map<string, string>();
      const secrets: SecretStore = {
        get: (name) => {
          const found = values.get(name);
          return Promise.resolve(ok(found === undefined ? null : new SecretValue(found)));
        },
        has: (name) => Promise.resolve(ok(values.has(name))),
        set: (name, value) => {
          values.set(name, value);
          return Promise.resolve(ok(undefined));
        },
        delete: (name) => {
          values.delete(name);
          return Promise.resolve(ok(undefined));
        },
      };
      return {
        store: new AgeExternalSidecarStore({
          home,
          secretsFor: () => secrets,
          sandboxImage: 'ambrosio-sandbox:local',
        }),
        slug: 'invariants',
        home,
        secrets: values,
      };
    },
    signals: (signalOptions = {}) => {
      const notifications = buildNotifications();
      const nonce = signalOptions.nonce ?? 'n0nce123';
      const classifier = new ScriptedClassifier(
        signalOptions.classification ??
          ok({
            classifierTier: 'L1_local',
            urgency: 'P1_high',
            matchedProjectSlug: 'checkout',
            summarySte100: 'Disk is full on the checkout host.',
            recommendedWorkflowKey: 'core/incident-triage-investigator',
            cMin: 0.9,
            uncertain: false,
          }),
      );
      const rules = new InMemorySignalRuleRepository();
      const cards = new InMemoryCardStore();
      const prestage = new RecordingPrestage();
      const launcher = new RecordingLauncher();
      const service = new SignalTriageAndWorkflowService(base.deps, {
        rules,
        classifier,
        lint: new StaticSummaryLint(true),
        cards,
        notifications: notifications.engine,
        prestage,
        launcher,
        nonce: new FixedNonce(nonce),
        tiers: { l1Available: signalOptions.l1Available ?? true },
      });
      return { service, notifications, classifier, rules, cards, prestage, launcher, nonce };
    },
    tempDir: (name) => {
      const directory = path.join(tempRoot(), name);
      return directory;
    },
    dispose: () => {
      if (root !== null) {
        rmSync(root, { recursive: true, force: true });
        root = null;
      }
    },
  };
}

/** The database URL for the database half of the suite, or undefined when it is not configured. */
export function testDatabaseUrl(): string | undefined {
  const configured = process.env['AMBROSIO_TEST_DATABASE_URL'];
  if (configured === undefined || configured === '' || !databaseTestsConfigured()) {
    return undefined;
  }
  return configured;
}

type CompiledStatement = Parameters<ReturnType<typeof txOf>['executeQuery']>[0];

export function rawStatement(text: string): CompiledStatement {
  return {
    sql: text,
    parameters: [],
    query: { kind: 'RawNode', sqlFragments: [text], parameters: [] },
    queryId: { queryId: 'invariant-catalog-query' },
  };
}

/** Runs one read-only catalog query as the migration owner and returns its rows. */
export async function queryDatabase<T extends Record<string, unknown>>(
  text: string,
): Promise<readonly T[]> {
  if (testDatabaseUrl() === undefined) {
    throw new Error('AMBROSIO_TEST_DATABASE_URL and the owner password are not configured');
  }
  return rolledBackAs('owner', async (tx) => {
    const result = await txOf(tx).executeQuery(rawStatement(text));
    return result.rows as readonly T[];
  });
}
