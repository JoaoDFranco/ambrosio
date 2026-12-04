// SPDX-License-Identifier: Apache-2.0

import type { TicketDraft, TicketTransition, ToggleKey } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import {
  compileLinearFilter,
  ISSUES_SEARCH_QUERY,
  LINEAR_ENDPOINT,
  LinearTicketProvider,
  mapLinearState,
} from './linear-adapter';
import {
  CapturingLogger,
  fixedClock,
  fixture,
  FAKE_LINEAR_KEY,
  FakeHttp,
  jsonResponse,
  memorySecrets,
  writeFor,
  type RecordedCall,
} from './testing/ticket-test-kit';

const config = { reviewStateNames: ['In Review'] };

type Built = {
  provider: LinearTicketProvider;
  http: FakeHttp;
  logger: CapturingLogger;
  sleeps: number[];
};

function build(options: { writesOn?: boolean; secrets?: Record<string, string> } = {}): Built {
  const http = new FakeHttp();
  const logger = new CapturingLogger();
  const sleeps: number[] = [];
  const provider = new LinearTicketProvider({
    endpoint: LINEAR_ENDPOINT,
    workspaceSlug: 'demo',
    secrets: memorySecrets(options.secrets ?? { 'linear.apikey': FAKE_LINEAR_KEY }),
    fetchFn: http.fetchFn,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    clock: fixedClock(),
    logger,
    teamKey: 'ENG',
    statusConfig: config,
    toggles: {
      isOn: (key: ToggleKey) => key === 'tickets.writes.enabled' && options.writesOn !== false,
    },
  });
  return { provider, http, logger, sleeps };
}

/** Answers each named document with the next scripted body; unlisted names answer 500. */
function script(http: FakeHttp, answers: Record<string, unknown>): void {
  http.on('POST', '/graphql', (call) => {
    const query = (call.body as { query: string }).query;
    const name = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? '';
    const answer = answers[name];
    return answer === undefined ? jsonResponse(500, { error: 'unscripted' }) : jsonResponse(200, answer);
  });
}

function variablesOf(call: RecordedCall | undefined): Record<string, unknown> {
  return (call?.body as { variables: Record<string, unknown> }).variables;
}

const draft: TicketDraft = {
  provider: 'linear',
  container: 'ENG',
  kind: 'issue',
  title: 'New work',
  bodyMd: 'Details here.',
  labels: ['ambrosio'],
  fields: {},
};

const toDone = (baseRev = '2026-01-15T11:00:00.000Z'): TicketTransition => ({
  toCategory: 'done',
  baseRev,
});

function transitionWriteFor(toCategory: string, providerTransitionId: string | null = null): ReturnType<typeof writeFor> {
  return writeFor({
    kind: 'transition',
    provider: 'linear',
    externalKey: 'ENG-12',
    toCategory,
    providerTransitionId,
  });
}

describe('mapLinearState', () => {
  it.each([
    ['triage', 'Triage', 'todo'],
    ['backlog', 'Backlog', 'todo'],
    ['unstarted', 'Todo', 'todo'],
    ['started', 'In Progress', 'in_progress'],
    ['started', 'in review', 'review'],
    ['completed', 'Done', 'done'],
    ['canceled', 'Canceled', 'canceled'],
    ['odd', 'Odd', 'todo'],
  ] as const)('maps %s / %s to %s', (type, name, expected) => {
    expect(mapLinearState(type, name, config)).toBe(expected);
  });
});

describe('compileLinearFilter', () => {
  it('compiles every canonical field into variables and never into the document', () => {
    const compiled = compileLinearFilter('ENG', {
      keys: ['ENG-12', 'ENG-13'],
      parentKey: 'ENG-10',
      statusCategories: ['in_progress', 'review'],
      labels: ['ambrosio'],
      text: 'login',
      updatedSince: '2026-01-01T00:00:00.000Z',
      iterationId: 'cycle-7',
    });
    expect(compiled).toEqual({
      ok: true,
      value: {
        and: [
          { team: { key: { eq: 'ENG' } } },
          { number: { in: [12, 13] } },
          { parent: { team: { key: { eq: 'ENG' } }, number: { eq: 10 } } },
          { state: { type: { in: ['started'] } } },
          { labels: { some: { name: { eq: 'ambrosio' } } } },
          {
            or: [
              { title: { containsIgnoreCase: 'login' } },
              { description: { containsIgnoreCase: 'login' } },
            ],
          },
          { updatedAt: { gte: '2026-01-01T00:00:00.000Z' } },
          { cycle: { id: { eq: 'cycle-7' } } },
        ],
      },
    });
  });

  it('refuses keys of another team and a foreign container', () => {
    const keys = compileLinearFilter('ENG', { keys: ['OPS-1'] });
    expect(keys.ok === false && keys.error.code).toBe('validation_failed');
    const container = compileLinearFilter('ENG', { container: 'OPS' });
    expect(container.ok === false && container.error.code).toBe('validation_failed');
  });
});

describe('LinearTicketProvider reads', () => {
  it('maps an issue into the neutral shape and sends the key in the header only', async () => {
    const { provider, http } = build();
    script(http, { ISSUE_QUERY: fixture('linear', 'issue-eng-12') });
    const result = await provider.getIssue('ENG-12');
    expect(result.ok && result.value).toMatchObject({
      provider: 'linear',
      externalId: '6f1c0000-0000-4000-8000-000000000012',
      externalKey: 'ENG-12',
      url: 'https://linear.app/example-org/issue/ENG-12',
      kind: 'issue',
      title: 'Add login page',
      statusCategory: 'in_progress',
      providerStatus: 'In Progress',
      parentKey: 'ENG-10',
      labels: ['ambrosio'],
      assignee: 'Ada Example',
      iteration: { id: 'cycle-7', name: 'Cycle 7', state: 'active' },
      renderedBodyMd: '## Goal\n\nUsers can sign in.',
      updatedAt: '2026-01-15T11:00:00.000Z',
    });
    const call = http.calls[0];
    expect(call?.url).toBe(LINEAR_ENDPOINT);
    expect(call?.headers['authorization']).toBe(FAKE_LINEAR_KEY);
    expect(variablesOf(call)).toEqual({ id: 'ENG-12' });
    expect(call?.url).not.toContain(FAKE_LINEAR_KEY);
  });

  it('fails before any request when the key is missing from the keychain', async () => {
    const { provider, http } = build({ secrets: {} });
    const result = await provider.getIssue('ENG-12');
    expect(result.ok === false && result.error.code).toBe('precondition_failed');
    expect(http.calls).toHaveLength(0);
  });

  it('answers null for a missing issue and rejects a malformed key', async () => {
    const { provider, http } = build();
    script(http, { ISSUE_QUERY: fixture('linear', 'issue-missing') });
    expect(await provider.getIssue('ENG-404')).toEqual({ ok: true, value: null });
    const bad = await provider.getIssue('eng-1');
    expect(bad.ok === false && bad.error.code).toBe('validation_failed');
  });

  it('searches with the filter as a variable, pages by cursor and filters review after mapping', async () => {
    const { provider, http } = build();
    script(http, { ISSUES_SEARCH_QUERY: fixture('linear', 'issues-page') });
    const page = await provider.searchIssues({ statusCategories: ['todo', 'in_progress'], limit: 2 });
    expect(page.ok && page.value.issues.map((issue) => issue.externalKey)).toEqual(['ENG-12', 'ENG-16']);
    expect(page.ok && page.value.nextCursor).toBe('2:cursor-after-16');
    const call = http.calls[0];
    expect((call?.body as { query: string }).query).toBe(ISSUES_SEARCH_QUERY);
    expect(variablesOf(call)).toMatchObject({ first: 2, after: null });

    await provider.searchIssues({ labels: ['ambrosio'], cursor: '2:cursor-after-16' });
    expect(variablesOf(http.calls[1])).toMatchObject({ after: 'cursor-after-16' });
  });

  it('stops at the paging cap and flags truncation', async () => {
    const { provider, http } = build();
    script(http, { ISSUES_SEARCH_QUERY: fixture('linear', 'issues-page') });
    const page = await provider.searchIssues({ text: 'login', cursor: '50:cursor-x' });
    expect(page.ok && page.value).toMatchObject({ nextCursor: null, truncated: true });
  });

  it('lists children, comments without the marker and active and upcoming cycles', async () => {
    const { provider, http } = build();
    script(http, {
      ISSUE_CHILDREN_QUERY: fixture('linear', 'children-eng-10'),
      COMMENTS_QUERY: fixture('linear', 'comments-eng-12'),
      CYCLES_QUERY: fixture('linear', 'cycles'),
    });
    const children = await provider.listChildren('ENG-10', null);
    expect(children.ok && children.value.issues.map((issue) => issue.parentKey)).toEqual(['ENG-10']);
    const comments = await provider.listComments('ENG-12', null);
    expect(comments.ok && comments.value.comments.map((comment) => comment.bodyMd)).toEqual([
      'Looks good to me.',
      'Needs a design pass.',
    ]);
    const iterations = await provider.listIterations();
    expect(iterations.ok && iterations.value).toEqual([
      { id: 'cycle-7', name: 'Cycle 7', state: 'active' },
      { id: 'cycle-8', name: 'Cycle 8', state: 'future' },
    ]);
  });

  it('maps GraphQL errors by extension code and an unexpected shape to schema_mismatch', async () => {
    const { provider, http } = build();
    script(http, { ISSUE_QUERY: fixture('linear', 'error-forbidden') });
    const forbidden = await provider.getIssue('ENG-12');
    expect(forbidden.ok === false && forbidden.error.code).toBe('forbidden');
    script(http, { ISSUE_QUERY: fixture('linear', 'error-unknown') });
    const unknown = await provider.getIssue('ENG-12');
    expect(unknown.ok === false && unknown.error.code).toBe('external_failed');
    script(http, { ISSUE_QUERY: { data: { issue: { id: 1 } } } });
    const odd = await provider.getIssue('ENG-12');
    expect(odd.ok === false && odd.error.code).toBe('schema_mismatch');
  });

  it('retries a read after a rate limit within the bounded wait and then gives up', async () => {
    const { provider, http, sleeps } = build();
    http.on('POST', '/graphql', () => jsonResponse(429, { error: 'slow down' }, { 'retry-after': '3600' }));
    const result = await provider.getIssue('ENG-12');
    expect(result.ok === false && result.error.code).toBe('rate_limited');
    expect(http.calls).toHaveLength(4);
    expect(sleeps).toEqual([60_000, 60_000, 60_000]);
  });

  it('maps HTTP statuses to error codes', async () => {
    const { provider, http } = build();
    for (const [status, code] of [
      [401, 'unavailable'],
      [403, 'forbidden'],
      [400, 'validation_failed'],
    ] as const) {
      http.on('POST', '/graphql', () => jsonResponse(status, { message: 'no' }));
      const result = await provider.getIssue('ENG-12');
      expect(result.ok === false && result.error.code).toBe(code);
    }
  });
});

describe('LinearTicketProvider writes', () => {
  it('creates an issue with resolved label ids and the hidden marker', async () => {
    const { provider, http } = build();
    script(http, {
      ISSUES_SEARCH_QUERY: fixture('linear', 'issues-empty'),
      TEAM_QUERY: fixture('linear', 'team'),
      ISSUE_CREATE: fixture('linear', 'issue-created'),
    });
    const created = await provider.createIssue(draft, writeFor(draft));
    expect(created.ok && created.value.externalKey).toBe('ENG-21');
    expect(created.ok && created.value.renderedBodyMd).toBe('Details here.');
    expect(http.writes).toHaveLength(1);
    expect(variablesOf(http.writes[0])).toEqual({
      input: {
        teamId: 'team-eng-id',
        title: 'New work',
        description: 'Details here.\n\n<!-- ambrosio:idem:idem-1 -->',
        labelIds: ['label-ambrosio'],
      },
    });
  });

  it('returns the earlier issue carrying the marker instead of creating a second one', async () => {
    const { provider, http } = build();
    script(http, { ISSUES_SEARCH_QUERY: fixture('linear', 'issues-with-marker') });
    const created = await provider.createIssue(draft, writeFor(draft));
    expect(created.ok && created.value.externalKey).toBe('ENG-21');
    expect(http.writes).toHaveLength(0);
    expect(JSON.stringify(variablesOf(http.calls[0]))).toContain('<!-- ambrosio:idem:idem-1 -->');
  });

  it('refuses unapproved writes, a foreign team and unknown labels before sending', async () => {
    const { provider, http } = build();
    const wrong = await provider.createIssue(draft, writeFor({ other: true }));
    expect(wrong.ok === false && wrong.error.code).toBe('approval_invalid');
    const foreign = { ...draft, container: 'OPS' };
    const team = await provider.createIssue(foreign, writeFor(foreign));
    expect(team.ok === false && team.error.code).toBe('validation_failed');
    expect(http.calls).toHaveLength(0);

    script(http, {
      ISSUES_SEARCH_QUERY: fixture('linear', 'issues-empty'),
      TEAM_QUERY: fixture('linear', 'team'),
    });
    const unknown = { ...draft, labels: ['missing-label'] };
    const label = await provider.createIssue(unknown, writeFor(unknown));
    expect(label.ok === false && label.error.code).toBe('validation_failed');
    expect(http.writes).toHaveLength(0);
  });

  it('answers toggle_off without any request', async () => {
    const { provider, http } = build({ writesOn: false });
    const result = await provider.createIssue(draft, writeFor(draft));
    expect(result.ok === false && result.error.code).toBe('toggle_off');
    expect(http.calls).toHaveLength(0);
  });

  it('reports an unknown outcome when the answer to a create is lost', async () => {
    const { provider, http } = build();
    script(http, {
      ISSUES_SEARCH_QUERY: fixture('linear', 'issues-empty'),
      TEAM_QUERY: fixture('linear', 'team'),
    });
    http.on('POST', '/graphql', (call) => {
      const query = (call.body as { query: string }).query;
      if (query.startsWith('mutation')) {
        return new Error('socket closed');
      }
      return jsonResponse(200, query.includes('TEAM_QUERY') ? fixture('linear', 'team') : fixture('linear', 'issues-empty'));
    });
    const result = await provider.createIssue(draft, writeFor(draft));
    expect(result.ok === false && result.error.code).toBe('unknown_outcome');
    expect(http.writes).toHaveLength(1);
  });

  it('refuses an update with a stale base revision and sends no mutation', async () => {
    const { provider, http } = build();
    script(http, { ISSUE_QUERY: fixture('linear', 'issue-eng-12') });
    const result = await provider.updateIssue(
      'ENG-12',
      { title: 'Renamed', fields: { baseRev: '2026-01-14T00:00:00.000Z' } },
      writeFor({
        kind: 'update',
        provider: 'linear',
        externalKey: 'ENG-12',
        patch: { title: 'Renamed' },
      }),
    );
    expect(result.ok === false && result.error.code).toBe('conflict');
    expect(result.ok === false && result.error.details?.['reason']).toBe('base_revision_changed');
    expect(http.writes).toHaveLength(0);
  });

  it('updates the title and moves the issue to a cycle with variables only', async () => {
    const { provider, http } = build();
    script(http, {
      ISSUE_QUERY: fixture('linear', 'issue-eng-12'),
      ISSUE_UPDATE: fixture('linear', 'issue-updated-done'),
    });
    const patch = {
      title: 'Renamed',
      placement: { kind: 'iteration', iterationId: 'cycle-8' } as const,
      fields: { baseRev: '2026-01-15T11:00:00.000Z' },
    };
    const result = await provider.updateIssue(
      'ENG-12',
      patch,
      writeFor({
        kind: 'update',
        provider: 'linear',
        externalKey: 'ENG-12',
        patch: { title: 'Renamed', placement: patch.placement },
      }),
    );
    expect(result.ok).toBe(true);
    expect(variablesOf(http.writes[0])).toEqual({
      id: 'ENG-12',
      input: { title: 'Renamed', cycleId: 'cycle-8' },
    });
  });

  it('transitions to the single state of the target category', async () => {
    const { provider, http } = build();
    script(http, {
      ISSUE_QUERY: fixture('linear', 'issue-eng-12'),
      TEAM_QUERY: fixture('linear', 'team'),
      ISSUE_UPDATE: fixture('linear', 'issue-updated-done'),
    });
    const result = await provider.transitionIssue('ENG-12', toDone(), transitionWriteFor('done'));
    expect(result.ok && result.value.statusCategory).toBe('done');
    expect(variablesOf(http.writes[0])).toEqual({ id: 'ENG-12', input: { stateId: 'state-done' } });
  });

  it('refuses a transition when several states match or none does', async () => {
    const { provider, http } = build();
    script(http, {
      ISSUE_QUERY: fixture('linear', 'issue-eng-12'),
      TEAM_QUERY: fixture('linear', 'team-ambiguous'),
    });
    const ambiguous = await provider.transitionIssue('ENG-12', toDone(), transitionWriteFor('done'));
    expect(ambiguous.ok === false && ambiguous.error.code).toBe('validation_failed');
    const none = await provider.transitionIssue(
      'ENG-12',
      { toCategory: 'canceled', baseRev: '2026-01-15T11:00:00.000Z' },
      transitionWriteFor('canceled'),
    );
    expect(none.ok === false && none.error.code).toBe('precondition_failed');
    expect(http.writes).toHaveLength(0);
  });

  it('accepts an explicit state id and refuses one outside the team', async () => {
    const { provider, http } = build();
    script(http, {
      ISSUE_QUERY: fixture('linear', 'issue-eng-12'),
      TEAM_QUERY: fixture('linear', 'team-ambiguous'),
      ISSUE_UPDATE: fixture('linear', 'issue-updated-done'),
    });
    const explicit = await provider.transitionIssue(
      'ENG-12',
      { toCategory: 'done', providerTransitionId: 'state-shipped', baseRev: '2026-01-15T11:00:00.000Z' },
      transitionWriteFor('done', 'state-shipped'),
    );
    expect(explicit.ok).toBe(true);
    expect(variablesOf(http.writes[0])).toEqual({ id: 'ENG-12', input: { stateId: 'state-shipped' } });
    const foreign = await provider.transitionIssue(
      'ENG-12',
      { toCategory: 'done', providerTransitionId: 'state-elsewhere', baseRev: '2026-01-15T11:00:00.000Z' },
      transitionWriteFor('done', 'state-elsewhere'),
    );
    expect(foreign.ok === false && foreign.error.code).toBe('precondition_failed');
  });

  it('posts a comment once and returns the earlier comment for a repeated key', async () => {
    const { provider, http } = build();
    script(http, {
      COMMENTS_QUERY: fixture('linear', 'comments-eng-12'),
      COMMENT_CREATE: fixture('linear', 'comment-created'),
    });
    const payload = { kind: 'comment', provider: 'linear', externalKey: 'ENG-12', bodyMd: 'Posted body' };
    const first = await provider.postComment('ENG-12', 'Posted body', writeFor(payload, 'idem-1'));
    expect(first.ok && first.value.externalId).toBe('comment-5');
    expect(variablesOf(http.writes[0])).toEqual({
      input: {
        issueId: '6f1c0000-0000-4000-8000-000000000012',
        body: 'Posted body\n\n<!-- ambrosio:idem:idem-1 -->',
      },
    });
    const again = await provider.postComment('ENG-12', 'Posted body', writeFor(payload, 'earlier-key'));
    expect(again.ok && again.value.externalId).toBe('comment-2');
    expect(http.writes).toHaveLength(1);
  });

  it('finds an earlier write by comment scope or by the issue marker', async () => {
    const { provider, http } = build();
    script(http, {
      COMMENTS_QUERY: fixture('linear', 'comments-eng-12'),
      ISSUES_SEARCH_QUERY: fixture('linear', 'issues-with-marker'),
    });
    const comment = await provider.findByIdempotencyKey('earlier-key', { issueKey: 'ENG-12' });
    expect(comment.ok && comment.value?.kind).toBe('comment');
    const issue = await provider.findByIdempotencyKey('idem-1');
    expect(issue.ok && issue.value?.kind).toBe('issue');
    const none = await provider.findByIdempotencyKey('nope', { issueKey: 'ENG-12' });
    expect(none).toEqual({ ok: true, value: null });
  });

  it('moves issues between cycles and to the backlog', async () => {
    const { provider, http } = build();
    script(http, { ISSUE_UPDATE: fixture('linear', 'issue-updated-done') });
    const moved = await provider.moveToIteration(
      'cycle-7',
      ['ENG-12'],
      writeFor({ kind: 'place', provider: 'linear', iterationId: 'cycle-7', keys: ['ENG-12'] }),
    );
    expect(moved.ok).toBe(true);
    const backlog = await provider.moveToBacklog(
      ['ENG-12'],
      writeFor({ kind: 'place', provider: 'linear', backlog: true, keys: ['ENG-12'] }),
    );
    expect(backlog.ok).toBe(true);
    expect(http.writes.map((call) => variablesOf(call))).toEqual([
      { id: 'ENG-12', input: { cycleId: 'cycle-7' } },
      { id: 'ENG-12', input: { cycleId: null } },
    ]);
  });

  it('never repeats a write after a server error and keeps the key out of logs and errors', async () => {
    const { provider, http, logger } = build();
    script(http, {
      ISSUE_QUERY: fixture('linear', 'issue-eng-12'),
      TEAM_QUERY: fixture('linear', 'team'),
    });
    http.on('POST', '/graphql', (call) => {
      const query = (call.body as { query: string }).query;
      if (query.startsWith('mutation')) {
        return jsonResponse(503, { message: `upstream failed for ${FAKE_LINEAR_KEY}` });
      }
      const name = /query\s+(\w+)/.exec(query)?.[1];
      return jsonResponse(200, name === 'TEAM_QUERY' ? fixture('linear', 'team') : fixture('linear', 'issue-eng-12'));
    });
    const result = await provider.transitionIssue('ENG-12', toDone(), transitionWriteFor('done'));
    expect(result.ok === false && result.error.code).toBe('unknown_outcome');
    expect(http.writes).toHaveLength(1);
    const text = JSON.stringify(result) + logger.lines.join('\n');
    expect(text).not.toContain(FAKE_LINEAR_KEY);
  });
});
