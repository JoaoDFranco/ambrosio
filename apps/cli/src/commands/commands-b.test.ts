// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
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

import { agentCommand, CATALOGUE_KEY_PATTERN } from './agent.js';
import { ecosystemCommand } from './ecosystem.js';
import { evalCommand } from './eval.js';
import { exportCommand } from './export.js';
import { modelsCommand, modelsGroup } from './models.js';
import { outboxCommand } from './outbox.js';
import { packCommand } from './pack.js';
import { reviewCommand } from './review.js';
import { sqlCommand } from './sql.js';

const ALL = [
  reviewCommand,
  agentCommand,
  ecosystemCommand,
  modelsCommand,
  evalCommand,
  packCommand,
  sqlCommand,
  outboxCommand,
  exportCommand,
];

const PREFIX = '/api/v2/ws/default';
const ISO = '2026-03-01T09:00:00.000Z';
const ID_A = '11111111-1111-4111-8111-111111111111';
const APPROVAL_ID = '22222222-2222-4222-8222-222222222222';
const CATALOGUE_ID = '33333333-3333-4333-8333-333333333333';
const COMMIT = 'a'.repeat(40);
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
    home: await tempDir('amb-cmd-b-'),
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

function prSnapshot(repo: string, number: number): unknown {
  return {
    pr: {
      repo,
      number,
      title: 'Change',
      createdAt: ISO,
      authoredByAgent: false,
      state: 'OPEN',
      draft: false,
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      reviewDecision: null,
      ci: { state: 'passing', failing: [] },
      unresolvedThreads: 0,
      ticketKeys: [],
      workItemExternalKey: null,
    },
    dependencies: [],
    blockedBy: [],
  };
}

const ownReview = { id: ID_A, prId: 7, headSha: COMMIT, status: 'running' };
const externalReview = {
  id: ID_A,
  prId: 9,
  headSha: COMMIT,
  brief: {
    focus: [],
    depth: 'standard',
    tone: 'constructive',
    commentBudget: 10,
    execution: 'off',
  },
  status: 'draft',
};

function reviewRoutes(): Routes {
  return {
    [`GET ${ws('/prs')}`]: fixed(200, {
      items: [prSnapshot('acme/widgets', 7)],
      nextCursor: null,
    }),
    [`POST ${ws('/prs/7/reviews')}`]: fixed(201, ownReview),
    [`POST ${ws('/external-reviews')}`]: fixed(201, externalReview),
    [`POST ${ws(`/external-reviews/${ID_A}/notes`)}`]: fixed(200, externalReview),
  };
}

describe('review', () => {
  it('starts a review of an own pull request without a body', async () => {
    const harness = await harnessFor(reviewRoutes());
    const exit = await harness.run(['review', 'acme/widgets#7'], ALL);
    expect(exit).toBe(0);
    expect(sent(harness)).toEqual(['GET /prs', 'POST /prs/7/reviews']);
    expect(callJson(posted(harness, '/prs/7/reviews') as FetchCall)).toEqual({});
  });

  it('resolves a short repo#number reference against the tracked pull requests', async () => {
    const harness = await harnessFor(reviewRoutes());
    expect(await harness.run(['review', 'widgets#7'], ALL)).toBe(0);
    expect(posted(harness, '/prs/7/reviews')).toBeDefined();
  });

  it('refuses --brief on an own pull request before starting anything', async () => {
    const harness = await harnessFor(reviewRoutes());
    const exit = await harness.run(['review', 'acme/widgets#7', '--brief', 'security'], ALL);
    expect(exit).not.toBe(0);
    expect(harness.stderr()).toContain('validation_failed');
    expect(posted(harness, '/prs/7/reviews')).toBeUndefined();
    expect(posted(harness, '/external-reviews')).toBeUndefined();
  });

  it('always uses an external review for a colleague pull request', async () => {
    const harness = await harnessFor(reviewRoutes());
    const exit = await harness.run(
      ['review', 'acme/gadgets#9', '--brief', 'error handling', '--depth', 'deep'],
      ALL,
    );
    expect(exit).toBe(0);
    expect(callJson(posted(harness, '/external-reviews') as FetchCall)).toEqual({
      repo: 'acme/gadgets',
      number: 9,
      brief: {
        focus: ['error handling'],
        depth: 'deep',
        tone: 'direct',
        commentBudget: 5,
        execution: 'off',
      },
    });
    expect(posted(harness, '/prs/9/reviews')).toBeUndefined();
  });

  it('fails instead of guessing when the pull request list exceeds the page cap', async () => {
    const harness = await harnessFor({
      [`GET ${ws('/prs')}`]: fixed(200, { items: [], nextCursor: 'more' }),
    });
    expect(await harness.run(['review', 'acme/gadgets#9'], ALL)).not.toBe(0);
    expect(posted(harness, '/external-reviews')).toBeUndefined();
  });

  it('uses the default brief for a colleague pull request without --brief', async () => {
    const harness = await harnessFor(reviewRoutes());
    expect(await harness.run(['review', 'acme/gadgets#9'], ALL)).toBe(0);
    const body = callJson(posted(harness, '/external-reviews') as FetchCall) as {
      brief: { focus: string[]; depth: string };
    };
    expect(body.brief.focus).toEqual([]);
    expect(body.brief.depth).toBe('standard');
  });

  it.each(['widgets', 'acme/widgets#0', 'acme/widgets#x', '#4'])(
    'rejects the malformed reference %s before any request',
    async (reference) => {
      const harness = await harnessFor(reviewRoutes());
      expect(await harness.run(['review', reference], ALL)).not.toBe(0);
      expect(harness.calls).toHaveLength(0);
    },
  );

  it('needs the owner for a colleague pull request that is not tracked', async () => {
    const harness = await harnessFor(reviewRoutes());
    expect(await harness.run(['review', 'gadgets#9'], ALL)).not.toBe(0);
    expect(harness.stderr()).toContain('validation_failed');
    expect(posted(harness, '/external-reviews')).toBeUndefined();
  });

  it('adds a note to a colleague review', async () => {
    const harness = await harnessFor(reviewRoutes());
    const exit = await harness.run(['review', 'note', ID_A, 'check the retry path'], ALL);
    expect(exit).toBe(0);
    expect(callJson(posted(harness, `/external-reviews/${ID_A}/notes`) as FetchCall)).toEqual({
      body: 'check the retry path',
    });
  });

  it('rejects a note for a review that is not an id', async () => {
    const harness = await harnessFor(reviewRoutes());
    expect(await harness.run(['review', 'note', 'nope', 'text'], ALL)).not.toBe(0);
    expect(harness.calls).toHaveLength(0);
  });
});

describe('agent', () => {
  const manifest = {
    apiVersion: 'ambrosio/v1',
    kind: 'AgentPackage',
    metadata: {
      key: 'acme/helper',
      version: '1.0.0',
      description: 'Helps',
      license: 'Apache-2.0',
      source: { kind: 'local' },
      contentHash: HASH,
    },
    spec: {
      blueprint: 'acme/blueprint',
      card: {
        whenToUse: [],
        notFor: [],
        inputs: [],
        outputs: [],
        typicalCost: { minutes: 1, cursorUsage: 'low' },
      },
      permissions: { shell: [], mcp: [], network: false, scripts: [] },
      knowledgeBag: { required: false, layers: [], tokenBudget: 1000 },
      compat: { ambrosio: '>=1.0.0' },
    },
  };
  const imported = {
    status: 'trial',
    manifest,
    permissionDiff: { requested: ['read'], granted: ['read'], denied: [] },
    scripts: ['setup.sh'],
    scriptsTrusted: false,
  };
  const agentView = { manifest, trust: 'trial', pinned: false };

  function agentRoutes(): Routes {
    return {
      [`GET ${ws('/agents')}`]: fixed(200, {
        items: [
          { key: 'acme/helper', version: '1.0.0', description: 'Helps', trust: 'trusted' },
          { key: 'acme/other', version: '0.1.0', description: 'Other', trust: 'trial' },
        ],
        nextCursor: null,
      }),
      [`POST ${ws('/agents/import')}`]: fixed(201, imported),
      [`GET ${ws('/agents/acme%2Fhelper')}`]: fixed(200, agentView),
      [`POST ${ws('/agents/acme%2Fhelper/export')}`]: fixed(200, {
        path: '/tmp/out',
        contentHash: HASH,
      }),
      [`POST ${ws('/agents/acme%2Fhelper/trust')}`]: fixed(200, { ...agentView, trust: 'trusted' }),
      [`POST ${ws('/agents/acme%2Fhelper/propose')}`]: fixed(201, {
        id: ID_A,
        agentKey: 'acme/helper',
        status: 'open',
        createdAt: ISO,
      }),
      [`POST ${ws('/approvals')}`]: (call) => {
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
      },
    };
  }

  it('lists agents and narrows to usable ones with --available', async () => {
    const harness = await harnessFor(agentRoutes());
    expect(await harness.run(['agent', 'list', '--available', '--json'], ALL)).toBe(0);
    const doc = onlyJsonLine(harness) as { items: { key: string }[] };
    expect(doc.items.map((item) => item.key)).toEqual(['acme/helper']);
  });

  it('imports a folder as a folder source and shows trial, permissions and disabled scripts', async () => {
    const dir = await tempDir('amb-agent-');
    const harness = await harnessFor(agentRoutes());
    expect(await harness.run(['agent', 'import', dir], ALL)).toBe(0);
    expect(callJson(posted(harness, '/agents/import') as FetchCall)).toEqual({
      source: { kind: 'folder', path: dir },
    });
    expect(harness.stdout()).toContain('imported as trial');
    expect(harness.stdout()).toContain('setup.sh');
  });

  it('imports a file as an archive with its local SHA-256', async () => {
    const dir = await tempDir('amb-agent-');
    const file = path.join(dir, 'agent.tgz');
    await writeFile(file, 'archive-bytes');
    const harness = await harnessFor(agentRoutes());
    expect(await harness.run(['agent', 'import', file], ALL)).toBe(0);
    const body = callJson(posted(harness, '/agents/import') as FetchCall) as {
      source: { kind: string; sha256: string };
    };
    expect(body.source.kind).toBe('archive');
    expect(body.source.sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('fails an unpinned git URL before any request', async () => {
    const harness = await harnessFor(agentRoutes());
    const exit = await harness.run(['agent', 'import', 'https://example.com/repo.git'], ALL);
    expect(exit).not.toBe(0);
    expect(harness.stderr()).toContain('validation_failed');
    expect(harness.calls).toHaveLength(0);
  });

  it('imports a pinned git URL', async () => {
    const harness = await harnessFor(agentRoutes());
    const exit = await harness.run(
      ['agent', 'import', 'https://example.com/repo.git', '--commit', COMMIT],
      ALL,
    );
    expect(exit).toBe(0);
    expect(callJson(posted(harness, '/agents/import') as FetchCall)).toEqual({
      source: { kind: 'git', url: 'https://example.com/repo.git', commit: COMMIT },
    });
  });

  it('imports from a catalogue key', async () => {
    expect(CATALOGUE_KEY_PATTERN.test(`${CATALOGUE_ID}:acme/helper@1.0.0`)).toBe(true);
    const harness = await harnessFor(agentRoutes());
    expect(await harness.run(['agent', 'import', `${CATALOGUE_ID}:acme/helper@1.0.0`], ALL)).toBe(
      0,
    );
    expect(callJson(posted(harness, '/agents/import') as FetchCall)).toEqual({
      source: {
        kind: 'catalogue',
        catalogueId: CATALOGUE_ID,
        key: 'acme/helper',
        version: '1.0.0',
      },
    });
  });

  it.each([
    ['skill', []],
    ['skill+team', ['--with-bag', 'team']],
    ['skill+public', ['--with-bag', 'public']],
  ] as const)('exports with mode %s', async (mode, extra) => {
    const harness = await harnessFor(agentRoutes());
    expect(await harness.run(['agent', 'export', 'acme/helper', ...extra], ALL)).toBe(0);
    expect(callJson(posted(harness, '/agents/acme%2Fhelper/export') as FetchCall)).toEqual({
      mode,
    });
  });

  it('sends nothing for agent trust without a terminal or a console approval', async () => {
    const harness = await harnessFor(agentRoutes());
    const exit = await harness.run(['agent', 'trust', 'acme/helper', '--version', '1.0.0'], ALL);
    expect(exit).not.toBe(0);
    expect(harness.stderr()).toContain('approval_required');
    expect(posted(harness, '/agents/acme%2Fhelper/trust')).toBeUndefined();
    expect(posted(harness, '/approvals')).toBeUndefined();
  });

  it('refuses to trust a version other than the current one', async () => {
    const harness = await harnessFor(agentRoutes(), ['y']);
    const exit = await harness.run(['agent', 'trust', 'acme/helper', '--version', '9.9.9'], ALL);
    expect(exit).not.toBe(0);
    expect(posted(harness, '/agents/acme%2Fhelper/trust')).toBeUndefined();
  });

  it('trusts an agent once after an explicit yes', async () => {
    const harness = await harnessFor(agentRoutes(), ['y']);
    const exit = await harness.run(['agent', 'trust', 'acme/helper', '--version', '1.0.0'], ALL);
    expect(exit).toBe(0);
    expect(callJson(posted(harness, '/approvals') as FetchCall)).toMatchObject({
      action: 'agent.trust',
    });
    expect(callJson(posted(harness, '/agents/acme%2Fhelper/trust') as FetchCall)).toEqual({
      version: '1.0.0',
      approvalId: APPROVAL_ID,
    });
  });

  it('proposes an agent through the approval flow', async () => {
    const harness = await harnessFor(agentRoutes(), ['y']);
    expect(
      await harness.run(['agent', 'propose', 'acme/helper', '--rationale', 'Useful'], ALL),
    ).toBe(0);
    expect(callJson(posted(harness, '/approvals') as FetchCall)).toMatchObject({
      action: 'catalogue.propose',
    });
    expect(callJson(posted(harness, '/agents/acme%2Fhelper/propose') as FetchCall)).toEqual({
      rationale: 'Useful',
      approvalId: APPROVAL_ID,
    });
  });

  it('proposes nothing when the approval is declined', async () => {
    const harness = await harnessFor(agentRoutes(), ['n']);
    expect(await harness.run(['agent', 'propose', 'acme/helper'], ALL)).not.toBe(0);
    expect(posted(harness, '/agents/acme%2Fhelper/propose')).toBeUndefined();
  });
});

describe('ecosystem', () => {
  const entry = {
    path: '/home/me/.cursor/skills/a/SKILL.md',
    kind: 'skill',
    tool: 'cursor',
    scope: 'global',
    owner: 'me',
    bytes: 10,
    alwaysOnTokens: 3,
    onDemandTokens: 7,
    duplicateGroup: 'g1',
    mcpWriteTools: null,
    lastModified: '2026-02-01',
    decision: null,
  };
  const scan = {
    id: ID_A,
    scannedAt: ISO,
    entries: [entry, { ...entry, path: '/b', tool: 'codex' }],
  };

  it('scans, polls the stored scan and prints counts only', async () => {
    const harness = await harnessFor({
      [`POST ${ws('/ecosystem/scans')}`]: fixed(201, scan),
      [`GET ${ws(`/ecosystem/scans/${ID_A}`)}`]: fixed(200, scan),
    });
    expect(await harness.run(['ecosystem', 'scan', '--json'], ALL)).toBe(0);
    expect(sent(harness)).toEqual(['POST /ecosystem/scans', `GET /ecosystem/scans/${ID_A}`]);
    const doc = onlyJsonLine(harness) as { entries: number; duplicateGroups: number };
    expect(doc.entries).toBe(2);
    expect(doc.duplicateGroups).toBe(1);
    expect(harness.stdout()).not.toContain('SKILL.md');
  });

  it('does not wait with --no-wait', async () => {
    const harness = await harnessFor({ [`POST ${ws('/ecosystem/scans')}`]: fixed(201, scan) });
    expect(await harness.run(['ecosystem', 'scan', '--no-wait'], ALL)).toBe(0);
    expect(sent(harness)).toEqual(['POST /ecosystem/scans']);
  });

  it.each(['2026-13-01', '2026-02-30', 'yesterday', '26-01-01'])(
    'refuses the restore date %s locally',
    async (date) => {
      const harness = await harnessFor();
      expect(await harness.run(['ecosystem', 'restore', date], ALL)).not.toBe(0);
      expect(harness.calls).toHaveLength(0);
    },
  );

  it('restores without creating an approval and prints the archive', async () => {
    const harness = await harnessFor({
      [`POST ${ws('/ecosystem/restore')}`]: fixed(200, { applied: 4, archiveDate: '2026-02-01' }),
    });
    expect(await harness.run(['ecosystem', 'restore', '2026-02-01'], ALL)).toBe(0);
    expect(sent(harness)).toEqual(['POST /ecosystem/restore']);
    expect(callJson(posted(harness, '/ecosystem/restore') as FetchCall)).toEqual({
      date: '2026-02-01',
    });
    expect(harness.stdout()).toContain('2026-02-01');
  });
});

describe('models bakeoff', () => {
  it('starts a bake-off for a job', async () => {
    const harness = await harnessFor({
      [`POST ${ws('/models/bakeoffs')}`]: fixed(201, {
        id: ID_A,
        job: 'judge',
        status: 'queued',
        startedAt: ISO,
      }),
    });
    expect(await harness.run(['models', 'bakeoff', 'judge'], ALL)).toBe(0);
    expect(callJson(posted(harness, '/models/bakeoffs') as FetchCall)).toEqual({ job: 'judge' });
  });

  it('rejects an unknown job before any request', async () => {
    const harness = await harnessFor();
    expect(await harness.run(['models', 'bakeoff', 'poetry'], ALL)).not.toBe(0);
    expect(harness.calls).toHaveLength(0);
  });

  it('lets another module attach subcommands to the same group', async () => {
    const harness = await harnessFor();
    const attaching = {
      name: 'models-extra',
      register(program: Parameters<typeof modelsGroup>[0]): void {
        modelsGroup(program)
          .command('extra')
          .action(() => undefined);
      },
    };
    expect(await harness.run(['models', 'extra'], [modelsCommand, attaching])).toBe(0);
  });
});

describe('eval', () => {
  const runView = {
    id: ID_A,
    blueprintKey: 'acme/blueprint',
    status: 'passed',
    startedAt: ISO,
  };

  it('resolves eval <key> to the default blueprint subcommand', async () => {
    const harness = await harnessFor({
      [`POST ${ws('/blueprints/acme%2Fblueprint/evals/run')}`]: fixed(200, runView),
    });
    expect(await harness.run(['eval', 'acme/blueprint'], ALL)).toBe(0);
    expect(sent(harness)).toEqual(['POST /blueprints/acme%2Fblueprint/evals/run']);
  });

  it('exits non-zero when the evaluation regressed', async () => {
    const harness = await harnessFor({
      [`POST ${ws('/blueprints/acme%2Fblueprint/evals/run')}`]: fixed(200, {
        ...runView,
        status: 'regression',
      }),
    });
    expect(await harness.run(['eval', 'acme/blueprint'], ALL)).not.toBe(0);
    expect(harness.stdout()).toContain('regression');
  });

  it('exits non-zero for an unrecognised blueprint status', async () => {
    const harness = await harnessFor({
      [`POST ${ws('/blueprints/acme%2Fblueprint/evals/run')}`]: fixed(200, {
        ...runView,
        status: 'complete',
      }),
    });
    expect(await harness.run(['eval', 'acme/blueprint'], ALL)).not.toBe(0);
  });

  it('rejects a malformed --golden id and sends the golden set id otherwise', async () => {
    const view = {
      id: ID_A,
      kind: 'full',
      status: 'completed',
      metrics: [],
      failureLabels: [],
      continual: { acc: null, bwt: null, fwt: null },
    };
    const bad = await harnessFor({});
    expect(await bad.run(['eval', 'run', '--golden', 'nope'], ALL)).not.toBe(0);
    expect(bad.calls).toHaveLength(0);
    const good = await harnessFor({ [`POST ${ws('/eval/runs')}`]: fixed(200, view) });
    await good.run(['eval', 'run', '--golden', ID_A, '--no-wait'], ALL);
    expect(callJson(posted(good, '/eval/runs') as FetchCall)).toMatchObject({ goldenSetId: ID_A });
  });

  it('exits non-zero when a case failed', async () => {
    const harness = await harnessFor({
      [`POST ${ws('/blueprints/acme%2Fblueprint/evals/run')}`]: fixed(200, {
        ...runView,
        status: 'failed',
      }),
    });
    expect(await harness.run(['eval', 'blueprint', 'acme/blueprint'], ALL)).not.toBe(0);
  });
});

describe('pack lint', () => {
  const issue = (severity: 'error' | 'warning') => ({
    path: 'pack.yaml',
    severity,
    rule: 'metadata',
    message: 'Something to fix',
  });

  it('passes on warnings only and sends the path as a query', async () => {
    const harness = await harnessFor({
      [`GET ${ws('/packs/lint')}`]: fixed(200, { ok: true, issues: [issue('warning')] }),
    });
    expect(await harness.run(['pack', 'lint', './packs/acme'], ALL)).toBe(0);
    expect(harness.calls[0]?.search.get('path')).toBe(path.resolve('./packs/acme'));
  });

  it('exits non-zero on an error-level issue', async () => {
    const harness = await harnessFor({
      [`GET ${ws('/packs/lint')}`]: fixed(200, { ok: false, issues: [issue('error')] }),
    });
    expect(await harness.run(['pack', 'lint'], ALL)).not.toBe(0);
  });
});

describe('sql and outbox', () => {
  it('shows the generated statement and never executes it', async () => {
    const harness = await harnessFor({
      [`POST ${ws('/sql/questions')}`]: fixed(201, {
        id: ID_A,
        question: 'How many units?',
        sql: 'select count(*) from units',
        dialect: 'postgres',
        target: 'reporting',
        validation: 'read_only',
        executed: false,
        verifiedUnitId: null,
      }),
    });
    expect(await harness.run(['sql', 'How many units?'], ALL)).toBe(0);
    expect(callJson(posted(harness, '/sql/questions') as FetchCall)).toEqual({
      question: 'How many units?',
    });
    expect(harness.stdout()).toContain('select count(*) from units');
    expect(harness.stdout()).toContain('postgres');
    expect(sent(harness)).toEqual(['POST /sql/questions']);
  });

  it('lists the outbox with a read', async () => {
    const harness = await harnessFor({
      [`GET ${ws('/outbox')}`]: fixed(200, {
        items: [
          {
            id: 'm1',
            destination: { type: 'channel', to: 'C123' },
            text: 'Hello',
            blocks: null,
            source: { kind: 'manual', id: 'src-1' },
            scan: { secrets: 0, pii: 0, customerIds: 0 },
            payloadHash: HASH,
            status: 'draft',
          },
        ],
        nextCursor: null,
      }),
    });
    expect(await harness.run(['outbox', 'list'], ALL)).toBe(0);
    expect(sent(harness)).toEqual(['GET /outbox']);
    expect(harness.stdout()).toContain('m1');
  });

  it('has no approve or send subcommand', async () => {
    const harness = await harnessFor();
    expect(await harness.run(['outbox', 'send', 'm1'], ALL)).not.toBe(0);
    expect(await harness.run(['outbox', 'approve', 'm1'], ALL)).not.toBe(0);
    expect(harness.calls).toHaveLength(0);
  });
});

describe('export', () => {
  const created = { id: ID_A, kind: 'knowledge', status: 'queued', createdAt: ISO };

  it('exports an internal scope without an approval', async () => {
    const harness = await harnessFor({ [`POST ${ws('/exports')}`]: fixed(201, created) });
    expect(await harness.run(['export', 'knowledge', './out'], ALL)).toBe(0);
    expect(sent(harness)).toEqual(['POST /exports']);
    expect(callJson(posted(harness, '/exports') as FetchCall)).toEqual({
      kind: 'knowledge',
      filter: { path: path.resolve('./out'), classificationScope: 'internal' },
    });
  });

  it('sends nothing for a confidential scope without a terminal or approval', async () => {
    const harness = await harnessFor({ [`POST ${ws('/exports')}`]: fixed(201, created) });
    const exit = await harness.run(
      ['export', 'knowledge', './out', '--classification-scope', 'confidential'],
      ALL,
    );
    expect(exit).not.toBe(0);
    expect(harness.stderr()).toContain('approval_required');
    expect(harness.calls).toHaveLength(0);
  });

  it('asks for export.confidential approval for a confidential scope', async () => {
    const harness = await harnessFor(
      {
        [`POST ${ws('/exports')}`]: fixed(201, created),
        [`POST ${ws('/approvals')}`]: (call) => {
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
        },
      },
      ['y'],
    );
    const exit = await harness.run(
      ['export', 'knowledge', './out', '--classification-scope', 'confidential'],
      ALL,
    );
    expect(exit).toBe(0);
    expect(callJson(posted(harness, '/approvals') as FetchCall)).toMatchObject({
      action: 'export.confidential',
    });
    expect(callJson(posted(harness, '/exports') as FetchCall)).toMatchObject({
      approvalId: APPROVAL_ID,
    });
  });

  it('refuses an unknown classification scope', async () => {
    const harness = await harnessFor();
    expect(
      await harness.run(
        ['export', 'knowledge', './out', '--classification-scope', 'restricted'],
        ALL,
      ),
    ).not.toBe(0);
    expect(harness.calls).toHaveLength(0);
  });
});

describe('output and errors', () => {
  it('prints exactly one JSON document on success', async () => {
    const harness = await harnessFor({
      [`GET ${ws('/outbox')}`]: fixed(200, { items: [], nextCursor: null }),
    });
    expect(await harness.run(['outbox', 'list', '--json'], ALL)).toBe(0);
    expect(onlyJsonLine(harness)).toEqual({ items: [], nextCursor: null });
  });

  it('exits non-zero with a problem document when the server refuses', async () => {
    const harness = await harnessFor({
      [`GET ${ws('/outbox')}`]: () => problemResponse(403, 'forbidden', 'No access'),
    });
    expect(await harness.run(['outbox', 'list', '--json'], ALL)).not.toBe(0);
    expect(JSON.parse(harness.stderr().trim().split('\n').at(-1) ?? '')).toMatchObject({
      code: 'forbidden',
    });
    expect(harness.stdout()).toBe('');
  });
});

describe('forbidden routes', () => {
  const modules = [
    'review',
    'agent',
    'ecosystem',
    'models',
    'eval',
    'pack',
    'sql',
    'outbox',
    'export',
    'export-prov-o',
  ];

  it.each(modules)('module %s names no posting, executing or sending route', (name) => {
    const text = readFileSync(new URL(`./${name}.ts`, import.meta.url), 'utf8');
    expect(text).not.toMatch(/\/post['`]/);
    expect(text).not.toMatch(/\/sql\/\{id\}\/execute/);
    expect(text).not.toMatch(/\/outbox\/\{id\}\/(approve|send)/);
    expect(text).not.toMatch(/\/replies\//);
  });
});
