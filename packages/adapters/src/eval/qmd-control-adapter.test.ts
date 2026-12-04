// SPDX-License-Identifier: Apache-2.0
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { SandboxHandle } from '@ambrosio/app-eval';
import { ok, type Result } from '@ambrosio/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ProcessResult, ProcessSpec } from '../system/process.js';

import { QmdControlAdapter } from './qmd-control-adapter.js';

const RUN_HEX = '0123456789abcdef0123456789abcdef';
const SCOPE = {
  asOf: '2026-01-10T00:00:00.000Z' as const,
  exclusion: { workItemId: 'wi-hidden' },
};

let root: string;
let handle: SandboxHandle;
let specs: ProcessSpec[];
let stdout: string;

function adapter(): QmdControlAdapter {
  return new QmdControlAdapter({
    scratchRoot: root,
    run: (spec): Promise<Result<ProcessResult>> => {
      specs.push(spec);
      return Promise.resolve(ok({ exitCode: 0, stdout, stderr: '', durationMs: 1 }));
    },
  });
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'qmd-test-'));
  const scratch = path.join(root, RUN_HEX);
  await mkdir(path.join(scratch, 'corpus'), { recursive: true });
  const index = [
    {
      revisionId: 'rev-1',
      unitKey: 'unit/one',
      visibleFrom: '2026-01-01T00:00:00.000Z',
      visibleUntil: null,
      workItemId: null,
    },
    {
      revisionId: 'rev-late',
      unitKey: 'unit/late',
      visibleFrom: '2026-02-01T00:00:00.000Z',
      visibleUntil: null,
      workItemId: null,
    },
    {
      revisionId: 'rev-hidden',
      unitKey: 'unit/hidden',
      visibleFrom: '2026-01-02T00:00:00.000Z',
      visibleUntil: null,
      workItemId: 'wi-hidden',
    },
  ];
  await writeFile(path.join(scratch, 'corpus', 'index.json'), JSON.stringify(index));
  handle = {
    runId: '01234567-89ab-cdef-0123-456789abcdef',
    runHex: RUN_HEX,
    schema: `eval_run_${RUN_HEX}`,
    scratchDir: scratch,
  };
  specs = [];
  stdout = '[]';
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('QmdControlAdapter', () => {
  it.each([
    ['query', 'query'],
    ['search', 'search'],
  ] as const)(
    'mode %s runs the %s subcommand against the run collection with --json',
    async (mode, sub) => {
      await adapter().query(mode, 'what is x', handle, SCOPE);
      const spec = specs[0];
      expect(spec?.command).toBe('qmd');
      expect(Array.isArray(spec?.args)).toBe(true);
      expect(spec?.args).toEqual([sub, 'what is x', '-c', `eval_${RUN_HEX}`, '--json', '-n', '20']);
      expect(spec?.env?.['XDG_CACHE_HOME']).toBe(path.join(handle.scratchDir, 'qmd'));
      expect(spec?.cwd).toBe(handle.scratchDir);
    },
  );

  it('index passes the corpus directory and reports the documents written', async () => {
    const result = await adapter().index(handle);
    expect(result).toEqual(ok({ documents: 3 }));
    expect(specs[0]?.args).toEqual([
      'collection',
      'add',
      path.join(handle.scratchDir, 'corpus'),
      '--name',
      `eval_${RUN_HEX}`,
    ]);
  });

  it('maps qmd output to arm items with unit keys from the corpus index', async () => {
    stdout = JSON.stringify([
      { path: path.join(handle.scratchDir, 'corpus', 'rev-1.md'), snippet: 'one text', score: 0.9 },
      { path: `qmd://eval_${RUN_HEX}/rev-late.md`, snippet: 'later', score: 0.8 },
      { path: 'rev-hidden.md', snippet: 'hidden', score: 0.7 },
      { path: 'rev-unknown.md', snippet: 'unknown', score: 0.6 },
    ]);
    const result = await adapter().query('search', 'q', handle, SCOPE);
    expect(result).toEqual(
      ok([{ ref: 'rev-1.md', text: 'one text', unitKey: 'unit/one', score: 0.9 }]),
    );
  });

  it('returns schema_mismatch when the output is not JSON or has the wrong shape', async () => {
    stdout = 'not json at all';
    const notJson = await adapter().query('query', 'q', handle, SCOPE);
    stdout = JSON.stringify({ results: [] });
    const wrongShape = await adapter().query('query', 'q', handle, SCOPE);
    expect(!notJson.ok && notJson.error.code).toBe('schema_mismatch');
    expect(!wrongShape.ok && wrongShape.error.code).toBe('schema_mismatch');
  });

  it('refuses a handle with a malformed run hex without running anything', async () => {
    const bad = { ...handle, runHex: 'NOT-HEX' };
    const result = await adapter().query('query', 'q', bad, SCOPE);
    expect(!result.ok && result.error.details?.['reason']).toBe('qmd_outside_eval');
    expect((await adapter().index(bad)).ok).toBe(false);
    expect(specs).toHaveLength(0);
  });

  it('refuses a scratch directory outside the run', async () => {
    const outside = { ...handle, scratchDir: path.join(os.tmpdir(), 'elsewhere') };
    const result = await adapter().query('query', 'q', outside, SCOPE);
    expect(!result.ok && result.error.details?.['reason']).toBe('qmd_outside_eval');
    expect(specs).toHaveLength(0);
  });

  it('refuses a query that would read as a flag', async () => {
    const result = await adapter().query('query', '--help', handle, SCOPE);
    expect(!result.ok && result.error.code).toBe('validation_failed');
    expect(specs).toHaveLength(0);
  });
});
