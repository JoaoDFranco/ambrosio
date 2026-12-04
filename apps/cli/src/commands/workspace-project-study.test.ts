// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { ExecOutput, ExecRequest } from '../context.js';
import {
  callJson,
  createCliHarness,
  jsonResponse,
  problemResponse,
  type CliHarness,
  type FetchCall,
  type RouteHandler,
} from '../testing/cli-harness.js';

import { projectCommands } from './project.js';
import { studyCommands } from './study.js';
import { workspaceCommands } from './workspace.js';

const WS = 'acme';
const ALL = [workspaceCommands, projectCommands, studyCommands];
const EXCHANGE_TOKEN = `acme.${'A'.repeat(43)}`;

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

type RouteTable = Record<string, () => Response | Promise<Response>>;

function router(table: RouteTable): RouteHandler {
  return (call) => table[`${call.method} ${call.pathname}`]?.();
}

function wsPath(rest: string): string {
  return `/api/v2/ws/${WS}${rest}`;
}

const HEALTH_OK = (): Response =>
  jsonResponse(200, { status: 'ok', schemaVersion: '008', checks: [] });

const project = {
  id: 'project-1',
  slug: 'billing-fix',
  title: 'Billing fix',
  paraKind: 'project',
  template: 'feature',
  ticketProvider: 'none',
  teamRoutingMode: 'personal_only',
  archivedAt: null,
  focus: false,
};

const packet = {
  projectId: 'project-1',
  breadcrumbNote: 'Stopped before the migration',
  worktreeState: {
    state: 'ok',
    value: [
      {
        path: '/work/billing',
        branch: 'fix/billing',
        dirtyFiles: ['a.ts', 'b.ts'],
        headSha: 'abc',
      },
    ],
  },
  openPrs: {
    state: 'ok',
    value: [{ repoSlug: 'billing-api', number: 42, title: 'Fix totals', checks: 'passing' }],
  },
  pendingTicketOps: {
    state: 'ok',
    value: { pendingOps: 2, unknownOps: 1, lastSyncAt: null },
  },
  pendingProposals: { state: 'ok', value: 3 },
  pendingContests: { state: 'unavailable', reason: 'review store is offline' },
  nextStep: { state: 'ok', value: { text: 'Run the migration dry run', ref: 'work-item-9' } },
  parkedAt: '2026-02-28T17:30:00.000Z',
};

const studyTask = {
  id: 'task-1',
  projectId: 'project-1',
  kind: 'chapter',
  title: 'Read chapter 3',
  bodyMd: '',
  status: 'open',
  position: 0,
};

async function harnessFor(
  handler?: RouteHandler,
  extra?: { ttyAnswers?: string[] },
): Promise<CliHarness> {
  const home = await tempDir('amb-wps-');
  return createCliHarness({
    home,
    tokenSlugs: ['default', WS],
    ...(handler === undefined ? {} : { handler }),
    ...extra,
  });
}

function only(calls: readonly FetchCall[]): FetchCall {
  expect(calls).toHaveLength(1);
  return calls[0] as FetchCall;
}

describe('workspace commands', () => {
  it('lists workspaces from the supervisor route with the default workspace token', async () => {
    const harness = await harnessFor(
      router({
        'GET /api/v2/workspaces': () =>
          jsonResponse(200, {
            items: [
              {
                slug: 'default',
                displayName: 'Personal',
                isDefault: true,
                state: 'active',
                repoCount: 2,
              },
              {
                slug: WS,
                displayName: 'Acme Corp',
                isDefault: false,
                state: 'hibernated',
                repoCount: 0,
              },
            ],
          }),
      }),
    );
    const exit = await harness.run(['--workspace', WS, 'workspace', 'list'], ALL);
    expect(exit).toBe(0);
    const call = only(harness.calls);
    expect(call.headers['authorization']).toBe(`Bearer ${harness.tokens['default']}`);
    expect(harness.stdout()).toContain('Acme Corp');
    expect(harness.stdout()).toContain('hibernated');
  });

  it('switches the default workspace through the supervisor route', async () => {
    const harness = await harnessFor(
      router({
        'POST /api/v2/workspaces/acme/default': () =>
          jsonResponse(200, {
            slug: WS,
            displayName: 'Acme Corp',
            isDefault: true,
            state: 'active',
            repoCount: 0,
          }),
      }),
    );
    const exit = await harness.run(['--workspace', WS, 'workspace', 'switch', WS], ALL);
    expect(exit).toBe(0);
    const call = only(harness.calls);
    expect(call.method).toBe('POST');
    expect(call.headers['x-ambrosio-csrf']).toBe('cli');
    expect(harness.stdout()).toContain('default workspace is now acme');
  });

  it('refuses a workspace slug that is not valid before sending anything', async () => {
    const harness = await harnessFor();
    const exit = await harness.run(['workspace', 'switch', 'Bad_Slug'], ALL);
    expect(exit).toBe(1);
    expect(harness.calls).toHaveLength(0);
    expect(harness.stderr()).toContain('validation_failed');
  });

  it('opens the admin page of the named workspace through the exchange flow without printing the token', async () => {
    let redirectBody = '';
    const harness = await createCliHarness({
      home: await tempDir('amb-wps-admin-'),
      tokenSlugs: ['default', WS],
      handler: router({
        'GET /api/v2/ws/default/health': HEALTH_OK,
        [`POST ${wsPath('/session/exchange-token')}`]: () =>
          jsonResponse(200, {
            exchangeToken: EXCHANGE_TOKEN,
            expiresAt: '2026-03-01T09:02:00.000Z',
          }),
      }),
      exec: (req: ExecRequest): ExecOutput => {
        const target = req.args.at(-1);
        if (target !== undefined && (req.command === 'open' || req.command === 'xdg-open')) {
          redirectBody = readFileSync(target, 'utf8');
        }
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    const exit = await harness.run(['--json', 'workspace', 'admin', WS], ALL);
    expect(exit).toBe(0);
    const exchange = harness.calls.find((call) =>
      call.pathname.endsWith('/session/exchange-token'),
    );
    expect(exchange?.headers['authorization']).toBe(`Bearer ${harness.tokens[WS]}`);
    expect(harness.stdout()).not.toContain(EXCHANGE_TOKEN);
    expect(JSON.parse(harness.stdout())).toMatchObject({
      url: `http://127.0.0.1:3000/ws/${WS}/admin`,
      workspace: WS,
    });
    expect(redirectBody).toContain(`/ws/${WS}/admin#token=`);
  });
});

type DockerFake = {
  readonly exec: (req: ExecRequest) => ExecOutput;
  readonly sql: string[];
  readonly steps: string[];
};

function dockerFake(): DockerFake {
  const sql: string[] = [];
  const steps: string[] = [];
  const exec = (req: ExecRequest): ExecOutput => {
    if (req.command === 'docker' && req.args[0] === 'version') {
      return { exitCode: 0, stdout: 'Docker', stderr: '' };
    }
    const composeAt = req.args.indexOf('compose');
    const fileAt = req.args.indexOf('-f', composeAt);
    const sub = fileAt < 0 ? req.args.slice(composeAt + 1) : req.args.slice(fileAt + 2);
    if (sub[0] === 'up') {
      steps.push('compose up');
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    if (sub.includes('pg_isready')) {
      return { exitCode: 0, stdout: 'accepting', stderr: '' };
    }
    if (sub[0] === 'exec' && sub.includes('psql')) {
      steps.push('psql');
      if (req.stdinFileDescriptor !== undefined) {
        sql.push(readFileSync(req.stdinFileDescriptor, 'utf8'));
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    if (sub[0] === 'run' && sub.includes('flyway') && sub.includes('info')) {
      steps.push('flyway info');
      return {
        exitCode: 0,
        stdout: `${JSON.stringify({ migrations: [{ version: '1', state: 'Success' }] })}\n`,
        stderr: '',
      };
    }
    if (sub[0] === 'run' && sub.includes('flyway')) {
      steps.push('flyway migrate');
      return { exitCode: 0, stdout: 'migrated', stderr: '' };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  return { exec, sql, steps };
}

async function initHarness(options: {
  readonly handler: RouteHandler;
  readonly docker: DockerFake;
  readonly ttyAnswers?: readonly string[];
}): Promise<{ harness: CliHarness; home: string }> {
  const home = await tempDir('amb-wps-init-');
  const composeDir = path.join(home, 'compose');
  await mkdir(composeDir, { recursive: true });
  const composeFile = path.join(composeDir, 'docker-compose.yml');
  await writeFile(composeFile, 'services: {}\n');
  const harness = await createCliHarness({
    home,
    handler: options.handler,
    exec: options.docker.exec,
    stdinCapable: true,
    env: { AMBROSIO_COMPOSE_FILE: composeFile },
  });
  return { harness, home };
}

const REFUSED = (): Promise<Response> =>
  Promise.reject(Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }));

describe('workspace init', () => {
  it('provisions locally, records the registry entry and then registers the workspace with the running server', async () => {
    const docker = dockerFake();
    const registrations: unknown[] = [];
    const { harness, home } = await initHarness({
      docker,
      handler: router({
        'GET /api/v2/ws/default/health': HEALTH_OK,
        'POST /api/v2/workspaces': () => {
          registrations.push('seen');
          return jsonResponse(201, {
            slug: WS,
            displayName: 'Acme Corp',
            isDefault: true,
            state: 'hibernated',
            repoCount: 1,
          });
        },
      }),
    });
    const repos = await tempDir('amb-wps-repos-');
    const exit = await harness.run(
      [
        '--json',
        'workspace',
        'init',
        WS,
        '--repos',
        repos,
        '--git-email',
        'dev@example.invalid',
        '--display-name',
        'Acme Corp',
      ],
      ALL,
    );
    expect(exit).toBe(0);
    expect(docker.steps.indexOf('compose up')).toBeLessThan(docker.steps.indexOf('psql'));
    expect(docker.steps.indexOf('flyway info')).toBeGreaterThan(docker.steps.indexOf('psql'));
    expect(docker.steps).toContain('flyway migrate');
    const post = harness.calls.find((call) => call.method === 'POST');
    expect(post?.pathname).toBe('/api/v2/workspaces');
    expect(post === undefined ? undefined : callJson(post)).toEqual({ slug: WS });
    expect(post?.headers['authorization']).toBe(`Bearer ${harness.tokens['default']}`);
    expect(registrations).toHaveLength(1);

    const registry = JSON.parse(
      await readFile(path.join(home, 'supervisor', 'workspaces.json'), 'utf8'),
    ) as {
      defaultSlug: string;
      workspaces: {
        slug: string;
        displayName: string;
        databaseName: string;
        gitIdentity?: { email: string };
        repoRealpaths: string[];
      }[];
    };
    expect(registry.defaultSlug).toBe('default');
    expect(registry.workspaces).toHaveLength(2);
    const acmeEntry = registry.workspaces.find((entry) => entry.slug === WS);
    expect(acmeEntry).toMatchObject({
      slug: WS,
      displayName: 'Acme Corp',
      databaseName: 'ambrosio_ws_acme',
      gitIdentity: { email: 'dev@example.invalid' },
      repoRealpaths: [await realpath(repos)],
    });
    expect((await stat(path.join(home, 'workspaces', WS))).isDirectory()).toBe(true);
    expect(JSON.parse(harness.stdout())).toMatchObject({ slug: WS, registered: true });
    expect(docker.sql.join('\n')).not.toMatch(/PASSWORD '[^S]/);
  });

  it('prints how to start the server when it is not running and keeps the local provisioning', async () => {
    const docker = dockerFake();
    const { harness, home } = await initHarness({
      docker,
      handler: router({ 'GET /api/v2/ws/default/health': REFUSED }),
    });
    const exit = await harness.run(['--json', 'workspace', 'init', WS], ALL);
    expect(exit).toBe(0);
    expect(harness.calls.filter((call) => call.method === 'POST')).toHaveLength(0);
    const data = JSON.parse(harness.stdout()) as { registered: boolean; hint: string };
    expect(data.registered).toBe(false);
    expect(data.hint).toContain('ambrosio up');
    expect(harness.stderr()).toContain('ambrosio up');
    const registry = JSON.parse(
      await readFile(path.join(home, 'supervisor', 'workspaces.json'), 'utf8'),
    ) as { workspaces: { slug: string; displayName: string }[] };
    expect(registry.workspaces.map((entry) => entry.slug).sort()).toEqual(['acme', 'default']);
    const acmeEntry = registry.workspaces.find((entry) => entry.slug === WS);
    expect(acmeEntry?.displayName).toBe(WS);
  });

  it('treats a workspace the server already knows as registered', async () => {
    const docker = dockerFake();
    const { harness } = await initHarness({
      docker,
      handler: router({
        'GET /api/v2/ws/default/health': HEALTH_OK,
        'POST /api/v2/workspaces': () =>
          problemResponse(409, 'conflict', 'workspace already exists'),
      }),
    });
    const exit = await harness.run(['--json', 'workspace', 'init', WS], ALL);
    expect(exit).toBe(0);
    expect(JSON.parse(harness.stdout())).toMatchObject({ registered: true });
  });

  it('refuses an invalid slug, email or repository directory before running anything', async () => {
    const docker = dockerFake();
    const { harness } = await initHarness({ docker, handler: router({}) });
    expect(await harness.run(['workspace', 'init', 'Not Valid'], ALL)).toBe(1);
    expect(await harness.run(['workspace', 'init', WS, '--git-email', 'not-an-email'], ALL)).toBe(
      1,
    );
    expect(
      await harness.run(['workspace', 'init', WS, '--repos', '/definitely/missing/dir'], ALL),
    ).toBe(1);
    expect(harness.execCalls).toHaveLength(0);
    expect(harness.calls).toHaveLength(0);
  });
});

describe('project commands', () => {
  it('creates a project in the selected workspace', async () => {
    const harness = await harnessFor(
      router({ [`POST ${wsPath('/projects')}`]: () => jsonResponse(201, project) }),
    );
    const exit = await harness.run(
      [
        '--workspace',
        WS,
        'project',
        'new',
        'billing-fix',
        '--template',
        'feature',
        '--title',
        'Billing fix',
      ],
      ALL,
    );
    expect(exit).toBe(0);
    const call = only(harness.calls);
    expect(call.headers['authorization']).toBe(`Bearer ${harness.tokens[WS]}`);
    expect(callJson(call)).toEqual({
      slug: 'billing-fix',
      title: 'Billing fix',
      template: 'feature',
    });
    expect(harness.stdout()).toContain('slug: billing-fix');
  });

  it('defaults the title to the slug and rejects an unknown template without a request', async () => {
    const harness = await harnessFor(
      router({ [`POST ${wsPath('/projects')}`]: () => jsonResponse(201, project) }),
    );
    expect(
      await harness.run(
        ['--workspace', WS, 'project', 'new', 'billing-fix', '--template', 'feature'],
        ALL,
      ),
    ).toBe(0);
    expect(callJson(only(harness.calls))).toMatchObject({ title: 'billing-fix' });
    const before = harness.calls.length;
    expect(
      await harness.run(['--workspace', WS, 'project', 'new', 'x-y', '--template', 'wiki'], ALL),
    ).toBe(2);
    expect(harness.calls).toHaveLength(before);
  });

  it('refuses a project slug that is not valid', async () => {
    const harness = await harnessFor();
    const exit = await harness.run(['--workspace', WS, 'project', 'show', 'Bad Slug'], ALL);
    expect(exit).toBe(1);
    expect(harness.calls).toHaveLength(0);
  });

  it('lists projects and offers the next page cursor', async () => {
    const harness = await harnessFor(
      router({
        [`GET ${wsPath('/projects')}`]: () =>
          jsonResponse(200, { items: [project], nextCursor: 'cursor-2' }),
      }),
    );
    const exit = await harness.run(
      ['--workspace', WS, 'project', 'list', '--cursor', 'cursor-1'],
      ALL,
    );
    expect(exit).toBe(0);
    expect(only(harness.calls).search.get('cursor')).toBe('cursor-1');
    expect(harness.stdout()).toContain('billing-fix');
    expect(harness.stdout()).toContain('--cursor cursor-2');
  });

  it('shows one project', async () => {
    const harness = await harnessFor(
      router({ [`GET ${wsPath('/projects/billing-fix')}`]: () => jsonResponse(200, project) }),
    );
    const exit = await harness.run(['--workspace', WS, 'project', 'show', 'billing-fix'], ALL);
    expect(exit).toBe(0);
    expect(only(harness.calls).method).toBe('GET');
    expect(harness.stdout()).toContain('template: feature');
  });

  it('archives a project', async () => {
    const harness = await harnessFor(
      router({
        [`POST ${wsPath('/projects/billing-fix/archive')}`]: () =>
          jsonResponse(200, { ...project, archivedAt: '2026-03-01T09:00:00.000Z' }),
      }),
    );
    const exit = await harness.run(['--workspace', WS, 'project', 'archive', 'billing-fix'], ALL);
    expect(exit).toBe(0);
    expect(callJson(only(harness.calls))).toEqual({});
    expect(harness.stdout()).toContain('archived billing-fix');
  });

  it('saves a handoff with and without a note and refuses a note that spans lines', async () => {
    const harness = await harnessFor(
      router({
        [`POST ${wsPath('/projects/billing-fix/handoff')}`]: () => jsonResponse(200, packet),
      }),
    );
    expect(
      await harness.run(
        [
          '--workspace',
          WS,
          'project',
          'handoff',
          'billing-fix',
          '--note',
          'Stopped before the migration',
        ],
        ALL,
      ),
    ).toBe(0);
    expect(callJson(harness.calls[0] as FetchCall)).toEqual({
      breadcrumbNote: 'Stopped before the migration',
    });
    expect(await harness.run(['--workspace', WS, 'project', 'handoff', 'billing-fix'], ALL)).toBe(
      0,
    );
    expect(callJson(harness.calls[1] as FetchCall)).toEqual({});
    expect(
      await harness.run(
        ['--workspace', WS, 'project', 'handoff', 'billing-fix', '--note', 'one\ntwo'],
        ALL,
      ),
    ).toBe(1);
    expect(harness.calls).toHaveLength(2);
  });

  it('prints the three handoff sections when resuming', async () => {
    const harness = await harnessFor(
      router({
        [`GET ${wsPath('/projects/billing-fix/handoff')}`]: () => jsonResponse(200, packet),
      }),
    );
    const exit = await harness.run(['--workspace', WS, 'project', 'resume', 'billing-fix'], ALL);
    expect(exit).toBe(0);
    const out = harness.stdout();
    const left = out.indexOf('Where you left off');
    const changed = out.indexOf('What changed while away');
    const next = out.indexOf('Exact next step');
    expect(left).toBeGreaterThanOrEqual(0);
    expect(changed).toBeGreaterThan(left);
    expect(next).toBeGreaterThan(changed);
    expect(out).toContain('Note: Stopped before the migration');
    expect(out).toContain('/work/billing on fix/billing (2 dirty)');
    expect(out).toContain('billing-api#42 passing');
    expect(out).toContain('Ticket operations: 2 pending, 1 unknown');
    expect(out).toContain('Contests waiting: unavailable: review store is offline');
    expect(out).toContain('Run the migration dry run (work-item-9)');
  });

  it('prints the packet as one JSON document when resuming with --json', async () => {
    const harness = await harnessFor(
      router({
        [`GET ${wsPath('/projects/billing-fix/handoff')}`]: () => jsonResponse(200, packet),
      }),
    );
    const exit = await harness.run(
      ['--json', '--workspace', WS, 'project', 'resume', 'billing-fix'],
      ALL,
    );
    expect(exit).toBe(0);
    expect(JSON.parse(harness.stdout())).toEqual(packet);
  });

  it('reports a missing handoff as a failure', async () => {
    const harness = await harnessFor(
      router({
        [`GET ${wsPath('/projects/billing-fix/handoff')}`]: () =>
          problemResponse(404, 'not_found', 'no handoff saved'),
      }),
    );
    const exit = await harness.run(['--workspace', WS, 'project', 'resume', 'billing-fix'], ALL);
    expect(exit).toBe(1);
    expect(harness.stderr()).toContain('not_found');
  });
});

describe('study commands', () => {
  it('adds a study task to the project', async () => {
    const harness = await harnessFor(
      router({
        [`POST ${wsPath('/projects/learn-sql/study/tasks')}`]: () => jsonResponse(201, studyTask),
      }),
    );
    const exit = await harness.run(
      [
        '--workspace',
        WS,
        'study',
        'task',
        'add',
        'learn-sql',
        '--kind',
        'chapter',
        '--title',
        'Read chapter 3',
      ],
      ALL,
    );
    expect(exit).toBe(0);
    expect(callJson(only(harness.calls))).toEqual({
      kind: 'chapter',
      title: 'Read chapter 3',
      bodyMd: '',
    });
    expect(harness.stdout()).toContain('added chapter "Read chapter 3"');
  });

  it('rejects a task kind the service does not know without a request', async () => {
    const harness = await harnessFor();
    const exit = await harness.run(
      [
        '--workspace',
        WS,
        'study',
        'task',
        'add',
        'learn-sql',
        '--kind',
        'curiosity',
        '--title',
        'Why',
      ],
      ALL,
    );
    expect(exit).toBe(2);
    expect(harness.calls).toHaveLength(0);
  });

  it('lists the study tasks of a project filtered by status', async () => {
    const harness = await harnessFor(
      router({
        [`GET ${wsPath('/projects/learn-sql/study/tasks')}`]: () =>
          jsonResponse(200, { items: [studyTask], nextCursor: null }),
      }),
    );
    const exit = await harness.run(
      ['--workspace', WS, 'study', 'task', 'list', 'learn-sql', '--status', 'open'],
      ALL,
    );
    expect(exit).toBe(0);
    expect(only(harness.calls).search.get('status')).toBe('open');
    expect(harness.stdout()).toContain('Read chapter 3');
  });

  it('compiles the study work into proposals', async () => {
    const harness = await harnessFor(
      router({
        [`POST ${wsPath('/projects/learn-sql/study/compile')}`]: () =>
          jsonResponse(200, { submitted: 4, demotedToQuestion: 1 }),
      }),
    );
    const exit = await harness.run(['--workspace', WS, 'study', 'compile', 'learn-sql'], ALL);
    expect(exit).toBe(0);
    expect(callJson(only(harness.calls))).toEqual({});
    expect(harness.stdout()).toContain('submitted 4 proposals; 1 demoted to questions');
  });
});
