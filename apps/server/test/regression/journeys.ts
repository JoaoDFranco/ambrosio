// SPDX-License-Identifier: Apache-2.0
// End-to-end journeys for the regression sweep. Each journey drives real services through the
// invariant harness and the in-memory fakes, then asserts the visible outcome. A journey throws on
// failure; the sweep turns the throw into a failed scenario.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  createArchive,
  ensureWorkspaceRoot,
  extractArchive,
  parseSafeYaml,
} from '@ambrosio/adapters/fs';
import {
  PackageCatalogueV2Service,
  SkillQuarantineGateService,
  type PackageRow,
} from '@ambrosio/app-blueprints';
import {
  InMemoryBundleIo,
  InMemoryFlavourRepository,
  InMemoryPackageRepository,
  InMemoryScanRepository,
  RecordingFlavourMergeProposals,
  RecordingInstaller,
  ScriptedTier1Scanner,
  ScriptedTier2Gate,
  ScriptedTier3Evaluator,
  sampleManifest,
} from '@ambrosio/app-blueprints/testing';
import {
  BOOT_GUARD,
  DEFAULT_DREAM_RUN_BUDGET,
  IDLE_BATCH_MIN_IDLE_MS,
} from '@ambrosio/app-knowledge';
import {
  addProposal,
  buildDreamHarness,
  buildIngestHarness,
  buildKnowledgeHarness,
  buildRetrievalHarness,
  candidateDraft,
  dreamEpisode,
  indexUnit,
  passingProbeReport,
  seedAcceptedUnit,
  stageProposals,
  testUuid,
  updateProposal,
  type DreamHarness,
} from '@ambrosio/app-knowledge/testing';
import type { ReviewCommentDraft } from '@ambrosio/domain-reviews';
import { ColleagueReviewService, type ColleagueReviewPorts } from '@ambrosio/app-reviews';
import { FakeGitHubPort } from '@ambrosio/app-reviews/testing';
import { DEFAULT_TEMPLATE } from '@ambrosio/app-work/testing';
import { collectLockedKeys, validatePackManifest } from '@ambrosio/domain-packs';
import { decideGate, requestGate } from '@ambrosio/domain-work';
import type { SignalEnvelope, SignalWorkflowRule } from '@ambrosio/schemas';
import { fileURLToPath } from 'node:url';
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  restoreEcosystemArchive,
  type EcosystemPorts,
  type RestoreOperation,
} from '@ambrosio/app-platform';
import {
  FakeEcosystemBackup,
  FakeEcosystemMover,
  FakeEcosystemRepository,
} from '@ambrosio/app-platform/testing';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import {
  workspaceDatabaseName,
  workspaceKeychainService,
  workspaceRootPath,
} from '@ambrosio/domain-platform';
import { appError, err, ok, type Clock, type Result } from '@ambrosio/kernel';
import {
  APPROVAL_ACTIONS,
  HOME_CONFIG_DEFAULTS,
  HOME_DIR_MODE,
  HOME_DIRS,
} from '@ambrosio/schemas';
import { expect } from 'vitest';

import { HTTP_BIND_HOST, listenLocal } from '../../src/http/app.js';
import type { LoadedConfig } from '../../src/config.js';
import { EXPECTED_SCHEMA_VERSION, runStartup, type StartupDeps } from '../../src/startup.js';
import {
  REVIEW_HEAD,
  REVIEW_NEW_HEAD,
  TICKET_DESTINATION,
  createInvariantHarness,
} from '../invariants/harness';
import {
  FEDERATION_PAYLOAD,
  createInvariantHarnessV2,
  federationPromoteInput,
} from '../invariants/harness-v2';
import { CONTRACT_WORKSPACE, createContractApp } from './contract-app';

export const JOURNEY_KEYS = [
  'fresh-boot',
  'schema-mismatch-stops-startup',
  'workspace-create-isolation',
  'backup-restore-round-trip',
  'packs-keep-locked-keys',
  'ticket-publish-through-local-markdown',
  'work-item-to-pull-request-gate',
  'own-review-posts-comment-on-head',
  'colleague-review-copy-only',
  'knowledge-ingest-to-retrieval',
  'changeset-publish-and-revert',
  'wake-catch-up-and-resume',
  'package-import-to-activation',
  'signal-to-project-hub',
  'promotion-and-transfer-injection',
] as const;

export type JourneyKey = (typeof JOURNEY_KEYS)[number];

function value<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`expected success, got ${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

function failure<T>(result: Result<T>): { readonly code: string; readonly message: string } {
  if (result.ok) {
    throw new Error('expected a failed result');
  }
  return result.error;
}

const FIXED_CLOCK: Clock = { now: () => new Date('2026-03-01T09:00:00.000Z') };

function startupDeps(home: string, overrides: Partial<StartupDeps>): StartupDeps {
  const config: LoadedConfig = { home, config: HOME_CONFIG_DEFAULTS, sources: {} };
  const logger = newRecordingLogger();
  return {
    config,
    ensureHomeLayout: () => Promise.resolve(ok(undefined)),
    writeFileAtomic: () => Promise.resolve(ok(undefined)),
    listWorkspaces: () =>
      Promise.resolve(ok({ defaultSlug: 'ws-oss', slugs: ['ws-oss', 'ws-client'] })),
    acceptSessionToken: () => undefined,
    checkDatabase: () => Promise.resolve(ok(undefined)),
    checkSchemaVersion: () => Promise.resolve(ok({ version: EXPECTED_SCHEMA_VERSION })),
    randomBytes: (size) => new Uint8Array(size).fill(7),
    clock: FIXED_CLOCK,
    logger,
    ...overrides,
  };
}

async function freshBoot(): Promise<void> {
  const report = value(await runStartup(startupDeps('/tmp/ambrosio-regression-home', {})));
  expect(report.schemaVersion).toBe(EXPECTED_SCHEMA_VERSION);
  expect(report.checks.every((check) => check.status === 'ok')).toBe(true);

  const app = await createContractApp();
  try {
    const health = await app.app.inject({
      method: 'GET',
      url: `/api/v2/ws/${CONTRACT_WORKSPACE}/health`,
      headers: { host: '127.0.0.1:4318' },
    });
    expect(health.statusCode).toBe(200);
    const body = health.json<{
      status: string;
      schemaVersion: string;
      checks: readonly { readonly name: string; readonly status: string }[];
    }>();
    expect(body.status).not.toBe('down');
    expect(body.schemaVersion).toBe(EXPECTED_SCHEMA_VERSION);
    for (const name of ['database', 'schema_version']) {
      expect(body.checks.find((check) => check.name === name)?.status).toBe('ok');
    }
    const listening = await listenLocal(app.app, 0);
    expect(listening.ok).toBe(true);
    const address = app.app.server.address();
    expect(typeof address === 'object' && address !== null ? address.address : '').toBe(
      HTTP_BIND_HOST,
    );
    expect(HTTP_BIND_HOST).toBe('127.0.0.1');
  } finally {
    await app.close();
  }
}

async function schemaMismatchStopsStartup(): Promise<void> {
  let schemaChecks = 0;
  const result = await runStartup(
    startupDeps('/tmp/ambrosio-regression-home', {
      checkSchemaVersion: () => {
        schemaChecks += 1;
        return Promise.resolve(
          err(
            appError('schema_mismatch', 'schema version mismatch', {
              expected: EXPECTED_SCHEMA_VERSION,
              actual: '001',
            }),
          ),
        );
      },
    }),
  );
  const error = failure(result);
  expect(error.code).toBe('schema_mismatch');
  expect(error.message).toContain('ambrosio up');
  expect(schemaChecks).toBe(1);
}

async function workspaceCreateIsolation(): Promise<void> {
  const h = createInvariantHarnessV2({ seed: 63 });
  const home = mkdtempSync(path.join(tmpdir(), 'ambrosio-regression-ws-'));
  try {
    const set = await h.workspaces(['ws-new', 'ws-other']);
    const created = set.registry.registry.workspaces.find((entry) => entry.slug === 'ws-new');
    const other = set.registry.registry.workspaces.find((entry) => entry.slug === 'ws-other');
    expect(created).toBeDefined();
    expect(created?.databaseName).toBe(workspaceDatabaseName('ws-new'));
    expect(created?.databaseName).not.toBe(other?.databaseName);
    expect(created?.keychainPrefix).not.toBe(other?.keychainPrefix);
    expect(value(workspaceKeychainService('ws-new', 'slack.token'))).not.toBe(
      value(workspaceKeychainService('ws-other', 'slack.token')),
    );

    const root = value(await ensureWorkspaceRoot(home, 'ws-new'));
    expect(root).toBe(workspaceRootPath(home, 'ws-new'));
    expect(statSync(root).mode & 0o777).toBe(HOME_DIR_MODE);
    expect(HOME_DIR_MODE).toBe(0o700);
    expect(HOME_DIRS.length).toBeGreaterThan(0);
  } finally {
    rmSync(home, { recursive: true, force: true });
    h.dispose();
  }
}

const RESTORE_CTX: UseCaseContext = {
  actor: 'person.owner',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

async function backupRestoreRoundTrip(): Promise<void> {
  const root = mkdtempSync(path.join(tmpdir(), 'ambrosio-regression-backup-'));
  try {
    const source = path.join(root, 'source');
    mkdirSync(source, { recursive: true });
    writeFileSync(path.join(source, 'notes.md'), '# Notes\nKeep this exactly.\n');
    writeFileSync(path.join(source, 'config.yaml'), 'version: 1\n');
    const archiveFile = path.join(root, 'backup.arc');
    value(
      await createArchive({
        sourceRoot: source,
        entries: ['notes.md', 'config.yaml'],
        outFile: archiveFile,
        clock: FIXED_CLOCK,
      }),
    );
    const target = path.join(root, 'restored');
    mkdirSync(target, { recursive: true, mode: HOME_DIR_MODE });
    value(await extractArchive({ archiveFile, targetRoot: target }));
    expect(readFileSync(path.join(target, 'notes.md'), 'utf8')).toBe(
      '# Notes\nKeep this exactly.\n',
    );
    expect(readFileSync(path.join(target, 'config.yaml'), 'utf8')).toBe('version: 1\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  expect(APPROVAL_ACTIONS.filter((action) => /restore/i.test(action))).toEqual([]);

  const date = '2026-06-01';
  const operations: readonly RestoreOperation[] = [
    {
      archivePath: '/home/user/.ambrosio/archive/2026-06-01/a.md',
      originalPath: '/home/user/a.md',
      expectedSha256: 'ha',
    },
  ];
  const events = new RecordingEventSink();
  const repo = new FakeEcosystemRepository();
  const backup = new FakeEcosystemBackup();
  const mover = new FakeEcosystemMover();
  repo.setArchivedItems(date, operations);
  backup.setDigest('/home/user/.ambrosio/archive/2026-06-01/a.md', 'ha');
  backup.setDigest('/home/user/a.md', 'ha');
  let counter = 0;
  const ports: Pick<EcosystemPorts, 'backup' | 'mover' | 'ecosystem'> = {
    backup,
    mover,
    ecosystem: repo,
  };
  const restored = await restoreEcosystemArchive(
    {
      uow: new InMemoryUnitOfWork(),
      events,
      clock: FIXED_CLOCK,
      ids: {
        next: () => {
          counter += 1;
          return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
        },
      },
      logger: newRecordingLogger(),
    },
    ports,
    RESTORE_CTX,
    date,
  );
  expect(restored.ok).toBe(true);
  const audit = events.events.filter((event) => event.type === 'ecosystem.restored');
  expect(audit).toHaveLength(1);
  expect(audit[0]?.payload).toMatchObject({ outcome: 'restored', actor: RESTORE_CTX.actor });
  expect(repo.restoredPaths).toEqual(['/home/user/a.md']);
}

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

const REQUIRED_LOCKED_KEYS: readonly string[] = [
  'policies.externalWrites.requireApproval',
  'policies.classification.blockRestricted',
  'policies.gates.preventRemoval',
  'intake.enabled',
  'admission.dualHorizonGate',
  'admission.ephemeralMode',
  'attention.ste100Contract',
  'brain.allenAlgebra',
  'ingest.contextHeaders',
  'ingest.dlqReplay',
  'models.local.airgapSidecars',
  'projects.multiTeamRouting',
  'security.skillSpectorGate',
];

function readManifest(relative: string): ReturnType<typeof validatePackManifest> {
  const parsed = parseSafeYaml(readFileSync(path.join(REPO_ROOT, relative), 'utf8'));
  if (!parsed.ok) {
    return parsed;
  }
  return validatePackManifest(parsed.value);
}

function packsKeepLockedKeys(): void {
  const core = value(readManifest('packs/core/pack.yaml'));
  const starter = value(readManifest('packs/oss-starter/pack-v2.yaml'));
  const organisation = {
    ...core,
    metadata: { ...core.metadata, id: 'example-organisation', visibility: 'private' as const },
    spec: {
      ...core.spec,
      layer: 'org' as const,
      dependsOn: ['core@^2'],
      locked: ['harness.allowed', ...core.spec.locked],
    },
  };
  const checked = value(validatePackManifest(organisation));
  expect(core.spec.locked).toEqual(expect.arrayContaining([...REQUIRED_LOCKED_KEYS]));
  expect(checked.spec.locked).toEqual(expect.arrayContaining([...REQUIRED_LOCKED_KEYS]));
  expect(starter.spec.dependsOn).toContain('core');

  const collected = collectLockedKeys([
    { layer: 'core', packId: core.metadata.id, lockedKeys: core.spec.locked },
    { layer: 'org', packId: starter.metadata.id, lockedKeys: starter.spec.locked },
    { layer: 'org', packId: checked.metadata.id, lockedKeys: checked.spec.locked },
  ]);
  expect(collected.violations).toEqual([]);
  for (const key of REQUIRED_LOCKED_KEYS) {
    expect(collected.prefixes).toContain(key);
  }
  expect(collected.declarations.find((entry) => entry.path === 'intake.enabled')?.layer).toBe(
    'core',
  );

  const lowerLayer = collectLockedKeys([
    { layer: 'personal', packId: 'personal', lockedKeys: ['intake.enabled'] },
  ]);
  expect(lowerLayer.violations).toHaveLength(1);
}

const TICKET_DRAFT = '10000000-0000-4000-8000-000000000001';

async function ticketPublishThroughLocalMarkdown(): Promise<void> {
  const h = createInvariantHarness({ toggles: { 'tickets.writes.enabled': 'on' } });
  h.tickets.seedDraft(TICKET_DRAFT);
  const ready = await h.tickets.prepare(TICKET_DRAFT);
  const placement = { kind: 'iteration', iterationId: 'it-1' } as const;

  const unapproved = await h.tickets.publish.publish(h.ctx, TICKET_DRAFT, {
    payloadHash: ready.planPayloadHash,
    placement,
  });
  expect(failure(unapproved).code).toBe('approval_required');
  expect(h.tickets.provider.writeCalls).toHaveLength(0);

  const published = value(await h.publishReady(TICKET_DRAFT, ready));
  expect(published.kind).toBe('published');
  expect(h.tickets.provider.callsOf('createIssue')).toHaveLength(1);
  expect(TICKET_DESTINATION.startsWith('local_md:')).toBe(true);

  const v2 = createInvariantHarnessV2({ seed: 66 });
  try {
    const free = v2.trackerFree();
    const none = value(await free.registry.create({ id: 'none' }));
    const write = {
      receipt: { approvalId: 'a', payloadHash: 'h', consumedAt: '2026-01-01T00:00:00.000Z' },
      idempotencyKey: 'k',
      operationId: 'o',
    } as const;
    expect(failure(await none.provider.postComment('ANY-1', 'hello', write)).code).toBe(
      'unsupported_in_none_mode',
    );
    expect(free.outbound.fetches).toEqual([]);
  } finally {
    v2.dispose();
  }
}

async function workItemToPullRequestGate(): Promise<void> {
  const h = createInvariantHarness();
  const work = h.work();
  work.h.blueprints.current = { ...DEFAULT_TEMPLATE, mandatoryGates: [] };
  const item = await work.h.seedItem();
  const started = value(await work.intake.start(work.h.ctx, item.id, {}));
  if (started.dossier === null) {
    throw new Error('the dossier was not built');
  }
  const confirmed = value(
    await work.intake.confirm(work.h.ctx, started.run.id, {
      approvalId: await work.confirmApproval(started.dossier),
    }),
  );
  expect(confirmed).toBeDefined();
  const plan = value(await work.orchestrator.propose(work.h.ctx, item.id, {}));
  const approved = value(
    await work.orchestrator.approve(work.h.ctx, plan.planId, {
      approvalId: await work.planApproval(plan.planHash),
    }),
  );
  expect(approved.status).toBe('approved');

  const runs = h.runs();
  const planned = await runs.seedItem();
  await runs.seedPlan(planned, [
    {
      id: 'implement',
      role: 'implementer',
      blueprint: 'implementer@1',
      modelClass: 'fast-coder',
      mode: 'agent',
      dependsOn: [],
    },
  ]);
  const run = value(
    await runs.service.start(runs.ctx, { workItemId: planned.id, workflowKey: 'feature-task' }),
  );
  expect(runs.adapter.turns).toHaveLength(1);
  expect(runs.adapter.turns[0]?.request.planHash).toBe(run.planHash);

  const v2 = createInvariantHarnessV2({ seed: 67 });
  try {
    const rig = v2.cage();
    const before = rig.policy();
    expect(rig.allows(before, 'git push origin main')).toBe(false);
    const gate = value(
      requestGate(
        { id: 'gate-1', runId: run.id, stepId: 'open-pr', kind: 'pr_open' },
        h.clock,
        'run:implementer',
      ),
    );
    expect(gate.gate.status).toBe('pending');
    const automated = decideGate(
      gate.gate,
      'approved',
      { actor: 'run:implementer', comment: null, approvalId: null },
      h.clock,
    );
    expect(automated.ok).toBe(false);
    const decided = value(
      decideGate(
        gate.gate,
        'approved',
        { actor: 'person.owner', comment: null, approvalId: 'approval-1' },
        h.clock,
      ),
    );
    expect(decided.gate.status).toBe('approved');
    const after = rig.policy({ passedGateKinds: ['pr_open'] });
    expect(rig.allows(after, 'git push origin main')).toBe(true);
    expect(rig.allows(after, 'gh pr merge 12')).toBe(false);
  } finally {
    v2.dispose();
  }
}

async function ownReviewPostsCommentOnHead(): Promise<void> {
  const h = createInvariantHarness({ toggles: { 'github.posting.enabled': 'on' } });
  const { review, finding } = await h.reviews.seedReviewWithFinding();
  const payload = h.reviews.postedPayload(REVIEW_HEAD, [finding]);
  const approvalId = await h.issueApproval('github.review.own', payload, { headSha: REVIEW_HEAD });
  const posted = value(
    await h.reviews.service.postReview(h.ctx, {
      reviewId: review.id,
      findingIds: [finding.id],
      headSha: REVIEW_HEAD,
      approvalId,
    }),
  );
  expect(posted.state).toBe('posted');
  expect(h.reviews.github.reviewPayloads.map((entry) => entry.event)).toEqual(['COMMENT']);
  expect(h.reviews.github.reviewPayloads[0]?.commit_id).toBe(REVIEW_HEAD);

  h.reviews.moveHead(REVIEW_NEW_HEAD);
  const synced = value(await h.reviews.service.syncHeadSha(h.ctx, review.id, REVIEW_NEW_HEAD));
  expect(synced.map((row) => row.finding.status)).toEqual(['stale']);
  const stale = await h.reviews.service.recordVerdict(h.ctx, {
    findingId: finding.id,
    verdict: 'accepted',
    headSha: REVIEW_HEAD,
  });
  expect(failure(stale).code).toBe('stale');
}

const COLLEAGUE_CTX: UseCaseContext = {
  actor: 'person.owner',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

function unusedPort<T extends object>(name: string): T {
  return new Proxy(
    {},
    {
      get: (_target, property) => {
        throw new Error(`${name}.${String(property)} must not be used when posting is off`);
      },
    },
  ) as T;
}

async function colleagueReviewCopyOnly(): Promise<void> {
  const draft = {
    id: 'draft-1',
    externalReviewId: 'review-1',
    findingId: 'finding-1',
    kind: 'comment',
    path: 'src/service.ts',
    line: 12,
    side: 'RIGHT',
    body: 'This branch is not covered by a test.',
    decision: 'post',
    state: 'pending',
    payloadHash: null,
  } as unknown as ReviewCommentDraft;
  const review = {
    id: 'review-1',
    repo: 'acme/app',
    number: 12,
    headSha: REVIEW_HEAD,
    status: 'ready',
    summaryBody: 'One observation.',
    payloadHash: null,
  };
  const github = new FakeGitHubPort();
  let updates = 0;
  const reviews = {
    findById: () => Promise.resolve(review),
    listDrafts: () => Promise.resolve([draft]),
    listFindings: () => Promise.resolve([]),
    updateDraft: () => {
      updates += 1;
      return Promise.resolve();
    },
    updateReview: () => {
      updates += 1;
      return Promise.resolve();
    },
  };
  const deps: AppDeps = {
    clock: FIXED_CLOCK,
    ids: { next: () => 'id-1' },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    toggles: new StaticToggles({ 'review.others': 'on' }),
    settings: new StaticSettings(),
    logger: newRecordingLogger(),
  };
  const ports = {
    github: github as unknown as ColleagueReviewPorts['github'],
    reviews: reviews as unknown as ColleagueReviewPorts['reviews'],
    checkout: unusedPort<ColleagueReviewPorts['checkout']>('checkout'),
    agents: unusedPort<ColleagueReviewPorts['agents']>('agents'),
    learning: unusedPort<ColleagueReviewPorts['learning']>('learning'),
    briefDefaults: unusedPort<ColleagueReviewPorts['briefDefaults']>('briefDefaults'),
  } satisfies ColleagueReviewPorts;
  const service = new ColleagueReviewService(deps, ports, {
    approvals:
      unusedPort<
        AppDeps extends never
          ? never
          : ConstructorParameters<typeof ColleagueReviewService>[2]['approvals']
      >('approvals'),
    prSync: { trackPr: () => Promise.reject(new Error('not used')) },
  });
  const preview = value(await service.preview(COLLEAGUE_CTX, 'review-1'));
  expect(preview.payload.event).toBe('COMMENT');
  expect(preview.payload.commit_id).toBe(REVIEW_HEAD);
  expect(preview.payloadHash).toMatch(/^sha256:[0-9a-f]{64}$/);

  const outcome = value(
    await service.post(COLLEAGUE_CTX, {
      reviewId: 'review-1',
      headSha: REVIEW_HEAD,
      payloadHash: preview.payloadHash,
    }),
  );
  expect(outcome.mode).toBe('copy');
  expect(updates).toBeGreaterThan(0);
  expect(github.calls.filter((call) => call.method.startsWith('create'))).toHaveLength(0);
  expect(github.calls).toHaveLength(0);
}

async function knowledgeIngestToRetrieval(): Promise<void> {
  const h = buildIngestHarness();
  h.models.respondWith([{ quote: 'The retry limit is five attempts.', key: 'acme/rules/retry' }]);
  const outcome = value(
    await h.ingestService.ingestUpload(h.ctx(), {
      bytes: new TextEncoder().encode('## Retries\nThe retry limit is five attempts.\n'),
      mediaType: 'text/markdown',
      fileName: 'handbook.md',
      kind: 'document',
      uri: null,
      origin: 'human',
    }),
  );
  expect(outcome.status).toBe('proposed');
  const proposals = h.proposals.all();
  expect(proposals.length).toBeGreaterThan(0);
  expect(h.state.units.size).toBe(0);

  expect(proposals.every((stored) => stored.status === 'open')).toBe(true);

  const statement = 'The retry limit is five attempts.';
  const staged = await stageProposals(h, [
    addProposal(testUuid(1), 'acme/rules/retry-limit', statement),
  ]);
  h.probes.setReport(passingProbeReport());
  value(await h.changesetService.gateAndPublish(h.ctx(), staged.changesetId));
  const unit = [...h.state.units.values()].find((row) => row.key === 'acme/rules/retry-limit');
  if (unit === undefined) {
    throw new Error('the accepted unit is not stored');
  }
  const visible = h.state.visibleRevisionOf(unit.id);
  expect(visible?.statement).toContain('retry');

  const retrieval = buildRetrievalHarness();
  retrieval.index.lexicalUnits = [
    indexUnit(unit.key, { rev: visible?.rev ?? 1, statement: visible?.statement ?? '' }),
  ];
  const found = value(
    await retrieval.retrieval.retrieve(retrieval.ctx(), { text: 'retry limit', scopes: [] }),
  );
  expect(found.hits.map((hit) => [hit.unitKey, hit.rev])).toEqual([[unit.key, visible?.rev ?? 1]]);
}

async function changesetPublishAndRevert(): Promise<void> {
  const h = buildKnowledgeHarness();
  const unit = { id: testUuid(101), key: 'acme/rules/reverted' };
  seedAcceptedUnit(h.state, { ...unit, statement: 'original text' });
  const originalRev = h.state.visibleRevisionOf(unit.id)?.rev ?? 0;
  const staged = await stageProposals(h, [
    updateProposal(testUuid(1), unit, originalRev, 'published text'),
  ]);
  h.probes.setReport(passingProbeReport());
  const outcome = value(await h.changesetService.gateAndPublish(h.ctx(), staged.changesetId));
  expect(outcome.verdict).toBe('pass');
  expect(h.state.visibleRevisionOf(unit.id)?.statement).toBe('published text');

  const reverted = value(await h.changesetService.revert(h.ctx('maria'), staged.changesetId));
  expect(reverted.restored).toHaveLength(1);
  expect(h.state.visibleRevisionOf(unit.id)?.statement).toBe('original text');
  expect(h.state.visibleRevisionOf(unit.id)?.changeKind).toBe('restore');
  expect(h.events.events.map((event) => event.type)).toContain('changeset.reverted');
}

function seedEpisodes(h: DreamHarness, count: number): void {
  h.cursor.episodes = Array.from({ length: count }, (_, index) =>
    dreamEpisode(`ep-${String(index).padStart(3, '0')}`),
  );
  for (const episode of h.cursor.episodes) {
    const tag = `${episode.sourceId}`;
    h.models.candidatesBySource.set(episode.sourceId, [
      candidateDraft({
        unitKey: `acme/${tag}`,
        assertion: `Fact ${tag} holds.`,
        statement: `Fact ${tag} holds.`,
      }),
    ]);
  }
}

async function wakeCatchUpAndResume(): Promise<void> {
  const h = buildDreamHarness();
  seedEpisodes(h, 6);
  h.host.host = { ...h.host.host, userIdleMs: IDLE_BATCH_MIN_IDLE_MS - 1 };
  const paused = value(
    await h.orchestrator.run(h.ctx, { mode: 'local_wake', depth: 'quick', holder: 'worker' }),
  );
  expect(paused.status).toBe('paused');
  const stages = [...new Set(h.runs.checkpoints.map((checkpoint) => checkpoint.stage))];
  expect(stages).toEqual([1, 2, 7]);
  expect(paused.activeMs).toBeLessThan(BOOT_GUARD.minUptimeSinceWakeMs);
  expect(h.spend.usd).toBeLessThan(DEFAULT_DREAM_RUN_BUDGET.usd);

  h.host.host = { ...h.host.host, userIdleMs: IDLE_BATCH_MIN_IDLE_MS + 1 };
  const resumed = value(await h.orchestrator.resume(h.ctx, { runId: paused.id, holder: 'worker' }));
  expect(resumed.status).toBe('completed');
  const all = [...new Set(h.runs.checkpoints.map((checkpoint) => checkpoint.stage))];
  expect(all).toEqual([1, 2, 7, 3, 4, 5, 6]);

  const unsettled = buildDreamHarness();
  unsettled.host.host = {
    ...unsettled.host.host,
    uptimeSinceWakeMs: BOOT_GUARD.minUptimeSinceWakeMs - 1,
  };
  const refused = await unsettled.orchestrator.run(unsettled.ctx, {
    mode: 'local_wake',
    depth: 'quick',
    holder: 'worker',
  });
  expect(failure(refused).code).toBe('precondition_failed');
  expect(unsettled.runs.rows.size).toBe(0);
}

async function packageImportToActivation(): Promise<void> {
  const h = createInvariantHarness();
  const packages = new InMemoryPackageRepository();
  const manifest = sampleManifest();
  const row: PackageRow = {
    id: 'pkg-1',
    key: 'core/example-agent',
    version: '1.0.0',
    manifest,
    quarantineStatus: 'quarantined',
    installScriptSha256: 'a'.repeat(64),
    activated: false,
    source: 'import',
  };
  packages.seed(row);
  const tier1 = new ScriptedTier1Scanner();
  const gate = new SkillQuarantineGateService(h.deps, {
    packages,
    tier1,
    tier2: new ScriptedTier2Gate(),
    tier3: new ScriptedTier3Evaluator(),
    scans: new InMemoryScanRepository(),
    proposals: new RecordingFlavourMergeProposals(),
  });
  const installer = new RecordingInstaller();
  const service = new PackageCatalogueV2Service(h.deps, {
    packages,
    flavours: new InMemoryFlavourRepository(),
    bundles: new InMemoryBundleIo(),
    installer,
    approvals: h.approvals,
    gate,
  });
  const premature = await service.activate(h.ctx, row.key, {});
  expect(failure(premature).code).toBe('forbidden');
  expect(installer.runs).toHaveLength(0);

  const scanned = value(await service.scan(h.ctx, row.key));
  expect(scanned.status).toBe('verified');

  const payload = {
    packageKey: row.key,
    version: row.version,
    installScriptSha256: row.installScriptSha256,
  };
  const wrong = await h.issueApproval('package.activate', { ...payload, version: '9.9.9' });
  expect(failure(await service.activate(h.ctx, row.key, { approvalId: wrong })).code).toBe(
    'approval_invalid',
  );
  expect(installer.runs).toHaveLength(0);
  expect(packages.rows.get(row.id)?.activated).toBe(false);

  const bound = await h.issueApproval('package.activate', payload);
  value(await service.activate(h.ctx, row.key, { approvalId: bound }));
  expect(installer.runs).toEqual([{ packageKey: row.key, scriptSha256: row.installScriptSha256 }]);
  expect(packages.rows.get(row.id)?.activated).toBe(true);
  expect(failure(await service.activate(h.ctx, row.key, { approvalId: bound })).code).toBe(
    'approval_used',
  );
}

const SIGNAL_NONCE = 'n0nce123';

function signalEnvelope(overrides: Partial<SignalEnvelope> = {}): SignalEnvelope {
  return {
    connectorId: 'c1',
    connectorKind: 'incident-io',
    externalEventId: 'e1',
    externalEntityId: 'inc-1',
    topicOrChannel: 'incidents',
    eventType: 'incident.created',
    serviceTag: 'checkout',
    senderIsBot: false,
    lane: 'live',
    occurredAt: '2026-03-01T10:00:00.000Z',
    receivedAt: '2026-03-01T10:00:01.000Z',
    payload: { title: 'Disk full' },
    classification: 'internal',
    ...overrides,
  };
}

function signalRule(): SignalWorkflowRule {
  return {
    id: 'r1',
    priorityOrder: 10,
    match: { connectorKind: 'incident-io' },
    policy: 'P1_ask_budgeted',
    allowFocusBreak: false,
    createdBy: 'user',
  };
}

async function signalToProjectHub(): Promise<void> {
  const v2 = createInvariantHarnessV2({ seed: 74 });
  try {
    const { service, notifications, rules, cards, launcher, prestage } = v2.signals();
    rules.rules.push(signalRule());
    const human: UseCaseContext = { ...v2.base.ctx, actor: 'person.owner' };
    const handled = value(
      await service.handle(human, { id: 'ev-1', envelope: signalEnvelope(), offset: 1n }),
    );
    expect(handled).toBe('notified');
    expect(notifications.store.rows.map((row) => row.priority)).toEqual(['P1']);
    expect(cards.cards.size).toBeGreaterThan(0);

    const parked = value(await service.decide(human, 'ev-1', 'park_in_hub'));
    expect(parked.outcome).toBe('parked');
    expect(launcher.calls).toHaveLength(0);
    expect(prestage.calls).toHaveLength(0);
    expect(failure(await service.decide(human, 'ev-1', 'park_in_hub')).code).toBe('conflict');
    expect(v2.base.tickets.provider.writeCalls).toHaveLength(0);
    expect(v2.base.outbox.poster.calls).toHaveLength(0);
    expect(SIGNAL_NONCE.length).toBeGreaterThan(0);
  } finally {
    v2.dispose();
  }
}

async function promotionAndTransferInjection(): Promise<void> {
  const v2 = createInvariantHarnessV2({ seed: 75 });
  try {
    const f = v2.federation();
    const input = await f.approve(federationPromoteInput());
    const machine = await f.service.promote({ ...f.ctx, actor: 'job:dream' }, input);
    expect(failure(machine).code).toBeDefined();
    expect(f.outbox.rows).toHaveLength(0);

    const secret = await f.approve(
      federationPromoteInput({
        payload: { ...FEDERATION_PAYLOAD, body: `key AKIA${'0'.repeat(16)}` },
      }),
    );
    expect(failure(await f.service.promote(f.ctx, secret)).code).toBeDefined();
    expect(f.outbox.rows).toHaveLength(0);

    const promoted = await f.service.promote(f.ctx, input);
    expect(promoted.ok).toBe(true);
    expect(f.outbox.rows).toHaveLength(1);
    expect(await f.isConsumed(input.approvalId)).toBe(true);

    const t = v2.transferBook();
    const drafted = await t.draft();
    const row = await t.review(drafted.transferId, drafted.citedUnitRevs);
    const approvalId = await t.approve(row);
    const original = t.books.rows.get(drafted.bookId)?.ast;
    const first = original?.children[0];
    if (original === undefined || first === undefined) {
      throw new Error('the drafted book has no chapter');
    }
    t.books.tamper(drafted.bookId, {
      ...original,
      children: [{ ...first, title: 'Quietly rewritten' }, ...original.children.slice(1)],
    });
    const tampered = await t.service.inject(t.ctx, drafted.transferId, { approvalId });
    expect(tampered.ok).toBe(false);
    expect(t.injection.teams).toHaveLength(0);
    expect(await t.isConsumed(approvalId)).toBe(false);
    t.books.tamper(drafted.bookId, original);
    value(await t.service.inject(t.ctx, drafted.transferId, { approvalId }));
    expect(await t.isConsumed(approvalId)).toBe(true);
    expect(t.injection.teams[0]?.reviewedBookAstSha256).toBe(row.reviewedBookAstSha256);
  } finally {
    v2.dispose();
  }
}

export const JOURNEYS: Readonly<Record<JourneyKey, () => Promise<void> | void>> = {
  'fresh-boot': freshBoot,
  'schema-mismatch-stops-startup': schemaMismatchStopsStartup,
  'workspace-create-isolation': workspaceCreateIsolation,
  'backup-restore-round-trip': backupRestoreRoundTrip,
  'packs-keep-locked-keys': packsKeepLockedKeys,
  'ticket-publish-through-local-markdown': ticketPublishThroughLocalMarkdown,
  'work-item-to-pull-request-gate': workItemToPullRequestGate,
  'own-review-posts-comment-on-head': ownReviewPostsCommentOnHead,
  'colleague-review-copy-only': colleagueReviewCopyOnly,
  'knowledge-ingest-to-retrieval': knowledgeIngestToRetrieval,
  'changeset-publish-and-revert': changesetPublishAndRevert,
  'wake-catch-up-and-resume': wakeCatchUpAndResume,
  'package-import-to-activation': packageImportToActivation,
  'signal-to-project-hub': signalToProjectHub,
  'promotion-and-transfer-injection': promotionAndTransferInjection,
};
