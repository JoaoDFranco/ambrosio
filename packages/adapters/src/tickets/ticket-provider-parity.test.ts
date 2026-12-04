// SPDX-License-Identifier: Apache-2.0
// One behavioural contract run against all six ticket providers, each fed only recorded fixtures
// or a temporary workspace directory: status categories, rejected writes, conflicts on a moved
// base revision, idempotent retries, lost responses and secret hygiene.

import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type {
  TicketProviderPort,
  TicketSearchPage,
  TicketWriteContext,
} from '@ambrosio/app-tickets';
import {
  appError,
  err,
  hashPayload,
  ok,
  type AppError,
  type IdGenerator,
  type Result,
} from '@ambrosio/kernel';
import {
  TICKET_STATUS_CATEGORIES,
  TicketIssueSchema,
  type TicketDraft,
  type TicketIssue,
  type TicketStatusCategory,
  type ToggleKey,
} from '@ambrosio/schemas';
import { Value } from '@sinclair/typebox/value';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { GitHubIssuesTicketProvider } from './github-issues-adapter';
import { JiraTicketProvider } from './jira/jira-v2-adapter';
import {
  buildJiraKit,
  fixture as jiraFixture,
  jsonResponse as jiraJson,
} from './jira/testing/jira-test-kit';
import { LINEAR_ENDPOINT, LinearTicketProvider } from './linear-adapter';
import { LocalMdTicketProvider, NoneTicketProvider } from './none-and-local-md-adapter';
import {
  CapturingLogger,
  FAKE_GITHUB_TOKEN,
  FAKE_LINEAR_KEY,
  FAKE_SECRET_VALUES,
  FAKE_TRELLO_KEY,
  FAKE_TRELLO_TOKEN,
  FakeGh,
  FakeHttp,
  fixedClock,
  fixture,
  jsonResponse,
  memorySecrets,
  writeFor,
} from './testing/ticket-test-kit';
import { TRELLO_BASE_URL, TrelloTicketProvider } from './trello-adapter';

type Recovery = {
  findByIdempotencyKey(
    key: string,
    scope?: { readonly container: string; readonly title: string; readonly since: string },
  ): Promise<Result<{ readonly kind: string } | null>>;
  findByIdempotencyKey(
    key: string,
    scope: { readonly issueKey: string },
  ): Promise<Result<{ readonly kind: string } | null>>;
};

/** Counts what a provider's backing store has seen, so tests can prove nothing was sent. */
type FixtureRecorder = {
  /** Requests that left the process, of any kind. */
  outbound(): number;
  /** A digest of everything that changed remote state, equal before and after a refused write. */
  stateDigest(): Promise<string>;
  /** Create requests that reached the backing store for issues or comments. */
  creates(kind: 'issue' | 'comment'): number;
};

type Harness = {
  readonly provider: TicketProviderPort;
  readonly providerId: string;
  /** Resolves the container a draft is created in. */
  readonly draft: TicketDraft;
  readonly recorder: FixtureRecorder;
  readonly recovery: Recovery | null;
  /** `refused` providers answer every write with `unsupported_in_none_mode`. */
  readonly writes: 'supported' | 'refused';
  /** `inline` providers dedupe a repeated write themselves; `recovery` ones are asked first. */
  readonly retry: 'inline' | 'recovery';
  /** Prepares the backing store; called before every case. */
  seed(): Promise<void>;
  /** Issue keys by category, or null when the provider holds no issues. */
  samples(): Readonly<Record<TicketStatusCategory, string>> | null;
  readonly expectedPrimary: Partial<TicketIssue>;
  readonly missingKey: string;
  /** Turns the ticket write toggle on or off; null when the provider has no toggle. */
  readonly setWrites: ((on: boolean) => void) | null;
  /** Makes the next create succeed remotely while its response is lost; null when impossible. */
  readonly loseNextCreate: (() => void) | null;
  /** A search page positioned at the paging cap with more results behind it; null when paging is not capped (Jira pages by opaque token and has no cap). */
  readonly cappedSearch: (() => Promise<Result<TicketSearchPage>>) | null;
  logs(): readonly string[];
  dispose(): Promise<void>;
};

const STALE_REV = 'stale-revision-0';
const IDEM = 'idem-1';

function categoriesOf(
  samples: Readonly<Record<TicketStatusCategory, string>>,
): TicketStatusCategory[] {
  return [...TICKET_STATUS_CATEGORIES].filter((category) => samples[category] !== '');
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function commentPayload(providerId: string, key: string, bodyMd: string): unknown {
  return { kind: 'comment', provider: providerId, externalKey: key, bodyMd };
}

function bodyUpdatePayload(providerId: string, key: string, bodyMd: string): unknown {
  return { kind: 'update', provider: providerId, externalKey: key, bodyMd };
}

function ctx(payload: unknown, key = IDEM, approvalId = 'approval-1'): TicketWriteContext {
  const base = writeFor(payload, key);
  return { ...base, receipt: { ...base.receipt, approvalId } };
}

const GITHUB_REPO = 'example-org/example-repo';
const ISSUES = `repos/${GITHUB_REPO}/issues`;

function githubHarness(): Harness {
  const gh = new FakeGh({ token: FAKE_GITHUB_TOKEN });
  let writesOn = true;
  let created = false;
  const comments: Record<string, unknown>[] = [];
  const provider = new GitHubIssuesTicketProvider({
    gh: gh.cli,
    repo: GITHUB_REPO,
    statusConfig: { inProgressLabel: 'in-progress', reviewLabel: 'in-review' },
    toggles: { isOn: (key: ToggleKey) => key === 'tickets.writes.enabled' && writesOn },
    clock: fixedClock(),
  });
  const samples = {
    todo: '#16',
    in_progress: '#12',
    review: '#15',
    done: '#13',
    canceled: '#14',
  } as const;
  const files: Record<string, string> = {
    '#12': 'issue-12',
    '#13': 'issue-13-completed',
    '#14': 'issue-14-not-planned',
    '#15': 'issue-15-review',
    '#16': 'issue-16-todo',
  };
  for (const [key, name] of Object.entries(files)) {
    gh.json('GET', `${ISSUES}/${key.slice(1)}`, fixture('github-issues', name));
  }
  gh.on('GET', ISSUES, () =>
    ok(JSON.stringify(created ? fixture('github-issues', 'issues-recent-with-marker') : [])),
  );
  gh.on('GET', `${ISSUES}/12/comments`, () => ok(JSON.stringify(comments)));
  gh.on('POST', `${ISSUES}/12/comments`, (call) => {
    const template = fixture('github-issues', 'comment-created') as Record<string, unknown>;
    const entry = { ...template, body: (call.body as { body: string }).body };
    comments.push(entry);
    return ok(JSON.stringify(entry));
  });
  gh.on('POST', ISSUES, () => {
    created = true;
    return ok(JSON.stringify(fixture('github-issues', 'issue-created')));
  });
  gh.json('GET', 'search/issues', fixture('github-issues', 'search-page'));
  return {
    provider,
    providerId: 'github-issues',
    draft: {
      provider: 'github-issues',
      container: GITHUB_REPO,
      kind: 'issue',
      title: 'New work',
      bodyMd: 'Details here.',
      labels: ['ambrosio'],
      fields: {},
    },
    recorder: {
      outbound: () => gh.calls.length,
      stateDigest: () => Promise.resolve(digest(gh.writes)),
      creates: (kind) =>
        gh.writes.filter(
          (call) =>
            call.endpoint === (kind === 'issue' ? ISSUES : `${ISSUES}/12/comments`) &&
            call.method === 'POST',
        ).length,
    },
    recovery: provider,
    writes: 'supported',
    retry: 'inline',
    seed: () => Promise.resolve(),
    samples: () => samples,
    expectedPrimary: {
      externalKey: '#12',
      title: 'Add login page',
      labels: ['ambrosio', 'in-progress'],
      parentKey: '#10',
    },
    missingKey: '#404',
    setWrites: (on) => {
      writesOn = on;
    },
    loseNextCreate: () => {
      gh.on('POST', ISSUES, () => {
        created = true;
        return err(appError('timeout', 'Process exceeded the configured timeout'));
      });
    },
    cappedSearch: () => provider.searchIssues({ text: 'login', limit: 1, cursor: '50' }),
    logs: () => [],
    dispose: () => Promise.resolve(),
  };
}

type GraphqlBody = { query: string; variables: Record<string, unknown> };

function operationOf(call: { body: unknown }): {
  name: string;
  variables: Record<string, unknown>;
} {
  const body = call.body as GraphqlBody;
  return {
    name: /(?:query|mutation)\s+(\w+)/.exec(body.query)?.[1] ?? '',
    variables: body.variables,
  };
}

function linearHarness(): Harness {
  const http = new FakeHttp();
  const logger = new CapturingLogger();
  let writesOn = true;
  let created = false;
  let loseCreate = false;
  const comments: unknown[] = [];
  const provider = new LinearTicketProvider({
    endpoint: LINEAR_ENDPOINT,
    workspaceSlug: 'demo',
    secrets: memorySecrets({ 'linear.apikey': FAKE_LINEAR_KEY }),
    fetchFn: http.fetchFn,
    sleep: () => Promise.resolve(),
    clock: fixedClock(),
    logger,
    teamKey: 'ENG',
    statusConfig: { reviewStateNames: ['In Review'] },
    toggles: { isOn: (key: ToggleKey) => key === 'tickets.writes.enabled' && writesOn },
  });
  const samples = {
    todo: 'ENG-16',
    in_progress: 'ENG-12',
    review: 'ENG-15',
    done: 'ENG-13',
    canceled: 'ENG-14',
  } as const;
  const files: Record<string, string> = {
    'ENG-12': 'issue-eng-12',
    'ENG-13': 'issue-eng-13-completed',
    'ENG-14': 'issue-eng-14-canceled',
    'ENG-15': 'issue-eng-15-review',
    'ENG-16': 'issue-eng-16-backlog',
  };
  const issueId = (fixture('linear', 'issue-eng-12') as { data: { issue: { id: string } } }).data
    .issue.id;
  http.on('POST', '/graphql', (call) => {
    const { name, variables } = operationOf(call);
    switch (name) {
      case 'ISSUE_QUERY': {
        const file = files[String(variables['id'])];
        return jsonResponse(200, fixture('linear', file ?? 'issue-missing'));
      }
      case 'ISSUES_SEARCH_QUERY':
        return jsonResponse(200, fixture('linear', created ? 'issues-with-marker' : 'issues-page'));
      case 'TEAM_QUERY':
        return jsonResponse(200, fixture('linear', 'team'));
      case 'ISSUE_CREATE':
        created = true;
        return loseCreate
          ? new Error('socket closed')
          : jsonResponse(200, fixture('linear', 'issue-created'));
      case 'COMMENTS_QUERY':
        return jsonResponse(200, {
          data: {
            issue: {
              id: issueId,
              comments: { nodes: comments, pageInfo: { hasNextPage: false, endCursor: null } },
            },
          },
        });
      case 'COMMENT_CREATE': {
        const template = (
          fixture('linear', 'comment-created') as {
            data: { commentCreate: { comment: Record<string, unknown> } };
          }
        ).data.commentCreate.comment;
        const entry = { ...template, body: (variables['input'] as { body: string }).body };
        comments.push(entry);
        return jsonResponse(200, { data: { commentCreate: { success: true, comment: entry } } });
      }
      default:
        return jsonResponse(500, { error: 'unscripted' });
    }
  });
  const named = (name: string) => http.calls.filter((call) => operationOf(call).name === name);
  return {
    provider,
    providerId: 'linear',
    draft: {
      provider: 'linear',
      container: 'ENG',
      kind: 'issue',
      title: 'New work',
      bodyMd: 'Details here.',
      labels: ['ambrosio'],
      fields: {},
    },
    recorder: {
      outbound: () => http.calls.length,
      stateDigest: () => Promise.resolve(digest(http.writes.map((call) => call.body))),
      creates: (kind) => named(kind === 'issue' ? 'ISSUE_CREATE' : 'COMMENT_CREATE').length,
    },
    recovery: provider,
    writes: 'supported',
    retry: 'inline',
    seed: () => Promise.resolve(),
    samples: () => samples,
    expectedPrimary: {
      externalKey: 'ENG-12',
      title: 'Add login page',
      labels: ['ambrosio'],
      parentKey: 'ENG-10',
    },
    missingKey: 'ENG-404',
    setWrites: (on) => {
      writesOn = on;
    },
    loseNextCreate: () => {
      loseCreate = true;
    },
    cappedSearch: () => provider.searchIssues({ text: 'login', cursor: '50:cursor-x' }),
    logs: () => logger.lines,
    dispose: () => Promise.resolve(),
  };
}

const TRELLO_BOARD = '5f0a1b2c3d4e5f6a7b8c9d0e';
const TRELLO_API = '/1';

async function trelloHarness(): Promise<Harness> {
  const http = new FakeHttp();
  const logger = new CapturingLogger();
  let writesOn = true;
  let created = false;
  let loseCreate = false;
  const comments: Record<string, unknown>[] = [];
  const cardFiles: Record<string, string> = {
    aB3dE5gH: 'card-ab3de5gh',
    cD4eF6hJ: 'card-cd4ef6hj-done',
    eF5gH7jK: 'card-ef5gh7jk-review',
    gH6jK8mN: 'card-gh6jk8mn-todo',
    mN8pQ9rS: 'card-mn8pq9rs-canceled',
  };
  http.json(
    'GET',
    `${TRELLO_API}/boards/${TRELLO_BOARD}/lists`,
    fixture('trello', 'board-lists-with-canceled'),
  );
  http.on('GET', `${TRELLO_API}/boards/${TRELLO_BOARD}/cards`, () =>
    jsonResponse(
      200,
      created ? fixture('trello', 'board-cards-with-marker') : fixture('trello', 'board-cards'),
    ),
  );
  http.json(
    'GET',
    `${TRELLO_API}/boards/${TRELLO_BOARD}/labels`,
    fixture('trello', 'board-labels'),
  );
  for (const [key, name] of Object.entries(cardFiles)) {
    http.json('GET', `${TRELLO_API}/cards/${key}`, fixture('trello', name));
  }
  http.on('GET', `${TRELLO_API}/cards/aB3dE5gH/actions`, () => jsonResponse(200, comments));
  http.on('POST', `${TRELLO_API}/cards/aB3dE5gH/actions/comments`, (call) => {
    const template = fixture('trello', 'comment-created') as Record<string, unknown>;
    const entry = { ...template, data: { text: (call.body as { text: string }).text } };
    comments.push(entry);
    return jsonResponse(200, entry);
  });
  http.on('POST', `${TRELLO_API}/cards`, () => {
    created = true;
    return loseCreate
      ? new Error('socket closed')
      : jsonResponse(200, fixture('trello', 'card-created'));
  });
  const built = await TrelloTicketProvider.create({
    baseUrl: TRELLO_BASE_URL,
    workspaceSlug: 'demo',
    secrets: memorySecrets({ 'trello.apikey': FAKE_TRELLO_KEY, 'trello.token': FAKE_TRELLO_TOKEN }),
    fetchFn: http.fetchFn,
    sleep: () => Promise.resolve(),
    clock: fixedClock(),
    logger,
    boardId: TRELLO_BOARD,
    listStatusMap: {
      'list-todo': 'todo',
      'list-doing': 'in_progress',
      'list-review': 'review',
      'list-done': 'done',
      'list-canceled': 'canceled',
    },
    toggles: { isOn: (key: ToggleKey) => key === 'tickets.writes.enabled' && writesOn },
  });
  if (!built.ok) {
    throw new Error(built.error.message);
  }
  const provider = built.value;
  const samples = {
    todo: 'gH6jK8mN',
    in_progress: 'aB3dE5gH',
    review: 'eF5gH7jK',
    done: 'cD4eF6hJ',
    canceled: 'mN8pQ9rS',
  } as const;
  const cards = Array.from({ length: 60 }, (_, index) => ({
    ...(fixture('trello', 'card-gh6jk8mn-todo') as Record<string, unknown>),
    id: `card-${index}`,
    shortLink: `zz${String(index).padStart(6, '0')}`,
    pos: index,
  }));
  return {
    provider,
    providerId: 'trello',
    draft: {
      provider: 'trello',
      container: TRELLO_BOARD,
      kind: 'card',
      title: 'New work',
      bodyMd: 'Details here.',
      labels: ['ambrosio'],
      fields: {},
    },
    recorder: {
      outbound: () => http.calls.length,
      stateDigest: () =>
        Promise.resolve(digest(http.writes.map((call) => [call.method, call.path, call.body]))),
      creates: (kind) =>
        http.writes.filter(
          (call) =>
            call.method === 'POST' &&
            call.path ===
              (kind === 'issue'
                ? `${TRELLO_API}/cards`
                : `${TRELLO_API}/cards/aB3dE5gH/actions/comments`),
        ).length,
    },
    recovery: provider,
    writes: 'supported',
    retry: 'inline',
    seed: () => Promise.resolve(),
    samples: () => samples,
    expectedPrimary: {
      externalKey: 'aB3dE5gH',
      title: 'Add login page',
      labels: ['ambrosio'],
      parentKey: null,
    },
    missingKey: 'zZ9yX8wV',
    setWrites: (on) => {
      writesOn = on;
    },
    loseNextCreate: () => {
      loseCreate = true;
    },
    cappedSearch: () => {
      http.json('GET', `${TRELLO_API}/boards/${TRELLO_BOARD}/cards`, cards);
      return provider.searchIssues({ limit: 1, cursor: '50' });
    },
    logs: () => logger.lines,
    dispose: () => Promise.resolve(),
  };
}

function jiraVariant(
  key: string,
  summary: string,
  categoryKey: string,
  statusName: string,
  resolution: string | null,
): Record<string, unknown> {
  const base = JSON.parse(JSON.stringify(jiraFixture('issue-ex-1'))) as {
    id: string;
    key: string;
    fields: Record<string, unknown>;
  };
  base.key = key;
  base.id = `1${key.replace(/\D/g, '').padStart(4, '0')}`;
  base.fields['summary'] = summary;
  base.fields['status'] = {
    id: '1',
    name: statusName,
    statusCategory: { key: categoryKey, name: statusName },
  };
  base.fields['resolution'] = resolution === null ? null : { name: resolution };
  return base;
}

function jiraHarness(): Harness {
  const kit = buildJiraKit();
  let writesOn = true;
  let created = false;
  const comments: Record<string, unknown>[] = [];
  const provider = new JiraTicketProvider({
    http: kit.http,
    statusMap: { reviewStatuses: ['In Review'], canceledResolutions: ["Won't Do"] },
    clock: kit.clock,
    toggles: { isOn: (key: ToggleKey) => key === 'tickets.writes.enabled' && writesOn },
  });
  const issues: Record<string, Record<string, unknown>> = {
    'DEMO-1': JSON.parse(JSON.stringify(jiraFixture('issue-ex-1'))) as Record<string, unknown>,
    'DEMO-2': jiraVariant('DEMO-2', 'Write docs', 'new', 'To Do', null),
    'DEMO-3': jiraVariant('DEMO-3', 'Tidy settings', 'indeterminate', 'In Review', null),
    'DEMO-4': jiraVariant('DEMO-4', 'Add logout', 'done', 'Done', 'Done'),
    'DEMO-5': jiraVariant('DEMO-5', 'Drop legacy export', 'done', 'Closed', "Won't Do"),
  };
  for (const [key, issue] of Object.entries(issues)) {
    kit.jira.json('GET', `/rest/api/3/issue/${key}`, issue);
    kit.jira.json('GET', `/rest/agile/1.0/issue/${key}`, jiraFixture('agile-issue-ex-1'));
  }
  kit.jira.on('GET', '/rest/api/3/issue/DEMO-10', () =>
    jiraJson(200, jiraVariant('DEMO-10', 'New work', 'new', 'To Do', null)),
  );
  kit.jira.json('GET', '/rest/agile/1.0/issue/DEMO-10', jiraFixture('agile-issue-ex-1'));
  kit.jira.on('GET', '/rest/api/3/issue/DEMO-1/comment', () =>
    jiraJson(200, { comments: comments, total: comments.length }),
  );
  kit.jira.on('POST', '/rest/api/3/issue/DEMO-1/comment', (call) => {
    const entry = {
      ...(jiraFixture('comment-created') as Record<string, unknown>),
      id: `4001${comments.length}`,
      body: (call.body as { body: unknown }).body,
    };
    comments.push(entry);
    return jiraJson(201, entry);
  });
  kit.jira.on('POST', '/rest/api/3/issue', () => {
    created = true;
    return new Error('socket closed');
  });
  kit.jira.on('POST', '/rest/api/3/search/jql', () =>
    jiraJson(200, {
      issues: created ? [{ id: '10010', key: 'DEMO-10', fields: { summary: 'New work' } }] : [],
      isLast: true,
    }),
  );
  const isWrite = (call: { method: string; path: string }): boolean =>
    call.method !== 'GET' && call.path !== '/rest/api/3/search/jql';
  return {
    provider,
    providerId: 'jira',
    draft: {
      provider: 'jira',
      container: 'DEMO',
      kind: 'Task',
      title: 'New work',
      bodyMd: 'Details here.',
      labels: ['ambrosio'],
      fields: {},
    },
    recorder: {
      outbound: () => kit.jira.calls.length,
      stateDigest: () =>
        Promise.resolve(
          digest(kit.jira.calls.filter(isWrite).map((call) => [call.method, call.path, call.body])),
        ),
      creates: (kind) =>
        kit.jira.calls.filter(
          (call) =>
            call.method === 'POST' &&
            call.path ===
              (kind === 'issue' ? '/rest/api/3/issue' : '/rest/api/3/issue/DEMO-1/comment'),
        ).length,
    },
    recovery: provider,
    writes: 'supported',
    retry: 'recovery',
    seed: () => Promise.resolve(),
    samples: () => ({
      todo: 'DEMO-2',
      in_progress: 'DEMO-1',
      review: 'DEMO-3',
      done: 'DEMO-4',
      canceled: 'DEMO-5',
    }),
    expectedPrimary: {
      externalKey: 'DEMO-1',
      title: 'Add login page',
      labels: ['ambrosio', 'web'],
      parentKey: 'DEMO-0',
    },
    missingKey: 'DEMO-404',
    setWrites: (on) => {
      writesOn = on;
    },
    loseNextCreate: () => undefined,
    cappedSearch: null,
    logs: () => [],
    dispose: () => Promise.resolve(),
  };
}

class SequentialIds implements IdGenerator {
  private n = 0;
  next(): string {
    this.n += 1;
    return `id-${this.n}`;
  }
}

async function directoryDigest(dir: string): Promise<string> {
  const entries: [string, string][] = [];
  const walk = async (current: string): Promise<void> => {
    for (const entry of (await readdir(current, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else {
        entries.push([path.relative(dir, full), await readFile(full, 'utf8')]);
      }
    }
  };
  await walk(dir);
  return digest(entries);
}

async function localMdHarness(): Promise<Harness> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ambrosio-parity-'));
  let tick = 0;
  const built = await LocalMdTicketProvider.create({
    workspaceRoot: root,
    projectSlug: 'demo',
    repoRoots: [],
    clock: {
      now: () => {
        tick += 1;
        return new Date(Date.UTC(2026, 0, 15, 12, 0, tick));
      },
    },
    ids: new SequentialIds(),
  });
  if (!built.ok) {
    throw new Error(built.error.message);
  }
  const provider = built.value;
  const draftFor = (title: string): TicketDraft => ({
    provider: 'local_md',
    container: 'tasks',
    kind: 'task',
    title,
    bodyMd: 'Details here.',
    labels: ['ambrosio'],
    fields: {},
  });
  const keys: Partial<Record<TicketStatusCategory, string>> = {};
  const seed = async (): Promise<void> => {
    if (keys.todo !== undefined) {
      return;
    }
    const plan: [TicketStatusCategory, string][] = [
      ['todo', 'Write docs'],
      ['in_progress', 'Add login page'],
      ['review', 'Tidy settings'],
      ['done', 'Add logout'],
      ['canceled', 'Drop legacy export'],
    ];
    for (const [category, title] of plan) {
      const draft = draftFor(title);
      const created = await provider.createIssue(draft, ctx(draft, `seed-${category}`));
      if (!created.ok) {
        throw new Error(created.error.message);
      }
      keys[category] = created.value.externalKey;
      if (category !== 'todo') {
        const rev = String((created.value.providerMeta as { rev: number }).rev);
        const transition = { toCategory: category, baseRev: rev } as const;
        const moved = await provider.transitionIssue(
          created.value.externalKey,
          transition,
          ctx(
            {
              kind: 'transition',
              provider: 'local_md',
              externalKey: created.value.externalKey,
              toCategory: category,
              providerTransitionId: null,
            },
            `seed-move-${category}`,
          ),
        );
        if (!moved.ok) {
          throw new Error(moved.error.message);
        }
      }
    }
  };
  const tasksDir = path.join(root, 'projects', 'demo', 'tasks');
  return {
    provider,
    providerId: 'local_md',
    draft: draftFor('New work'),
    recorder: {
      outbound: () => 0,
      stateDigest: () => directoryDigest(tasksDir),
      creates: () => 0,
    },
    recovery: null,
    writes: 'supported',
    retry: 'inline',
    seed,
    samples: () => keys as Readonly<Record<TicketStatusCategory, string>>,
    expectedPrimary: { title: 'Add login page', labels: ['ambrosio'], parentKey: null },
    missingKey: 'LOCAL-999',
    setWrites: null,
    loseNextCreate: null,
    cappedSearch: null,
    logs: () => [],
    dispose: () => rm(root, { recursive: true, force: true }),
  };
}

function noneHarness(): Harness {
  return {
    provider: new NoneTicketProvider(),
    providerId: 'none',
    draft: {
      provider: 'none',
      container: 'none',
      kind: 'task',
      title: 'New work',
      bodyMd: '',
      labels: [],
      fields: {},
    },
    recorder: { outbound: () => 0, stateDigest: () => Promise.resolve('none'), creates: () => 0 },
    recovery: null,
    writes: 'refused',
    retry: 'inline',
    seed: () => Promise.resolve(),
    samples: () => null,
    expectedPrimary: {},
    missingKey: 'X-1',
    setWrites: null,
    loseNextCreate: null,
    cappedSearch: null,
    logs: () => [],
    dispose: () => Promise.resolve(),
  };
}

function failure<T>(result: Result<T>): AppError | null {
  return result.ok ? null : result.error;
}

type Traits = {
  readonly writes: 'supported' | 'refused';
  readonly toggle: boolean;
  readonly lostResponse: boolean;
};

function describeTicketProviderContract(
  name: string,
  traits: Traits,
  makeHarness: () => Promise<Harness> | Harness,
): void {
  describe(`ticket provider contract: ${name}`, () => {
    let h: Harness;
    const seenErrors: string[] = [];
    const seenLogs: string[] = [];

    const note = <T>(result: Result<T>): Result<T> => {
      if (!result.ok) {
        seenErrors.push(JSON.stringify(result.error));
      }
      return result;
    };

    beforeEach(async () => {
      h = await makeHarness();
      await h.seed();
    });

    afterEach(async () => {
      seenLogs.push(...h.logs());
      await h.dispose();
    });

    const primaryKey = (): string => {
      const samples = h.samples();
      if (samples === null) {
        throw new Error('this provider holds no issues');
      }
      return samples.in_progress;
    };

    it('maps every canonical field of an issue and answers null for an unknown key', async () => {
      if (h.samples() === null) {
        const empty = await h.provider.getIssue(h.missingKey);
        expect(empty).toEqual({ ok: true, value: null });
        return;
      }
      const read = note(await h.provider.getIssue(primaryKey()));
      expect(read.ok).toBe(true);
      const issue = read.ok ? read.value : null;
      expect(issue).not.toBeNull();
      expect(Value.Check(TicketIssueSchema, issue)).toBe(true);
      expect(issue).toMatchObject({ provider: h.providerId, ...h.expectedPrimary });
      const missing = note(await h.provider.getIssue(h.missingKey));
      expect(missing).toEqual({ ok: true, value: null });
    });

    it('maps the same five status categories for every provider state', async () => {
      const samples = h.samples();
      if (samples === null) {
        const page = await h.provider.searchIssues({ text: 'anything' });
        expect(page.ok && page.value.issues).toEqual([]);
        return;
      }
      expect(categoriesOf(samples)).toEqual([...TICKET_STATUS_CATEGORIES]);
      for (const category of TICKET_STATUS_CATEGORIES) {
        const read = note(await h.provider.getIssue(samples[category]));
        expect(read.ok && read.value?.statusCategory).toBe(category);
      }
    });

    it('returns well-formed search pages and stops at the paging cap with truncation flagged', async () => {
      const page = note(await h.provider.searchIssues({ text: 'login' }));
      expect(page.ok).toBe(true);
      if (page.ok) {
        expect(typeof page.value.truncated).toBe('boolean');
        expect(page.value.nextCursor === null || typeof page.value.nextCursor === 'string').toBe(
          true,
        );
      }
      if (h.cappedSearch === null) {
        return;
      }
      const capped = note(await h.cappedSearch());
      expect(capped.ok && capped.value).toMatchObject({ nextCursor: null, truncated: true });
    });

    it('lists comments as a page', async () => {
      const samples = h.samples();
      if (samples === null) {
        const none = await h.provider.listComments(h.missingKey, null);
        expect(none.ok && none.value.comments).toEqual([]);
        return;
      }
      const comments = note(await h.provider.listComments(primaryKey(), null));
      expect(comments.ok).toBe(true);
    });

    it('refuses a write without a receipt, with a mismatched action or with a wrong hash and sends nothing', async () => {
      const key = h.samples() === null ? h.missingKey : primaryKey();
      const before = { outbound: h.recorder.outbound(), state: await h.recorder.stateDigest() };
      const attempts: [string, () => Promise<Result<unknown>>][] = [];
      const draft = h.draft;
      const comment = 'Posted body';
      const wrongAction = commentPayload(h.providerId, key, 'something else');
      attempts.push(
        ['no receipt on create', () => h.provider.createIssue(draft, ctx(draft, IDEM, ''))],
        ['wrong hash on create', () => h.provider.createIssue(draft, ctx({ other: true }))],
        [
          'no receipt on comment',
          () =>
            h.provider.postComment(
              key,
              comment,
              ctx(commentPayload(h.providerId, key, comment), IDEM, ''),
            ),
        ],
        [
          'receipt for another action on comment',
          () => h.provider.postComment(key, comment, ctx(wrongAction)),
        ],
        [
          'receipt for another action on update',
          () =>
            h.provider.updateIssue(
              key,
              { bodyMd: 'x', fields: { baseRev: STALE_REV } },
              ctx(commentPayload(h.providerId, key, 'x')),
            ),
        ],
        [
          'wrong hash on transition',
          () =>
            h.provider.transitionIssue(
              key,
              { toCategory: 'done', baseRev: STALE_REV },
              ctx({ other: true }),
            ),
        ],
      );
      for (const [label, attempt] of attempts) {
        const error = failure(note(await attempt()));
        expect(error, label).not.toBeNull();
        expect(error?.code, label).toBe(
          h.writes === 'refused' ? 'unsupported_in_none_mode' : 'approval_invalid',
        );
      }
      expect(h.recorder.outbound()).toBe(before.outbound);
      expect(await h.recorder.stateDigest()).toBe(before.state);
    });

    const writeCase = traits.writes === 'refused' ? it.skip : it;

    writeCase(
      'answers a conflict and sends no write when the base revision has moved',
      async () => {
        const key = primaryKey();
        const before = await h.recorder.stateDigest();
        const result = note(
          await h.provider.updateIssue(
            key,
            { bodyMd: 'New body', fields: { baseRev: STALE_REV } },
            ctx(bodyUpdatePayload(h.providerId, key, 'New body')),
          ),
        );
        const error = failure(result);
        expect(error?.code).toBe('conflict');
        expect(error?.details?.['reason']).toBe('base_revision_changed');
        expect(await h.recorder.stateDigest()).toBe(before);
      },
    );

    writeCase('creates one comment for a repeated post with the same idempotency key', async () => {
      const key = primaryKey();
      const body = 'Posted body';
      const write = ctx(commentPayload(h.providerId, key, body), 'idem-comment');
      const first = note(await h.provider.postComment(key, body, write));
      expect(first.ok).toBe(true);
      if (h.retry === 'recovery' && h.recovery !== null) {
        const earlier = note(
          await h.recovery.findByIdempotencyKey('idem-comment', { issueKey: key }),
        );
        expect(earlier.ok && earlier.value?.kind).toBe('comment');
      }
      const second = note(await h.provider.postComment(key, body, write));
      expect(second.ok && first.ok && second.value.externalId).toBe(
        first.ok ? first.value.externalId : '',
      );
      if (h.recorder.creates('comment') > 0 || h.recovery !== null) {
        expect(h.recorder.creates('comment')).toBe(1);
      }
      const listed = note(await h.provider.listComments(key, null));
      expect(listed.ok && listed.value.comments.filter((c) => c.bodyMd === body)).toHaveLength(1);
    });

    const lostCase = traits.writes === 'refused' || !traits.lostResponse ? it.skip : it;

    lostCase(
      'reports an unknown outcome for a create whose response is lost and finds it by key afterwards',
      async () => {
        h.loseNextCreate?.();
        const draft = h.draft;
        const created = note(await h.provider.createIssue(draft, ctx(draft)));
        expect(failure(created)?.code).toBe('unknown_outcome');
        expect(h.recorder.creates('issue')).toBe(1);
        const found = note(
          await (h.recovery as Recovery).findByIdempotencyKey(IDEM, {
            container: draft.container,
            title: draft.title,
            since: '2026-01-15T11:00:00.000Z',
          }),
        );
        expect(found.ok && found.value?.kind).toBe('issue');
        expect(h.recorder.creates('issue')).toBe(1);
      },
    );

    const toggleCase = traits.writes === 'refused' || !traits.toggle ? it.skip : it;

    toggleCase(
      'answers toggle_off without any outbound call when ticket writes are disabled',
      async () => {
        h.setWrites?.(false);
        const key = primaryKey();
        const before = { outbound: h.recorder.outbound(), state: await h.recorder.stateDigest() };
        const draft = h.draft;
        const body = 'Posted body';
        const results: Result<unknown>[] = [
          await h.provider.createIssue(draft, ctx(draft)),
          await h.provider.postComment(key, body, ctx(commentPayload(h.providerId, key, body))),
        ];
        for (const result of results) {
          expect(failure(note(result))?.code).toBe('toggle_off');
        }
        expect(h.recorder.outbound()).toBe(before.outbound);
        expect(await h.recorder.stateDigest()).toBe(before.state);
      },
    );

    it('keeps secrets out of every log line, error and detail captured so far', () => {
      const text = [...seenErrors, ...seenLogs, ...h.logs()].join('\n');
      for (const secret of FAKE_SECRET_VALUES) {
        expect(text).not.toContain(secret);
      }
    });
  });
}

const REMOTE: Traits = { writes: 'supported', toggle: true, lostResponse: true };
describeTicketProviderContract(
  'none',
  { writes: 'refused', toggle: false, lostResponse: false },
  noneHarness,
);
describeTicketProviderContract(
  'local_md',
  { writes: 'supported', toggle: false, lostResponse: false },
  localMdHarness,
);
describeTicketProviderContract('jira', REMOTE, jiraHarness);
describeTicketProviderContract('github-issues', REMOTE, githubHarness);
describeTicketProviderContract('linear', REMOTE, linearHarness);
describeTicketProviderContract('trello', REMOTE, trelloHarness);

describe('ticket provider contract helpers', () => {
  it('derives distinct payload hashes for distinct operations', () => {
    expect(hashPayload(commentPayload('jira', 'DEMO-1', 'a'))).not.toBe(
      hashPayload(bodyUpdatePayload('jira', 'DEMO-1', 'a')),
    );
  });
});
