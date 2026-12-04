// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { hashPayload } from '@ambrosio/kernel';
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

import { changesetCommand } from './changeset.js';
import { decisionCommand } from './decision.js';
import { evalCommand } from './eval.js';
import { exportCommand } from './export.js';
import { judgeCommand } from './judge.js';
import { privacyCommand, sourceCommand } from './privacy-and-source-events.js';

const ALL = [
  changesetCommand,
  sourceCommand,
  privacyCommand,
  decisionCommand,
  exportCommand,
  evalCommand,
  judgeCommand,
];

const PREFIX = '/api/v2/ws/default';
const ISO = '2026-03-01T09:00:00.000Z';
const ID_A = '11111111-1111-4111-8111-111111111111';
const APPROVAL_ID = '22222222-2222-4222-8222-222222222222';
const SOURCE_ID = '33333333-3333-4333-8333-333333333333';
const HASH = `sha256:${'a'.repeat(64)}`;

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

function ws(rest: string): string {
  return `${PREFIX}${rest}`;
}

function fixed(status: number, body: unknown): Route {
  return () => jsonResponse(status, body);
}

function handlerFor(routes: Routes): RouteHandler {
  return (call) => routes[`${call.method} ${call.pathname}`]?.(call);
}

async function harnessFor(
  routes: Routes = {},
  ttyAnswers?: readonly string[],
): Promise<CliHarness> {
  return createCliHarness({
    home: await tempDir('amb-cmd-truth-'),
    handler: handlerFor(routes),
    ...(ttyAnswers === undefined ? {} : { ttyAnswers }),
  });
}

function sent(harness: CliHarness): string[] {
  return harness.calls.map((call) => `${call.method} ${call.pathname.replace(PREFIX, '')}`);
}

function posted(harness: CliHarness, suffix: string): FetchCall | undefined {
  return harness.calls.find((call) => call.method === 'POST' && call.pathname === ws(suffix));
}

function onlyJsonLine(harness: CliHarness): unknown {
  const lines = harness.stdout().trim().split('\n');
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0] ?? '');
}

function issuingApprovals(): Route {
  return (call) => {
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
}

function changeset(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ID_A,
    status: 'staged',
    proposalIds: [SOURCE_ID],
    batchHash: HASH,
    gateOutcome: null,
    createdAt: ISO,
    publishedAt: null,
    ...overrides,
  };
}

describe('changeset', () => {
  it('lists changesets filtered by status', async () => {
    const harness = await harnessFor({
      [`GET ${ws('/changesets')}`]: fixed(200, { items: [changeset()], nextCursor: null }),
    });
    expect(await harness.run(['changeset', 'list', '--status', 'staged'], ALL)).toBe(0);
    expect(harness.calls[0]?.search.get('status')).toBe('staged');
    expect(harness.stdout()).toContain(ID_A);
  });

  it('rejects a status the list does not offer', async () => {
    const harness = await harnessFor();
    expect(await harness.run(['changeset', 'list', '--status', 'blocked'], ALL)).not.toBe(0);
    expect(harness.calls).toHaveLength(0);
  });

  it('shows one changeset', async () => {
    const harness = await harnessFor({
      [`GET ${ws(`/changesets/${ID_A}`)}`]: fixed(200, changeset()),
    });
    expect(await harness.run(['changeset', 'show', ID_A], ALL)).toBe(0);
    expect(harness.stdout()).toContain(HASH);
  });

  it('rejects a changeset that is not an id', async () => {
    const harness = await harnessFor();
    expect(await harness.run(['changeset', 'show', 'latest'], ALL)).not.toBe(0);
    expect(harness.calls).toHaveLength(0);
  });

  it('passes the gate with a zero exit', async () => {
    const harness = await harnessFor({
      [`POST ${ws(`/changesets/${ID_A}/gate`)}`]: fixed(200, {
        id: ID_A,
        outcome: 'pass',
        failingQuestions: [],
      }),
    });
    expect(await harness.run(['changeset', 'gate', ID_A], ALL)).toBe(0);
    expect(callJson(posted(harness, `/changesets/${ID_A}/gate`) as FetchCall)).toEqual({});
  });

  it.each(['quality_block', 'safety_block'])(
    'exits non-zero when the gate answers %s',
    async (outcome) => {
      const harness = await harnessFor({
        [`POST ${ws(`/changesets/${ID_A}/gate`)}`]: fixed(200, {
          id: ID_A,
          outcome,
          failingQuestions: ['What is the retention period?'],
        }),
      });
      expect(await harness.run(['changeset', 'gate', ID_A], ALL)).not.toBe(0);
      expect(harness.stdout()).toContain('What is the retention period?');
    },
  );

  it('publishes a passing changeset without an approval', async () => {
    const harness = await harnessFor({
      [`GET ${ws(`/changesets/${ID_A}`)}`]: fixed(200, changeset({ gateOutcome: 'pass' })),
      [`POST ${ws(`/changesets/${ID_A}/publish`)}`]: fixed(200, changeset({ status: 'published' })),
    });
    expect(await harness.run(['changeset', 'publish', ID_A], ALL)).toBe(0);
    expect(callJson(posted(harness, `/changesets/${ID_A}/publish`) as FetchCall)).toEqual({});
    expect(posted(harness, '/approvals')).toBeUndefined();
  });

  it('refuses to publish a quality block without an override reason', async () => {
    const harness = await harnessFor({
      [`GET ${ws(`/changesets/${ID_A}`)}`]: fixed(200, changeset({ gateOutcome: 'quality_block' })),
    });
    expect(await harness.run(['changeset', 'publish', ID_A], ALL)).not.toBe(0);
    expect(harness.stderr()).toContain('--override-reason');
    expect(posted(harness, `/changesets/${ID_A}/publish`)).toBeUndefined();
    expect(posted(harness, '/approvals')).toBeUndefined();
  });

  it('requests changeset.override_quality approval before publishing past a quality block', async () => {
    const harness = await harnessFor(
      {
        [`GET ${ws(`/changesets/${ID_A}`)}`]: fixed(
          200,
          changeset({ gateOutcome: 'quality_block' }),
        ),
        [`POST ${ws('/approvals')}`]: issuingApprovals(),
        [`POST ${ws(`/changesets/${ID_A}/publish`)}`]: fixed(
          200,
          changeset({ status: 'published', gateOutcome: 'quality_block' }),
        ),
      },
      ['y'],
    );
    const exit = await harness.run(
      ['changeset', 'publish', ID_A, '--override-reason', 'Accepted risk'],
      ALL,
    );
    expect(exit).toBe(0);
    expect(callJson(posted(harness, '/approvals') as FetchCall)).toEqual({
      action: 'changeset.override_quality',
      payload: { changesetId: ID_A, batchHash: HASH, reason: 'Accepted risk' },
      binding: {},
    });
    expect(callJson(posted(harness, `/changesets/${ID_A}/publish`) as FetchCall)).toEqual({
      reason: 'Accepted risk',
      approvalId: APPROVAL_ID,
    });
  });

  it('sends no publish for an override without a terminal or approval', async () => {
    const harness = await harnessFor({
      [`GET ${ws(`/changesets/${ID_A}`)}`]: fixed(200, changeset({ gateOutcome: 'quality_block' })),
    });
    const exit = await harness.run(
      ['changeset', 'publish', ID_A, '--override-reason', 'Accepted risk'],
      ALL,
    );
    expect(exit).not.toBe(0);
    expect(harness.stderr()).toContain('approval_required');
    expect(posted(harness, `/changesets/${ID_A}/publish`)).toBeUndefined();
  });

  it('says a safety block cannot be published and sends nothing', async () => {
    const harness = await harnessFor({
      [`GET ${ws(`/changesets/${ID_A}`)}`]: fixed(200, changeset({ gateOutcome: 'safety_block' })),
    });
    const exit = await harness.run(
      ['changeset', 'publish', ID_A, '--override-reason', 'Please'],
      ALL,
    );
    expect(exit).not.toBe(0);
    expect(harness.stderr()).toContain('cannot be published');
    expect(sent(harness)).toEqual([`GET /changesets/${ID_A}`]);
  });

  it('reverts one changeset', async () => {
    const harness = await harnessFor({
      [`POST ${ws(`/changesets/${ID_A}/revert`)}`]: fixed(200, changeset({ status: 'reverted' })),
    });
    expect(await harness.run(['changeset', 'revert', ID_A], ALL)).toBe(0);
    expect(callJson(posted(harness, `/changesets/${ID_A}/revert`) as FetchCall)).toEqual({});
  });

  it('offers no batch resolution', async () => {
    const harness = await harnessFor();
    expect(await harness.run(['changeset', 'publish-all'], ALL)).not.toBe(0);
    expect(harness.calls).toHaveLength(0);
  });
});

describe('source event and privacy purge', () => {
  const event = {
    id: ID_A,
    sourceId: SOURCE_ID,
    sourceKey: 'k',
    kind: 'deleted',
    reason: 'Removed upstream',
    recordedAt: ISO,
    actor: 'owner',
  };

  it('records a deleted event with its detail as the reason', async () => {
    const harness = await harnessFor({
      [`POST ${ws(`/sources/${SOURCE_ID}/events`)}`]: fixed(201, event),
    });
    const exit = await harness.run(
      ['source', 'event', SOURCE_ID, '--kind', 'deleted', '--detail', 'Removed upstream'],
      ALL,
    );
    expect(exit).toBe(0);
    expect(callJson(posted(harness, `/sources/${SOURCE_ID}/events`) as FetchCall)).toEqual({
      kind: 'deleted',
      reason: 'Removed upstream',
    });
  });

  it('records a reclassification with the new classification', async () => {
    const harness = await harnessFor({
      [`POST ${ws(`/sources/${SOURCE_ID}/events`)}`]: fixed(201, {
        ...event,
        kind: 'reclassified',
      }),
    });
    const exit = await harness.run(
      ['source', 'event', SOURCE_ID, '--kind', 'reclassified', '--classification', 'confidential'],
      ALL,
    );
    expect(exit).toBe(0);
    expect(callJson(posted(harness, `/sources/${SOURCE_ID}/events`) as FetchCall)).toMatchObject({
      kind: 'reclassified',
      newClassification: 'confidential',
    });
  });

  it('refuses a reclassification without a classification before any request', async () => {
    const harness = await harnessFor();
    const exit = await harness.run(
      ['source', 'event', SOURCE_ID, '--kind', 'access_narrowed'],
      ALL,
    );
    expect(exit).not.toBe(0);
    expect(harness.calls).toHaveLength(0);
  });

  it('refuses an unknown event kind', async () => {
    const harness = await harnessFor();
    expect(await harness.run(['source', 'event', SOURCE_ID, '--kind', 'vanished'], ALL)).not.toBe(
      0,
    );
    expect(harness.calls).toHaveLength(0);
  });

  it('sends nothing for a purge without approval', async () => {
    const harness = await harnessFor({
      [`POST ${ws('/privacy/purge')}`]: fixed(200, {}),
    });
    const exit = await harness.run(['privacy', 'purge', SOURCE_ID], ALL);
    expect(exit).not.toBe(0);
    expect(harness.stderr()).toContain('approval_required');
    expect(harness.calls).toHaveLength(0);
  });

  it('purges once after approval bound to the target', async () => {
    const harness = await harnessFor(
      {
        [`POST ${ws('/approvals')}`]: issuingApprovals(),
        [`POST ${ws('/privacy/purge')}`]: fixed(200, {
          target: SOURCE_ID,
          unitsAffected: 3,
          residualStores: [],
          status: 'completed',
          purgedAt: ISO,
        }),
      },
      ['y'],
    );
    expect(await harness.run(['privacy', 'purge', SOURCE_ID], ALL)).toBe(0);
    expect(callJson(posted(harness, '/approvals') as FetchCall)).toMatchObject({
      action: 'privacy.purge',
      binding: { destination: SOURCE_ID },
    });
    expect(callJson(posted(harness, '/privacy/purge') as FetchCall)).toEqual({
      target: SOURCE_ID,
      approvalId: APPROVAL_ID,
    });
    expect(harness.stdout()).toContain('units affected: 3');
  });
});

describe('decision', () => {
  it('traces a decision upstream by default', async () => {
    const harness = await harnessFor({
      [`GET ${ws('/decisions/acme%2Fchoice/chain')}`]: fixed(200, {
        unitKey: 'acme/choice',
        direction: 'upstream',
        nodes: [
          {
            unitKey: 'acme/cause',
            depth: 1,
            path: ['acme/choice', 'acme/cause'],
            causalKind: 'CAUSED',
          },
        ],
      }),
    });
    expect(await harness.run(['decision', 'trace', 'acme/choice'], ALL)).toBe(0);
    expect(harness.calls[0]?.search.get('direction')).toBe('upstream');
    expect(harness.stdout()).toContain('acme/cause');
  });

  it('sends the chosen direction', async () => {
    const harness = await harnessFor({
      [`GET ${ws('/decisions/acme%2Fchoice/chain')}`]: fixed(200, {
        unitKey: 'acme/choice',
        direction: 'downstream',
        nodes: [],
      }),
    });
    expect(
      await harness.run(['decision', 'trace', 'acme/choice', '--direction', 'downstream'], ALL),
    ).toBe(0);
    expect(harness.calls[0]?.search.get('direction')).toBe('downstream');
  });

  it('finds precedents with a limit', async () => {
    const harness = await harnessFor({
      [`GET ${ws('/decisions/precedents')}`]: fixed(200, {
        items: [{ unitKey: 'acme/earlier', statement: 'We chose X', similarity: 0.82 }],
      }),
    });
    expect(
      await harness.run(['decision', 'precedents', 'Should we use X?', '--limit', '3'], ALL),
    ).toBe(0);
    expect(harness.calls[0]?.search.get('q')).toBe('Should we use X?');
    expect(harness.calls[0]?.search.get('limit')).toBe('3');
    expect(harness.stdout()).toContain('We chose X');
  });

  it.each(['0', '21', 'x'])('rejects the limit %s before any request', async (limit) => {
    const harness = await harnessFor();
    expect(await harness.run(['decision', 'precedents', 'q', '--limit', limit], ALL)).not.toBe(0);
    expect(harness.calls).toHaveLength(0);
  });
});

describe('export prov-o', () => {
  it('writes a turtle document to a file only the owner can read', async () => {
    const dir = await tempDir('amb-provo-');
    const target = path.join(dir, 'graph.ttl');
    const turtle = '@prefix prov: <http://www.w3.org/ns/prov#> .\n';
    const harness = await harnessFor({
      [`GET ${ws('/exports/prov-o')}`]: () =>
        new Response(turtle, {
          status: 200,
          headers: { 'content-type': 'text/turtle; charset=utf-8' },
        }),
    });
    const exit = await harness.run(
      ['export', 'prov-o', '--format', 'turtle', '--out', target],
      ALL,
    );
    expect(exit).toBe(0);
    expect(harness.calls[0]?.search.get('format')).toBe('turtle');
    expect(await readFile(target, 'utf8')).toBe(turtle);
    expect((await stat(target)).mode & 0o777).toBe(0o600);
  });

  it('prints a JSON-LD document to stdout and passes the unit', async () => {
    const harness = await harnessFor({
      [`GET ${ws('/exports/prov-o')}`]: fixed(200, { '@context': 'x' }),
    });
    expect(await harness.run(['export', 'prov-o', '--unit', 'acme/unit', '--json'], ALL)).toBe(0);
    expect(harness.calls[0]?.search.get('unit')).toBe('acme/unit');
    expect(onlyJsonLine(harness)).toEqual({ '@context': 'x' });
  });

  it('refuses an unknown format', async () => {
    const harness = await harnessFor();
    expect(await harness.run(['export', 'prov-o', '--format', 'xml'], ALL)).not.toBe(0);
    expect(harness.calls).toHaveLength(0);
  });
});

describe('eval baseline and run', () => {
  const view = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: ID_A,
    kind: 'full',
    status: 'completed',
    startedAt: ISO,
    completedAt: ISO,
    metrics: [
      { arm: 'treatment', stratum: 'current', numerator: 8, denominator: 10, accuracy: 0.8 },
    ],
    failureLabels: [],
    continual: { acc: 0.8, bwt: -0.01, fwt: 0.02 },
    ...overrides,
  });

  it('starts the baseline', async () => {
    const harness = await harnessFor({
      [`POST ${ws('/eval/baseline')}`]: fixed(200, view({ kind: 'baseline' })),
    });
    expect(await harness.run(['eval', 'baseline', '--max-cost', '5'], ALL)).toBe(0);
    expect(callJson(posted(harness, '/eval/baseline') as FetchCall)).toEqual({ maxCostUsd: 5 });
  });

  it('starts a run and polls it until it completes', async () => {
    let reads = 0;
    const harness = await harnessFor({
      [`POST ${ws('/eval/runs')}`]: fixed(200, view({ status: 'queued', completedAt: null })),
      [`GET ${ws(`/eval/runs/${ID_A}`)}`]: () => {
        reads += 1;
        return jsonResponse(200, view());
      },
    });
    expect(await harness.run(['eval', 'run', '--kind', 'full', '--arm', 'treatment'], ALL)).toBe(0);
    expect(reads).toBe(1);
    expect(callJson(posted(harness, '/eval/runs') as FetchCall)).toEqual({
      kind: 'full',
      arms: ['treatment'],
    });
    expect(harness.stdout()).toContain('failure labels: none');
    expect(harness.stdout()).toContain('ACC 0.800');
  });

  it('exits non-zero when the run failed', async () => {
    const harness = await harnessFor({
      [`POST ${ws('/eval/runs')}`]: fixed(200, view({ status: 'failed' })),
    });
    expect(await harness.run(['eval', 'run'], ALL)).not.toBe(0);
  });

  it('exits non-zero when a completed run recorded failure labels', async () => {
    const harness = await harnessFor({
      [`POST ${ws('/eval/runs')}`]: fixed(
        200,
        view({ failureLabels: [{ label: 'retrieval-miss', count: 2 }] }),
      ),
    });
    expect(await harness.run(['eval', 'run'], ALL)).not.toBe(0);
    expect(harness.stdout()).toContain('retrieval-miss 2');
  });

  it('does not treat baseline or run as blueprint keys', async () => {
    const harness = await harnessFor({
      [`POST ${ws('/eval/baseline')}`]: fixed(200, view({ kind: 'baseline' })),
    });
    expect(await harness.run(['eval', 'baseline'], ALL)).toBe(0);
    expect(sent(harness)).toEqual(['POST /eval/baseline']);
  });

  it('refuses an unknown run kind', async () => {
    const harness = await harnessFor();
    expect(await harness.run(['eval', 'run', '--kind', 'tiny'], ALL)).not.toBe(0);
    expect(harness.calls).toHaveLength(0);
  });
});

describe('judge measure', () => {
  const measurements = {
    items: [
      { flavour: 'fact', labelled: 20, agreement: 0.9 },
      { flavour: 'decision', labelled: 5, agreement: null },
    ],
  };
  const calibration = {
    flavours: [
      { flavour: 'fact', brier: 0.1, reliability: [] },
      { flavour: 'decision', brier: null, reliability: [] },
    ],
  };

  it('reads measurements and narrows to one family', async () => {
    const harness = await harnessFor({
      [`GET ${ws('/judges/measurements')}`]: fixed(200, measurements),
    });
    expect(await harness.run(['judge', 'measure', '--family', 'fact', '--json'], ALL)).toBe(0);
    expect(onlyJsonLine(harness)).toEqual({ items: [measurements.items[0]] });
  });

  it('adds calibration with --calibration', async () => {
    const harness = await harnessFor({
      [`GET ${ws('/judges/measurements')}`]: fixed(200, measurements),
      [`GET ${ws('/calibration')}`]: fixed(200, calibration),
    });
    expect(await harness.run(['judge', 'measure', '--calibration'], ALL)).toBe(0);
    expect(sent(harness)).toEqual(['GET /judges/measurements', 'GET /calibration']);
    expect(harness.stdout()).toContain('Brier score');
  });
});

describe('output and errors', () => {
  it('exits non-zero with a problem document when the server refuses', async () => {
    const harness = await harnessFor({
      [`GET ${ws('/changesets')}`]: () => problemResponse(403, 'forbidden', 'No access'),
    });
    expect(await harness.run(['changeset', 'list', '--json'], ALL)).not.toBe(0);
    expect(JSON.parse(harness.stderr().trim().split('\n').at(-1) ?? '')).toMatchObject({
      code: 'forbidden',
    });
    expect(harness.stdout()).toBe('');
  });

  it('prints exactly one JSON document on success', async () => {
    const harness = await harnessFor({
      [`GET ${ws('/changesets')}`]: fixed(200, { items: [], nextCursor: null }),
    });
    expect(await harness.run(['changeset', 'list', '--json'], ALL)).toBe(0);
    expect(onlyJsonLine(harness)).toEqual({ items: [], nextCursor: null });
  });
});

describe('forbidden routes', () => {
  const modules = ['changeset', 'privacy-and-source-events', 'decision', 'export-prov-o', 'judge'];

  it.each(modules)('module %s names no posting, executing or sending route', (name) => {
    const text = readFileSync(new URL(`./${name}.ts`, import.meta.url), 'utf8');
    expect(text).not.toMatch(/\/post['`]/);
    expect(text).not.toMatch(/\/sql\/\{id\}\/execute/);
    expect(text).not.toMatch(/\/outbox\/\{id\}\/(approve|send)/);
  });
});
