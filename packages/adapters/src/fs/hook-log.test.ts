// SPDX-License-Identifier: Apache-2.0
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  FsHookLogReader,
  HOOK_LOG_MAX_READ_BYTES,
  HOOK_LOG_PATH,
  readHookLog,
  summariseHookLog,
} from './hook-log.js';
import { makeTestHome, type TestHome } from './testing/run-bundle-fixtures.js';

const homes: TestHome[] = [];

afterEach(async () => {
  for (const home of homes.splice(0)) {
    await home.cleanup();
  }
});

async function runDirWithLog(lines: readonly string[], trailingNewline = true): Promise<string> {
  const home = await makeTestHome();
  homes.push(home);
  const runDir = home.runDir('run-1');
  await mkdir(path.join(runDir, 'logs'), { recursive: true });
  const text = lines.join('\n') + (trailingNewline && lines.length > 0 ? '\n' : '');
  await writeFile(path.join(runDir, HOOK_LOG_PATH), text);
  return runDir;
}

function line(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    at: '2026-01-01T00:00:00.000Z',
    hook: 'beforeShellExecution',
    decision: 'allow',
    reason: 'allowed',
    subject: 'rg foo',
    policyHash: 'sha256:aa',
    ...overrides,
  });
}

describe('readHookLog', () => {
  it('returns every complete entry and the offset after the last newline', async () => {
    const first = line();
    const second = line({ decision: 'deny', reason: 'mandatory_denied', subject: 'curl x' });
    const runDir = await runDirWithLog([first, second]);
    const result = await readHookLog(runDir, 0);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.entries.map((entry) => entry.decision)).toEqual(['allow', 'deny']);
    expect(result.value.nextOffset).toBe(Buffer.byteLength(`${first}\n${second}\n`));
    expect(result.value.unparsable).toEqual([]);
  });

  it('leaves a trailing partial line for the next read', async () => {
    const first = line();
    const runDir = await runDirWithLog([first, '{"at":"2026'], false);
    const firstRead = await readHookLog(runDir, 0);
    expect(firstRead.ok && firstRead.value.entries.length).toBe(1);
    const offset = firstRead.ok ? firstRead.value.nextOffset : -1;
    expect(offset).toBe(Buffer.byteLength(`${first}\n`));
    await appendFile(path.join(runDir, HOOK_LOG_PATH), '-01-01"}\n');
    const second = await readHookLog(runDir, offset);
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.value.entries).toEqual([]);
      expect(second.value.unparsable).toEqual([{ line: 2, reason: 'invalid_field' }]);
    }
  });

  it('counts malformed lines with their absolute line numbers and keeps reading', async () => {
    const runDir = await runDirWithLog([
      line(),
      'not json',
      '[]',
      line({ decision: 'maybe' }),
      line({ subject: 5 }),
      line({ decision: 'violation', subject: 'x' }),
    ]);
    const all = await readHookLog(runDir, 0);
    expect(all.ok).toBe(true);
    if (!all.ok) {
      return;
    }
    expect(all.value.entries).toHaveLength(2);
    expect(all.value.unparsable).toEqual([
      { line: 2, reason: 'invalid_json' },
      { line: 3, reason: 'not_an_object' },
      { line: 4, reason: 'invalid_decision' },
      { line: 5, reason: 'invalid_field' },
    ]);
    const tailOffset = Buffer.byteLength(`${line()}\nnot json\n`);
    const tail = await readHookLog(runDir, tailOffset);
    expect(tail.ok && tail.value.unparsable[0]).toEqual({ line: 3, reason: 'not_an_object' });
  });

  it('maps recorded edits to allow and unreadable payloads to violation', async () => {
    const runDir = await runDirWithLog([
      line({ hook: 'afterFileEdit', decision: 'recorded' }),
      line({ hook: 'afterFileEdit', decision: 'unparsable_payload' }),
    ]);
    const result = await readHookLog(runDir, 0);
    expect(result.ok && result.value.entries.map((entry) => entry.decision)).toEqual([
      'allow',
      'violation',
    ]);
  });

  it('returns nothing for a missing log and for an offset at the end', async () => {
    const home = await makeTestHome();
    homes.push(home);
    await mkdir(home.runDir('run-1'), { recursive: true });
    const missing = await readHookLog(home.runDir('run-1'), 0);
    expect(missing.ok && missing.value).toEqual({ entries: [], nextOffset: 0, unparsable: [] });
    const runDir = await runDirWithLog([line()]);
    const size = Buffer.byteLength(`${line()}\n`);
    const done = await readHookLog(runDir, size);
    expect(done.ok && done.value).toEqual({ entries: [], nextOffset: size, unparsable: [] });
  });

  it('honours the read cap and resumes where it stopped', async () => {
    const entry = line({ subject: 'x'.repeat(2000) });
    const count = Math.ceil(HOOK_LOG_MAX_READ_BYTES / (entry.length + 1)) + 20;
    const runDir = await runDirWithLog(Array.from({ length: count }, () => entry));
    const first = await readHookLog(runDir, 0);
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }
    expect(first.value.nextOffset).toBeLessThanOrEqual(HOOK_LOG_MAX_READ_BYTES);
    expect(first.value.entries.length).toBeLessThan(count);
    const second = await readHookLog(runDir, first.value.nextOffset);
    expect(second.ok && first.value.entries.length + second.value.entries.length).toBe(count);
  });

  it('reports one line longer than the cap as unparsable and moves past it', async () => {
    const runDir = await runDirWithLog(['x'.repeat(HOOK_LOG_MAX_READ_BYTES + 10), line()]);
    const first = await readHookLog(runDir, 0);
    expect(first.ok && first.value.unparsable).toEqual([{ line: 1, reason: 'line_too_long' }]);
    expect(first.ok && first.value.nextOffset).toBe(HOOK_LOG_MAX_READ_BYTES);
  });

  it('refuses a negative or fractional offset', async () => {
    const runDir = await runDirWithLog([line()]);
    const negative = await readHookLog(runDir, -1);
    expect(negative.ok ? 'ok' : negative.error.code).toBe('validation_failed');
    const fractional = await readHookLog(runDir, 1.5);
    expect(fractional.ok ? 'ok' : fractional.error.code).toBe('validation_failed');
  });

  it('is available through the port adapter', async () => {
    const runDir = await runDirWithLog([line()]);
    const result = await new FsHookLogReader().read({ runDir, fromOffset: 0 });
    expect(result.ok && result.value.entries).toHaveLength(1);
  });
});

describe('summariseHookLog', () => {
  const entries = [
    { at: 'a', hook: 'h1', decision: 'allow', reason: 'r', subject: 's1', policyHash: 'p' },
    { at: 'a', hook: 'h1', decision: 'deny', reason: 'r', subject: 's2', policyHash: 'p' },
    { at: 'a', hook: 'h2', decision: 'violation', reason: 'r', subject: 's3', policyHash: 'p' },
  ] as const;

  it('counts decisions per hook and lists violation subjects', () => {
    const summary = summariseHookLog(entries, 'p');
    expect(summary.perHook).toEqual({
      h1: { allow: 1, deny: 1, violation: 0 },
      h2: { allow: 0, deny: 0, violation: 1 },
    });
    expect(summary.violationSubjects).toEqual(['s3']);
    expect(summary.policyMismatch).toBe(false);
  });

  it('flags an entry that carries a different policy hash', () => {
    expect(summariseHookLog(entries, 'other').policyMismatch).toBe(true);
    expect(summariseHookLog([], 'p')).toEqual({
      perHook: {},
      violationSubjects: [],
      policyMismatch: false,
    });
  });
});
