// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { hashPayload } from '@ambrosio/kernel';
import { afterEach, describe, expect, it } from 'vitest';

import {
  callJson,
  createCliHarness,
  jsonResponse,
  type CliHarness,
  type FetchCall,
  type RouteHandler,
} from '../testing/cli-harness.js';

import { admissionCommand } from './admission-and-outbox.js';
import { brainCommands } from './brain.js';
import { dlqCommand } from './dlq.js';
import { dreamCommand } from './dream-v2.js';
import { egmCommand } from './egm.js';
import { harnessCommand } from './harness.js';
import { libraryCommand } from './library.js';
import { modelsCommand } from './models.js';
import { packageCommand } from './pkg.js';
import { projectCommands } from './project.js';
import { signalCommand } from './signal.js';

const ALL = [
  brainCommands,
  dreamCommand,
  libraryCommand,
  packageCommand,
  harnessCommand,
  egmCommand,
  signalCommand,
  dlqCommand,
  modelsCommand,
  projectCommands,
  admissionCommand,
];

const PREFIX = '/api/v2/ws/default';
const ISO = '2026-03-01T09:00:00.000Z';
const ID = '11111111-1111-4111-8111-111111111111';
const APPROVAL_ID = '22222222-2222-4222-8222-222222222222';
const HASH = `sha256:${'a'.repeat(64)}`;
const PAGE = { items: [], nextCursor: null };

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'amb-platform-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

type Route = (call: FetchCall) => Response;

function fixed(body: unknown, status = 200): Route {
  return () => jsonResponse(status, body);
}

const approvalRoute: Route = (call) => {
  const body = callJson(call) as { action: string; payload: unknown; binding: unknown };
  return jsonResponse(201, {
    id: APPROVAL_ID,
    action: body.action,
    payloadHash: hashPayload(body.payload),
    preview: {},
    binding: body.binding,
    status: 'issued',
    issuedAt: ISO,
    expiresAt: '2026-03-01T09:15:00.000Z',
    consumedAt: null,
  });
};

const mount = {
  id: ID,
  scope: 'team:core',
  url: 'https://brain.example.test',
  mode: 'read_write',
  lastSyncAt: null,
  mountedAt: ISO,
};
const book = {
  id: ID,
  sourceBrain: 'personal',
  targetBrain: 'team:core',
  mode: 'team_to_team_inject',
  topic: 'queues',
  bookSlug: 'queues',
  bookAstSha256: HASH,
  status: 'verified',
  citedUnitRevs: [],
  createdAt: ISO,
};
const bookSummary = {
  key: 'acme/queues',
  title: 'Queues',
  kind: 'study',
  shelf: 'Study & Mastery',
  collections: [],
  tags: ['topic'],
  updatedAt: ISO,
};
const card = {
  key: 'acme/helper',
  version: '1.2.0',
  description: 'Helper',
  category: 'Implementer',
  featureTags: [],
  repoTags: [],
  quarantineStatus: 'verified',
  activated: false,
  securityBadge: 'passed',
  liftBadge: 'unevaluated',
};
const timer = { installed: true, platform: 'linux', nextFireAt: null };
const job = {
  id: ID,
  command: 'draft',
  status: 'succeeded',
  sessionId: ID,
  createdAt: ISO,
  completedAt: ISO,
  errorCode: null,
};
const adapter = {
  id: 'adapter-1',
  baseModelId: 'base-model',
  permittedJob: 'claim-triplet-extraction',
  osiLicense: 'apache-2.0',
  adapterSha256: HASH,
  trainingSplitCutoffAt: ISO,
  provenanceHash: HASH,
  classification: 'confidential',
  registeredBy: 'human_owner',
  registeredAt: ISO,
};
const arm = {
  profileId: 'p',
  job: 'claim-triplet-extraction',
  schemaAdherence: 1,
  citationFaithfulness: 1,
  p95LatencyMs: 10,
  passed: true,
};
const brainIndex = {
  id: ID,
  brainKey: 'personal',
  mountKind: 'personal',
  quantisation: 'halfvec',
  status: 'active',
  createdAt: ISO,
};
const envelope = {
  projectId: 'p1',
  projectSlug: 'alpha',
  teamRoutingMode: 'single_team',
  allowedReadScopes: ['personal', 'team:core'],
  readOnlyArchiveScopes: [],
  personalWriteEnabled: true,
  targetTeamBrains: [],
  classificationCeiling: 'internal',
  sidecarAirgap: false,
  envelopeHash: HASH,
};
const decision = {
  id: ID,
  horizon: 'team',
  scope: 'team:core',
  candidateSha256: HASH,
  stage0Verdict: 'pass',
  contentCategory: 'fact',
  score: 0.5,
  admitted: false,
  blockingStage: 2,
  decidedAt: ISO,
};
const outboxItem = {
  id: ID,
  scope: 'team:core',
  unitKey: 'acme/unit',
  status: 'withdrawn',
  blockedStage: null,
  createdAt: ISO,
};

function routes(): Record<string, Route> {
  const at = (rest: string): string => `${PREFIX}${rest}`;
  return {
    [`POST ${at('/approvals')}`]: approvalRoute,
    [`POST ${at('/dream/runs')}`]: fixed(
      { id: ID, mode: 'quick', status: 'queued', startedAt: ISO },
      201,
    ),
    [`GET ${at('/dream/status')}`]: fixed({
      state: 'idle',
      stage: null,
      cursor: null,
      leaseEpoch: 0,
    }),
    [`POST ${at('/dream/pause')}`]: fixed({
      state: 'paused',
      stage: null,
      cursor: null,
      leaseEpoch: 0,
    }),
    [`POST ${at('/dream/resume')}`]: fixed({
      state: 'idle',
      stage: null,
      cursor: null,
      leaseEpoch: 1,
    }),
    [`GET ${at('/dream/timers')}`]: fixed(timer),
    [`POST ${at('/dream/timers')}`]: fixed(timer, 201),
    [`DELETE ${at('/dream/timers')}`]: fixed({ ...timer, installed: false }),
    [`GET ${at('/brain/mounts')}`]: fixed({ items: [mount], nextCursor: null }),
    [`POST ${at('/brain/mounts')}`]: fixed(mount, 201),
    [`DELETE ${at(`/brain/mounts/${ID}`)}`]: () => new Response(null, { status: 204 }),
    [`POST ${at(`/brain/mounts/${ID}/sync`)}`]: fixed({
      kind: 'pulled',
      pulled: 3,
      skipped: 1,
      completedAt: ISO,
    }),
    [`GET ${at('/brain/outbox')}`]: fixed(PAGE),
    [`POST ${at('/brain/promote')}`]: fixed({ promoted: ['acme/unit'], blocked: [] }),
    [`POST ${at('/transfer-books')}`]: fixed(book, 201),
    [`GET ${at(`/transfer-books/${ID}`)}`]: fixed(book),
    [`POST ${at(`/transfer-books/${ID}/verify`)}`]: fixed({
      id: ID,
      bookAstSha256: HASH,
      verified: true,
      paragraphCount: 2,
      failures: [],
    }),
    [`POST ${at(`/transfer-books/${ID}/inject`)}`]: fixed({
      id: ID,
      mode: 'team_to_team_inject',
      changesetId: null,
      promoted: ['acme/unit'],
      blocked: [],
    }),
    [`GET ${at('/brain/indexes')}`]: fixed({ items: [brainIndex] }),
    [`POST ${at('/brain/indexes/reindex')}`]: fixed({
      shadowId: ID,
      evalPassed: true,
      swapped: true,
    }),
    [`POST ${at(`/brain/indexes/${ID}/rollback`)}`]: fixed({ ...brainIndex, status: 'retired' }),
    [`GET ${at('/library/books')}`]: fixed({ items: [bookSummary], nextCursor: null }),
    [`POST ${at('/library/books/import')}`]: fixed(
      { key: 'acme/queues', astHash: HASH, roundTripHash: HASH },
      201,
    ),
    [`GET ${at('/library/books/acme%2Fqueues/export')}`]: () =>
      new Response('# Queues\n', { status: 200, headers: { 'content-type': 'text/markdown' } }),
    [`PUT ${at('/library/books/acme%2Fqueues/placement')}`]: fixed(bookSummary),
    [`GET ${at('/packages')}`]: fixed({ items: [card], nextCursor: null }),
    [`POST ${at('/packages/import')}`]: fixed(
      { status: 'quarantined', staged: ['acme/helper'], rejected: [] },
      201,
    ),
    [`POST ${at('/packages/acme%2Fhelper/scan')}`]: fixed({
      status: 'verified',
      failedTier: null,
      sarifSummary: { critical: 0, high: 0, medium: 0, low: 0 },
      tokenCount: 10,
      duplicateSimilarity: null,
      lift: null,
    }),
    [`POST ${at('/packages/acme%2Fhelper/activate')}`]: fixed({
      key: 'acme/helper',
      version: '1.2.0',
      activated: true,
      contentHash: HASH,
    }),
    [`POST ${at('/packages/export')}`]: () =>
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'content-type': 'application/octet-stream' },
      }),
    [`PUT ${at('/packages/acme%2Fhelper/flavour')}`]: fixed({
      key: 'acme/calm',
      basePackage: { key: 'acme/helper', versionRange: '^1.0.0' },
      mutatesPackage: false,
    }),
    [`GET ${at('/harnesses')}`]: fixed({
      items: [
        {
          kind: 'cursor',
          binaryFound: true,
          version: '1.0.0',
          versionCompatible: true,
          authReady: true,
          checkedAt: ISO,
        },
      ],
    }),
    [`POST ${at('/harnesses/probe')}`]: fixed({ items: [] }),
    [`POST ${at('/harnesses/import')}`]: fixed({ artifacts: [], bundleSha256: HASH }),
    [`POST ${at('/egm/draft')}`]: fixed({ ...job, status: 'queued', completedAt: null }, 202),
    [`GET ${at(`/egm/jobs/${ID}/events`)}`]: () =>
      new Response(
        `data: ${JSON.stringify({ type: 'started', jobId: ID })}\n\ndata: ${JSON.stringify({ type: 'completed', jobId: ID })}\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      ),
    [`GET ${at(`/egm/jobs/${ID}`)}`]: fixed(job),
    [`GET ${at('/egm/drift-report')}`]: fixed({ specSha256: 'b'.repeat(64), entries: [] }),
    [`GET ${at('/signals')}`]: fixed(PAGE),
    [`POST ${at('/signals/sig-1/proceed')}`]: fixed({
      signalId: 'sig-1',
      status: 'proceeded',
      workflowKey: null,
      runId: null,
    }),
    [`POST ${at('/signals/sig-1/ignore')}`]: fixed({ id: 'sig-1', status: 'ignored' }),
    [`GET ${at('/signals/rules')}`]: fixed({ items: [] }),
    [`PUT ${at('/signals/rules')}`]: fixed({ items: [] }),
    [`GET ${at('/ingest/dlq')}`]: fixed(PAGE),
    [`POST ${at(`/ingest/dlq/${ID}/replay`)}`]: fixed({ id: ID, requeuedId: APPROVAL_ID }),
    [`GET ${at('/signals/dlq')}`]: fixed(PAGE),
    [`POST ${at('/signals/dlq/sig-1/replay')}`]: fixed({
      id: 'sig-1',
      requeued: true,
      replayedAt: ISO,
    }),
    [`GET ${at('/models/local')}`]: fixed({ items: [] }),
    [`POST ${at('/models/local/probe')}`]: fixed({
      runtime: 'ollama',
      reachable: true,
      ramGb: 16,
      vramGb: null,
      thermal: 'nominal',
      power: 'ac',
    }),
    [`POST ${at('/models/local/cascade-preview')}`]: fixed({
      projectSlug: 'alpha',
      sidecarOrAirgap: false,
      tiers: ['L0', 'L1'],
    }),
    [`GET ${at('/models/lora')}`]: fixed({ items: [adapter], nextCursor: null }),
    [`POST ${at('/models/lora')}`]: fixed(adapter, 201),
    [`POST ${at('/models/lora/adapter-1/bakeoff')}`]: fixed({
      adapterId: 'adapter-1',
      base: arm,
      adapted: arm,
      adaptedBeatsBase: false,
    }),
    [`PUT ${at('/projects/alpha/brains')}`]: fixed({
      projectSlug: 'alpha',
      mode: 'single_team',
      bindings: [],
      envelope,
    }),
    [`GET ${at('/admission/decisions')}`]: fixed({ items: [decision], nextCursor: null }),
    [`GET ${at(`/admission/decisions/${ID}`)}`]: fixed(decision),
    [`GET ${at('/team-outbox')}`]: fixed(PAGE),
    [`POST ${at(`/team-outbox/${ID}/withdraw`)}`]: fixed(outboxItem),
  };
}

async function harnessFor(
  ttyAnswers?: readonly string[],
  extra: Record<string, Route> = {},
): Promise<CliHarness> {
  const table = { ...routes(), ...extra };
  const handler: RouteHandler = (call) => table[`${call.method} ${call.pathname}`]?.(call);
  return createCliHarness({
    home: await tempDir(),
    handler,
    ...(ttyAnswers === undefined ? {} : { ttyAnswers }),
  });
}

function sent(harness: CliHarness): string[] {
  return harness.calls.map((call) => `${call.method} ${call.pathname.replace(PREFIX, '')}`);
}

function bodyOf(harness: CliHarness, method: string, suffix: string): unknown {
  const call = harness.calls.find(
    (candidate) => candidate.method === method && candidate.pathname === `${PREFIX}${suffix}`,
  );
  expect(call).toBeDefined();
  return callJson(call as FetchCall);
}

type RouteCase = {
  readonly argv: readonly string[];
  readonly route: string;
};

const ROUTE_CASES: readonly RouteCase[] = [
  { argv: ['dream', 'run', '--mode', 'quick'], route: 'POST /dream/runs' },
  { argv: ['dream', 'status'], route: 'GET /dream/status' },
  { argv: ['dream', 'pause'], route: 'POST /dream/pause' },
  { argv: ['dream', 'resume'], route: 'POST /dream/resume' },
  { argv: ['dream', 'timers', 'status'], route: 'GET /dream/timers' },
  { argv: ['dream', 'timers', 'uninstall'], route: 'DELETE /dream/timers' },
  { argv: ['brain', 'mount', 'list'], route: 'GET /brain/mounts' },
  {
    argv: [
      'brain',
      'mount',
      'add',
      'team:core',
      '--url',
      'https://brain.example.test',
      '--mode',
      'read_write',
    ],
    route: 'POST /brain/mounts',
  },
  { argv: ['brain', 'mount', 'remove', ID], route: `DELETE /brain/mounts/${ID}` },
  { argv: ['brain', 'sync', ID], route: `POST /brain/mounts/${ID}/sync` },
  { argv: ['brain', 'outbox'], route: 'GET /brain/outbox' },
  {
    argv: [
      'brain',
      'transfer',
      'new',
      '--from',
      'personal',
      '--to',
      'team:core',
      '--topic',
      'queues',
    ],
    route: 'POST /transfer-books',
  },
  { argv: ['brain', 'transfer', 'verify', ID], route: `POST /transfer-books/${ID}/verify` },
  { argv: ['brain', 'indexes'], route: 'GET /brain/indexes' },
  {
    argv: ['brain', 'reindex', '--quantisation', 'int8_binary_rescore'],
    route: 'POST /brain/indexes/reindex',
  },
  { argv: ['brain', 'reindex', 'rollback', ID], route: `POST /brain/indexes/${ID}/rollback` },
  { argv: ['library', 'list', '--tag', 'topic'], route: 'GET /library/books' },
  {
    argv: ['library', 'place', 'acme/queues', '--tag', 'topic'],
    route: 'PUT /library/books/acme%2Fqueues/placement',
  },
  { argv: ['package', 'list'], route: 'GET /packages' },
  { argv: ['pkg', 'scan', 'acme/helper'], route: 'POST /packages/acme%2Fhelper/scan' },
  { argv: ['harness', 'list'], route: 'GET /harnesses' },
  { argv: ['harness', 'probe'], route: 'POST /harnesses/probe' },
  { argv: ['harness', 'import', 'docs', '--from', 'cursor'], route: 'POST /harnesses/import' },
  { argv: ['egm', 'drift-report', '--spec-sha', 'b'.repeat(64)], route: 'GET /egm/drift-report' },
  { argv: ['signal', 'list', '--priority', 'P0_critical'], route: 'GET /signals' },
  { argv: ['signal', 'ignore', 'sig-1', '--mute', '7d'], route: 'POST /signals/sig-1/ignore' },
  { argv: ['signal', 'rules', 'show'], route: 'GET /signals/rules' },
  { argv: ['dlq', 'list', '--kind', 'ingest'], route: 'GET /ingest/dlq' },
  { argv: ['dlq', 'list', '--kind', 'signal'], route: 'GET /signals/dlq' },
  { argv: ['dlq', 'replay', ID, '--kind', 'ingest'], route: `POST /ingest/dlq/${ID}/replay` },
  { argv: ['dlq', 'replay', 'sig-1', '--kind', 'signal'], route: 'POST /signals/dlq/sig-1/replay' },
  { argv: ['models', 'list'], route: 'GET /models/local' },
  {
    argv: ['models', 'probe-local', '--runtime', 'ollama', '--port', '11434'],
    route: 'POST /models/local/probe',
  },
  {
    argv: ['models', 'cascade-preview', '--project', 'alpha'],
    route: 'POST /models/local/cascade-preview',
  },
  { argv: ['models', 'lora', 'list'], route: 'GET /models/lora' },
  {
    argv: ['models', 'lora', 'bakeoff', 'adapter-1', '--base-profile', 'p'],
    route: 'POST /models/lora/adapter-1/bakeoff',
  },
  {
    argv: ['project', 'bind-brains', 'alpha', '--mode', 'single_team', '--team', 'team:core'],
    route: 'PUT /projects/alpha/brains',
  },
  { argv: ['admission', 'list', '--horizon', 'team'], route: 'GET /admission/decisions' },
  { argv: ['admission', 'show', ID], route: `GET /admission/decisions/${ID}` },
  { argv: ['admission', 'outbox'], route: 'GET /team-outbox' },
  { argv: ['admission', 'withdraw', ID], route: `POST /team-outbox/${ID}/withdraw` },
];

describe('platform verbs hit their routes', () => {
  it.each(ROUTE_CASES.map((entry) => [entry.argv.join(' '), entry] as const))(
    '%s',
    async (_name, entry) => {
      const harness = await harnessFor();
      expect(await harness.run([...entry.argv, '--json'], ALL)).toBe(0);
      expect(sent(harness)).toContain(entry.route);
    },
  );

  it('prints one JSON document for a read in json mode', async () => {
    const harness = await harnessFor();
    expect(await harness.run(['dream', 'status', '--json'], ALL)).toBe(0);
    expect(JSON.parse(harness.stdout())).toEqual({
      state: 'idle',
      stage: null,
      cursor: null,
      leaseEpoch: 0,
    });
  });
});

describe('dream', () => {
  it('posts the wake catch-up mode with catch-up', async () => {
    const harness = await harnessFor();
    expect(await harness.run(['dream', 'catch-up', '--workspace', 'default', '--json'], ALL)).toBe(
      0,
    );
    expect(bodyOf(harness, 'POST', '/dream/runs')).toEqual({ mode: 'wake_catchup' });
  });

  it('needs a stage 1 to 7 with stage mode and refuses it for other modes', async () => {
    const harness = await harnessFor();
    expect(await harness.run(['dream', 'run', '--mode', 'stage'], ALL)).not.toBe(0);
    expect(await harness.run(['dream', 'run', '--mode', 'stage', '--stage', '8'], ALL)).not.toBe(0);
    expect(await harness.run(['dream', 'run', '--mode', 'full', '--stage', '2'], ALL)).not.toBe(0);
    expect(harness.calls).toHaveLength(0);
    expect(await harness.run(['dream', 'run', '--mode', 'stage', '--stage', '3'], ALL)).toBe(0);
    expect(bodyOf(harness, 'POST', '/dream/runs')).toEqual({ mode: 'stage', stage: 3 });
  });

  it('requests a files.write_outside approval before installing the timer', async () => {
    const harness = await harnessFor(['y']);
    expect(await harness.run(['dream', 'timers', 'install', '--at', '04:30'], ALL)).toBe(0);
    expect(bodyOf(harness, 'POST', '/approvals')).toMatchObject({ action: 'files.write_outside' });
    expect(bodyOf(harness, 'POST', '/dream/timers')).toEqual({
      hour: 4,
      minute: 30,
      approvalId: APPROVAL_ID,
    });
  });

  it('sends nothing for a timer install without a terminal or a console approval', async () => {
    const harness = await harnessFor();
    expect(await harness.run(['dream', 'timers', 'install'], ALL)).not.toBe(0);
    expect(harness.stderr()).toContain('approval_required');
    expect(harness.calls).toHaveLength(0);
  });

  it('refuses a malformed timer time before any request', async () => {
    const harness = await harnessFor(['y']);
    expect(await harness.run(['dream', 'timers', 'install', '--at', '25:00'], ALL)).not.toBe(0);
    expect(harness.calls).toHaveLength(0);
  });
});

describe('brain promote and transfer inject', () => {
  const promoteArgv = ['brain', 'promote', 'acme/unit', '--scope', 'team:core', '--base-rev', '4'];

  it('sends nothing for promote without a terminal or a console approval', async () => {
    const harness = await harnessFor();
    expect(await harness.run(promoteArgv, ALL)).not.toBe(0);
    expect(harness.stderr()).toContain('approval_required');
    expect(harness.calls).toHaveLength(0);
  });

  it('promotes once after an explicit yes with the payload hash bound to the approval', async () => {
    const harness = await harnessFor(['y']);
    expect(await harness.run(promoteArgv, ALL)).toBe(0);
    const payload = { scope: 'team:core', items: ['acme/unit'], baseRev: 4 };
    expect(bodyOf(harness, 'POST', '/approvals')).toMatchObject({
      action: 'brain.promote',
      payload,
      binding: { destination: 'team:core' },
    });
    expect(bodyOf(harness, 'POST', '/brain/promote')).toEqual({
      ...payload,
      payloadHash: hashPayload(payload),
      approvalId: APPROVAL_ID,
    });
  });

  it('prints the stage of a gate block and fails when nothing was promoted', async () => {
    const harness = await harnessFor(['y'], {
      [`POST ${PREFIX}/brain/promote`]: fixed({
        promoted: [],
        blocked: [{ item: 'acme/unit', stage: 3, reason: 'secret_found' }],
      }),
    });
    expect(await harness.run(promoteArgv, ALL)).not.toBe(0);
    expect(harness.stdout()).toContain('blocked at stage 3: acme/unit (secret_found)');
  });

  it('uses a console approval without prompting', async () => {
    const harness = await harnessFor(undefined, {
      [`GET ${PREFIX}/approvals/${APPROVAL_ID}`]: () =>
        jsonResponse(200, {
          id: APPROVAL_ID,
          action: 'brain.promote',
          payloadHash: hashPayload({ scope: 'team:core', items: ['acme/unit'], baseRev: 4 }),
          preview: {},
          binding: { destination: 'team:core' },
          status: 'issued',
          issuedAt: ISO,
          expiresAt: '2026-03-01T09:15:00.000Z',
          consumedAt: null,
        }),
    });
    expect(await harness.run([...promoteArgv, '--approval', APPROVAL_ID], ALL)).toBe(0);
    expect(sent(harness)).not.toContain('POST /approvals');
  });

  it('injects a team transfer book through a brain.promote approval', async () => {
    const harness = await harnessFor(['y']);
    expect(await harness.run(['brain', 'transfer', 'inject', ID, '--base-rev', '2'], ALL)).toBe(0);
    expect(bodyOf(harness, 'POST', '/approvals')).toMatchObject({ action: 'brain.promote' });
    expect(bodyOf(harness, 'POST', `/transfer-books/${ID}/inject`)).toMatchObject({
      bookAstSha256: HASH,
      baseRev: 2,
      approvalId: APPROVAL_ID,
    });
  });

  it('injects a personal onboarding book without an approval', async () => {
    const harness = await harnessFor(undefined, {
      [`GET ${PREFIX}/transfer-books/${ID}`]: fixed({
        ...book,
        targetBrain: 'personal',
        mode: 'team_to_personal_onboarding',
      }),
    });
    expect(await harness.run(['brain', 'transfer', 'inject', ID], ALL)).toBe(0);
    expect(bodyOf(harness, 'POST', `/transfer-books/${ID}/inject`)).toEqual({
      bookAstSha256: HASH,
    });
    expect(sent(harness)).not.toContain('POST /approvals');
  });

  it('requires an approval for any non-personal target regardless of the book mode', async () => {
    const harness = await harnessFor(undefined, {
      [`GET ${PREFIX}/transfer-books/${ID}`]: fixed({
        ...book,
        mode: 'team_to_personal_onboarding',
      }),
    });
    expect(await harness.run(['brain', 'transfer', 'inject', ID, '--base-rev', '2'], ALL)).not.toBe(
      0,
    );
    expect(sent(harness)).toEqual([`GET /transfer-books/${ID}`]);
  });

  it('sends nothing for a team injection without a terminal or approval', async () => {
    const harness = await harnessFor();
    expect(await harness.run(['brain', 'transfer', 'inject', ID, '--base-rev', '2'], ALL)).not.toBe(
      0,
    );
    expect(sent(harness)).toEqual([`GET /transfer-books/${ID}`]);
  });

  it('syncs every mount when no mount id is given', async () => {
    const harness = await harnessFor();
    expect(await harness.run(['brain', 'sync'], ALL)).toBe(0);
    expect(sent(harness)).toEqual(['GET /brain/mounts', `POST /brain/mounts/${ID}/sync`]);
  });
});

describe('package', () => {
  it('sends nothing for activate without a terminal or a console approval', async () => {
    const harness = await harnessFor();
    expect(await harness.run(['package', 'activate', 'acme/helper'], ALL)).not.toBe(0);
    expect(harness.stderr()).toContain('approval_required');
    expect(sent(harness)).not.toContain('POST /packages/acme%2Fhelper/activate');
    expect(sent(harness)).not.toContain('POST /approvals');
  });

  it('activates a verified package once after an explicit yes', async () => {
    const harness = await harnessFor(['y']);
    expect(await harness.run(['package', 'activate', 'acme/helper'], ALL)).toBe(0);
    expect(bodyOf(harness, 'POST', '/approvals')).toMatchObject({
      action: 'package.activate',
      payload: { key: 'acme/helper', version: '1.2.0' },
    });
    expect(bodyOf(harness, 'POST', '/packages/acme%2Fhelper/activate')).toEqual({
      version: '1.2.0',
      approvalId: APPROVAL_ID,
    });
  });

  it('refuses to activate a package that is not verified', async () => {
    const harness = await harnessFor(['y'], {
      [`GET ${PREFIX}/packages`]: fixed({
        items: [{ ...card, quarantineStatus: 'quarantined' }],
        nextCursor: null,
      }),
    });
    expect(await harness.run(['package', 'activate', 'acme/helper'], ALL)).not.toBe(0);
    expect(harness.stderr()).toContain('precondition_failed');
    expect(sent(harness)).toEqual(['GET /packages']);
  });

  it('imports a local path and a pinned git source', async () => {
    const harness = await harnessFor();
    expect(await harness.run(['package', 'import', '/tmp/pkg-dir'], ALL)).toBe(0);
    expect(bodyOf(harness, 'POST', '/packages/import')).toEqual({
      source: { kind: 'path', ref: '/tmp/pkg-dir' },
    });
    const commit = 'c'.repeat(40);
    expect(
      await harness.run(
        ['package', 'import', 'https://git.example.test/pkg.git', '--commit', commit],
        ALL,
      ),
    ).toBe(0);
    expect(harness.calls.at(-1)).toBeDefined();
    expect(callJson(harness.calls.at(-1) as FetchCall)).toEqual({
      source: { kind: 'git', ref: 'https://git.example.test/pkg.git', commit },
    });
  });

  it('refuses a git source without a full commit', async () => {
    const harness = await harnessFor();
    expect(
      await harness.run(['package', 'import', 'https://git.example.test/pkg.git'], ALL),
    ).not.toBe(0);
    expect(harness.calls).toHaveLength(0);
  });

  it('writes the exported bundle with owner-only permissions', async () => {
    const dir = await tempDir();
    const out = path.join(dir, 'bundle.ambpack');
    const harness = await harnessFor();
    expect(
      await harness.run(['package', 'export', '--tag', 'feature:queues', '--out', out], ALL),
    ).toBe(0);
    expect(bodyOf(harness, 'POST', '/packages/export')).toEqual({ tag: 'feature:queues' });
    expect([...(await readFile(out))]).toEqual([1, 2, 3]);
    expect((await stat(out)).mode & 0o777).toBe(0o600);
  });

  it('sends a flavour overlay read from a YAML file', async () => {
    const dir = await tempDir();
    const file = path.join(dir, 'flavour.yaml');
    await writeFile(
      file,
      [
        'apiVersion: ambrosio/v2',
        'kind: PackageFlavour',
        'key: acme/calm',
        'basePackage:',
        '  key: acme/helper',
        "  versionRange: '^1.0.0'",
        '',
      ].join('\n'),
    );
    const harness = await harnessFor();
    expect(await harness.run(['package', 'flavour', 'acme/helper', '--file', file], ALL)).toBe(0);
    expect(bodyOf(harness, 'PUT', '/packages/acme%2Fhelper/flavour')).toMatchObject({
      key: 'acme/calm',
      basePackage: { key: 'acme/helper', versionRange: '^1.0.0' },
    });
  });
});

describe('library', () => {
  it('imports a Markdown file by its extension', async () => {
    const dir = await tempDir();
    const file = path.join(dir, 'queues.md');
    await writeFile(file, '# Queues\n');
    const harness = await harnessFor();
    expect(await harness.run(['library', 'import', file, '--key', 'acme/queues'], ALL)).toBe(0);
    expect(bodyOf(harness, 'POST', '/library/books/import')).toEqual({
      format: 'md',
      content: '# Queues\n',
      key: 'acme/queues',
    });
  });

  it('refuses a file that is neither Markdown nor HTML', async () => {
    const dir = await tempDir();
    const file = path.join(dir, 'queues.txt');
    await writeFile(file, 'text');
    const harness = await harnessFor();
    expect(await harness.run(['library', 'import', file], ALL)).not.toBe(0);
    expect(harness.calls).toHaveLength(0);
  });

  it('writes an export with owner-only permissions', async () => {
    const dir = await tempDir();
    const out = path.join(dir, 'queues.md');
    const harness = await harnessFor();
    expect(
      await harness.run(['library', 'export', 'acme/queues', '--format', 'md', '--out', out], ALL),
    ).toBe(0);
    expect(await readFile(out, 'utf8')).toBe('# Queues\n');
    expect((await stat(out)).mode & 0o777).toBe(0o600);
    expect(harness.calls[0]?.search.get('format')).toBe('md');
  });

  it('sends the placement with every repeated tag', async () => {
    const harness = await harnessFor();
    expect(
      await harness.run(
        [
          'library',
          'place',
          'acme/queues',
          '--shelf',
          'Study & Mastery',
          '--tag',
          'a',
          '--tag',
          'b',
        ],
        ALL,
      ),
    ).toBe(0);
    expect(bodyOf(harness, 'PUT', '/library/books/acme%2Fqueues/placement')).toEqual({
      shelf: 'Study & Mastery',
      tags: ['a', 'b'],
    });
  });

  it('omits collections and tags from the placement when no flag is given', async () => {
    const harness = await harnessFor();
    expect(
      await harness.run(['library', 'place', 'acme/queues', '--shelf', 'Study & Mastery'], ALL),
    ).toBe(0);
    expect(bodyOf(harness, 'PUT', '/library/books/acme%2Fqueues/placement')).toEqual({
      shelf: 'Study & Mastery',
    });
  });
});

describe('egm, signal and models', () => {
  it('starts an egm job and follows its events', async () => {
    const harness = await harnessFor();
    expect(await harness.run(['egm', 'draft', '--session', ID], ALL)).toBe(0);
    expect(bodyOf(harness, 'POST', '/egm/draft')).toEqual({ sessionId: ID });
    expect(sent(harness)).toEqual([
      'POST /egm/draft',
      `GET /egm/jobs/${ID}`,
      `GET /egm/jobs/${ID}/events`,
    ]);
    expect(harness.stdout()).toContain('completed');
  });

  it('fails the command when the egm job failed', async () => {
    const harness = await harnessFor(undefined, {
      [`GET ${PREFIX}/egm/jobs/${ID}`]: fixed({
        ...job,
        status: 'failed',
        errorCode: 'external_failed',
      }),
    });
    expect(await harness.run(['egm', 'draft', '--session', ID], ALL)).not.toBe(0);
  });

  it('sends the chosen signal action', async () => {
    const harness = await harnessFor();
    expect(await harness.run(['signal', 'proceed', 'sig-1', '--choice', 'park_in_hub'], ALL)).toBe(
      0,
    );
    expect(bodyOf(harness, 'POST', '/signals/sig-1/proceed')).toEqual({ choice: 'park_in_hub' });
    expect(await harness.run(['signal', 'proceed', 'sig-1', '--choice', 'nonsense'], ALL)).not.toBe(
      0,
    );
  });

  it('replaces the signal rules from a YAML list', async () => {
    const dir = await tempDir();
    const file = path.join(dir, 'rules.yaml');
    await writeFile(file, '[]\n');
    const harness = await harnessFor();
    expect(await harness.run(['signal', 'rules', 'set', '--file', file], ALL)).toBe(0);
    expect(bodyOf(harness, 'PUT', '/signals/rules')).toEqual({ rules: [] });
  });

  it('registers an adapter with the digest of the file', async () => {
    const dir = await tempDir();
    const file = path.join(dir, 'adapter.bin');
    await writeFile(file, 'weights');
    const harness = await harnessFor();
    const exit = await harness.run(
      [
        'models',
        'lora',
        'register',
        '--base',
        'base-model',
        '--job',
        'claim-triplet-extraction',
        '--file',
        file,
        '--license',
        'apache-2.0',
        '--cutoff',
        ISO,
        '--provenance-hash',
        HASH,
      ],
      ALL,
    );
    expect(exit).toBe(0);
    const body = bodyOf(harness, 'POST', '/models/lora') as {
      adapterSha256: string;
      corpusKind: string;
    };
    expect(body.adapterSha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(body.corpusKind).toBe('behaviour');
  });

  it('refuses a job that is not allowed for adapters before any request', async () => {
    const harness = await harnessFor();
    expect(
      await harness.run(
        [
          'models',
          'lora',
          'register',
          '--base',
          'b',
          '--job',
          'writer',
          '--file',
          '/nope',
          '--license',
          'x',
          '--cutoff',
          ISO,
          '--provenance-hash',
          HASH,
        ],
        ALL,
      ),
    ).not.toBe(0);
    expect(harness.calls).toHaveLength(0);
  });

  it('refuses a probe host that is not a loopback address', async () => {
    const harness = await harnessFor();
    expect(
      await harness.run(
        ['models', 'probe-local', '--runtime', 'ollama', '--host', '10.0.0.5', '--port', '11434'],
        ALL,
      ),
    ).not.toBe(0);
    expect(harness.calls).toHaveLength(0);
  });

  it('sends modes and teams only when binding brains', async () => {
    const harness = await harnessFor();
    expect(
      await harness.run(
        ['project', 'bind-brains', 'alpha', '--mode', 'single_team', '--team', 'team:core'],
        ALL,
      ),
    ).toBe(0);
    expect(bodyOf(harness, 'PUT', '/projects/alpha/brains')).toEqual({
      mode: 'single_team',
      bindings: [{ brainId: 'team:core', bindingRole: 'write_team' }],
    });
    expect(
      await harness.run(['project', 'bind-brains', 'alpha', '--mode', 'single_team'], ALL),
    ).not.toBe(0);
  });
});
