// SPDX-License-Identifier: Apache-2.0

import { hashPayload, ok } from '@ambrosio/kernel';
import type { TicketDraft, TicketTransition, ToggleKey } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import {
  compileGitHubSearch,
  GitHubIssuesTicketProvider,
  mapGitHubStatus,
  type GitHubStatusConfig,
} from './github-issues-adapter';
import { fixedClock, fixture, FakeGh, writeFor } from './testing/ticket-test-kit';

const REPO = 'example-org/example-repo';
const ISSUES = `repos/${REPO}/issues`;

const labelConfig: GitHubStatusConfig = {
  inProgressLabel: 'in-progress',
  reviewLabel: 'in-review',
};

const projectConfig: GitHubStatusConfig = {
  project: {
    projectId: 'PVT_project1',
    statusFieldId: 'PVTSSF_status',
    options: [
      { optionId: 'opt-todo', name: 'Backlog', category: 'todo' },
      { optionId: 'opt-doing', name: 'In Progress', category: 'in_progress' },
      { optionId: 'opt-review', name: 'In Review', category: 'review' },
      { optionId: 'opt-done', name: 'Shipped', category: 'done' },
    ],
  },
};

function build(
  options: { writesOn?: boolean; config?: GitHubStatusConfig } = {},
): { provider: GitHubIssuesTicketProvider; gh: FakeGh } {
  const gh = new FakeGh();
  const provider = new GitHubIssuesTicketProvider({
    gh: gh.cli,
    repo: REPO,
    statusConfig: options.config ?? labelConfig,
    toggles: {
      isOn: (key: ToggleKey) => key === 'tickets.writes.enabled' && options.writesOn !== false,
    },
    clock: fixedClock(),
  });
  gh.json('GET', `${ISSUES}/12`, fixture('github-issues', 'issue-12'));
  gh.json('GET', ISSUES, []);
  return { provider, gh };
}

/** Serves `before` for reads until a write has been sent, then `after`. */
function readsAfterWrite(
  gh: FakeGh,
  method: string,
  endpoint: string,
  before: unknown,
  after: unknown,
): void {
  gh.on(method, endpoint, () => ok(JSON.stringify(gh.writes.length > 0 ? after : before)));
}

const toDoneRevision = (): unknown => ({
  ...(fixture('github-issues', 'issue-12-closed-after-transition') as object),
  updated_at: '2026-01-15T11:00:00Z',
});

const draft: TicketDraft = {
  provider: 'github-issues',
  container: REPO,
  kind: 'issue',
  title: 'New work',
  bodyMd: 'Details here.',
  labels: ['ambrosio'],
  fields: {},
};

const bodyUpdate = (bodyMd: string): unknown => ({
  kind: 'update',
  provider: 'github-issues',
  externalKey: '#12',
  bodyMd,
});

const transitionHash = (toCategory: string, providerTransitionId: string | null = null): string =>
  hashPayload({
    kind: 'transition',
    provider: 'github-issues',
    externalKey: '#12',
    toCategory,
    providerTransitionId,
  });

const toDone = (baseRev = '2026-01-15T11:00:00Z'): TicketTransition => ({
  toCategory: 'done',
  baseRev,
});

function transitionWrite(toCategory: string): ReturnType<typeof writeFor> {
  const write = writeFor({}, 'idem-1');
  return { ...write, receipt: { ...write.receipt, payloadHash: transitionHash(toCategory) } };
}

describe('mapGitHubStatus', () => {
  it.each([
    ['open', null, [], null, 'todo'],
    ['open', null, ['in-progress'], null, 'in_progress'],
    ['open', null, ['In-Review'], null, 'review'],
    ['closed', 'completed', [], null, 'done'],
    ['closed', null, [], null, 'done'],
    ['closed', 'not_planned', [], null, 'canceled'],
  ] as const)('maps %s / %s / %j / %s to %s without a project', (state, reason, labels, status, expected) => {
    expect(mapGitHubStatus(state, reason, labels, status, labelConfig)).toBe(expected);
  });

  it('lets a configured project status win over the issue state and falls back when unknown', () => {
    expect(mapGitHubStatus('closed', 'completed', [], 'In Review', projectConfig)).toBe('review');
    expect(mapGitHubStatus('open', null, [], 'Mystery', projectConfig)).toBe('todo');
  });
});

describe('compileGitHubSearch', () => {
  it('builds the repository, issue type, label, state, window and text qualifiers', () => {
    const compiled = compileGitHubSearch(REPO, {
      labels: ['ambrosio', 'needs review'],
      statusCategories: ['done'],
      updatedSince: '2026-01-01T00:00:00.000Z',
      text: 'login "form"',
    });
    expect(compiled).toEqual({
      ok: true,
      value:
        'repo:example-org/example-repo is:issue label:"ambrosio" label:"needs review" state:closed reason:completed updated:>=2026-01-01T00:00:00.000Z "login form" in:title,body',
    });
  });

  it('uses the not planned reason for canceled and leaves mixed states unqualified', () => {
    const canceled = compileGitHubSearch(REPO, { statusCategories: ['canceled'] });
    expect(canceled.ok && canceled.value).toContain('state:closed reason:"not planned"');
    const mixed = compileGitHubSearch(REPO, { statusCategories: ['todo', 'done'] });
    expect(mixed.ok && mixed.value).toBe('repo:example-org/example-repo is:issue');
  });

  it('refuses a container that is not the repository', () => {
    const compiled = compileGitHubSearch(REPO, { container: 'other-org/other-repo' });
    expect(compiled.ok === false && compiled.error.code).toBe('validation_failed');
  });
});

describe('GitHubIssuesTicketProvider reads', () => {
  it('maps an issue into the neutral shape', async () => {
    const { provider } = build();
    const result = await provider.getIssue('#12');
    expect(result.ok && result.value).toMatchObject({
      provider: 'github-issues',
      externalId: 'I_kwDOExample12',
      externalKey: '#12',
      url: 'https://github.com/example-org/example-repo/issues/12',
      kind: 'issue',
      title: 'Add login page',
      statusCategory: 'in_progress',
      providerStatus: 'open',
      parentKey: '#10',
      labels: ['ambrosio', 'in-progress'],
      assignee: 'ada-example',
      iteration: { id: '3', name: 'Sprint 3', state: 'active' },
      renderedBodyMd: '## Goal\n\nUsers can sign in.',
      updatedAt: '2026-01-15T11:00:00.000Z',
    });
  });

  it('answers null for a missing issue or a pull request and rejects a malformed key', async () => {
    const { provider, gh } = build();
    expect(await provider.getIssue('#404')).toEqual({ ok: true, value: null });
    gh.json('GET', `${ISSUES}/17`, fixture('github-issues', 'pull-request-17'));
    expect(await provider.getIssue('#17')).toEqual({ ok: true, value: null });
    const bad = await provider.getIssue('12');
    expect(bad.ok === false && bad.error.code).toBe('validation_failed');
  });

  it('reads the project status column when a project is configured', async () => {
    const { provider, gh } = build({ config: projectConfig });
    gh.json('GRAPHQL', 'ISSUE_PROJECT_ITEMS', fixture('github-issues', 'project-items-in-review'));
    const result = await provider.getIssue('#12');
    expect(result.ok && result.value).toMatchObject({
      statusCategory: 'review',
      providerStatus: 'In Review',
    });
    expect(gh.callsTo('GRAPHQL', 'ISSUE_PROJECT_ITEMS')[0]?.fields).toMatchObject({
      owner: 'example-org',
      name: 'example-repo',
      number: '12',
      statusField: 'Status',
    });
  });

  it('searches with a compiled query string, skips pull requests and pages by number', async () => {
    const { provider, gh } = build();
    gh.json('GET', 'search/issues', fixture('github-issues', 'search-page'));
    const page = await provider.searchIssues({ labels: ['ambrosio'], limit: 50 });
    expect(page.ok && page.value.issues.map((issue) => issue.externalKey)).toEqual(['#12', '#16']);
    expect(page.ok && page.value.nextCursor).toBe('2');
    expect(gh.callsTo('GET', 'search/issues')[0]?.fields).toMatchObject({
      q: 'repo:example-org/example-repo is:issue label:"ambrosio"',
      per_page: '50',
      page: '1',
    });
  });

  it('filters search results by status category after mapping', async () => {
    const { provider, gh } = build();
    gh.json('GET', 'search/issues', fixture('github-issues', 'search-last-page'));
    const page = await provider.searchIssues({ statusCategories: ['todo'] });
    expect(page.ok && page.value.issues.map((issue) => issue.externalKey)).toEqual(['#16']);
    expect(page.ok && page.value.nextCursor).toBeNull();
  });

  it('stops at the paging cap and flags truncation', async () => {
    const { provider, gh } = build();
    gh.json('GET', 'search/issues', fixture('github-issues', 'search-page'));
    const page = await provider.searchIssues({ text: 'login', limit: 1, cursor: '50' });
    expect(page.ok && page.value).toMatchObject({ nextCursor: null, truncated: true });
  });

  it('lists children, comments without the marker and open milestones as iterations', async () => {
    const { provider, gh } = build();
    gh.json('GET', `${ISSUES}/10/sub_issues`, fixture('github-issues', 'sub-issues-10'));
    const children = await provider.listChildren('#10', null);
    expect(children.ok && children.value.issues.map((issue) => issue.parentKey)).toEqual(['#10']);

    gh.json('GET', `${ISSUES}/12/comments`, fixture('github-issues', 'comments-12'));
    const comments = await provider.listComments('#12', null);
    expect(comments.ok && comments.value.comments.map((comment) => comment.bodyMd)).toEqual([
      'Looks good to me.',
      'Needs a design pass.',
    ]);
    expect(comments.ok && comments.value.comments[1]?.author).toBe('grace-example');

    gh.json('GET', `repos/${REPO}/milestones`, fixture('github-issues', 'milestones'));
    const iterations = await provider.listIterations();
    expect(iterations.ok && iterations.value).toEqual([
      { id: '3', name: 'Sprint 3', state: 'active' },
      { id: '4', name: 'Sprint 4', state: 'active' },
    ]);
  });

  it('maps GitHub failures onto error codes without leaking the process output', async () => {
    const { provider, gh } = build();
    gh.fail('GET', `${ISSUES}/12`, 'gh: Resource not accessible (HTTP 403)');
    const forbidden = await provider.getIssue('#12');
    expect(forbidden.ok === false && forbidden.error.code).toBe('forbidden');
    gh.fail('GET', `${ISSUES}/12`, 'gh: API rate limit exceeded (HTTP 403)');
    const limited = await provider.getIssue('#12');
    expect(limited.ok === false && limited.error.code).toBe('rate_limited');
    gh.fail('GET', `${ISSUES}/12`, 'gh: Bad gateway (HTTP 502)');
    const down = await provider.getIssue('#12');
    expect(down.ok === false && down.error.code).toBe('unavailable');
    gh.json('GET', `${ISSUES}/12`, { unexpected: true });
    const odd = await provider.getIssue('#12');
    expect(odd.ok === false && odd.error.code).toBe('schema_mismatch');
  });
});

describe('GitHubIssuesTicketProvider writes', () => {
  it('creates an issue with the hidden marker after checking for an earlier write', async () => {
    const { provider, gh } = build();
    gh.json('POST', ISSUES, fixture('github-issues', 'issue-created'));
    const created = await provider.createIssue(draft, writeFor(draft));
    expect(created.ok && created.value.externalKey).toBe('#21');
    expect(created.ok && created.value.renderedBodyMd).toBe('Details here.');
    expect(gh.callsTo('GET', ISSUES)).toHaveLength(1);
    expect(gh.writes).toHaveLength(1);
    expect(gh.writes[0]?.body).toEqual({
      title: 'New work',
      body: 'Details here.\n\n<!-- ambrosio:idem:idem-1 -->',
      labels: ['ambrosio'],
    });
  });

  it('returns the earlier issue instead of creating a second one', async () => {
    const { provider, gh } = build();
    gh.json('GET', ISSUES, fixture('github-issues', 'issues-recent-with-marker'));
    const created = await provider.createIssue(draft, writeFor(draft));
    expect(created.ok && created.value.externalKey).toBe('#21');
    expect(gh.writes).toHaveLength(0);
  });

  it('refuses writes without a receipt, with a wrong payload hash or with writes off', async () => {
    const { provider, gh } = build();
    const none = await provider.createIssue(draft, {
      ...writeFor(draft),
      receipt: { approvalId: '', payloadHash: hashPayload(draft), consumedAt: '2026-01-15T12:00:00.000Z' },
    });
    expect(none.ok === false && none.error.code).toBe('approval_invalid');
    const wrong = await provider.createIssue(draft, writeFor({ other: true }));
    expect(wrong.ok === false && wrong.error.code).toBe('approval_invalid');
    expect(gh.calls).toHaveLength(0);

    const off = build({ writesOn: false });
    const refused = await off.provider.createIssue(draft, writeFor(draft));
    expect(refused.ok === false && refused.error.code).toBe('toggle_off');
    expect(off.gh.calls).toHaveLength(0);
  });

  it('refuses a foreign container and a parent link before any call', async () => {
    const { provider, gh } = build();
    const foreign = { ...draft, container: 'other-org/other-repo' };
    const wrongRepo = await provider.createIssue(foreign, writeFor(foreign));
    expect(wrongRepo.ok === false && wrongRepo.error.code).toBe('validation_failed');
    const child = { ...draft, parentKey: '#10' };
    const withParent = await provider.createIssue(child, writeFor(child));
    expect(withParent.ok === false && withParent.error.code).toBe('unsupported');
    expect(gh.calls).toHaveLength(0);
  });

  it('reports an unknown outcome when the response is lost and finds the issue afterwards', async () => {
    const { provider, gh } = build();
    gh.lose('POST', ISSUES);
    const lost = await provider.createIssue(draft, writeFor(draft));
    expect(lost.ok === false && lost.error.code).toBe('unknown_outcome');
    gh.json('GET', ISSUES, fixture('github-issues', 'issues-recent-with-marker'));
    const found = await provider.findByIdempotencyKey('idem-1', {
      container: REPO,
      title: 'New work',
      since: '2026-01-15T11:00:00.000Z',
    });
    expect(found.ok && found.value?.kind).toBe('issue');
    expect(gh.callsTo('POST', ISSUES)).toHaveLength(1);
  });

  it('maps a rejected write to its code and a server failure to an unknown outcome', async () => {
    const { provider, gh } = build();
    gh.fail('POST', ISSUES, 'gh: Validation Failed (HTTP 422)');
    const rejected = await provider.createIssue(draft, writeFor(draft));
    expect(rejected.ok === false && rejected.error.code).toBe('validation_failed');
    gh.fail('POST', ISSUES, 'gh: Server Error (HTTP 500)');
    const unknown = await provider.createIssue(draft, writeFor(draft));
    expect(unknown.ok === false && unknown.error.code).toBe('unknown_outcome');
  });

  it('refuses an update with a stale base revision and sends nothing', async () => {
    const { provider, gh } = build();
    const result = await provider.updateIssue(
      '#12',
      { bodyMd: 'New body', fields: { baseRev: '2026-01-14T00:00:00Z' } },
      writeFor(bodyUpdate('New body')),
    );
    expect(result.ok === false && result.error.code).toBe('conflict');
    expect(result.ok === false && result.error.details?.['reason']).toBe('base_revision_changed');
    expect(gh.writes).toHaveLength(0);
  });

  it('requires a base revision and rejects custom fields', async () => {
    const { provider, gh } = build();
    const missing = await provider.updateIssue('#12', { bodyMd: 'New body' }, writeFor(bodyUpdate('New body')));
    expect(missing.ok === false && missing.error.code).toBe('validation_failed');
    const patch = { title: 'T', fields: { baseRev: 'x', priority: 'high' } };
    const custom = await provider.updateIssue(
      '#12',
      patch,
      writeFor({
        kind: 'update',
        provider: 'github-issues',
        externalKey: '#12',
        patch: { title: 'T', fields: { priority: 'high' } },
      }),
    );
    expect(custom.ok === false && custom.error.code).toBe('unsupported');
    expect(gh.writes).toHaveLength(0);
  });

  it('updates the body through PATCH and keeps an existing marker', async () => {
    const { provider, gh } = build();
    const marked = {
      ...(fixture('github-issues', 'issue-12') as Record<string, unknown>),
      body: 'Old\n\n<!-- ambrosio:idem:first-key -->',
    };
    gh.json('GET', `${ISSUES}/12`, marked);
    gh.json('PATCH', `${ISSUES}/12`, marked);
    const result = await provider.updateIssue(
      '#12',
      { bodyMd: 'New body', fields: { baseRev: '2026-01-15T11:00:00Z' } },
      writeFor(bodyUpdate('New body')),
    );
    expect(result.ok).toBe(true);
    expect(gh.writes[0]?.body).toEqual({ body: 'New body\n\n<!-- ambrosio:idem:first-key -->' });
  });

  it('sets the milestone when an update places the issue in an iteration', async () => {
    const { provider, gh } = build();
    gh.json('PATCH', `${ISSUES}/12`, fixture('github-issues', 'issue-12'));
    const patch = {
      placement: { kind: 'iteration', iterationId: '4' } as const,
      fields: { baseRev: '2026-01-15T11:00:00Z' },
    };
    const result = await provider.updateIssue(
      '#12',
      patch,
      writeFor({
        kind: 'update',
        provider: 'github-issues',
        externalKey: '#12',
        patch: { placement: patch.placement },
      }),
    );
    expect(result.ok).toBe(true);
    expect(gh.writes[0]?.body).toEqual({ milestone: 4 });
  });

  it('closes an issue as completed or not planned and reopens it', async () => {
    const done = build();
    done.gh.json('PATCH', `${ISSUES}/12`, fixture('github-issues', 'issue-12'));
    readsAfterWrite(done.gh, 'GET', `${ISSUES}/12`, fixture('github-issues', 'issue-12'), toDoneRevision());
    const closed = await done.provider.transitionIssue('#12', toDone(), transitionWrite('done'));
    expect(closed.ok).toBe(true);
    expect(done.gh.writes[0]?.body).toEqual({
      state: 'closed',
      state_reason: 'completed',
      labels: ['ambrosio'],
    });

    const canceled = build();
    canceled.gh.json('PATCH', `${ISSUES}/12`, fixture('github-issues', 'issue-12'));
    readsAfterWrite(canceled.gh, 'GET', `${ISSUES}/12`, fixture('github-issues', 'issue-12'), {
      ...(fixture('github-issues', 'issue-14-not-planned') as object),
      number: 12,
    });
    await canceled.provider.transitionIssue(
      '#12',
      { toCategory: 'canceled', baseRev: '2026-01-15T11:00:00Z' },
      transitionWrite('canceled'),
    );
    expect(canceled.gh.writes[0]?.body).toMatchObject({ state: 'closed', state_reason: 'not_planned' });

    const reopened = build();
    readsAfterWrite(
      reopened.gh,
      'GET',
      `${ISSUES}/12`,
      fixture('github-issues', 'issue-12-closed-after-transition'),
      fixture('github-issues', 'issue-12'),
    );
    reopened.gh.json('PATCH', `${ISSUES}/12`, fixture('github-issues', 'issue-12'));
    await reopened.provider.transitionIssue(
      '#12',
      { toCategory: 'todo', baseRev: '2026-01-15T12:10:00Z' },
      transitionWrite('todo'),
    );
    expect(reopened.gh.writes[0]?.body).toMatchObject({ state: 'open', state_reason: 'reopened' });
  });

  it('swaps the configured status label for in progress and review', async () => {
    const { provider, gh } = build();
    gh.json('PATCH', `${ISSUES}/12`, fixture('github-issues', 'issue-12'));
    await provider.transitionIssue(
      '#12',
      { toCategory: 'review', baseRev: '2026-01-15T11:00:00Z' },
      transitionWrite('review'),
    );
    expect(gh.writes[0]?.body).toEqual({ labels: ['ambrosio', 'in-review'] });
  });

  it('refuses a category that has no configured label or project status', async () => {
    const plain = build({ config: {} });
    const refused = await plain.provider.transitionIssue(
      '#12',
      { toCategory: 'review', baseRev: '2026-01-15T11:00:00Z' },
      transitionWrite('review'),
    );
    expect(refused.ok === false && refused.error.code).toBe('precondition_failed');
    expect(plain.gh.writes).toHaveLength(0);
  });

  it('moves the project item through the single named mutation', async () => {
    const { provider, gh } = build({ config: projectConfig });
    const doneItems = JSON.parse(
      JSON.stringify(fixture('github-issues', 'project-items-todo')).replace('Backlog', 'Shipped').replace('opt-todo', 'opt-done'),
    ) as unknown;
    readsAfterWrite(gh, 'GRAPHQL', 'ISSUE_PROJECT_ITEMS', fixture('github-issues', 'project-items-todo'), doneItems);
    gh.json('GRAPHQL', 'UPDATE_PROJECT_ITEM_STATUS', fixture('github-issues', 'project-mutation-result'));
    gh.json('PATCH', `${ISSUES}/12`, fixture('github-issues', 'issue-12'));
    readsAfterWrite(gh, 'GET', `${ISSUES}/12`, fixture('github-issues', 'issue-12'), toDoneRevision());
    const result = await provider.transitionIssue(
      '#12',
      { toCategory: 'done', baseRev: '2026-01-15T11:00:00Z' },
      transitionWrite('done'),
    );
    expect(result.ok).toBe(true);
    const mutation = gh.callsTo('GRAPHQL', 'UPDATE_PROJECT_ITEM_STATUS');
    expect(mutation).toHaveLength(1);
    expect(mutation[0]?.fields).toMatchObject({
      projectId: 'PVT_project1',
      itemId: 'PVTI_item12',
      fieldId: 'PVTSSF_status',
      optionId: 'opt-done',
    });
  });

  it('refuses a project transition for an issue that is not on the project board and sends nothing', async () => {
    const { provider, gh } = build({ config: projectConfig });
    gh.json('GRAPHQL', 'ISSUE_PROJECT_ITEMS', fixture('github-issues', 'project-items-none'));
    const result = await provider.transitionIssue(
      '#12',
      { toCategory: 'in_progress', baseRev: '2026-01-15T11:00:00Z' },
      transitionWrite('in_progress'),
    );
    expect(result.ok === false && result.error.code).toBe('precondition_failed');
    expect(result.ok === false && result.error.details?.['reason']).toBe('missing_project_item');
    expect(gh.writes).toHaveLength(0);
  });

  it('reports an unknown outcome when the read-back category differs from the requested one', async () => {
    const { provider, gh } = build();
    gh.json('PATCH', `${ISSUES}/12`, fixture('github-issues', 'issue-12'));
    const result = await provider.transitionIssue('#12', toDone(), transitionWrite('done'));
    expect(result.ok === false && result.error.code).toBe('unknown_outcome');
    expect(result.ok === false && result.error.details?.['reason']).toBe('read_back_mismatch');
  });

  it('refuses a transition whose category matches several project statuses', async () => {
    const config: GitHubStatusConfig = {
      project: {
        projectId: 'PVT_project1',
        statusFieldId: 'PVTSSF_status',
        options: [
          { optionId: 'a', name: 'Shipped', category: 'done' },
          { optionId: 'b', name: 'Released', category: 'done' },
        ],
      },
    };
    const { provider, gh } = build({ config });
    gh.json('GRAPHQL', 'ISSUE_PROJECT_ITEMS', fixture('github-issues', 'project-items-none'));
    const result = await provider.transitionIssue('#12', toDone(), transitionWrite('done'));
    expect(result.ok === false && result.error.code).toBe('validation_failed');
    expect(gh.writes).toHaveLength(0);
  });

  it('posts a comment once and returns the earlier comment for a repeated key', async () => {
    const { provider, gh } = build();
    gh.json('GET', `${ISSUES}/12/comments`, fixture('github-issues', 'comments-12'));
    gh.json('POST', `${ISSUES}/12/comments`, fixture('github-issues', 'comment-created'));
    const payload = { kind: 'comment', provider: 'github-issues', externalKey: '#12', bodyMd: 'Posted body' };
    const first = await provider.postComment('#12', 'Posted body', writeFor(payload, 'idem-1'));
    expect(first.ok && first.value.externalId).toBe('7005');
    expect(gh.writes[0]?.body).toEqual({ body: 'Posted body\n\n<!-- ambrosio:idem:idem-1 -->' });

    const existing = await provider.postComment('#12', 'Posted body', writeFor(payload, 'earlier-key'));
    expect(existing.ok && existing.value.externalId).toBe('7002');
    expect(gh.writes).toHaveLength(1);
  });

  it('finds an earlier comment by its issue scope and fails closed on an unscoped empty search', async () => {
    const { provider, gh } = build();
    gh.json('GET', `${ISSUES}/12/comments`, fixture('github-issues', 'comments-12'));
    const found = await provider.findByIdempotencyKey('earlier-key', { issueKey: '#12' });
    expect(found.ok && found.value?.kind).toBe('comment');
    const missing = await provider.findByIdempotencyKey('nope', { issueKey: '#12' });
    expect(missing).toEqual({ ok: true, value: null });

    gh.json('GET', 'search/issues', { total_count: 0, incomplete_results: false, items: [] });
    const unscoped = await provider.findByIdempotencyKey('nope');
    expect(unscoped.ok === false && unscoped.error.code).toBe('precondition_failed');
  });

  it('moves issues between milestones and to the backlog through PATCH', async () => {
    const { provider, gh } = build();
    gh.json('PATCH', `${ISSUES}/12`, fixture('github-issues', 'issue-12'));
    const moved = await provider.moveToIteration(
      '3',
      ['#12'],
      writeFor({ kind: 'place', provider: 'github-issues', iterationId: '3', keys: ['#12'] }),
    );
    expect(moved.ok).toBe(true);
    const backlog = await provider.moveToBacklog(
      ['#12'],
      writeFor({ kind: 'place', provider: 'github-issues', backlog: true, keys: ['#12'] }),
    );
    expect(backlog.ok).toBe(true);
    expect(gh.writes.map((call) => call.body)).toEqual([{ milestone: 3 }, { milestone: null }]);
  });
});
