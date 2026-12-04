// SPDX-License-Identifier: Apache-2.0
// CLI contract: the command registry comes from the CLI package root, every command that is not on
// the named local-only list is run against a recording HTTP client and must call exactly its
// mapped method and path, accept the global --json and --workspace options, fail on a problem
// response, and obtain an approval before it sends an external write.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { COMMAND_MODULES, buildProgram, listCommandOptions, listCommandPaths } from '@ambrosio/cli';
import {
  HARNESS_NOW,
  createCliHarness,
  jsonResponse,
  problemResponse,
  type CliHarness,
  type FetchCall,
} from '@ambrosio/cli/testing';
import { hashPayload } from '@ambrosio/kernel';
import * as schemas from '@ambrosio/schemas';
import { toFastifyPath, type ApiRoute } from '@ambrosio/schemas';

import { sampleValue } from './schema-sample.js';

const WORKSPACE = 'acme';
const PACKAGE_KEY = 'acme/reviewer';
const COMMAND_TIMEOUT_MS = 10_000;
const RUN_CONCURRENCY = 8;
const UUID = '018f1234-5678-7890-abcd-ef1234567890';
const ALL_HEX = 'a'.repeat(64);

/** Commands that act on the local machine only; they never map to a route of the API tables. */
const LOCAL_ONLY: readonly string[] = [
  'up',
  'down',
  'status',
  'restore',
  'knowledge init',
  'workspace init',
  'workspace switch',
  'workspace admin',
];

/**
 * Commands whose approval is optional on the client: only a confidential export, a workflow that
 * demands one, or a publish past a quality block is gated, and the server decides after reading the
 * payload.
 */
const APPROVAL_OPTIONAL: readonly string[] = [
  'export content',
  'signal proceed',
  'changeset publish',
];

const WRITE_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Argument tails for commands whose generated arguments fail local validation before any request
 * is made. `{md}`, `{file}`, `{list}`, `{flavour}` and `{dir}` expand to fixture paths created for the run.
 */
const TAILS: Readonly<Record<string, readonly string[]>> = {
  'project new': ['acme-two', '--template', 'feature', '--title', 'Title'],
  'project bind-brains': ['acme-two', '--mode', 'single_team', '--team', 'team:core'],
  'study task add': [UUID, '--kind', 'chapter', '--title', 'Chapter one'],
  'ticket new': ['--flavour', 'story', '--site', 'local', '--project', 'DEMO'],
  'ticket publish': [UUID, '--backlog'],
  ingest: ['{md}'],
  'brain mount add': [
    'team:core',
    '--url',
    'https://git.example/brain.git',
    '--mode',
    'read_write',
  ],
  'brain promote': [UUID, '--scope', 'team:core', '--base-rev', '1'],
  'brain transfer new': ['--from', 'personal', '--to', 'team:core', '--topic', 'Topic'],
  'work import': ['DEMO-1'],
  'agent import': ['{dir}'],
  'package activate': [PACKAGE_KEY],
  'brain transfer inject': [UUID, '--base-rev', '1'],
  'agent trust': ['reviewer', '--version', '1.0.0'],
  'ecosystem restore': ['2026-03-01'],
  'models bakeoff': ['decision'],
  'models probe-local': ['--runtime', 'ollama', '--port', '11434'],
  'models lora register': [
    '--base',
    'base-model',
    '--job',
    'claim-triplet-extraction',
    '--file',
    '{file}',
    '--license',
    'apache-2.0',
    '--cutoff',
    '2026-03-01T00:00:00.000Z',
    '--provenance-hash',
    `sha256:${ALL_HEX}`,
  ],
  'source event': [UUID, '--kind', 'deleted'],
  'dream run': ['--mode', 'quick'],
  'library import': ['{md}'],
  'package flavour': ['acme/reviewer-flavour', '--file', '{flavour}'],
  'harness import': ['{dir}', '--from', 'cursor'],
  'egm bootstrap': ['--work-item', UUID, '--repo', 'repo-one', '--prompt', 'Build it'],
  'egm brainstorm': ['--session', UUID, '--prompt', 'Ideas'],
  'egm draft': ['--session', UUID],
  'egm review': ['--session', UUID, '--spec', '{md}', '--file', 'src/a.ts'],
  'egm resolve': ['--session', UUID, '--spec-sha', ALL_HEX, '--decisions', '{list}'],
  'egm drift-report': ['--spec-sha', ALL_HEX],
  'signal proceed': [UUID, '--choice', 'ignore_once'],
  'signal rules set': ['--file', '{list}'],
  'dlq list': ['--kind', 'ingest'],
  'dlq replay': [UUID, '--kind', 'ingest'],
};

/** Patches that apply to one command only, where two commands need opposite answers from a route. */
const COMMAND_PATCHES: Readonly<
  Record<string, Readonly<Record<string, Readonly<Record<string, unknown>>>>>
> = {
  'run start': { 'GET /plans/{id}': { status: 'approved' } },
};

type Command = ReturnType<typeof buildProgram>;

type Leaf = { readonly path: string; readonly command: Command };

function collectLeaves(command: Command, prefix: string, out: Leaf[]): void {
  for (const child of command.commands) {
    if (child.name() === 'help') {
      continue;
    }
    const childPath = prefix.length === 0 ? child.name() : `${prefix} ${child.name()}`;
    const visible = child.commands.filter((entry) => entry.name() !== 'help');
    if (visible.length === 0) {
      out.push({ path: childPath, command: child });
    } else {
      collectLeaves(child, childPath, out);
    }
  }
}

function isRouteTable(value: unknown): value is readonly ApiRoute[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (entry) =>
        typeof entry === 'object' && entry !== null && 'path' in entry && 'errors' in entry,
    )
  );
}

type TableRoute = { readonly route: ApiRoute; readonly pattern: RegExp };

const TABLE_ROUTES: readonly TableRoute[] = Object.entries(schemas)
  .filter(([name, value]) => name.endsWith('_ROUTES') && isRouteTable(value))
  .flatMap(([, value]) => value as readonly ApiRoute[])
  .map((route) => ({
    route,
    pattern: new RegExp(
      `^${toFastifyPath(route.path)
        .split('/')
        .map((segment) =>
          segment.startsWith(':') ? '[^/]+' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
        )
        .join('/')}$`,
    ),
  }));

function packageCard(): unknown {
  const list = TABLE_ROUTES.find((entry) => routeKeyOf(entry.route) === 'GET /packages')?.route;
  const item = (list?.response as { properties?: Record<string, unknown> } | undefined)
    ?.properties?.['items'] as { items?: unknown } | undefined;
  return {
    ...(sampleValue(item?.items) as object),
    key: PACKAGE_KEY,
    quarantineStatus: 'verified',
  };
}

/**
 * Fields a route answers with beyond its minimal schema-valid sample, where a command only
 * proceeds to its write when the server reports the precondition it checks first.
 */
const RESPONSE_PATCHES: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  'GET /packages': { items: [packageCard()] },
  'GET /work-items/{id}': { intakeSubstate: 'confirmed', activePlanId: UUID },
  'GET /ticket-drafts/{id}/preview': {
    boardResolution: { kind: 'use', boardId: '12', boardName: 'Demo', boardType: 'scrum' },
    allowBacklog: true,
  },
  'GET /ticket-provider': {
    capabilities: { boards: false, iterations: false, publish: true, search: true },
  },
};

function tablePathOf(pathname: string): string {
  const scoped = new RegExp(`^/api/v2/ws/${WORKSPACE}(/.*)$`).exec(pathname);
  if (scoped?.[1] !== undefined) {
    return scoped[1];
  }
  const rooted = /^\/api\/v[12](\/.*)$/.exec(pathname);
  return rooted?.[1] ?? pathname;
}

function routeKeyOf(route: ApiRoute): string {
  return `${route.method} ${route.path}`;
}

function paramCount(route: ApiRoute): number {
  return (route.path.match(/\{/g) ?? []).length;
}

/** The route table entry a request matches; a literal path wins over a parameterised one. */
function routeOf(call: FetchCall): ApiRoute | undefined {
  const tablePath = tablePathOf(call.pathname);
  return TABLE_ROUTES.filter(
    (entry) => entry.route.method === call.method && entry.pattern.test(tablePath),
  )
    .map((entry) => entry.route)
    .sort((a, b) => paramCount(a) - paramCount(b))[0];
}

function approvalActionsOf(route: ApiRoute): readonly string[] {
  return [
    ...(route.approvalAction === undefined ? [] : [route.approvalAction]),
    ...(route.approvalActions ?? []),
  ];
}

/**
 * The route each API command is built to reach, as `METHOD path` of the route tables: its write
 * when it has one, otherwise its read. Lookups and approval requests it makes on the way are not
 * listed.
 */
const EXPECTED_ROUTES: Readonly<Record<string, string>> = {
  open: 'POST /session/exchange-token',
  backup: 'POST /backups',
  'workspace list': 'GET /workspaces',
  'project new': 'POST /projects',
  'project list': 'GET /projects',
  'project show': 'GET /projects/{slug}',
  'project archive': 'POST /projects/{slug}/archive',
  'project handoff': 'POST /projects/{slug}/handoff',
  'project resume': 'GET /projects/{slug}/handoff',
  'project bind-brains': 'PUT /projects/{slug}/brains',
  'study task add': 'POST /projects/{slug}/study/tasks',
  'study task list': 'GET /projects/{slug}/study/tasks',
  'study compile': 'POST /projects/{slug}/study/compile',
  'ticket new': 'POST /ticket-drafts',
  'ticket search': 'GET /tickets',
  'ticket publish': 'POST /ticket-drafts/{id}/publish',
  ingest: 'POST /ingest',
  'brain search': 'GET /units',
  'brain mount list': 'GET /brain/mounts',
  'brain mount add': 'POST /brain/mounts',
  'brain mount remove': 'DELETE /brain/mounts/{id}',
  'brain sync': 'GET /brain/mounts',
  'brain outbox': 'GET /brain/outbox',
  'brain promote': 'POST /brain/promote',
  'brain transfer new': 'POST /transfer-books',
  'brain transfer verify': 'POST /transfer-books/{id}/verify',
  'brain transfer inject': 'POST /transfer-books/{id}/inject',
  'brain indexes': 'GET /brain/indexes',
  'brain reindex rollback': 'POST /brain/indexes/{id}/rollback',
  'work import': 'POST /work-items/import',
  intake: 'POST /work-items/{id}/intake',
  'plan approve': 'POST /plans/{id}/approve',
  'run start': 'POST /runs',
  'run cancel': 'POST /runs/{id}/cancel',
  'review note': 'POST /external-reviews/{id}/notes',
  'agent list': 'GET /agents',
  'agent import': 'POST /agents/import',
  'agent export': 'POST /agents/{key}/export',
  'agent propose': 'POST /agents/{key}/propose',
  'agent trust': 'POST /agents/{key}/trust',
  'ecosystem scan': 'POST /ecosystem/scans',
  'ecosystem restore': 'POST /ecosystem/restore',
  'models bakeoff': 'POST /models/bakeoffs',
  'models list': 'GET /models/local',
  'models probe-local': 'POST /models/local/probe',
  'models cascade-preview': 'POST /models/local/cascade-preview',
  'models lora list': 'GET /models/lora',
  'models lora register': 'POST /models/lora',
  'models lora bakeoff': 'POST /models/lora/{id}/bakeoff',
  'eval blueprint': 'POST /blueprints/{key}/evals/run',
  'eval baseline': 'POST /eval/baseline',
  'eval run': 'POST /eval/runs',
  'eval readout-v2': 'POST /eval/readout-v2',
  'pack lint': 'GET /packs/lint',
  sql: 'POST /sql/questions',
  'outbox list': 'GET /outbox',
  'export content': 'POST /exports',
  'export prov-o': 'GET /exports/prov-o',
  'changeset list': 'GET /changesets',
  'changeset show': 'GET /changesets/{id}',
  'changeset gate': 'POST /changesets/{id}/gate',
  'changeset publish': 'POST /changesets/{id}/publish',
  'changeset revert': 'POST /changesets/{id}/revert',
  'source event': 'POST /sources/{id}/events',
  'privacy purge': 'POST /privacy/purge',
  'decision trace': 'GET /decisions/{key}/chain',
  'decision precedents': 'GET /decisions/precedents',
  'judge measure': 'GET /judges/measurements',
  'dream run': 'POST /dream/runs',
  'dream catch-up': 'POST /dream/runs',
  'dream status': 'GET /dream/status',
  'dream pause': 'POST /dream/pause',
  'dream resume': 'POST /dream/resume',
  'dream timers status': 'GET /dream/timers',
  'dream timers install': 'POST /dream/timers',
  'dream timers uninstall': 'DELETE /dream/timers',
  'library list': 'GET /library/books',
  'library import': 'POST /library/books/import',
  'library export': 'GET /library/books/{key}/export',
  'library place': 'PUT /library/books/{key}/placement',
  'package list': 'GET /packages',
  'package import': 'POST /packages/import',
  'package scan': 'POST /packages/{key}/scan',
  'package activate': 'POST /packages/{key}/activate',
  'package export': 'POST /packages/export',
  'package flavour': 'PUT /packages/{key}/flavour',
  'harness list': 'GET /harnesses',
  'harness probe': 'POST /harnesses/probe',
  'harness import': 'POST /harnesses/import',
  'egm bootstrap': 'POST /egm/{command}',
  'egm brainstorm': 'POST /egm/{command}',
  'egm draft': 'POST /egm/{command}',
  'egm review': 'POST /egm/{command}',
  'egm resolve': 'POST /egm/{command}',
  'egm drift-report': 'GET /egm/drift-report',
  'signal list': 'GET /signals',
  'signal proceed': 'POST /signals/{id}/proceed',
  'signal ignore': 'POST /signals/{id}/ignore',
  'signal rules show': 'GET /signals/rules',
  'signal rules set': 'PUT /signals/rules',
  'dlq list': 'GET /ingest/dlq',
  'dlq replay': 'POST /ingest/dlq/{id}/replay',
  'admission list': 'GET /admission/decisions',
  'admission show': 'GET /admission/decisions/{id}',
  'admission outbox': 'GET /team-outbox',
  'admission withdraw': 'POST /team-outbox/{id}/withdraw',
};

describe('cli command registry', () => {
  let program: Command;
  let leaves: Leaf[];
  let scratch: string;

  beforeAll(async () => {
    scratch = await mkdtemp(path.join(os.tmpdir(), 'cli-contract-'));
    const harness = await createCliHarness({
      home: path.join(scratch, 'registry'),
      workspace: WORKSPACE,
    });
    program = buildProgram(COMMAND_MODULES, harness.ctx);
    leaves = [];
    collectLeaves(program, '', leaves);
  });

  afterAll(async () => {
    await rm(scratch, { recursive: true, force: true });
  });

  it('lists every visible command path once', () => {
    const paths = listCommandPaths(program);
    expect(paths.length).toBeGreaterThan(100);
    expect(new Set(paths).size).toBe(paths.length);
    expect(leaves.length).toBeGreaterThan(90);
  });

  it('names only local commands that exist in the registry', () => {
    const known = new Set(leaves.map((leaf) => leaf.path));
    for (const name of LOCAL_ONLY) {
      expect(known.has(name), `${name} is not a registered command`).toBe(true);
    }
  });

  it('declares --json and --workspace once on the program so every command accepts them', () => {
    const options = listCommandOptions(program);
    expect(options['']).toEqual(expect.arrayContaining(['--json', '--workspace', '--server']));
  });

  it('accepts --workspace and --json in front of every command without a usage error', async () => {
    const harness = await createCliHarness({
      home: path.join(scratch, 'globals'),
      workspace: WORKSPACE,
      tokenSlugs: [WORKSPACE, 'other'],
      handler: () => problemResponse(409, 'conflict', 'refused'),
    });
    const listed = await harness.run(
      ['--json', '--workspace', 'other', 'project', 'list'],
      COMMAND_MODULES,
    );
    expect(listed).toBe(1);
    expect(harness.calls[0]?.pathname).toBe('/api/v2/ws/other/projects');
    expect(harness.calls[0]?.headers['authorization']).toBe(`Bearer ${harness.tokens['other']}`);
    expect(() => {
      JSON.parse(harness.stdout() + harness.stderr());
    }).not.toThrow();
  });

  it('rejects --exclude and accepts --use and --skip on run start', async () => {
    const run = leaves.find((leaf) => leaf.path === 'run start');
    expect(run).toBeDefined();
    const flags = run?.command.options.flatMap((option) =>
      option.long === undefined ? [] : [option.long],
    );
    expect(flags).toEqual(expect.arrayContaining(['--use', '--skip']));
    expect(flags).not.toContain('--exclude');

    const harness = await createCliHarness({
      home: path.join(scratch, 'run-start'),
      workspace: WORKSPACE,
      handler: () => problemResponse(409, 'conflict', 'refused'),
    });
    const excluded = await harness.run(
      ['run', 'start', UUID, '--workflow', 'default', '--exclude', 'reviewer'],
      COMMAND_MODULES,
    );
    expect(excluded).toBe(2);
    expect(harness.calls).toEqual([]);

    const accepted = await harness.run(
      ['run', 'start', UUID, '--workflow', 'default', '--use', 'reviewer', '--skip', 'planner'],
      COMMAND_MODULES,
    );
    expect(accepted).not.toBe(2);
    expect(harness.calls.length).toBeGreaterThan(0);
  });

  describe('every command against a recording client', () => {
    type Outcome = {
      readonly leaf: Leaf;
      readonly code: number;
      readonly calls: readonly FetchCall[];
      readonly stderr: string;
      readonly stdout: string;
      readonly approvalIds: readonly string[];
    };
    type Fixtures = Readonly<Record<'md' | 'file' | 'list' | 'flavour' | 'dir', string>>;
    type Mode = 'problem' | 'refused' | 'approved';

    let fixtures: Fixtures;
    let problems: Outcome[];
    let approved: Outcome[];

    function expand(arg: string): string {
      const match = /^\{(md|file|list|flavour|dir)\}$/.exec(arg);
      const key = match?.[1] as keyof Fixtures | undefined;
      return key === undefined ? arg : fixtures[key];
    }

    function argvFor(leaf: Leaf, mode: Mode): string[] {
      const words = leaf.path.split(' ');
      const tail = TAILS[leaf.path];
      const args: string[] = [...words];
      if (tail === undefined) {
        for (const argument of leaf.command.registeredArguments) {
          if (argument.required) {
            args.push(UUID);
          }
        }
      } else {
        args.push(...tail.map(expand));
      }
      for (const option of leaf.command.options) {
        if (option.long === undefined || args.includes(option.long)) {
          continue;
        }
        if (option.long === '--approval') {
          if (mode === 'problem') {
            args.push('--approval', UUID);
          }
        } else if (option.mandatory) {
          args.push(option.long);
          if (!option.isBoolean()) {
            args.push(option.argChoices?.[0] ?? UUID);
          }
        }
      }
      return args;
    }

    /**
     * The answers of a server that accepts everything: it issues the approval it is asked for,
     * mirrors the payload hash, and answers every other route of the tables with a body built from
     * that route's response schema.
     */
    function acceptingHandler(issued: string[], command: string): (call: FetchCall) => Response {
      return (call) => {
        if (call.pathname.endsWith('/health')) {
          return jsonResponse(200, { status: 'ok', schemaVersion: '1', checks: [] });
        }
        if (call.method === 'POST' && tablePathOf(call.pathname) === '/approvals') {
          const request = JSON.parse(call.body ?? '{}') as {
            action: string;
            payload: unknown;
            binding: unknown;
          };
          const id = `00000000-0000-4000-8000-${String(issued.length + 1).padStart(12, '0')}`;
          issued.push(id);
          return jsonResponse(201, {
            id,
            action: request.action,
            payloadHash: hashPayload(request.payload),
            preview: { payload: request.payload },
            binding: request.binding,
            status: 'issued',
            issuedAt: HARNESS_NOW.toISOString(),
            expiresAt: new Date(HARNESS_NOW.getTime() + 15 * 60 * 1000).toISOString(),
            consumedAt: null,
          });
        }
        const route = routeOf(call);
        if (route === undefined) {
          return problemResponse(404, 'not_found', 'no such route');
        }
        const sample = route.response === undefined ? {} : sampleValue(route.response);
        const patch = {
          ...RESPONSE_PATCHES[routeKeyOf(route)],
          ...COMMAND_PATCHES[command]?.[routeKeyOf(route)],
        };
        return jsonResponse(200, { ...(sample as object), ...patch });
      };
    }

    async function runLeaf(leaf: Leaf, index: number, mode: Mode): Promise<Outcome> {
      const issued: string[] = [];
      const harness: CliHarness = await createCliHarness({
        home: path.join(scratch, `${mode}-${index}`),
        workspace: WORKSPACE,
        ...(mode === 'approved' ? { ttyAnswers: ['y'] } : {}),
        handler:
          mode === 'approved'
            ? acceptingHandler(issued, leaf.path)
            : (call) =>
                call.pathname.endsWith('/health')
                  ? jsonResponse(200, { status: 'ok', schemaVersion: '1', checks: [] })
                  : problemResponse(404, 'not_found', 'nothing to see'),
      });
      let code: number;
      let timer: NodeJS.Timeout | undefined;
      try {
        code = await Promise.race([
          harness.run(['--json', ...argvFor(leaf, mode)], COMMAND_MODULES),
          new Promise<number>((resolve) => {
            timer = setTimeout(() => {
              resolve(-1);
            }, COMMAND_TIMEOUT_MS);
          }),
        ]);
      } catch {
        code = -1;
      } finally {
        clearTimeout(timer);
      }
      return {
        leaf,
        code,
        calls: [...harness.calls],
        stderr: harness.stderr(),
        stdout: harness.stdout(),
        approvalIds: issued,
      };
    }

    async function runAll(mode: Mode): Promise<Outcome[]> {
      const results: Outcome[] = new Array<Outcome>(leaves.length);
      let next = 0;
      const worker = async (): Promise<void> => {
        for (let index = next++; index < leaves.length; index = next++) {
          const leaf = leaves[index];
          if (leaf !== undefined) {
            results[index] = await runLeaf(leaf, index, mode);
          }
        }
      };
      await Promise.all(Array.from({ length: RUN_CONCURRENCY }, worker));
      return results;
    }

    beforeAll(async () => {
      const fixtureDir = path.join(scratch, 'fixtures');
      await mkdir(fixtureDir, { recursive: true });
      fixtures = {
        md: path.join(fixtureDir, 'note.md'),
        file: path.join(fixtureDir, 'data.json'),
        list: path.join(fixtureDir, 'list.yaml'),
        flavour: path.join(fixtureDir, 'flavour.yaml'),
        dir: fixtureDir,
      };
      await writeFile(fixtures.md, '# Note\n\nBody.\n');
      await writeFile(fixtures.file, '{}\n');
      await writeFile(fixtures.list, '[]\n');
      await writeFile(
        fixtures.flavour,
        [
          'apiVersion: ambrosio/v2',
          'kind: PackageFlavour',
          'key: acme/reviewer-flavour',
          'basePackage:',
          '  key: acme/reviewer',
          "  versionRange: '^1.0.0'",
          '',
        ].join('\n'),
      );
      problems = await runAll('problem');
      approved = await runAll('approved');
    }, 120_000);

    const apiOutcomes = (outcomes: readonly Outcome[]): Outcome[] =>
      outcomes.filter((outcome) => !LOCAL_ONLY.includes(outcome.leaf.path));

    it('runs every command to completion', () => {
      expect(problems).toHaveLength(leaves.length);
      expect(approved).toHaveLength(leaves.length);
      expect(problems.filter((outcome) => outcome.code === -1).map((o) => o.leaf.path)).toEqual([]);
      expect(approved.filter((outcome) => outcome.code === -1).map((o) => o.leaf.path)).toEqual([]);
    });

    it('declares an expected route for every API command and none for a local command', () => {
      const apiPaths = leaves.map((leaf) => leaf.path).filter((p) => !LOCAL_ONLY.includes(p));
      expect(Object.keys(EXPECTED_ROUTES).sort()).toEqual([...apiPaths].sort());
    });

    it('lists only expected routes that exist in the route tables', () => {
      const declared = new Set(TABLE_ROUTES.map((entry) => routeKeyOf(entry.route)));
      for (const [command, key] of Object.entries(EXPECTED_ROUTES)) {
        expect(declared.has(key), `${command} expects ${key}, which no route table declares`).toBe(
          true,
        );
      }
    });

    it('maps every request of every API command to a route of the route tables', () => {
      for (const outcome of [...apiOutcomes(problems), ...apiOutcomes(approved)]) {
        for (const call of outcome.calls) {
          expect(
            routeOf(call),
            `${outcome.leaf.path} sent ${call.method} ${call.pathname}, which no route table declares`,
          ).toBeDefined();
        }
      }
    });

    it('sends each API command to its own route when the server accepts every request', () => {
      for (const outcome of apiOutcomes(approved)) {
        const expected = EXPECTED_ROUTES[outcome.leaf.path];
        const reached = outcome.calls.flatMap((call) => {
          const route = routeOf(call);
          return route === undefined ? [] : [routeKeyOf(route)];
        });
        expect(
          reached,
          `${outcome.leaf.path} should reach ${expected ?? 'a route'} but sent ${reached.join(', ')}: ${outcome.stderr.slice(0, 200)}`,
        ).toContain(expected);
      }
    });

    it('sends at least one request for every command that is not local', () => {
      const silent = apiOutcomes(problems)
        .filter((outcome) => outcome.calls.length === 0)
        .map(
          (outcome) => `${outcome.leaf.path}: ${(outcome.stderr + outcome.stdout).slice(0, 160)}`,
        );
      expect(silent).toEqual([]);
    });

    it('sends no request from a local-only command to a route that changes data', () => {
      for (const outcome of [...problems, ...approved]) {
        if (!LOCAL_ONLY.includes(outcome.leaf.path)) {
          continue;
        }
        for (const call of outcome.calls) {
          const writesData =
            WRITE_METHODS.has(call.method) && !call.pathname.endsWith('/session/exchange-token');
          expect(writesData, `${outcome.leaf.path} wrote ${call.pathname}`).toBe(false);
        }
      }
    });

    it('exits non-zero when the server answers with a problem', () => {
      for (const outcome of apiOutcomes(problems)) {
        expect(outcome.code, `${outcome.leaf.path} exit code`).not.toBe(0);
      }
    });

    it('writes json problems to the output stream when --json is set', () => {
      for (const outcome of problems) {
        if (outcome.code === 0) {
          continue;
        }
        const text = outcome.stderr + outcome.stdout;
        expect(text.trim().length, `${outcome.leaf.path} printed nothing`).toBeGreaterThan(0);
        const firstLine = text.trim().split('\n')[0] ?? '';
        expect(() => {
          JSON.parse(firstLine);
        }, `${outcome.leaf.path}: ${firstLine}`).not.toThrow();
      }
    });

    describe('approval-gated commands', () => {
      const gatedPaths = (): string[] =>
        Object.entries(EXPECTED_ROUTES)
          .filter(([, key]) => {
            const route = TABLE_ROUTES.find((entry) => routeKeyOf(entry.route) === key)?.route;
            return route !== undefined && approvalActionsOf(route).length > 0;
          })
          .map(([command]) => command)
          .filter((command) => !APPROVAL_OPTIONAL.includes(command));

      it('names a non-empty set of gated commands', () => {
        expect(gatedPaths().length).toBeGreaterThan(8);
      });

      it('sends exactly one write to the gated route, carrying the id of the approval it obtained first', () => {
        for (const command of gatedPaths()) {
          const outcome = approved.find((entry) => entry.leaf.path === command);
          expect(outcome, command).toBeDefined();
          if (outcome === undefined) {
            continue;
          }
          const expected = EXPECTED_ROUTES[command];
          const writes = outcome.calls.filter((call) => {
            const route = routeOf(call);
            return route !== undefined && routeKeyOf(route) === expected;
          });
          expect(writes, `${command} writes to ${expected}`).toHaveLength(1);
          const write = writes[0];
          if (write === undefined) {
            continue;
          }
          const body = JSON.parse(write.body ?? '{}') as Record<string, unknown>;
          expect(outcome.approvalIds.length, `${command} requested no approval`).toBeGreaterThan(0);
          expect(outcome.approvalIds, `${command} approvalId`).toContain(body['approvalId']);
          const issuedAt = outcome.calls.findIndex(
            (call) => call.method === 'POST' && tablePathOf(call.pathname) === '/approvals',
          );
          expect(issuedAt, `${command} approval request`).toBeGreaterThanOrEqual(0);
          expect(issuedAt, `${command} approval precedes the write`).toBeLessThan(
            outcome.calls.indexOf(write),
          );
        }
      });

      it('refuses every approval-gated command before any write when no approval is available', async () => {
        const gated = problems
          .filter((outcome) => !APPROVAL_OPTIONAL.includes(outcome.leaf.path))
          .filter((outcome) =>
            outcome.leaf.command.options.some((option) => option.long === '--approval'),
          );
        expect(gated.length).toBeGreaterThan(5);
        const refused = await Promise.all(
          gated.map((outcome) => runLeaf(outcome.leaf, leaves.indexOf(outcome.leaf), 'refused')),
        );
        for (const outcome of refused) {
          const writes = outcome.calls.filter((call) => WRITE_METHODS.has(call.method));
          expect(writes, `${outcome.leaf.path} wrote without an approval`).toEqual([]);
          expect(outcome.code, `${outcome.leaf.path} exit code`).not.toBe(0);
        }
      });

      it('never writes after the approval lookup fails', () => {
        const gated = problems.filter((outcome) =>
          outcome.leaf.command.options.some((option) => option.long === '--approval'),
        );
        for (const outcome of gated) {
          const lookup = outcome.calls.findIndex((call) =>
            tablePathOf(call.pathname).startsWith('/approvals/'),
          );
          if (lookup === -1) {
            continue;
          }
          const after = outcome.calls
            .slice(lookup + 1)
            .filter((call) => WRITE_METHODS.has(call.method));
          expect(after, `${outcome.leaf.path} wrote after a failed approval lookup`).toEqual([]);
        }
      });
    });
  });
});
