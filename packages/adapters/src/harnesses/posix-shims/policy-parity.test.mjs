// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, it } from 'vitest';

const shimDir = fileURLToPath(new URL('./', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url));

function testFiles(directory) {
  const found = [];
  for (const entry of readdirSync(directory)) {
    if (entry === 'node_modules') {
      continue;
    }
    const full = join(directory, entry);
    if (statSync(full).isDirectory()) {
      found.push(...testFiles(full));
    } else if (entry.endsWith('.test.mjs')) {
      found.push(full);
    }
  }
  return found;
}

describe('shim policy copy', () => {
  it('is byte-equal to the policy module the hooks use', () => {
    const shimCopy = readFileSync(join(shimDir, 'policy.mjs'));
    const source = readFileSync(join(repoRoot, 'packs/core/hooks/lib/policy.mjs'));
    assert.equal(Buffer.compare(shimCopy, source), 0);
  });

  it('keeps the guard shim executable in the source tree', () => {
    assert.equal(statSync(join(shimDir, 'guard-shim.sh')).mode & 0o111, 0o111);
  });
});

describe('test collection', () => {
  it('has no .test.mjs file under the core pack or the harness adapters that imports node:test', () => {
    const roots = [join(repoRoot, 'packs/core'), join(repoRoot, 'packages/adapters/src/harnesses')];
    const files = roots.flatMap(testFiles);
    assert.ok(files.length >= 8, 'the expected test files were found');
    const offenders = files.filter((file) =>
      /from\s+['"]node:test['"]/.test(readFileSync(file, 'utf8')),
    );
    assert.deepEqual(offenders, []);
  });
});
