// SPDX-License-Identifier: Apache-2.0
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { hashPayload } from '@ambrosio/kernel';
import {
  buildTicketIssueCreateApprovalPayload,
  type TicketDraftResponse,
  type TicketPreviewResponse,
} from '@ambrosio/schemas';
import { afterEach, describe, expect, it } from 'vitest';

import {
  callJson,
  createCliHarness,
  jsonResponse,
  problemResponse,
  type CliHarness,
  type FetchCall,
  type RouteHandler,
} from '../testing/cli-harness.js';

import { brainCommands } from './brain.js';
import { ingestCommands } from './ingest.js';
import { intakeCommands } from './intake.js';
import { planCommands } from './plan.js';
import { DEFAULT_CANCEL_REASON, runCommands } from './run.js';
import { ticketCommands } from './ticket.js';
import { workCommands } from './work.js';

const ALL = [
  ticketCommands,
  ingestCommands,
  brainCommands,
  workCommands,
  intakeCommands,
  planCommands,
  runCommands,
];

const PREFIX = '/api/v2/ws/default';
const DRAFT_ID = '11111111-1111-4111-8111-111111111111';
const APPROVAL_ID = '22222222-2222-4222-8222-222222222222';
const WORK_ITEM_ID = '33333333-3333-4333-8333-333333333333';
const PLAN_ID = '44444444-4444-4444-8444-444444444444';
const INTAKE_ID = '55555555-5555-4555-8555-555555555555';
const RUN_ID = '66666666-6666-4666-8666-666666666666';
const SOURCE_ID = '77777777-7777-4777-8777-777777777777';
const QUESTION_ID = '88888888-8888-4888-8888-888888888888';
const HASH_A = `sha256:${'a'.repeat(64)}`;
const HASH_B = `sha256:${'b'.repeat(64)}`;
const HASH_C = `sha256:${'c'.repeat(64)}`;
const ISO = '2026-03-01T09:00:00.000Z';

const tempDirs: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

type Route = (call: FetchCall) => Response | Promise<Response>;
type Routes = Record<string, Route>;

function handlerFor(routes: Routes): RouteHandler {
  return (call) => routes[`${call.method} ${call.pathname}`]?.(call);
}

function ws(rest: string): string {
  return `${PREFIX}${rest}`;
}

function fixed(status: number, body: unknown): Route {
  return () => jsonResponse(status, body);
}

async function harnessFor(
  routes: Routes = {},
  ttyAnswers?: readonly string[],
): Promise<CliHarness> {
  return createCliHarness({
    home: await tempDir('amb-cmd-a-'),
    handler: handlerFor(routes),
    ...(ttyAnswers === undefined ? {} : { ttyAnswers }),
  });
}

function sent(harness: CliHarness): string[] {
  return harness.calls.map((call) => `${call.method} ${call.pathname.replace(PREFIX, '')}`);
}

const draft: TicketDraftResponse = {
  id: DRAFT_ID,
  status: 'validated',
  flavourKey: 'core/spike',
  flavourVersion: '1.0.0',
  site: 'example',
  project: 'DEMO',
  parentDraftId: null,
  childDraftIds: [],
  spec: {
    schema: 'ambrosio.ticket/spike@1',
    draftId: DRAFT_ID,
    origin: 'studio',
    flavour: { key: 'core/spike', version: '1.0.0' },
    target: { provider: 'local_md', container: 'DEMO', kind: 'Spike' },
    title: 'Investigate cache',
    sections: {},
    references: [],
    classification: 'internal',
  },
  createdAt: ISO,
  updatedAt: ISO,
};

const preview: TicketPreviewResponse = {
  markdown: '# Investigate cache',
  providerBody: { type: 'doc' },
  fieldMap: { summary: { value: 'Investigate cache', required: true } },
  parent: null,
  payload: { fields: { summary: 'Investigate cache' } },
  payloadHash: HASH_A,
  boardResolution: { kind: 'use', boardId: '12', boardName: 'Demo board', boardType: 'scrum' },
  boardFilter: { mismatch: null },
  allowBacklog: false,
  placementPlan: [],
  iterationOptions: [
    { id: '55', name: 'Sprint 12', state: 'active' },
    { id: '56', name: 'Sprint 13', state: 'future' },
    { id: '40', name: 'Sprint 9', state: 'closed' },
  ],
  citations: [],
};

const provider = {
  id: 'local_md',
  label: 'Local files',
  capabilities: { boards: true, iterations: true, publish: true, search: true },
};

const published = {
  draftId: DRAFT_ID,
  payloadHash: HASH_B,
  create: { status: 'succeeded' },
  place: { status: 'succeeded' },
  issueKey: 'DEMO-7',
};

const sprintPlacement = { kind: 'sprint', boardId: '12', sprintId: '55' } as const;

function approvalPayloadFor(
  placement: Parameters<typeof buildTicketIssueCreateApprovalPayload>[0]['placement'],
  overrides?: { readonly preview?: TicketPreviewResponse },
): unknown {
  return buildTicketIssueCreateApprovalPayload({
    draft,
    preview: overrides?.preview ?? preview,
    provider: 'local_md',
    container: 'DEMO',
    placement,
    childDraftIds: [],
    saveIterationAsDefault: false,
  });
}

type ApprovalFixture = {
  readonly id?: string;
  readonly action: string;
  readonly payloadHash: string;
  readonly binding: Record<string, string>;
  readonly status?: string;
  readonly expiresAt?: string;
  readonly consumedAt?: string | null;
};

function approvalView(fixture: ApprovalFixture): Record<string, unknown> {
  return {
    id: fixture.id ?? APPROVAL_ID,
    action: fixture.action,
    payloadHash: fixture.payloadHash,
    preview: {},
    binding: fixture.binding,
    status: fixture.status ?? 'issued',
    issuedAt: ISO,
    expiresAt: fixture.expiresAt ?? '2026-03-01T09:15:00.000Z',
    consumedAt: fixture.consumedAt ?? null,
  };
}

/** Server stand-in that issues an approval whose hash it computes from the posted payload. */
function issuingApprovals(options?: { readonly hash?: string }): Route {
  return (call) => {
    const body = callJson(call) as {
      action: string;
      payload: unknown;
      binding: Record<string, string>;
    };
    return jsonResponse(
      201,
      approvalView({
        action: body.action,
        payloadHash: options?.hash ?? hashPayload(body.payload),
        binding: body.binding,
      }),
    );
  };
}

function ticketRoutes(overrides: Routes = {}): Routes {
  return {
    [`GET ${ws(`/ticket-drafts/${DRAFT_ID}`)}`]: fixed(200, draft),
    [`GET ${ws('/ticket-provider')}`]: fixed(200, provider),
    [`GET ${ws(`/ticket-drafts/${DRAFT_ID}/preview`)}`]: fixed(200, preview),
    [`POST ${ws('/approvals')}`]: issuingApprovals(),
    [`POST ${ws(`/ticket-drafts/${DRAFT_ID}/publish`)}`]: fixed(200, published),
    ...overrides,
  };
}

function withPreview(change: Partial<TicketPreviewResponse>): Routes {
  return {
    [`GET ${ws(`/ticket-drafts/${DRAFT_ID}/preview`)}`]: fixed(200, { ...preview, ...change }),
  };
}

function postedTo(harness: CliHarness, suffix: string): FetchCall | undefined {
  return harness.calls.find((call) => call.method === 'POST' && call.pathname === ws(suffix));
}

/** The final stderr line as a problem document; the unechoed prompt may precede it on that line. */
function lastProblem(harness: CliHarness): unknown {
  const line = harness.stderr().trim().split('\n').at(-1) ?? '';
  return JSON.parse(line.replace(/^Approve\? \[y\/N\] /, ''));
}

function onlyJsonLine(harness: CliHarness): unknown {
  const lines = harness.stdout().trim().split('\n');
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0] ?? '');
}

describe('ticket new and search', () => {
  it('creates a draft from the flavour, site and project', async () => {
    const harness = await harnessFor({
      [`POST ${ws('/ticket-drafts')}`]: fixed(201, { ...draft, status: 'draft' }),
    });
    const exit = await harness.run(
      [
        'ticket',
        'new',
        '--flavour',
        'core/spike',
        '--site',
        'example',
        '--project',
        'DEMO',
        '--intent',
        'Find out why the cache misses',
      ],
      ALL,
    );
    expect(exit).toBe(0);
    expect(sent(harness)).toEqual(['POST /ticket-drafts']);
    expect(callJson(harness.calls[0] as FetchCall)).toEqual({
      flavourKey: 'core/spike',
      site: 'example',
      project: 'DEMO',
      intent: 'Find out why the cache misses',
    });
    expect(harness.stdout()).toContain(`draft ${DRAFT_ID} (draft) from core/spike`);
  });

  it('refuses a flavour that is not a key before sending anything', async () => {
    const harness = await harnessFor();
    const exit = await harness.run(
      ['ticket', 'new', '--flavour', 'Not A Key', '--site', 'example', '--project', 'DEMO'],
      ALL,
    );
    expect(exit).toBe(1);
    expect(harness.calls).toHaveLength(0);
  });

  it('searches tickets by text and lists key, status, kind and title', async () => {
    const issue = {
      provider: 'local_md',
      externalId: '1',
      externalKey: 'DEMO-7',
      url: null,
      kind: 'Story',
      title: 'Fix totals',
      statusCategory: 'todo',
      providerStatus: 'To Do',
      parentKey: null,
      labels: [],
      assignee: null,
      iteration: null,
      renderedBodyMd: '',
      updatedAt: ISO,
      providerMeta: {},
    };
    const harness = await harnessFor({
      [`GET ${ws('/tickets')}`]: fixed(200, { items: [issue], nextCursor: 'c2' }),
    });
    const exit = await harness.run(
      ['ticket', 'search', 'totals', '--container', 'DEMO', '--limit', '25'],
      ALL,
    );
    expect(exit).toBe(0);
    const call = harness.calls[0] as FetchCall;
    expect(call.method).toBe('GET');
    expect(call.search.get('text')).toBe('totals');
    expect(call.search.get('container')).toBe('DEMO');
    expect(call.search.get('limit')).toBe('25');
    expect(harness.stdout()).toContain('DEMO-7');
    expect(harness.stdout()).toContain('Fix totals');
    expect(harness.stdout()).toContain('--cursor c2');
  });

  it('refuses a search limit above the page maximum', async () => {
    const harness = await harnessFor();
    const exit = await harness.run(['ticket', 'search', 'totals', '--limit', '101'], ALL);
    expect(exit).toBe(1);
    expect(harness.calls).toHaveLength(0);
  });
});

describe('ticket publish', () => {
  it('shows the exact payload, hash and expiry, asks for approval and publishes once with the approved hash', async () => {
    const harness = await harnessFor(ticketRoutes(), ['y']);
    const exit = await harness.run(['ticket', 'publish', DRAFT_ID, '--iteration', '55'], ALL);
    expect(exit).toBe(0);
    expect(sent(harness)).toEqual([
      `GET /ticket-drafts/${DRAFT_ID}`,
      'GET /ticket-provider',
      `GET /ticket-drafts/${DRAFT_ID}/preview`,
      'POST /approvals',
      `POST /ticket-drafts/${DRAFT_ID}/publish`,
    ]);
    const expected = approvalPayloadFor(sprintPlacement);
    const approval = callJson(postedTo(harness, '/approvals') as FetchCall);
    expect(approval).toEqual({
      action: 'ticket.issue.create',
      payload: expected,
      binding: { destination: 'local_md:DEMO' },
    });
    expect(callJson(postedTo(harness, `/ticket-drafts/${DRAFT_ID}/publish`) as FetchCall)).toEqual({
      payloadHash: hashPayload(expected),
      approvalId: APPROVAL_ID,
      placement: sprintPlacement,
    });
    const err = harness.stderr();
    expect(err).toContain('ticket.issue.create');
    expect(err).toContain('local_md:DEMO');
    expect(err).toContain(hashPayload(expected));
    expect(err).toContain('2026-03-01T09:15:00.000Z');
    expect(err).toContain('15 minutes');
    expect(err).toContain('Approve? [y/N]');
    expect(harness.stdout()).toContain('published DEMO-7 (create: succeeded, place: succeeded)');
  });

  it('highlights the active iteration on a terminal without choosing it for the person', async () => {
    const harness = await harnessFor(ticketRoutes(), ['n']);
    const exit = await harness.run(['ticket', 'publish', DRAFT_ID, '--iteration', '56'], ALL);
    expect(exit).toBe(1);
    expect(harness.stderr()).toContain('* Sprint 12 (active) id: 55');
    expect(harness.stderr()).toContain('  Sprint 13 (future) id: 56');
    expect(harness.stderr()).toContain('never chosen for you');
    expect(postedTo(harness, `/ticket-drafts/${DRAFT_ID}/publish`)).toBeUndefined();
  });

  it('sends nothing at all without a terminal and without a console approval', async () => {
    const harness = await harnessFor(ticketRoutes());
    const exit = await harness.run(['ticket', 'publish', DRAFT_ID, '--iteration', '55'], ALL);
    expect(exit).toBe(1);
    expect(harness.calls).toHaveLength(0);
    expect(harness.stderr()).toContain('approval_required');
  });

  it('refuses to publish without an explicit placement', async () => {
    const harness = await harnessFor(ticketRoutes(), ['y']);
    const exit = await harness.run(['ticket', 'publish', DRAFT_ID], ALL);
    expect(exit).toBe(1);
    expect(harness.calls).toHaveLength(0);
    expect(harness.stderr()).toContain('Choose exactly one placement');
  });

  it('refuses two placements at once', async () => {
    const harness = await harnessFor(ticketRoutes(), ['y']);
    const exit = await harness.run(
      ['ticket', 'publish', DRAFT_ID, '--iteration', '55', '--backlog'],
      ALL,
    );
    expect(exit).toBe(1);
    expect(harness.calls).toHaveLength(0);
  });

  it('refuses the backlog when the board does not allow it and creates no approval', async () => {
    const harness = await harnessFor(ticketRoutes(), ['y']);
    const exit = await harness.run(['ticket', 'publish', DRAFT_ID, '--backlog'], ALL);
    expect(exit).toBe(1);
    expect(harness.stderr()).toContain('does not allow publishing to the backlog');
    expect(postedTo(harness, '/approvals')).toBeUndefined();
    expect(postedTo(harness, `/ticket-drafts/${DRAFT_ID}/publish`)).toBeUndefined();
  });

  it('publishes to the backlog when the board allows it', async () => {
    const harness = await harnessFor(ticketRoutes(withPreview({ allowBacklog: true })), ['y']);
    const exit = await harness.run(['ticket', 'publish', DRAFT_ID, '--backlog'], ALL);
    expect(exit).toBe(0);
    const body = callJson(postedTo(harness, `/ticket-drafts/${DRAFT_ID}/publish`) as FetchCall);
    expect(body).toMatchObject({ placement: { kind: 'backlog', boardId: '12' } });
  });

  it('confirms a board without iterations only when asked to', async () => {
    const harness = await harnessFor(ticketRoutes(withPreview({ iterationOptions: [] })), ['y']);
    const exit = await harness.run(
      ['ticket', 'publish', DRAFT_ID, '--no-iteration-confirmed'],
      ALL,
    );
    expect(exit).toBe(0);
    const body = callJson(postedTo(harness, `/ticket-drafts/${DRAFT_ID}/publish`) as FetchCall);
    expect(body).toMatchObject({
      placement: { kind: 'kanban', boardId: '12', confirmNoSprint: true },
    });
    expect(harness.stderr()).toContain('offers no iterations');
  });

  it('refuses an iteration the board does not offer or that is closed', async () => {
    const harness = await harnessFor(ticketRoutes(), ['y']);
    expect(await harness.run(['ticket', 'publish', DRAFT_ID, '--iteration', '999'], ALL)).toBe(1);
    expect(await harness.run(['ticket', 'publish', DRAFT_ID, '--iteration', '40'], ALL)).toBe(1);
    expect(postedTo(harness, '/approvals')).toBeUndefined();
  });

  it('prints why a board must be chosen first and stops before any approval', async () => {
    const harness = await harnessFor(
      ticketRoutes(
        withPreview({
          boardResolution: {
            kind: 'ask',
            reason: 'Two boards match this project; pick one in the console',
          },
        }),
      ),
      ['y'],
    );
    const exit = await harness.run(['ticket', 'publish', DRAFT_ID, '--iteration', '55'], ALL);
    expect(exit).toBe(1);
    expect(harness.stderr()).toContain('Two boards match this project; pick one in the console');
    expect(postedTo(harness, '/approvals')).toBeUndefined();
  });

  it('reports that publishing is unsupported when the provider is none', async () => {
    const harness = await harnessFor(
      ticketRoutes({
        [`GET ${ws('/ticket-provider')}`]: fixed(200, {
          id: 'none',
          label: 'None',
          capabilities: { boards: false, iterations: false, publish: false, search: false },
        }),
      }),
      ['y'],
    );
    const exit = await harness.run(['ticket', 'publish', DRAFT_ID, '--iteration', '55'], ALL);
    expect(exit).toBe(1);
    expect(harness.stderr()).toContain('unsupported_in_none_mode');
    expect(postedTo(harness, '/approvals')).toBeUndefined();
  });

  it('refuses to publish a draft that has child drafts', async () => {
    const harness = await harnessFor(
      ticketRoutes({
        [`GET ${ws(`/ticket-drafts/${DRAFT_ID}`)}`]: fixed(200, {
          ...draft,
          childDraftIds: ['99999999-9999-4999-8999-999999999999'],
        }),
      }),
      ['y'],
    );
    const exit = await harness.run(['ticket', 'publish', DRAFT_ID, '--iteration', '55'], ALL);
    expect(exit).toBe(1);
    expect(harness.stderr()).toContain('unsupported');
    expect(postedTo(harness, '/approvals')).toBeUndefined();
  });

  it('does not publish when the human declines or answers with an empty line', async () => {
    const declined = await harnessFor(ticketRoutes(), ['n']);
    expect(await declined.run(['ticket', 'publish', DRAFT_ID, '--iteration', '55'], ALL)).toBe(1);
    expect(declined.stderr()).toContain('cancelled');
    expect(postedTo(declined, `/ticket-drafts/${DRAFT_ID}/publish`)).toBeUndefined();

    const empty = await harnessFor(ticketRoutes(), ['']);
    expect(await empty.run(['ticket', 'publish', DRAFT_ID, '--iteration', '55'], ALL)).toBe(1);
    expect(postedTo(empty, `/ticket-drafts/${DRAFT_ID}/publish`)).toBeUndefined();
  });

  it('stops when the server hashes the payload differently from the CLI', async () => {
    const harness = await harnessFor(
      ticketRoutes({ [`POST ${ws('/approvals')}`]: issuingApprovals({ hash: HASH_C }) }),
      ['y'],
    );
    const exit = await harness.run(['ticket', 'publish', DRAFT_ID, '--iteration', '55'], ALL);
    expect(exit).toBe(1);
    expect(harness.stderr()).toContain('payload_hash_mismatch');
    expect(harness.stderr()).not.toContain('Approve? [y/N]');
    expect(postedTo(harness, `/ticket-drafts/${DRAFT_ID}/publish`)).toBeUndefined();
  });

  it('uses an approval issued in the console after verifying it, without a terminal', async () => {
    const expected = approvalPayloadFor(sprintPlacement);
    const harness = await harnessFor(
      ticketRoutes({
        [`GET ${ws(`/approvals/${APPROVAL_ID}`)}`]: fixed(
          200,
          approvalView({
            action: 'ticket.issue.create',
            payloadHash: hashPayload(expected),
            binding: { destination: 'local_md:DEMO' },
          }),
        ),
      }),
    );
    const exit = await harness.run(
      ['ticket', 'publish', DRAFT_ID, '--iteration', '55', '--approval', APPROVAL_ID],
      ALL,
    );
    expect(exit).toBe(0);
    expect(postedTo(harness, '/approvals')).toBeUndefined();
    expect(
      callJson(postedTo(harness, `/ticket-drafts/${DRAFT_ID}/publish`) as FetchCall),
    ).toMatchObject({
      approvalId: APPROVAL_ID,
      payloadHash: hashPayload(expected),
    });
  });

  it.each([
    ['covers a different payload', { payloadHash: HASH_C }, 'payload_hash_mismatch'],
    ['was already used', { status: 'consumed', consumedAt: ISO }, 'approval_used'],
    ['has expired', { expiresAt: '2026-03-01T08:59:00.000Z' }, 'approval_invalid'],
    ['was revoked', { status: 'revoked' }, 'approval_invalid'],
    ['was issued for another action', { action: 'plan.approve' }, 'approval_invalid'],
    [
      'is bound to another destination',
      { binding: { destination: 'local_md:OTHER' } },
      'approval_invalid',
    ],
  ] as const)('refuses a console approval that %s', async (_label, change, code) => {
    const expected = approvalPayloadFor(sprintPlacement);
    const view = approvalView({
      action: 'ticket.issue.create',
      payloadHash: hashPayload(expected),
      binding: { destination: 'local_md:DEMO' },
      ...change,
    });
    const harness = await harnessFor(
      ticketRoutes({ [`GET ${ws(`/approvals/${APPROVAL_ID}`)}`]: fixed(200, view) }),
    );
    const exit = await harness.run(
      ['ticket', 'publish', DRAFT_ID, '--iteration', '55', '--approval', APPROVAL_ID],
      ALL,
    );
    expect(exit).toBe(1);
    expect(harness.stderr()).toContain(code);
    expect(postedTo(harness, `/ticket-drafts/${DRAFT_ID}/publish`)).toBeUndefined();
  });

  it('refuses an approval id that is not an id before sending anything', async () => {
    const harness = await harnessFor(ticketRoutes(), ['y']);
    const exit = await harness.run(
      ['ticket', 'publish', DRAFT_ID, '--iteration', '55', '--approval', 'abc'],
      ALL,
    );
    expect(exit).toBe(1);
    expect(harness.calls).toHaveLength(0);
  });

  it('does not retry the write when the tracker outcome is unknown', async () => {
    const harness = await harnessFor(
      ticketRoutes({
        [`POST ${ws(`/ticket-drafts/${DRAFT_ID}/publish`)}`]: fixed(200, {
          ...published,
          create: { status: 'unknown', needsRecoveryConfirmation: true },
          place: undefined,
        }),
      }),
      ['y'],
    );
    const exit = await harness.run(['ticket', 'publish', DRAFT_ID, '--iteration', '55'], ALL);
    expect(exit).toBe(1);
    expect(harness.stderr()).toContain('unknown_outcome');
    expect(harness.calls.filter((call) => call.pathname.endsWith('/publish'))).toHaveLength(1);
  });

  it('keeps the prompt and payload on stderr so that --json prints one parseable document', async () => {
    const harness = await harnessFor(ticketRoutes(), ['y']);
    const exit = await harness.run(
      ['--json', 'ticket', 'publish', DRAFT_ID, '--iteration', '55'],
      ALL,
    );
    expect(exit).toBe(0);
    expect(onlyJsonLine(harness)).toMatchObject({ issueKey: 'DEMO-7' });
    expect(harness.stderr()).toContain('Approve? [y/N]');
  });

  it('reports a failed publish as a problem document with a non-zero exit', async () => {
    const harness = await harnessFor(
      ticketRoutes({
        [`POST ${ws(`/ticket-drafts/${DRAFT_ID}/publish`)}`]: () =>
          problemResponse(403, 'approval_invalid', 'plan payload hash does not match approval'),
      }),
      ['y'],
    );
    const exit = await harness.run(
      ['--json', 'ticket', 'publish', DRAFT_ID, '--iteration', '55'],
      ALL,
    );
    expect(exit).toBe(1);
    expect(harness.stdout()).toBe('');
    expect(lastProblem(harness)).toMatchObject({ code: 'approval_invalid' });
  });
});

describe('ingest', () => {
  async function sampleFile(): Promise<string> {
    const dir = await tempDir('amb-ingest-');
    const file = path.join(dir, 'notes.md');
    await writeFile(file, '# Notes\n');
    return file;
  }

  it('uploads the file as a multipart request without creating a source when no classification is given', async () => {
    const file = await sampleFile();
    const harness = await harnessFor({
      [`POST ${ws('/ingest')}`]: fixed(202, { id: INTAKE_ID, status: 'queued', startedAt: ISO }),
    });
    const exit = await harness.run(['ingest', file, '--note', 'from the wiki'], ALL);
    expect(exit).toBe(0);
    expect(sent(harness)).toEqual(['POST /ingest']);
    const form = (harness.calls[0] as FetchCall).form;
    const upload = form?.get('file');
    expect(upload).toBeInstanceOf(File);
    expect((upload as File).name).toBe('notes.md');
    expect(await (upload as File).text()).toBe('# Notes\n');
    expect(form?.get('note')).toBe('from the wiki');
    expect(form?.has('sourceId')).toBe(false);
    expect(harness.stdout()).toContain(`ingest ${INTAKE_ID} queued`);
  });

  it('registers a source with the classification first and uploads against it', async () => {
    const file = await sampleFile();
    const harness = await harnessFor({
      [`POST ${ws('/sources')}`]: fixed(201, {
        id: SOURCE_ID,
        uri: pathToFileURL(file).href,
        title: 'notes.md',
        classification: 'confidential',
        createdAt: ISO,
      }),
      [`POST ${ws('/ingest')}`]: fixed(202, { id: INTAKE_ID, status: 'queued', startedAt: ISO }),
    });
    const exit = await harness.run(['ingest', file, '--classification', 'confidential'], ALL);
    expect(exit).toBe(0);
    expect(sent(harness)).toEqual(['POST /sources', 'POST /ingest']);
    expect(callJson(harness.calls[0] as FetchCall)).toEqual({
      uri: pathToFileURL(file).href,
      title: 'notes.md',
      classification: 'confidential',
    });
    expect((harness.calls[1] as FetchCall).form?.get('sourceId')).toBe(SOURCE_ID);
  });

  it('rejects a directory, restricted material, an unknown level and a missing file before any request', async () => {
    const file = await sampleFile();
    const harness = await harnessFor();
    expect(await harness.run(['ingest', path.dirname(file)], ALL)).toBe(1);
    expect(harness.stderr()).toContain('Directories are not ingested');
    expect(await harness.run(['ingest', file, '--classification', 'restricted'], ALL)).toBe(1);
    expect(harness.stderr()).toContain('Restricted material is never ingested');
    expect(await harness.run(['ingest', file, '--classification', 'secret'], ALL)).toBe(1);
    expect(await harness.run(['ingest', path.join(path.dirname(file), 'absent.md')], ALL)).toBe(1);
    expect(harness.stderr()).toContain('not_found');
    expect(harness.calls).toHaveLength(0);
  });

  it('refuses a path that is not a regular file', async () => {
    const dir = await tempDir('amb-ingest-special-');
    await mkdir(path.join(dir, 'sub'));
    const harness = await harnessFor();
    expect(await harness.run(['ingest', path.join(dir, 'sub')], ALL)).toBe(1);
    expect(harness.calls).toHaveLength(0);
  });
});

const unit = {
  schema: 'ambrosio.ku/business-rule@1',
  key: 'acme/billing/rounding-rule',
  rev: 4,
  workspace: 'acme',
  flavour: 'business-rule',
  status: 'accepted',
  dok: 1,
  confidence: 'supported',
  humanConfirmed: true,
  classification: 'internal',
  halfLife: 'medium',
  scope: { domains: ['billing'], concepts: [], repos: [] },
  statement: 'Invoices round half up to the cent.\nSecond line of detail.',
  body: { rule: 'Round half up.' },
  tracks: { human: null, machine: null },
  evidence: [],
  validity: {
    observedAt: '2026-01-15',
    validFrom: null,
    validTo: null,
    lastVerifiedAt: '2026-03-01',
  },
  relations: [],
  provenance: { createdBy: 'run:1', acceptedBy: 'someone', acceptedAt: ISO },
};

describe('brain search', () => {
  it('lists each unit as key@revision with title, flavour and status', async () => {
    const harness = await harnessFor({
      [`GET ${ws('/units')}`]: fixed(200, {
        items: [
          unit,
          { ...unit, key: 'acme/billing/titled', rev: 2, body: { title: 'Titled rule' } },
        ],
        nextCursor: null,
      }),
    });
    const exit = await harness.run(['brain', 'search', 'rounding', '--limit', '200'], ALL);
    expect(exit).toBe(0);
    const call = harness.calls[0] as FetchCall;
    expect(call.search.get('q')).toBe('rounding');
    expect(call.search.get('limit')).toBe('200');
    expect(harness.stdout()).toContain('acme/billing/rounding-rule@r4');
    expect(harness.stdout()).toContain('Invoices round half up to the cent.');
    expect(harness.stdout()).not.toContain('Second line of detail.');
    expect(harness.stdout()).toContain('Titled rule');
    expect(harness.stdout()).toContain('business-rule');
    expect(harness.stdout()).toContain('accepted');
  });

  it('refuses a page size above the maximum or an empty query', async () => {
    const harness = await harnessFor();
    expect(await harness.run(['brain', 'search', 'rounding', '--limit', '201'], ALL)).toBe(1);
    expect(await harness.run(['brain', 'search', '   '], ALL)).toBe(1);
    expect(harness.calls).toHaveLength(0);
  });
});

const readiness = { definitionOfReady: 'passes', missing: [], blocking: [] };

const workItem = {
  id: WORK_ITEM_ID,
  title: 'Fix totals',
  origin: 'imported',
  importedVia: 'key',
  status: 'planned',
  ticketKey: 'DEMO-7',
  activePlanId: PLAN_ID,
  createdAt: ISO,
  updatedAt: ISO,
};

describe('work import', () => {
  const imported = {
    items: [{ item: workItem, disposition: 'created', readiness }],
  };

  async function importOnce(argv: readonly string[]): Promise<CliHarness> {
    const harness = await harnessFor({
      [`POST ${ws('/work-items/import')}`]: fixed(200, imported),
    });
    await harness.run(['work', 'import', ...argv], ALL);
    return harness;
  }

  it('imports a ticket key', async () => {
    const harness = await importOnce(['DEMO-7']);
    expect(callJson(harness.calls[0] as FetchCall)).toEqual({ keys: ['DEMO-7'] });
    expect(harness.stdout()).toContain('DEMO-7');
    expect(harness.stdout()).toContain('created');
  });

  it('sends an https address as a URL rather than a key', async () => {
    const harness = await importOnce(['https://tracker.example.test/browse/DEMO-7']);
    expect(callJson(harness.calls[0] as FetchCall)).toEqual({
      urls: ['https://tracker.example.test/browse/DEMO-7'],
    });
  });

  it('imports by query and by parent', async () => {
    const byQuery = await importOnce(['--query', 'totals']);
    expect(callJson(byQuery.calls[0] as FetchCall)).toEqual({ query: { text: 'totals' } });
    const byParent = await importOnce(['--parent', 'DEMO-1']);
    expect(callJson(byParent.calls[0] as FetchCall)).toEqual({ parent: 'DEMO-1' });
  });

  it('refuses a key together with a query and sends nothing', async () => {
    const harness = await importOnce(['DEMO-7', '--query', 'totals']);
    expect(harness.calls).toHaveLength(0);
    expect(harness.stderr()).toContain('validation_failed');
  });

  it('refuses no selector, two selectors and a URL that is not https', async () => {
    expect((await importOnce([])).calls).toHaveLength(0);
    expect((await importOnce(['--query', 'a', '--parent', 'B-1'])).calls).toHaveLength(0);
    const insecure = await importOnce(['http://tracker.example.test/browse/DEMO-7']);
    expect(insecure.calls).toHaveLength(0);
    expect(insecure.stderr()).toContain('https');
  });
});

const intakeRun = {
  id: INTAKE_ID,
  workItemId: WORK_ITEM_ID,
  depth: 'standard',
  depthReasons: ['routine change'],
  budget: { minutes: 30, researchers: 1 },
  spent: { minutes: 0, researchers: 0 },
  dossier: null,
  dossierHash: null,
  stale: false,
  questions: [],
  sources: [],
};

describe('intake', () => {
  it('starts the intake at the requested depth', async () => {
    const harness = await harnessFor({
      [`POST ${ws(`/work-items/${WORK_ITEM_ID}/intake`)}`]: fixed(200, {
        ...intakeRun,
        depth: 'deep',
      }),
    });
    const exit = await harness.run(['intake', WORK_ITEM_ID, '--depth', 'deep'], ALL);
    expect(exit).toBe(0);
    expect(callJson(harness.calls[0] as FetchCall)).toEqual({ depth: 'deep' });
    expect(harness.stdout()).toContain(`intake ${INTAKE_ID}: deep depth`);
  });

  it('lets the system choose the depth when none is requested', async () => {
    const harness = await harnessFor({
      [`POST ${ws(`/work-items/${WORK_ITEM_ID}/intake`)}`]: fixed(200, intakeRun),
    });
    expect(await harness.run(['intake', WORK_ITEM_ID], ALL)).toBe(0);
    expect(callJson(harness.calls[0] as FetchCall)).toEqual({});
  });

  it('rejects the baseline depth locally', async () => {
    const harness = await harnessFor();
    const exit = await harness.run(['intake', WORK_ITEM_ID, '--depth', 'baseline'], ALL);
    expect(exit).toBe(2);
    expect(harness.calls).toHaveLength(0);
  });

  it('refuses a work item that is not an id', async () => {
    const harness = await harnessFor();
    expect(await harness.run(['intake', 'DEMO-7'], ALL)).toBe(1);
    expect(harness.calls).toHaveLength(0);
  });
});

const dossier = {
  schema: 'ambrosio.intake-dossier@1',
  intakeId: 'intake-1',
  workItem: 'DEMO-7',
  origin: 'imported',
  depth: 'standard',
  depthReasons: ['routine change'],
  inputs: { ticketSnapshot: 'snap-1', snapshotHash: HASH_A, brainWatermark: 0, repos: {} },
  spec: { flavour: 'core/feature', status: 'confirmed', sections: {} },
  facts: [],
  conflicts: [],
  relatedWork: [],
  gaps: [],
  readiness,
  questions: [],
  assumptions: [],
  recommendation: { workKind: 'feature', profiles: [], repos: [] },
  usage: { toolCalls: 0, minutes: 5 },
  hash: HASH_A,
};

const plan = {
  id: PLAN_ID,
  plan: {
    planId: 'plan-1',
    workItem: 'DEMO-7',
    profile: 'standard',
    variant: 'a',
    intake: {
      id: 'intake-1',
      origin: 'imported',
      depth: 'standard',
      dossierHash: HASH_A,
      openBlockingQuestions: 0,
      assumptions: [],
    },
    steps: [
      {
        id: 's1',
        role: 'implement',
        blueprint: 'implementer@1',
        modelClass: 'fast-coder',
        dependsOn: [],
      },
    ],
    expectedPrs: [],
    prEdges: [],
    policyBundleHash: HASH_B,
    risks: [],
    questions: [],
    estimate: { minutes: 30, cursorUsage: 'low' },
  },
  planHash: HASH_C,
  dossierHash: HASH_A,
  intakeRunId: INTAKE_ID,
  stale: false,
  status: 'proposed',
};

const confirmedIntake = { ...intakeRun, dossier, dossierHash: HASH_A };

function planRoutes(overrides: Routes = {}): Routes {
  return {
    [`GET ${ws(`/plans/${PLAN_ID}`)}`]: fixed(200, plan),
    [`GET ${ws(`/intake/${INTAKE_ID}`)}`]: fixed(200, confirmedIntake),
    [`GET ${ws(`/work-items/${WORK_ITEM_ID}`)}`]: fixed(200, {
      ...workItem,
      intakeSubstate: 'confirmed',
    }),
    [`POST ${ws('/approvals')}`]: issuingApprovals(),
    [`POST ${ws(`/plans/${PLAN_ID}/approve`)}`]: fixed(200, { ...plan, status: 'approved' }),
    ...overrides,
  };
}

describe('plan approve', () => {
  it('approves the exact plan hash after the human confirms', async () => {
    const harness = await harnessFor(planRoutes(), ['y']);
    const exit = await harness.run(['plan', 'approve', PLAN_ID], ALL);
    expect(exit).toBe(0);
    expect(callJson(postedTo(harness, '/approvals') as FetchCall)).toEqual({
      action: 'plan.approve',
      payload: { planHash: HASH_C },
      binding: {},
    });
    expect(callJson(postedTo(harness, `/plans/${PLAN_ID}/approve`) as FetchCall)).toEqual({
      planHash: HASH_C,
      approvalId: APPROVAL_ID,
    });
    expect(harness.stderr()).toContain(hashPayload({ planHash: HASH_C }));
    expect(harness.stdout()).toContain(`plan ${PLAN_ID} approved`);
  });

  it('prints why a stale plan cannot be approved and creates no approval', async () => {
    const harness = await harnessFor(
      planRoutes({ [`GET ${ws(`/plans/${PLAN_ID}`)}`]: fixed(200, { ...plan, stale: true }) }),
      ['y'],
    );
    const exit = await harness.run(['plan', 'approve', PLAN_ID], ALL);
    expect(exit).toBe(1);
    expect(harness.stderr()).toContain('stale');
    expect(postedTo(harness, '/approvals')).toBeUndefined();
    expect(postedTo(harness, `/plans/${PLAN_ID}/approve`)).toBeUndefined();
  });

  it('refuses a plan whose intake dossier is not confirmed', async () => {
    const noDossier = await harnessFor(
      planRoutes({ [`GET ${ws(`/intake/${INTAKE_ID}`)}`]: fixed(200, intakeRun) }),
      ['y'],
    );
    expect(await noDossier.run(['plan', 'approve', PLAN_ID], ALL)).toBe(1);
    expect(noDossier.stderr()).toContain('dossier is not confirmed');
    expect(postedTo(noDossier, '/approvals')).toBeUndefined();

    const waiting = await harnessFor(
      planRoutes({
        [`GET ${ws(`/work-items/${WORK_ITEM_ID}`)}`]: fixed(200, {
          ...workItem,
          intakeSubstate: 'waiting_for_me',
        }),
      }),
      ['y'],
    );
    expect(await waiting.run(['plan', 'approve', PLAN_ID], ALL)).toBe(1);
    expect(waiting.stderr()).toContain('dossier is not confirmed');
    expect(postedTo(waiting, '/approvals')).toBeUndefined();
  });

  it('refuses a plan while a blocking question is open and names the question', async () => {
    const question = {
      id: QUESTION_ID,
      text: 'Which currency applies to refunds?',
      why: 'The totals differ per currency',
      checkedRefs: [],
      options: [],
      blocking: true,
      audience: 'me',
      channel: 'console',
      status: 'open',
    };
    const harness = await harnessFor(
      planRoutes({
        [`GET ${ws(`/intake/${INTAKE_ID}`)}`]: fixed(200, {
          ...confirmedIntake,
          questions: [question],
        }),
      }),
      ['y'],
    );
    const exit = await harness.run(['--json', 'plan', 'approve', PLAN_ID], ALL);
    expect(exit).toBe(1);
    const problem = JSON.parse(harness.stderr().trim().split('\n').at(-1) ?? '') as {
      title: string;
      details: { openQuestions: string[] };
    };
    expect(problem.title).toContain('1 blocking question is still open');
    expect(problem.details.openQuestions).toEqual(['Which currency applies to refunds?']);
    expect(postedTo(harness, '/approvals')).toBeUndefined();
  });

  it('needs a terminal or a console approval and writes nothing without them', async () => {
    const harness = await harnessFor(planRoutes());
    const exit = await harness.run(['plan', 'approve', PLAN_ID], ALL);
    expect(exit).toBe(1);
    expect(harness.stderr()).toContain('approval_required');
    expect(harness.calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('reports a plan that is already approved without asking again', async () => {
    const harness = await harnessFor(
      planRoutes({
        [`GET ${ws(`/plans/${PLAN_ID}`)}`]: fixed(200, { ...plan, status: 'approved' }),
      }),
      ['y'],
    );
    const exit = await harness.run(['plan', 'approve', PLAN_ID], ALL);
    expect(exit).toBe(0);
    expect(harness.stdout()).toContain('already approved');
    expect(postedTo(harness, '/approvals')).toBeUndefined();
  });

  it('uses an approval issued in the console for the same plan hash', async () => {
    const harness = await harnessFor(
      planRoutes({
        [`GET ${ws(`/approvals/${APPROVAL_ID}`)}`]: fixed(
          200,
          approvalView({
            action: 'plan.approve',
            payloadHash: hashPayload({ planHash: HASH_C }),
            binding: {},
          }),
        ),
      }),
    );
    const exit = await harness.run(['plan', 'approve', PLAN_ID, '--approval', APPROVAL_ID], ALL);
    expect(exit).toBe(0);
    expect(postedTo(harness, '/approvals')).toBeUndefined();
    expect(callJson(postedTo(harness, `/plans/${PLAN_ID}/approve`) as FetchCall)).toEqual({
      planHash: HASH_C,
      approvalId: APPROVAL_ID,
    });
  });
});

const run = {
  id: RUN_ID,
  workItemId: WORK_ITEM_ID,
  planId: PLAN_ID,
  workflowKey: 'core/feature',
  status: 'queued',
  runner: 'cursor-cli',
  startedAt: null,
  completedAt: null,
  steps: [],
  gates: [],
};

function runRoutes(overrides: Routes = {}): Routes {
  return {
    [`GET ${ws(`/work-items/${WORK_ITEM_ID}`)}`]: fixed(200, workItem),
    [`GET ${ws(`/plans/${PLAN_ID}`)}`]: fixed(200, { ...plan, status: 'approved' }),
    [`GET ${ws(`/intake/${INTAKE_ID}`)}`]: fixed(200, confirmedIntake),
    [`POST ${ws('/runs')}`]: fixed(201, run),
    ...overrides,
  };
}

describe('run start and cancel', () => {
  it('starts a run from the approved plan of the work item with the agent choices', async () => {
    const harness = await harnessFor(runRoutes());
    const exit = await harness.run(
      [
        'run',
        'start',
        WORK_ITEM_ID,
        '--workflow',
        'core/feature',
        '--use',
        'core/reviewer',
        '--use',
        'core/tester',
        '--skip',
        'core/security',
      ],
      ALL,
    );
    expect(exit).toBe(0);
    expect(callJson(postedTo(harness, '/runs') as FetchCall)).toEqual({
      workItemId: WORK_ITEM_ID,
      workflowKey: 'core/feature',
      planId: PLAN_ID,
      use: ['core/reviewer', 'core/tester'],
      exclude: ['core/security'],
    });
    expect(harness.stdout()).toContain(`run ${RUN_ID} queued (core/feature)`);
  });

  it('uses the plan named by --plan without reading the work item', async () => {
    const harness = await harnessFor(runRoutes());
    const exit = await harness.run(
      ['run', 'start', WORK_ITEM_ID, '--workflow', 'core/feature', '--plan', PLAN_ID],
      ALL,
    );
    expect(exit).toBe(0);
    expect(sent(harness)).toEqual([
      `GET /plans/${PLAN_ID}`,
      `GET /intake/${INTAKE_ID}`,
      'POST /runs',
    ]);
    expect(callJson(postedTo(harness, '/runs') as FetchCall)).toEqual({
      workItemId: WORK_ITEM_ID,
      workflowKey: 'core/feature',
      planId: PLAN_ID,
    });
  });

  it('refuses an agent that is both used and skipped before any request', async () => {
    const harness = await harnessFor(runRoutes());
    const exit = await harness.run(
      [
        'run',
        'start',
        WORK_ITEM_ID,
        '--workflow',
        'core/feature',
        '--use',
        'core/reviewer',
        '--skip',
        'core/reviewer',
      ],
      ALL,
    );
    expect(exit).toBe(1);
    expect(harness.calls).toHaveLength(0);
    expect(harness.stderr()).toContain('both used and skipped');
  });

  it('never posts a run for a work item without an approved plan', async () => {
    const noPlan = await harnessFor(
      runRoutes({
        [`GET ${ws(`/work-items/${WORK_ITEM_ID}`)}`]: fixed(200, {
          ...workItem,
          activePlanId: undefined,
        }),
      }),
    );
    expect(
      await noPlan.run(['run', 'start', WORK_ITEM_ID, '--workflow', 'core/feature'], ALL),
    ).toBe(1);
    expect(noPlan.stderr()).toContain('precondition_failed');
    expect(postedTo(noPlan, '/runs')).toBeUndefined();

    const proposed = await harnessFor(
      runRoutes({ [`GET ${ws(`/plans/${PLAN_ID}`)}`]: fixed(200, plan) }),
    );
    expect(
      await proposed.run(['run', 'start', WORK_ITEM_ID, '--workflow', 'core/feature'], ALL),
    ).toBe(1);
    expect(proposed.stderr()).toContain('precondition_failed');
    expect(postedTo(proposed, '/runs')).toBeUndefined();
  });

  it('cancels a run with the default reason or the reason given', async () => {
    const harness = await harnessFor({
      [`POST ${ws(`/runs/${RUN_ID}/cancel`)}`]: fixed(200, { ...run, status: 'cancelled' }),
    });
    expect(await harness.run(['run', 'cancel', RUN_ID], ALL)).toBe(0);
    expect(callJson(harness.calls[0] as FetchCall)).toEqual({ reason: DEFAULT_CANCEL_REASON });
    expect(await harness.run(['run', 'cancel', RUN_ID, '--reason', 'wrong branch'], ALL)).toBe(0);
    expect(callJson(harness.calls[1] as FetchCall)).toEqual({ reason: 'wrong branch' });
    expect(harness.stdout()).toContain(`run ${RUN_ID} cancelled`);
  });

  it('refuses an empty cancellation reason', async () => {
    const harness = await harnessFor();
    expect(await harness.run(['run', 'cancel', RUN_ID, '--reason', '  '], ALL)).toBe(1);
    expect(harness.calls).toHaveLength(0);
  });
});

describe('json output and failures', () => {
  it('prints one parseable document for a successful command', async () => {
    const harness = await harnessFor({
      [`POST ${ws(`/runs/${RUN_ID}/cancel`)}`]: fixed(200, { ...run, status: 'cancelled' }),
    });
    const exit = await harness.run(['--json', 'run', 'cancel', RUN_ID], ALL);
    expect(exit).toBe(0);
    expect(onlyJsonLine(harness)).toMatchObject({ id: RUN_ID, status: 'cancelled' });
  });

  it('turns a server problem into a non-zero exit and a problem document on stderr', async () => {
    const harness = await harnessFor({
      [`POST ${ws(`/runs/${RUN_ID}/cancel`)}`]: () =>
        problemResponse(404, 'not_found', 'no such run'),
    });
    const exit = await harness.run(['--json', 'run', 'cancel', RUN_ID], ALL);
    expect(exit).toBe(1);
    expect(harness.stdout()).toBe('');
    expect(JSON.parse(harness.stderr().trim())).toMatchObject({ code: 'not_found', status: 404 });
  });

  it('routes every call to the selected workspace with that workspace token', async () => {
    const home = await tempDir('amb-cmd-a-ws-');
    const harness = await createCliHarness({
      home,
      workspace: 'default',
      tokenSlugs: ['default', 'acme'],
      handler: handlerFor({
        'POST /api/v2/ws/acme/runs/66666666-6666-4666-8666-666666666666/cancel': fixed(200, run),
      }),
    });
    const exit = await harness.run(['--workspace', 'acme', 'run', 'cancel', RUN_ID], ALL);
    expect(exit).toBe(0);
    expect(harness.calls[0]?.headers['authorization']).toBe(`Bearer ${harness.tokens['acme']}`);
  });
});
