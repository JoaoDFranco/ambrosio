// SPDX-License-Identifier: Apache-2.0

import type { TicketWriteContext } from '@ambrosio/app-tickets';
import { hashPayload } from '@ambrosio/kernel';
import type { TicketDraft, ToggleKey } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { buildJiraKit, fixture, jsonResponse, type JiraKit } from './testing/jira-test-kit';
import {
  JIRA_IDEMPOTENCY_PROPERTY,
  JiraTicketProvider,
  mapStatusCategory,
} from './jira-v2-adapter';
import type { JiraStatusMap } from './jql-compiler';

const statusMap: JiraStatusMap = {
  reviewStatuses: ['In Review'],
  canceledResolutions: ["Won't Do"],
};

function build(options: { writesOn?: boolean } = {}): {
  provider: JiraTicketProvider;
  kit: JiraKit;
} {
  const kit = buildJiraKit();
  const provider = new JiraTicketProvider({
    http: kit.http,
    statusMap,
    clock: kit.clock,
    toggles: {
      isOn: (key: ToggleKey) => key === 'tickets.writes.enabled' && options.writesOn !== false,
    },
  });
  kit.jira.json('GET', '/rest/api/3/issue/DEMO-1', fixture('issue-ex-1'));
  kit.jira.json('GET', '/rest/agile/1.0/issue/DEMO-1', fixture('agile-issue-ex-1'));
  return { provider, kit };
}

function writeFor(payload: unknown, idempotencyKey = 'idem-1'): TicketWriteContext {
  return {
    receipt: {
      approvalId: 'approval-1',
      payloadHash: hashPayload(payload),
      consumedAt: '2026-01-15T12:00:00.000Z',
    },
    idempotencyKey,
    operationId: 'op-1',
  };
}

const bodyUpdate = (bodyMd: string): unknown => ({
  kind: 'update',
  provider: 'jira',
  externalKey: 'DEMO-1',
  bodyMd,
});

const draft: TicketDraft = {
  provider: 'jira',
  container: 'DEMO',
  kind: 'Task',
  title: 'New work',
  bodyMd: 'Details here.',
  labels: ['ambrosio'],
  parentKey: 'DEMO-0',
  fields: { customfield_10500: 'Must pass', summary: 'ignored', description: 'ignored' },
};

describe('mapStatusCategory', () => {
  it.each([
    ['new', 'To Do', null, 'todo'],
    ['indeterminate', 'In Progress', null, 'in_progress'],
    ['indeterminate', 'in review', null, 'review'],
    ['done', 'Done', null, 'done'],
    ['done', 'Done', 'Fixed', 'done'],
    ['done', 'Closed', "won't do", 'canceled'],
    ['undefined', 'Odd', null, 'todo'],
  ] as const)('maps %s / %s / %s to %s', (key, status, resolution, expected) => {
    expect(mapStatusCategory(key, status, resolution, statusMap)).toBe(expected);
  });
});

describe('JiraTicketProvider reads', () => {
  it('maps an issue into the neutral shape', async () => {
    const { provider } = build();
    const result = await provider.getIssue('DEMO-1');
    expect(result.ok).toBe(true);
    if (!result.ok || result.value === null) {
      return;
    }
    expect(result.value).toMatchObject({
      provider: 'jira',
      externalId: '10001',
      externalKey: 'DEMO-1',
      url: 'https://example.atlassian.invalid/browse/DEMO-1',
      kind: 'Task',
      title: 'Add login page',
      statusCategory: 'in_progress',
      providerStatus: 'In Progress',
      parentKey: 'DEMO-0',
      labels: ['ambrosio', 'web'],
      assignee: 'Ada Example',
      iteration: { id: '42', name: 'Sprint 42', state: 'active' },
      renderedBodyMd: '## Goal\n\nUsers can sign in.',
      updatedAt: '2026-01-15T12:00:00.000Z',
    });
  });

  it('answers null for a missing issue and rejects a malformed key', async () => {
    const { provider } = build();
    expect(await provider.getIssue('DEMO-404')).toEqual({ ok: true, value: null });
    const bad = await provider.getIssue('demo-1');
    expect(bad.ok === false && bad.error.code).toBe('validation_failed');
  });

  it('searches through the cursor-paged endpoint and lists children', async () => {
    const { provider, kit } = build();
    kit.jira.json('POST', '/rest/api/3/search/jql', {
      issues: [fixture('issue-ex-1')],
      nextPageToken: 'next-1',
    });
    const page = await provider.searchIssues({ container: 'DEMO', statusCategories: ['review'] });
    expect(page.ok && page.value.issues.map((issue) => issue.externalKey)).toEqual(['DEMO-1']);
    expect(page.ok && page.value.nextCursor).toBe('next-1');
    const body = kit.jira.calls[0]?.body as { jql: string };
    expect(body.jql).toBe('project = DEMO AND status in ("In Review") ORDER BY key ASC');

    const children = await provider.listChildren('DEMO-0', 'next-1');
    expect(children.ok).toBe(true);
    const childBody = kit.jira.calls[kit.jira.calls.length - 1]?.body as {
      jql: string;
      nextPageToken: string;
    };
    expect(childBody.jql).toBe('parent = DEMO-0 ORDER BY key ASC');
    expect(childBody.nextPageToken).toBe('next-1');
  });

  it('lists comments rendered as Markdown', async () => {
    const { provider, kit } = build();
    kit.jira.json('GET', '/rest/api/3/issue/DEMO-1/comment', fixture('comments-ex-1'));
    const page = await provider.listComments('DEMO-1', null);
    expect(page.ok).toBe(true);
    if (page.ok) {
      expect(page.value.comments[0]).toMatchObject({
        externalId: '40001',
        author: 'Ada Example',
        bodyMd: 'Looks good.',
        createdAt: '2026-01-12T08:00:00.000Z',
      });
      expect(page.value.nextCursor).toBeNull();
    }
  });
});

describe('JiraTicketProvider field maps and boards', () => {
  it('builds a field map from the create metadata without hard-coded field ids', async () => {
    const { provider, kit } = build();
    kit.jira.json(
      'GET',
      '/rest/api/3/issue/createmeta/DEMO/issuetypes',
      fixture('createmeta-issuetypes-ex'),
    );
    kit.jira.json(
      'GET',
      '/rest/api/3/issue/createmeta/DEMO/issuetypes/10002',
      fixture('createmeta-fields-ex-task'),
    );
    const result = await provider.get('DEMO', 'Task');
    expect(result.ok).toBe(true);
    if (!result.ok || result.value === null) {
      return;
    }
    expect(result.value.fields).toEqual([
      { id: 'summary', name: 'Summary', required: true, schemaType: 'title' },
      { id: 'description', name: 'Description', required: false, schemaType: 'body' },
      {
        id: 'customfield_10500',
        name: 'Acceptance criteria',
        required: true,
        schemaType: 'string',
      },
      {
        id: 'priority',
        name: 'Priority',
        required: false,
        schemaType: 'priority',
        allowedValues: ['High', 'Low'],
      },
    ]);
    const again = await provider.fieldMap('DEMO', 'Task');
    expect(again.ok).toBe(true);
    expect(kit.jira.callsTo('GET', '/rest/api/3/issue/createmeta/DEMO/issuetypes')).toHaveLength(1);
  });

  it('reads every page of the create metadata fields and refuses a map cut short', async () => {
    const { provider, kit } = build();
    kit.jira.json(
      'GET',
      '/rest/api/3/issue/createmeta/DEMO/issuetypes',
      fixture('createmeta-issuetypes-ex'),
    );
    const fieldRow = (id: string): object => ({ fieldId: id, name: id, required: false });
    kit.jira.on('GET', '/rest/api/3/issue/createmeta/DEMO/issuetypes/10002', (call) => {
      const startAt = Number(call.query.get('startAt'));
      return jsonResponse(200, {
        startAt,
        maxResults: 2,
        total: 3,
        fields: startAt === 0 ? [fieldRow('summary'), fieldRow('a')] : [fieldRow('customfield_1')],
      });
    });
    const result = await provider.get('DEMO', 'Task');
    expect(result.ok && result.value?.fields.map((field) => field.id)).toEqual([
      'summary',
      'a',
      'customfield_1',
    ]);
    expect(
      kit.jira.callsTo('GET', '/rest/api/3/issue/createmeta/DEMO/issuetypes/10002'),
    ).toHaveLength(2);

    const endless = build();
    endless.kit.jira.json(
      'GET',
      '/rest/api/3/issue/createmeta/DEMO/issuetypes',
      fixture('createmeta-issuetypes-ex'),
    );
    endless.kit.jira.on('GET', '/rest/api/3/issue/createmeta/DEMO/issuetypes/10002', () =>
      jsonResponse(200, { fields: [fieldRow('x')], total: 100000 }),
    );
    const cut = await endless.provider.get('DEMO', 'Task');
    expect(cut.ok === false && cut.error.code).toBe('unavailable');
  });

  it('answers null when the issue type is unknown', async () => {
    const { provider, kit } = build();
    kit.jira.json(
      'GET',
      '/rest/api/3/issue/createmeta/DEMO/issuetypes',
      fixture('createmeta-issuetypes-ex'),
    );
    expect(await provider.get('DEMO', 'Epic')).toEqual({ ok: true, value: null });
  });

  it('lists boards and reads the board filter as conditions', async () => {
    const { provider, kit } = build();
    kit.jira.json('GET', '/rest/agile/1.0/board', fixture('boards-ex'));
    kit.jira.json('GET', '/rest/agile/1.0/board/7/configuration', fixture('board-7-config'));
    kit.jira.json('GET', '/rest/api/3/filter/10000', fixture('filter-10000'));
    const boards = await provider.listBoards('DEMO');
    expect(boards).toEqual({
      ok: true,
      value: [
        { id: '7', name: 'DEMO Scrum', kind: 'scrum', containers: ['DEMO'] },
        { id: '9', name: 'DEMO Flow', kind: 'kanban', containers: ['DEMO'] },
      ],
    });
    expect(kit.jira.calls[0]?.query.get('projectKeyOrId')).toBe('DEMO');
    const filter = await provider.boardFilter('7');
    expect(filter).toEqual({
      ok: true,
      value: {
        kind: 'scrum',
        conditions: [
          { kind: 'project', projectKey: 'DEMO' },
          { kind: 'label', label: 'ambrosio' },
          { kind: 'unevaluable', description: 'sprint is not EMPTY' },
        ],
      },
    });
  });

  it('carries the provider status when a board is missing or forbidden', async () => {
    const { provider, kit } = build();
    kit.jira.on('GET', '/rest/agile/1.0/board/55', () => jsonResponse(404, {}));
    kit.jira.on('GET', '/rest/agile/1.0/board/56', () => jsonResponse(403, {}));
    const missing = await provider.getBoard('55');
    const forbidden = await provider.getBoard('56');
    expect(missing.ok === false && missing.error.code).toBe('not_found');
    expect(missing.ok === false && missing.error.details?.['status']).toBe(404);
    expect(forbidden.ok === false && forbidden.error.code).toBe('forbidden');
    expect(forbidden.ok === false && forbidden.error.details?.['status']).toBe(403);
  });

  it('lists active and future sprints for a scrum board and none for a kanban board', async () => {
    const { provider, kit } = build();
    kit.jira.json('GET', '/rest/agile/1.0/board/7', fixture('board-7'));
    kit.jira.json('GET', '/rest/agile/1.0/board/9', fixture('board-9'));
    kit.jira.json('GET', '/rest/agile/1.0/board/7/sprint', fixture('sprints-7'));
    const scrum = await provider.listIterations('7');
    expect(scrum).toEqual({
      ok: true,
      value: [
        { id: '42', name: 'Sprint 42', state: 'active' },
        { id: '43', name: 'Sprint 43', state: 'future' },
      ],
    });
    expect(kit.jira.callsTo('GET', '/rest/agile/1.0/board/7/sprint')[0]?.query.get('state')).toBe(
      'active,future',
    );
    const kanban = await provider.listIterations('9');
    expect(kanban).toEqual({ ok: true, value: [] });
    expect(kit.jira.callsTo('GET', '/rest/agile/1.0/board/9/sprint')).toHaveLength(0);
  });
});

describe('JiraTicketProvider writes', () => {
  it('refuses every write while the toggle is off and sends nothing', async () => {
    const { provider, kit } = build({ writesOn: false });
    const results = [
      await provider.createIssue(draft, writeFor(draft)),
      await provider.updateIssue('DEMO-1', { bodyMd: 'x' }, writeFor(bodyUpdate('x'))),
      await provider.transitionIssue('DEMO-1', { toCategory: 'done' }, writeFor({})),
      await provider.postComment('DEMO-1', 'x', writeFor({})),
    ];
    for (const result of results) {
      expect(result.ok === false && result.error.code).toBe('toggle_off');
    }
    expect(kit.jira.calls).toHaveLength(0);
  });

  it('rejects a receipt for a different payload without sending the write', async () => {
    const { provider, kit } = build();
    const result = await provider.updateIssue(
      'DEMO-1',
      { bodyMd: 'actual' },
      writeFor(bodyUpdate('approved')),
    );
    expect(result.ok === false && result.error.code).toBe('approval_invalid');
    const create = await provider.createIssue({ ...draft, title: 'changed' }, writeFor(draft));
    expect(create.ok === false && create.error.code).toBe('approval_invalid');
    const comment = await provider.postComment('DEMO-1', 'x', {
      ...writeFor({}),
      receipt: { approvalId: '', payloadHash: 'bad', consumedAt: '2026-01-15T12:00:00.000Z' },
    });
    expect(comment.ok === false && comment.error.code).toBe('approval_invalid');
    expect(kit.jira.writes).toHaveLength(0);
  });

  it('reports a conflict when the issue changed after the planned revision', async () => {
    const { provider, kit } = build();
    const result = await provider.updateIssue(
      'DEMO-1',
      { bodyMd: 'new', fields: { baseRev: '2026-01-14T00:00:00.000Z' } },
      writeFor(bodyUpdate('new')),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('conflict');
      expect(result.error.details?.['reason']).toBe('base_revision_changed');
    }
    expect(kit.jira.writes).toHaveLength(0);
  });

  it('sends only the planned fields when updating a body', async () => {
    const { provider, kit } = build();
    kit.jira.on('PUT', '/rest/api/3/issue/DEMO-1', () => new Response(null, { status: 204 }));
    const result = await provider.updateIssue(
      'DEMO-1',
      { bodyMd: 'Replaced body', fields: { baseRev: '2026-01-15T12:00:00.000Z' } },
      writeFor(bodyUpdate('Replaced body')),
    );
    expect(result.ok).toBe(true);
    const put = kit.jira.callsTo('PUT', '/rest/api/3/issue/DEMO-1')[0];
    const sent = put?.body as { fields: Record<string, unknown> };
    expect(Object.keys(sent.fields)).toEqual(['description']);
    expect(sent.fields['description']).toMatchObject({ type: 'doc', version: 1 });
  });

  it('places an issue in a sprint or the backlog through the agile endpoints', async () => {
    const { provider, kit } = build();
    kit.jira.on(
      'POST',
      '/rest/agile/1.0/sprint/42/issue',
      () => new Response(null, { status: 204 }),
    );
    kit.jira.on('POST', '/rest/agile/1.0/backlog/issue', () => new Response(null, { status: 204 }));
    const patch = {
      placement: { kind: 'iteration', iterationId: '42' },
      fields: { baseRev: '2026-01-15T12:00:00.000Z' },
    } as const;
    const placed = await provider.updateIssue(
      'DEMO-1',
      patch,
      writeFor({
        kind: 'update',
        provider: 'jira',
        externalKey: 'DEMO-1',
        patch: { placement: patch.placement },
      }),
    );
    expect(placed.ok).toBe(true);
    expect(kit.jira.callsTo('POST', '/rest/agile/1.0/sprint/42/issue')[0]?.body).toEqual({
      issues: ['DEMO-1'],
    });
    const backlog = await provider.moveToBacklog(
      ['DEMO-1'],
      writeFor({ kind: 'place', provider: 'jira', backlog: true, keys: ['DEMO-1'] }),
    );
    expect(backlog.ok).toBe(true);
    expect(kit.jira.callsTo('POST', '/rest/agile/1.0/backlog/issue')).toHaveLength(1);
  });

  it('creates an issue with the idempotency property and a converted description', async () => {
    const { provider, kit } = build();
    kit.jira.json('POST', '/rest/api/3/issue', fixture('created-issue'), 201);
    kit.jira.json('GET', '/rest/api/3/issue/DEMO-10', fixture('issue-ex-1'));
    const result = await provider.createIssue(draft, writeFor(draft, 'idem-create'));
    expect(result.ok).toBe(true);
    const post = kit.jira.callsTo('POST', '/rest/api/3/issue')[0]?.body as {
      fields: Record<string, unknown>;
      properties: { key: string; value: { key: string } }[];
    };
    expect(post.properties).toEqual([
      { key: JIRA_IDEMPOTENCY_PROPERTY, value: { key: 'idem-create' } },
    ]);
    expect(post.fields['project']).toEqual({ key: 'DEMO' });
    expect(post.fields['issuetype']).toEqual({ name: 'Task' });
    expect(post.fields['summary']).toBe('New work');
    expect(post.fields['customfield_10500']).toBe('Must pass');
    expect(post.fields['parent']).toEqual({ key: 'DEMO-0' });
    expect(post.fields['description']).toMatchObject({ type: 'doc' });
  });

  it('reports an unknown outcome when the create is answered with a server error and sends it once', async () => {
    const { provider, kit } = build();
    kit.jira.on('POST', '/rest/api/3/issue', () => jsonResponse(503, {}));
    const result = await provider.createIssue(draft, writeFor(draft));
    expect(result.ok === false && result.error.code).toBe('unknown_outcome');
    expect(kit.jira.callsTo('POST', '/rest/api/3/issue')).toHaveLength(1);
  });

  it('finds an earlier create through the idempotency property search', async () => {
    const { provider, kit } = build();
    kit.jira.json('POST', '/rest/api/3/search/jql', { issues: [{ key: 'DEMO-1' }] });
    const found = await provider.findByIdempotencyKey('idem-create');
    expect(found.ok && found.value?.kind).toBe('issue');
    const body = kit.jira.calls[0]?.body as { jql: string };
    expect(body.jql).toBe(
      'issue.property[ambrosio.idempotency].key = "idem-create" ORDER BY key ASC',
    );
  });

  it('fails closed instead of answering not written when the property search is empty and cannot be confirmed', async () => {
    const { provider, kit } = build();
    kit.jira.json('POST', '/rest/api/3/search/jql', { issues: [] });
    const result = await provider.findByIdempotencyKey('other');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('precondition_failed');
    }
  });

  it('confirms an earlier create by scanning the project when the property is not searchable', async () => {
    const { provider, kit } = build();
    kit.jira.on('POST', '/rest/api/3/search/jql', (call) => {
      const { jql } = call.body as { jql: string };
      return jql.startsWith('issue.property')
        ? jsonResponse(400, { errorMessages: ['property is not indexed'] })
        : jsonResponse(200, {
            issues: [
              { key: 'DEMO-20', fields: { summary: 'Other work' } },
              { key: 'DEMO-21', fields: { summary: 'New work' } },
              { key: 'DEMO-22', fields: { summary: 'New work' } },
            ],
            isLast: true,
          });
    });
    kit.jira.on('GET', /\/properties\/ambrosio\.idempotency$/, (call) =>
      call.path.includes('DEMO-21')
        ? jsonResponse(404, {})
        : jsonResponse(200, { key: JIRA_IDEMPOTENCY_PROPERTY, value: { key: 'idem-create' } }),
    );
    kit.jira.json('GET', '/rest/api/3/issue/DEMO-22', fixture('issue-ex-1'));
    const scope = { container: 'DEMO', title: 'New work', since: '2026-01-15T11:00:00.000Z' };
    const found = await provider.findByIdempotencyKey('idem-create', scope);
    expect(found.ok && found.value?.kind).toBe('issue');
    const scan = kit.jira.callsTo('POST', '/rest/api/3/search/jql')[1]?.body as { jql: string };
    expect(scan.jql).toBe('project = DEMO AND created >= "2026-01-14" ORDER BY created DESC');
    expect(
      kit.jira.callsTo('GET', '/rest/api/3/issue/DEMO-20/properties/ambrosio.idempotency'),
    ).toHaveLength(0);

    const absent = await provider.findByIdempotencyKey('someone-else', {
      ...scope,
      title: 'Nothing like this',
    });
    expect(absent).toEqual({ ok: true, value: null });
  });

  it('posts a comment ending in a hidden marker and finds it again by that marker', async () => {
    const { provider, kit } = build();
    kit.jira.json('GET', '/rest/api/3/issue/DEMO-1/comment', {
      startAt: 0,
      maxResults: 50,
      total: 0,
      comments: [],
    });
    const posted = fixture('comment-created') as { body: { content: unknown[] } };
    const markerParagraph = {
      type: 'paragraph',
      content: [{ type: 'text', text: 'ambrosio:idempotency=idem-c' }],
    };
    kit.jira.json(
      'POST',
      '/rest/api/3/issue/DEMO-1/comment',
      { ...posted, body: { ...posted.body, content: [...posted.body.content, markerParagraph] } },
      201,
    );
    const result = await provider.postComment(
      'DEMO-1',
      'Posted body',
      writeFor(
        { kind: 'comment', provider: 'jira', externalKey: 'DEMO-1', bodyMd: 'Posted body' },
        'idem-c',
      ),
    );
    expect(result.ok && result.value.bodyMd).toBe('Posted body');
    const sent = kit.jira.callsTo('POST', '/rest/api/3/issue/DEMO-1/comment')[0]?.body as {
      body: { content: unknown[] };
      properties: unknown[];
    };
    expect(sent.body.content[sent.body.content.length - 1]).toEqual(markerParagraph);
    expect(sent.properties).toEqual([{ key: JIRA_IDEMPOTENCY_PROPERTY, value: { key: 'idem-c' } }]);

    kit.jira.json('GET', '/rest/api/3/issue/DEMO-1/comment', {
      startAt: 0,
      maxResults: 50,
      total: 2,
      comments: [
        { ...(fixture('comments-ex-1') as { comments: object[] }).comments[0] },
        { ...posted, body: { ...posted.body, content: [...posted.body.content, markerParagraph] } },
      ],
    });
    const found = await provider.findByIdempotencyKey('idem-c', { issueKey: 'DEMO-1' });
    expect(found.ok && found.value?.kind === 'comment' && found.value.comment.externalId).toBe(
      '40010',
    );
    expect(found.ok && found.value?.kind === 'comment' && found.value.comment.bodyMd).toBe(
      'Posted body',
    );
    const missing = await provider.findByIdempotencyKey('nope', { issueKey: 'DEMO-1' });
    expect(missing).toEqual({ ok: true, value: null });
  });

  it('reports an unknown outcome when a created comment carries an unreadable timestamp', async () => {
    const { provider, kit } = build();
    kit.jira.json('GET', '/rest/api/3/issue/DEMO-1/comment', {
      startAt: 0,
      maxResults: 50,
      total: 0,
      comments: [],
    });
    kit.jira.json(
      'POST',
      '/rest/api/3/issue/DEMO-1/comment',
      { ...(fixture('comment-created') as object), created: 'not a time' },
      201,
    );
    const result = await provider.postComment(
      'DEMO-1',
      'Posted body',
      writeFor({ kind: 'comment', provider: 'jira', externalKey: 'DEMO-1', bodyMd: 'Posted body' }),
    );
    expect(result.ok === false && result.error.code).toBe('unknown_outcome');
    expect(kit.jira.callsTo('POST', '/rest/api/3/issue/DEMO-1/comment')).toHaveLength(1);
  });

  it('refuses an update without a base revision before sending anything', async () => {
    const { provider, kit } = build();
    const result = await provider.updateIssue(
      'DEMO-1',
      { bodyMd: 'new' },
      writeFor(bodyUpdate('new')),
    );
    expect(result.ok === false && result.error.code).toBe('validation_failed');
    expect(kit.jira.calls).toHaveLength(0);
  });

  it('chooses the transition that reaches the requested category', async () => {
    const { provider, kit } = build();
    kit.jira.json('GET', '/rest/api/3/issue/DEMO-1/transitions', fixture('transitions-ex-1'));
    kit.jira.on(
      'POST',
      '/rest/api/3/issue/DEMO-1/transitions',
      () => new Response(null, { status: 204 }),
    );
    const toDone = { toCategory: 'done', baseRev: '2026-01-15T12:00:00.000Z' } as const;
    const result = await provider.transitionIssue(
      'DEMO-1',
      toDone,
      writeFor({
        kind: 'transition',
        provider: 'jira',
        externalKey: 'DEMO-1',
        toCategory: 'done',
        providerTransitionId: null,
      }),
    );
    expect(result.ok).toBe(true);
    expect(kit.jira.callsTo('POST', '/rest/api/3/issue/DEMO-1/transitions')[0]?.body).toEqual({
      transition: { id: '31' },
    });
  });

  it('refuses a transition that no available transition reaches', async () => {
    const { provider, kit } = build();
    kit.jira.json('GET', '/rest/api/3/issue/DEMO-1/transitions', {
      transitions: [
        { id: '31', name: 'Finish', to: { name: 'Done', statusCategory: { key: 'done' } } },
      ],
    });
    const result = await provider.transitionIssue(
      'DEMO-1',
      { toCategory: 'todo', baseRev: '2026-01-15T12:00:00.000Z' },
      writeFor({
        kind: 'transition',
        provider: 'jira',
        externalKey: 'DEMO-1',
        toCategory: 'todo',
        providerTransitionId: null,
      }),
    );
    expect(result.ok === false && result.error.code).toBe('precondition_failed');
    expect(kit.jira.writes).toHaveLength(0);
  });

  it('asks for an explicit transition id when the target is canceled', async () => {
    const { provider, kit } = build();
    kit.jira.json('GET', '/rest/api/3/issue/DEMO-1/transitions', fixture('transitions-ex-1'));
    const result = await provider.transitionIssue(
      'DEMO-1',
      { toCategory: 'canceled', baseRev: '2026-01-15T12:00:00.000Z' },
      writeFor({
        kind: 'transition',
        provider: 'jira',
        externalKey: 'DEMO-1',
        toCategory: 'canceled',
        providerTransitionId: null,
      }),
    );
    expect(result.ok === false && result.error.code).toBe('validation_failed');
    expect(kit.jira.callsTo('GET', '/rest/api/3/issue/DEMO-1/transitions')).toHaveLength(0);
    expect(kit.jira.writes).toHaveLength(0);
  });

  it('refuses a transition whose base revision moved or is missing and sends nothing', async () => {
    const { provider, kit } = build();
    kit.jira.json('GET', '/rest/api/3/issue/DEMO-1/transitions', fixture('transitions-ex-1'));
    const payload = {
      kind: 'transition',
      provider: 'jira',
      externalKey: 'DEMO-1',
      toCategory: 'done',
      providerTransitionId: null,
    };
    const moved = await provider.transitionIssue(
      'DEMO-1',
      { toCategory: 'done', baseRev: '2026-01-14T00:00:00.000Z' },
      writeFor(payload),
    );
    expect(moved.ok === false && moved.error.code).toBe('conflict');
    expect(moved.ok === false && moved.error.details?.['reason']).toBe('base_revision_changed');
    const missing = await provider.transitionIssue(
      'DEMO-1',
      { toCategory: 'done' },
      writeFor(payload),
    );
    expect(missing.ok === false && missing.error.code).toBe('validation_failed');
    expect(kit.jira.writes).toHaveLength(0);
    expect(kit.jira.callsTo('GET', '/rest/api/3/issue/DEMO-1/transitions')).toHaveLength(0);
  });
});
