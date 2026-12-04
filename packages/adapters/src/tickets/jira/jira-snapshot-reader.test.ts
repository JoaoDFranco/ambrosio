// SPDX-License-Identifier: Apache-2.0

import type { ToggleKey } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { buildJiraKit, fixture, jsonResponse, TEST_SITE } from './testing/jira-test-kit';
import { JIRA_ATTACHMENT_MAX_BYTES, JiraSnapshotReader } from './jira-snapshot-reader';
import { EMPTY_STATUS_MAP } from './jql-compiler';

function build(options: { attachmentsOn?: boolean } = {}): {
  reader: JiraSnapshotReader;
  kit: ReturnType<typeof buildJiraKit>;
} {
  const kit = buildJiraKit();
  const reader = new JiraSnapshotReader({
    http: kit.http,
    statusMap: EMPTY_STATUS_MAP,
    clock: kit.clock,
    toggles: {
      isOn: (key: ToggleKey) =>
        key === 'intake.attachments.content' && options.attachmentsOn === true,
    },
  });
  kit.jira.json('GET', '/rest/api/3/issue/DEMO-1', fixture('issue-ex-1'));
  kit.jira.json('GET', '/rest/api/3/issue/DEMO-1/comment', fixture('comments-ex-1'));
  kit.jira.json('GET', '/rest/api/3/issue/DEMO-1/changelog', fixture('changelog-ex-1'));
  kit.jira.json('GET', '/rest/api/3/issue/DEMO-1/remotelink', fixture('remotelinks-ex-1'));
  return { reader, kit };
}

describe('JiraSnapshotReader', () => {
  it('turns issue keys and issue urls into keys and refuses anything else', () => {
    const { reader } = build();
    expect(reader.resolveReference('demo-1')).toEqual({ ok: true, value: 'DEMO-1' });
    expect(reader.resolveReference(`${TEST_SITE}/browse/DEMO-12?focusedId=3`)).toEqual({
      ok: true,
      value: 'DEMO-12',
    });
    for (const raw of [
      'not a key',
      'https://other.example.invalid/browse/DEMO-1',
      `${TEST_SITE}/projects/DEMO`,
    ]) {
      const result = reader.resolveReference(raw);
      expect(result.ok === false && result.error.code).toBe('validation_failed');
    }
  });

  it('reads the key and title of an issue', async () => {
    const { reader, kit } = build();
    kit.jira.json('GET', '/rest/api/3/issue/DEMO-1', {
      key: 'DEMO-1',
      fields: { summary: 'Add login page' },
    });
    expect(await reader.getIssue('DEMO-1')).toEqual({
      ok: true,
      value: { key: 'DEMO-1', title: 'Add login page' },
    });
  });

  it('snapshots issue, comments, changelog, links and attachment metadata', async () => {
    const { reader } = build();
    const result = await reader.snapshotIssue('DEMO-1');
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const snapshot = result.value;
    const fields = snapshot.providerFields as Record<string, unknown>;
    expect(fields['description']).toBe('## Goal\n\nUsers can sign in.');
    expect(fields['attachment']).toBeUndefined();
    expect(snapshot.attachmentsMeta).toEqual([
      {
        id: '20001',
        filename: 'spec.pdf',
        mimeType: 'application/pdf',
        size: 2048,
        created: '2026-01-11T10:00:00.000+0000',
      },
    ]);
    expect((snapshot.comments as { body: string }[])[0]?.body).toBe('Looks good.');
    expect(snapshot.changelog).toHaveLength(1);
    expect(snapshot.externalLinks).toHaveLength(1);
    expect(snapshot.links).toHaveLength(1);
    expect(snapshot.payloadHash.startsWith('sha256:')).toBe(true);
  });

  it('refuses a snapshot whose comment or changelog listing was cut short', async () => {
    const { reader, kit } = build();
    kit.jira.on('GET', '/rest/api/3/issue/DEMO-1/comment', () =>
      jsonResponse(200, {
        total: 1_000_000,
        comments: [{ id: '1', created: '2026-01-15T12:05:00.000+0000' }],
      }),
    );
    const result = await reader.snapshotIssue('DEMO-1');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('external_failed');
      expect(result.error.details?.['comments']).toBe(true);
    }

    const history = build();
    history.kit.jira.on('GET', '/rest/api/3/issue/DEMO-1/changelog', () =>
      jsonResponse(200, { total: 1_000_000, values: [{ id: '1' }] }),
    );
    const cut = await history.reader.snapshotIssue('DEMO-1');
    expect(cut.ok === false && cut.error.details?.['changelog']).toBe(true);
  });

  it('produces a stable payload hash and a different one when content changes', async () => {
    const first = await build().reader.snapshotIssue('DEMO-1');
    const second = await build().reader.snapshotIssue('DEMO-1');
    expect(first.ok && second.ok && first.value.payloadHash).toBe(
      second.ok ? second.value.payloadHash : '',
    );
    const changed = build();
    changed.kit.jira.on('GET', '/rest/api/3/issue/DEMO-1/remotelink', () => jsonResponse(200, []));
    const third = await changed.reader.snapshotIssue('DEMO-1');
    expect(third.ok && first.ok && third.value.payloadHash !== first.value.payloadHash).toBe(true);
  });

  it('drops people and restricted fields when asked', async () => {
    const { reader } = build();
    const result = await reader.snapshotIssue('DEMO-1', { dropRestrictedFields: true });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const text = JSON.stringify(result.value);
      expect(text).not.toContain('ada@example.invalid');
      expect(text).not.toContain('Ada Example');
      expect((result.value.providerFields as Record<string, unknown>)['assignee']).toBeUndefined();
    }
  });

  it('searches only through the cursor-paged search endpoint', async () => {
    const { reader, kit } = build();
    kit.jira.on('POST', '/rest/api/3/search/jql', (call) =>
      jsonResponse(
        200,
        (call.body as { nextPageToken?: string }).nextPageToken === undefined
          ? fixture('search-ex-page1')
          : fixture('search-ex-last'),
      ),
    );
    const first = await reader.searchIssues({ container: 'DEMO', labels: ['ambrosio'] }, null);
    expect(first).toEqual({
      ok: true,
      value: { keys: ['DEMO-1', 'DEMO-3'], nextCursor: 'token-2' },
    });
    const second = await reader.searchIssues(
      { container: 'DEMO', labels: ['ambrosio'] },
      'token-2',
    );
    expect(second).toEqual({ ok: true, value: { keys: ['DEMO-4'], nextCursor: null } });
    const children = await reader.listChildren('DEMO-1', null);
    expect(children.ok).toBe(true);

    const paths = kit.jira.calls.map((call) => call.path);
    expect(paths.every((path) => path === '/rest/api/3/search/jql')).toBe(true);
    const body = kit.jira.calls[0]?.body as { jql: string };
    expect(body.jql).toBe('project = DEMO AND labels = "ambrosio" ORDER BY key ASC');
  });

  it('refuses attachment content while the toggle is off and sends no request', async () => {
    const { reader, kit } = build({ attachmentsOn: false });
    const result = await reader.attachmentContent('20001');
    expect(result.ok === false && result.error.code).toBe('toggle_off');
    expect(kit.jira.calls).toHaveLength(0);
  });

  it('returns attachment bytes when the toggle is on', async () => {
    const { reader, kit } = build({ attachmentsOn: true });
    kit.jira.json('GET', '/rest/api/3/attachment/20001', fixture('attachment-20001'));
    kit.jira.on(
      'GET',
      '/rest/api/3/attachment/content/20001',
      () => new Response(new Uint8Array([1, 2, 3])),
    );
    const result = await reader.attachmentContent('20001');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(Array.from(result.value.bytes)).toEqual([1, 2, 3]);
      expect(result.value.filename).toBe('spec.pdf');
    }
  });

  it('refuses an attachment over the size cap without downloading it', async () => {
    const { reader, kit } = build({ attachmentsOn: true });
    kit.jira.json('GET', '/rest/api/3/attachment/20002', fixture('attachment-20002-large'));
    const result = await reader.attachmentContent('20002');
    expect(result.ok === false && result.error.code).toBe('validation_failed');
    expect(kit.jira.callsTo('GET', '/rest/api/3/attachment/content/20002')).toHaveLength(0);
    expect(JIRA_ATTACHMENT_MAX_BYTES).toBe(10_485_760);
  });
});
