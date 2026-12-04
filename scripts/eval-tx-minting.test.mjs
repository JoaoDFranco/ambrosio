// SPDX-License-Identifier: Apache-2.0
// Only the eval sandbox schema module may mint an EvalTx: every other module obtains one from
// EvalUnitOfWork.run. The lint rule in eslint.config.js enforces the same restriction while
// editing; this scan keeps it enforced when lint is skipped or a file is excluded from linting.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MINTING_MODULE = 'packages/adapters/src/postgres/eval-sandbox-schema.ts';
const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', '.git', '.dev']);
const SOURCE_FILE = /\.(?:ts|tsx|mts|cts)$/;
const CAST_TO_EVAL_TX = /\bas\s+EvalTx\b|<\s*EvalTx\s*>\s*[\w(]/;

function sourceFiles(directory) {
  const found = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) found.push(...sourceFiles(join(directory, entry.name)));
    } else if (SOURCE_FILE.test(entry.name)) {
      found.push(join(directory, entry.name));
    }
  }
  return found;
}

function relativePath(file) {
  return relative(repoRoot, file).replaceAll('\\', '/');
}

describe('EvalTx minting', () => {
  const files = sourceFiles(repoRoot).map((file) => ({
    path: relativePath(file),
    text: readFileSync(file, 'utf8'),
  }));

  it('happens only in the eval sandbox schema module', () => {
    const offenders = files
      .filter((file) => file.path !== MINTING_MODULE && CAST_TO_EVAL_TX.test(file.text))
      .map((file) => file.path);

    expect(offenders).toEqual([]);
  });

  it('is still done by the eval sandbox schema module, so the scan covers a real cast', () => {
    const minting = files.find((file) => file.path === MINTING_MODULE);

    expect(minting).toBeDefined();
    expect(CAST_TO_EVAL_TX.test(minting?.text ?? '')).toBe(true);
  });

  it('recognises the cast forms that are refused elsewhere', () => {
    expect(CAST_TO_EVAL_TX.test('return fn(tx as EvalTx);')).toBe(true);
    expect(CAST_TO_EVAL_TX.test('const open = <EvalTx>tx;')).toBe(true);
    expect(CAST_TO_EVAL_TX.test('const open = tx as unknown as EvalTx;')).toBe(true);
    expect(CAST_TO_EVAL_TX.test('function f(tx: EvalTx): Promise<void> {')).toBe(false);
    expect(CAST_TO_EVAL_TX.test('import type { EvalTx } from "@ambrosio/app-eval";')).toBe(false);
  });
});
