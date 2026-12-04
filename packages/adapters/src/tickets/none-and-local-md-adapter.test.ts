// SPDX-License-Identifier: Apache-2.0

import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { TicketWriteContext } from '@ambrosio/app-tickets';
import { hashPayload, type Clock, type IdGenerator } from '@ambrosio/kernel';
import type { TicketDraft, TicketPatch, TicketTransition } from '@ambrosio/schemas';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LocalMdTicketProvider, NoneTicketProvider } from './none-and-local-md-adapter';

class StepClock implements Clock {
  private tick = 0;
  now(): Date {
    this.tick += 1;
    return new Date(Date.UTC(2026, 0, 15, 12, 0, this.tick));
  }
}

class SequentialIds implements IdGenerator {
  private n = 0;
  next(): string {
    this.n += 1;
    return `id-${this.n}`;
  }
}

function writeContext(idempotencyKey: string): TicketWriteContext {
  return {
    receipt: {
      approvalId: 'approval-1',
      payloadHash: hashPayload({ idempotencyKey }),
      consumedAt: '2026-01-15T12:00:00.000Z',
    },
    idempotencyKey,
    operationId: 'op-1',
  };
}

function receiptFor(payload: unknown, idempotencyKey: string): TicketWriteContext {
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

function createWrite(value: TicketDraft, idempotencyKey: string): TicketWriteContext {
  return receiptFor(value, idempotencyKey);
}

function updateWrite(key: string, patch: TicketPatch, idempotencyKey: string): TicketWriteContext {
  const { baseRev, ...planned } = patch.fields ?? {};
  void baseRev;
  return receiptFor(
    {
      kind: 'update',
      provider: 'local_md',
      externalKey: key,
      patch: {
        ...(patch.title === undefined ? {} : { title: patch.title }),
        ...(patch.bodyMd === undefined ? {} : { bodyMd: patch.bodyMd }),
        ...(patch.labels === undefined ? {} : { labels: patch.labels }),
        ...(Object.keys(planned).length === 0 ? {} : { fields: planned }),
      },
    },
    idempotencyKey,
  );
}

function transitionWrite(
  key: string,
  transition: TicketTransition,
  idempotencyKey: string,
): TicketWriteContext {
  return receiptFor(
    {
      kind: 'transition',
      provider: 'local_md',
      externalKey: key,
      toCategory: transition.toCategory,
      providerTransitionId: transition.providerTransitionId ?? null,
    },
    idempotencyKey,
  );
}

function commentWrite(key: string, bodyMd: string, idempotencyKey: string): TicketWriteContext {
  return receiptFor(
    { kind: 'comment', provider: 'local_md', externalKey: key, bodyMd },
    idempotencyKey,
  );
}

const draft: TicketDraft = {
  provider: 'local_md',
  container: 'tasks',
  kind: 'task',
  title: 'Write the parser',
  bodyMd: 'First paragraph.\n\n- item',
  labels: ['ambrosio'],
  fields: {},
};

describe('NoneTicketProvider', () => {
  it('answers every read empty', async () => {
    const provider = new NoneTicketProvider();
    expect(await provider.getIssue('X-1')).toEqual({ ok: true, value: null });
    const search = await provider.searchIssues({ text: 'x' });
    expect(search).toEqual({ ok: true, value: { issues: [], nextCursor: null, truncated: false } });
    const children = await provider.listChildren('X-1', null);
    expect(children.ok && children.value.issues).toEqual([]);
    const comments = await provider.listComments('X-1', null);
    expect(comments.ok && comments.value.comments).toEqual([]);
  });

  it('refuses every write as unsupported in none mode', async () => {
    const provider = new NoneTicketProvider();
    const write = writeContext('k1');
    const results = [
      await provider.createIssue(draft, write),
      await provider.updateIssue('X-1', { title: 't' }, write),
      await provider.transitionIssue('X-1', { toCategory: 'done' }, write),
      await provider.postComment('X-1', 'hello', write),
    ];
    for (const result of results) {
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('unsupported_in_none_mode');
        expect(result.error.details?.['provider']).toBe('none');
      }
    }
  });
});

describe('LocalMdTicketProvider', () => {
  let workspace: string;
  let provider: LocalMdTicketProvider;

  async function open(repoRoots: readonly string[] = []): Promise<LocalMdTicketProvider> {
    const created = await LocalMdTicketProvider.create({
      workspaceRoot: workspace,
      projectSlug: 'demo',
      repoRoots,
      clock: new StepClock(),
      ids: new SequentialIds(),
    });
    if (!created.ok) {
      throw new Error(created.error.message);
    }
    return created.value;
  }

  const tasksDir = (): string => path.join(workspace, 'projects', 'demo', 'tasks');

  beforeEach(async () => {
    workspace = await mkdtemp(path.join(os.tmpdir(), 'ambrosio-local-md-'));
    provider = await open();
  });

  afterEach(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it('creates, reads and updates a task with owner-only permissions', async () => {
    const created = await provider.createIssue(draft, createWrite(draft, 'k1'));
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    expect(created.value.externalKey).toBe('LOCAL-1');
    expect(created.value.provider).toBe('local_md');

    const read = await provider.getIssue('LOCAL-1');
    expect(read).toEqual({ ok: true, value: created.value });

    const patch: TicketPatch = {
      title: 'Write the lexer',
      bodyMd: 'New body',
      fields: { baseRev: 1 },
    };
    const updated = await provider.updateIssue(
      'LOCAL-1',
      patch,
      updateWrite('LOCAL-1', patch, 'k2'),
    );
    expect(updated.ok && updated.value.title).toBe('Write the lexer');
    expect(updated.ok && updated.value.renderedBodyMd).toBe('New body');
    expect(updated.ok && updated.value.providerMeta['rev']).toBe(2);

    const dirMode = (await stat(tasksDir())).mode & 0o777;
    const fileMode = (await stat(path.join(tasksDir(), 'LOCAL-1.md'))).mode & 0o777;
    const counterMode = (await stat(path.join(tasksDir(), '.counter.json'))).mode & 0o777;
    expect(dirMode).toBe(0o700);
    expect(fileMode).toBe(0o600);
    expect(counterMode).toBe(0o600);
  });

  it('stores the idempotency keys in the frontmatter', async () => {
    await provider.createIssue(draft, createWrite(draft, 'k1'));
    const text = await readFile(path.join(tasksDir(), 'LOCAL-1.md'), 'utf8');
    expect(text.startsWith('---\n')).toBe(true);
    expect(text).toContain('idempotency_keys:');
    expect(text).toContain('key: k1');
  });

  it('answers a repeated key with the result of its first use even after later writes', async () => {
    const first = await provider.createIssue(draft, createWrite(draft, 'k1'));
    const different = { ...draft, title: 'Different title' };
    const again = await provider.createIssue(different, createWrite(different, 'k1'));
    expect(again).toEqual(first);
    expect((await readdir(tasksDir())).filter((name) => name.endsWith('.md'))).toHaveLength(1);

    const rename: TicketPatch = { title: 'Renamed', fields: { baseRev: 1 } };
    const renamed = await provider.updateIssue(
      'LOCAL-1',
      rename,
      updateWrite('LOCAL-1', rename, 'k2'),
    );
    const later: TicketPatch = { title: 'Renamed again', fields: { baseRev: 2 } };
    await provider.updateIssue('LOCAL-1', later, updateWrite('LOCAL-1', later, 'k3'));

    const repeatedUpdate = await provider.updateIssue(
      'LOCAL-1',
      rename,
      updateWrite('LOCAL-1', rename, 'k2'),
    );
    expect(repeatedUpdate).toEqual(renamed);
    expect(repeatedUpdate.ok && repeatedUpdate.value.title).toBe('Renamed');
  });

  it('rejects an update whose base revision moved', async () => {
    await provider.createIssue(draft, createWrite(draft, 'k1'));
    const rename: TicketPatch = { title: 'Renamed', fields: { baseRev: 1 } };
    await provider.updateIssue('LOCAL-1', rename, updateWrite('LOCAL-1', rename, 'k2'));
    const stalePatch: TicketPatch = { title: 'Stale', fields: { baseRev: 1 } };
    const stale = await provider.updateIssue(
      'LOCAL-1',
      stalePatch,
      updateWrite('LOCAL-1', stalePatch, 'k3'),
    );
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.error.code).toBe('conflict');
      expect(stale.error.details?.['reason']).toBe('base_revision_changed');
    }
    const after = await provider.getIssue('LOCAL-1');
    expect(after.ok && after.value?.title).toBe('Renamed');
  });

  it('refuses an update that carries no base revision and writes nothing', async () => {
    await provider.createIssue(draft, createWrite(draft, 'k1'));
    const patch: TicketPatch = { title: 'No revision' };
    const result = await provider.updateIssue(
      'LOCAL-1',
      patch,
      updateWrite('LOCAL-1', patch, 'k2'),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
    const after = await provider.getIssue('LOCAL-1');
    expect(after.ok && after.value?.title).toBe('Write the parser');
  });

  it('refuses a transition whose base revision moved and leaves the task untouched', async () => {
    await provider.createIssue(draft, createWrite(draft, 'k1'));
    const rename: TicketPatch = { title: 'Renamed', fields: { baseRev: 1 } };
    await provider.updateIssue('LOCAL-1', rename, updateWrite('LOCAL-1', rename, 'k2'));
    const stale: TicketTransition = { toCategory: 'done', baseRev: 1 };
    const result = await provider.transitionIssue(
      'LOCAL-1',
      stale,
      transitionWrite('LOCAL-1', stale, 'k3'),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('conflict');
      expect(result.error.details?.['reason']).toBe('base_revision_changed');
    }
    const after = await provider.getIssue('LOCAL-1');
    expect(after.ok && after.value?.statusCategory).toBe('todo');

    const missing: TicketTransition = { toCategory: 'done' };
    const unplanned = await provider.transitionIssue(
      'LOCAL-1',
      missing,
      transitionWrite('LOCAL-1', missing, 'k4'),
    );
    expect(unplanned.ok).toBe(false);
    if (!unplanned.ok) {
      expect(unplanned.error.code).toBe('validation_failed');
    }
  });

  it('refuses a receipt that was issued for a different payload', async () => {
    const other = { ...draft, title: 'Another title' };
    const created = await provider.createIssue(draft, createWrite(other, 'k1'));
    expect(created.ok).toBe(false);
    if (!created.ok) {
      expect(created.error.code).toBe('approval_invalid');
    }
    expect((await readdir(tasksDir())).filter((name) => name.endsWith('.md'))).toHaveLength(0);

    await provider.createIssue(draft, createWrite(draft, 'k2'));
    const patch: TicketPatch = { title: 'Renamed', fields: { baseRev: 1 } };
    const forged = await provider.updateIssue(
      'LOCAL-1',
      patch,
      updateWrite('LOCAL-1', { ...patch, title: 'Something else' }, 'k3'),
    );
    expect(forged.ok).toBe(false);
    if (!forged.ok) {
      expect(forged.error.code).toBe('approval_invalid');
    }
    const comment = await provider.postComment(
      'LOCAL-1',
      'text',
      commentWrite('LOCAL-1', 'other', 'c1'),
    );
    expect(comment.ok).toBe(false);
  });

  it('gives two provider instances creating at the same time distinct keys and files', async () => {
    const second = await open();
    const [a, b] = await Promise.all([
      provider.createIssue(draft, createWrite(draft, 'ka')),
      second.createIssue(draft, createWrite(draft, 'kb')),
    ]);
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) {
      return;
    }
    expect(a.value.externalKey).not.toBe(b.value.externalKey);
    const files = (await readdir(tasksDir())).filter((name) => /^LOCAL-\d+\.md$/.test(name));
    expect(files).toHaveLength(2);
    expect((await readdir(tasksDir())).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('transitions a task and filters searches by category, label, parent and text', async () => {
    await provider.createIssue(draft, createWrite(draft, 'k1'));
    const child = { ...draft, title: 'Child task', labels: ['other'], parentKey: 'LOCAL-1' };
    await provider.createIssue(child, createWrite(child, 'k2'));
    const done: TicketTransition = { toCategory: 'done', baseRev: 1 };
    await provider.transitionIssue('LOCAL-1', done, transitionWrite('LOCAL-1', done, 'k3'));

    const finished = await provider.searchIssues({ statusCategories: ['done'] });
    expect(finished.ok && finished.value.issues.map((issue) => issue.externalKey)).toEqual([
      'LOCAL-1',
    ]);
    const labelled = await provider.searchIssues({ labels: ['other'] });
    expect(labelled.ok && labelled.value.issues.map((issue) => issue.externalKey)).toEqual([
      'LOCAL-2',
    ]);
    const children = await provider.listChildren('LOCAL-1', null);
    expect(children.ok && children.value.issues.map((issue) => issue.externalKey)).toEqual([
      'LOCAL-2',
    ]);
    const text = await provider.searchIssues({ text: 'CHILD' });
    expect(text.ok && text.value.issues).toHaveLength(1);
  });

  it('pages search results in key order', async () => {
    for (let i = 1; i <= 3; i += 1) {
      await provider.createIssue(draft, createWrite(draft, `k${i}`));
    }
    const first = await provider.searchIssues({ labels: ['ambrosio'], limit: 2 });
    expect(first.ok && first.value.issues.map((issue) => issue.externalKey)).toEqual([
      'LOCAL-1',
      'LOCAL-2',
    ]);
    const cursor = first.ok ? first.value.nextCursor : null;
    expect(cursor).toBe('LOCAL-2');
    const second = await provider.searchIssues({
      labels: ['ambrosio'],
      limit: 2,
      ...(cursor === null ? {} : { cursor }),
    });
    expect(second.ok && second.value.issues.map((issue) => issue.externalKey)).toEqual(['LOCAL-3']);
    expect(second.ok && second.value.nextCursor).toBeNull();
  });

  it('rejects a cursor that is not a local key and clamps the page size', async () => {
    for (let i = 1; i <= 3; i += 1) {
      await provider.createIssue(draft, createWrite(draft, `k${i}`));
    }
    const bad = await provider.searchIssues({ cursor: 'not-a-key' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error.code).toBe('validation_failed');
    }
    const badChildren = await provider.listChildren('LOCAL-1', 'LOCAL-x');
    expect(badChildren.ok).toBe(false);

    const zero = await provider.searchIssues({ limit: 0 });
    expect(zero.ok && zero.value.issues).toHaveLength(1);
    expect(zero.ok && zero.value.nextCursor).toBe('LOCAL-1');
    const huge = await provider.searchIssues({ limit: 1_000_000 });
    expect(huge.ok && huge.value.issues).toHaveLength(3);
  });

  it('stores comments and survives separators inside a comment body', async () => {
    await provider.createIssue(draft, createWrite(draft, 'k1'));
    const body = 'before\n---\nafter\n\\---\nend';
    const posted = await provider.postComment('LOCAL-1', body, commentWrite('LOCAL-1', body, 'c1'));
    expect(posted.ok && posted.value.bodyMd).toBe(body);
    await provider.postComment('LOCAL-1', 'second', commentWrite('LOCAL-1', 'second', 'c2'));
    const repeated = await provider.postComment(
      'LOCAL-1',
      'ignored',
      commentWrite('LOCAL-1', 'ignored', 'c1'),
    );
    expect(repeated).toEqual(posted);

    const listed = await provider.listComments('LOCAL-1', null);
    expect(listed.ok && listed.value.comments.map((comment) => comment.bodyMd)).toEqual([
      body,
      'second',
    ]);
    const mode = (await stat(path.join(tasksDir(), 'LOCAL-1.comments.md'))).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('reports malformed frontmatter as a schema mismatch naming the file', async () => {
    await writeFile(path.join(tasksDir(), 'LOCAL-7.md'), '---\nkey: LOCAL-7\n---\n# Broken\n');
    const result = await provider.getIssue('LOCAL-7');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('schema_mismatch');
      expect(result.error.details?.['file']).toBe('LOCAL-7.md');
    }
    const search = await provider.searchIssues({ text: 'x' });
    expect(search.ok).toBe(false);
  });

  it('refuses a task directory inside a registered repository', async () => {
    const repo = path.join(workspace, 'projects');
    await mkdir(repo, { recursive: true });
    const created = await LocalMdTicketProvider.create({
      workspaceRoot: workspace,
      projectSlug: 'other',
      repoRoots: [workspace],
      clock: new StepClock(),
      ids: new SequentialIds(),
    });
    expect(created.ok).toBe(false);
    if (!created.ok) {
      expect(created.error.code).toBe('precondition_failed');
    }
  });

  it('rejects a write without a usable receipt', async () => {
    const write: TicketWriteContext = {
      ...createWrite(draft, 'k1'),
      receipt: { approvalId: '', payloadHash: 'nope', consumedAt: '2026-01-15T12:00:00.000Z' },
    };
    const result = await provider.createIssue(draft, write);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('approval_invalid');
    }
  });

  it('reports a missing task as not found', async () => {
    const patch: TicketPatch = { title: 'x', fields: { baseRev: 1 } };
    const result = await provider.updateIssue(
      'LOCAL-9',
      patch,
      updateWrite('LOCAL-9', patch, 'k1'),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('not_found');
    }
    expect(await provider.getIssue('LOCAL-9')).toEqual({ ok: true, value: null });
  });
});
