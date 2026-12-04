// SPDX-License-Identifier: Apache-2.0
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { ok, type Result } from '@ambrosio/kernel';
import type { SyntaxNodeCapture, SyntaxNodeEngine } from '@ambrosio/sensor-dsl';
import { describe, expect, it, vi } from 'vitest';

import type { ProcessResult, ProcessSpec } from '../system/process.js';

import { HunkExplainerIndex, hoverEntryKey } from './hunk-explainer-index.js';

const SOURCE = [
  'function alpha() {',
  '  beta();',
  '  gamma();',
  '}',
  'function beta() {',
  '  gamma();',
  '}',
  'function gamma() {',
  '}',
  '',
].join('\n');

function capture(source: string, name: string, text: string, from: number): SyntaxNodeCapture {
  const startByte = source.indexOf(text, from);
  const before = source.slice(0, startByte);
  const lines = before.split('\n');
  const endByte = startByte + text.length;
  const innerLines = text.split('\n');
  return {
    capture: name,
    text,
    startByte,
    endByte,
    startLine: lines.length - 1,
    startCol: (lines[lines.length - 1] ?? '').length,
    endLine: lines.length - 1 + innerLines.length - 1,
    endCol:
      innerLines.length === 1
        ? (lines[lines.length - 1] ?? '').length + text.length
        : (innerLines[innerLines.length - 1] ?? '').length,
  };
}

/** A parser stand-in that reports the functions and calls of the fixture grammar. */
function fakeEngine(): SyntaxNodeEngine & { calls: number } {
  const engine = {
    calls: 0,
    captureNodes(input: { language: string; source: string; query: string }) {
      engine.calls += 1;
      if (input.language !== 'typescript') {
        return {
          ok: false as const,
          error: { code: 'unsupported' as const, message: 'no grammar' },
        };
      }
      const out: SyntaxNodeCapture[] = [];
      for (const match of input.source.matchAll(/function (\w+)\(\) \{\n([\s\S]*?)\n?\}/g)) {
        const full = match[0];
        const start = match.index ?? 0;
        const definition = capture(input.source, 'definition.function', full, start);
        out.push(definition);
        out.push(capture(input.source, 'name', match[1] ?? '', start + 'function '.length));
        for (const call of full.matchAll(/(\w+)\(\);/g)) {
          out.push(capture(input.source, 'callee', call[1] ?? '', start + (call.index ?? 0)));
        }
      }
      return ok(out);
    },
  };
  return engine;
}

async function fixture(extra: Partial<ConstructorParameters<typeof HunkExplainerIndex>[0]> = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'amb-hover-'));
  const repoRoot = path.join(root, 'repo');
  const ambrosioHome = path.join(root, '.ambrosio');
  await mkdir(path.join(repoRoot, 'src'), { recursive: true });
  await writeFile(path.join(repoRoot, 'src', 'main.ts'), SOURCE);
  const engine = fakeEngine();
  const index = new HunkExplainerIndex({
    ambrosioHome,
    workspaceSlug: 'acme',
    repoSlug: 'service',
    engine,
    ...extra,
  });
  return { root, repoRoot, ambrosioHome, engine, index };
}

function rangeOf(name: string): { startByte: number; endByte: number } {
  const start = SOURCE.indexOf(`function ${name}`);
  const end = SOURCE.indexOf('}', start) + 1;
  return { startByte: start, endByte: end };
}

describe('HunkExplainerIndex', () => {
  it('returns parser symbols for an indexed range with callees and callers found in the parse', async () => {
    const { repoRoot, index } = await fixture();
    const indexed = await index.indexChangedFiles({
      repoRoot,
      files: [{ path: 'src/main.ts', blobSha: 'blob1' }],
    });
    expect(indexed).toEqual({ ok: true, value: { indexed: 1, skipped: 0 } });

    const beta = index.lookup('blob1', rangeOf('beta'));
    expect(beta).toMatchObject({
      ok: true,
      value: {
        key: hoverEntryKey('blob1', rangeOf('beta')),
        symbol: 'beta',
        kind: 'function',
        filePath: 'src/main.ts',
        startLine: 4,
        startCol: 0,
        callees: ['gamma'],
        callers: [],
      },
    });
    const gamma = index.lookup('blob1', rangeOf('gamma'));
    expect(gamma.ok && gamma.value.callers).toEqual([]);
    const alpha = index.lookup('blob1', rangeOf('alpha'));
    expect(alpha.ok && alpha.value.callers).toEqual([]);
  });

  it('answers not_found for an unknown range or blob without inventing a symbol', async () => {
    const { repoRoot, index } = await fixture();
    await index.indexChangedFiles({ repoRoot, files: [{ path: 'src/main.ts', blobSha: 'blob1' }] });
    expect(index.lookup('blob1', { startByte: 1, endByte: 2 })).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
    expect(index.lookup('other', rangeOf('beta'))).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
  });

  it('skips unsupported files and files with no loaded grammar, and rejects paths outside the repository', async () => {
    const { repoRoot, index } = await fixture();
    await writeFile(path.join(repoRoot, 'notes.txt'), 'plain');
    await writeFile(path.join(repoRoot, 'tool.py'), 'def run():\n  pass\n');
    expect(
      await index.indexChangedFiles({
        repoRoot,
        files: [
          { path: 'notes.txt', blobSha: 'b1' },
          { path: 'tool.py', blobSha: 'b2' },
        ],
      }),
    ).toEqual({ ok: true, value: { indexed: 0, skipped: 2 } });
    expect(
      await index.indexChangedFiles({ repoRoot, files: [{ path: '../escape.ts', blobSha: 'b3' }] }),
    ).toMatchObject({ ok: false });
  });

  it('persists entries under the workspace repository context and hydrates a fresh index', async () => {
    const { repoRoot, ambrosioHome, index } = await fixture();
    await index.indexChangedFiles({ repoRoot, files: [{ path: 'src/main.ts', blobSha: 'blob1' }] });
    const file = path.join(
      ambrosioHome,
      'workspaces/acme/repos/service/context/hover-index/blob1.json',
    );
    const stored = JSON.parse(await readFile(file, 'utf8')) as { symbol: string }[];
    expect(stored.map((entry) => entry.symbol)).toEqual(['alpha', 'beta', 'gamma']);

    const fresh = new HunkExplainerIndex({
      ambrosioHome,
      workspaceSlug: 'acme',
      repoSlug: 'service',
      engine: fakeEngine(),
    });
    expect(fresh.lookup('blob1', rangeOf('beta')).ok).toBe(false);
    expect(await fresh.hydrate('blob1')).toEqual({ ok: true, value: 3 });
    expect(fresh.lookup('blob1', rangeOf('beta'))).toMatchObject({
      ok: true,
      value: { symbol: 'beta' },
    });
    expect(await fresh.hydrate('missing')).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
  });

  it('adds callees from the code-intelligence index only when it names them and never calls anything else', async () => {
    const scipJson = JSON.stringify({
      documents: [
        {
          relative_path: 'src/main.ts',
          symbols: [{ symbol: 'pkg gamma().', display_name: 'gammaExternal' }],
          occurrences: [
            { range: [1, 2, 6], symbol: 'pkg gamma().', symbol_roles: 0 },
            { range: [5, 2, 6], symbol: 'pkg unknown().', symbol_roles: 0 },
            { range: [7, 9, 14], symbol: 'pkg gamma().', symbol_roles: 1 },
          ],
        },
      ],
    });
    const runProcess = vi
      .fn<(spec: ProcessSpec) => Promise<Result<ProcessResult>>>()
      .mockResolvedValue(ok({ exitCode: 0, stdout: scipJson, stderr: '', durationMs: 1 }));
    const { repoRoot, index } = await fixture({ runProcess, scipIndexPath: '/tmp/index.scip' });
    await index.indexChangedFiles({ repoRoot, files: [{ path: 'src/main.ts', blobSha: 'blob1' }] });
    expect(runProcess).toHaveBeenCalledTimes(1);
    expect(runProcess.mock.calls[0]?.[0]).toMatchObject({
      command: 'scip',
      args: ['print', '--json', '/tmp/index.scip'],
    });
    const alpha = index.lookup('blob1', rangeOf('alpha'));
    expect(alpha.ok && alpha.value.callees).toEqual(['beta', 'gamma']);
    const beta = index.lookup('blob1', rangeOf('beta'));
    expect(beta.ok && beta.value.callees).toEqual(['gamma']);
    expect(alpha.ok && alpha.value.callers).toEqual([]);
  });

  it('keeps parser data when the code-intelligence tool fails or prints something unexpected', async () => {
    for (const reply of [
      ok<ProcessResult>({ exitCode: 1, stdout: '', stderr: 'boom', durationMs: 1 }),
      ok<ProcessResult>({ exitCode: 0, stdout: 'not json', stderr: '', durationMs: 1 }),
      ok<ProcessResult>({ exitCode: 0, stdout: '{"documents":"x"}', stderr: '', durationMs: 1 }),
    ]) {
      const { repoRoot, index } = await fixture({
        runProcess: () => Promise.resolve(reply),
        scipIndexPath: '/tmp/index.scip',
      });
      expect(
        await index.indexChangedFiles({
          repoRoot,
          files: [{ path: 'src/main.ts', blobSha: 'blob1' }],
        }),
      ).toMatchObject({ ok: true });
      const alpha = index.lookup('blob1', rangeOf('alpha'));
      expect(alpha.ok && alpha.value.callees).toEqual(['beta', 'gamma']);
    }
  });

  it('answers lookups under 35 ms at the 95th percentile on a 5,000-node fixture', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'amb-hover-perf-'));
    const repoRoot = path.join(root, 'repo');
    await mkdir(repoRoot, { recursive: true });
    await writeFile(path.join(repoRoot, 'big.ts'), 'placeholder');
    const captures: SyntaxNodeCapture[] = [];
    for (let node = 0; node < 5000; node += 1) {
      const startByte = node * 10;
      const base = { startLine: node, startCol: 0, endLine: node, endCol: 9 };
      captures.push({
        capture: 'definition.function',
        text: `fn${node}`,
        startByte,
        endByte: startByte + 9,
        ...base,
      });
      captures.push({
        capture: 'name',
        text: `fn${node}`,
        startByte: startByte + 1,
        endByte: startByte + 4,
        ...base,
      });
    }
    const engine: SyntaxNodeEngine = { captureNodes: () => ok(captures) };
    const index = new HunkExplainerIndex({
      ambrosioHome: path.join(root, '.ambrosio'),
      workspaceSlug: 'acme',
      repoSlug: 'service',
      engine,
    });
    const indexed = await index.indexChangedFiles({
      repoRoot,
      files: [{ path: 'big.ts', blobSha: 'big' }],
    });
    expect(indexed).toEqual({ ok: true, value: { indexed: 1, skipped: 0 } });
    const durations: number[] = [];
    for (let probe = 0; probe < 1000; probe += 1) {
      const node = (probe * 37) % 5000;
      const started = performance.now();
      const found = index.lookup('big', { startByte: node * 10, endByte: node * 10 + 9 });
      durations.push(performance.now() - started);
      expect(found.ok && found.value.symbol).toBe(`fn${node}`);
    }
    durations.sort((left, right) => left - right);
    expect(durations[Math.floor(durations.length * 0.95)] ?? Infinity).toBeLessThan(35);
  });
});
