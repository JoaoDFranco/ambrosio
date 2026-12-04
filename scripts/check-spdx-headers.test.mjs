// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import {
  findMissingHeaders,
  hasSpdxHeader,
  headerLineFor,
  insertSpdxHeader,
  main,
  SPDX_TAG,
} from './check-spdx-headers.mjs';

describe('check-spdx-headers', () => {
  it('picks the comment syntax for each extension', () => {
    expect(headerLineFor('packages/a/src/x.ts')).toBe(`// ${SPDX_TAG}`);
    expect(headerLineFor('scripts/x.mjs')).toBe(`// ${SPDX_TAG}`);
    expect(headerLineFor('apps/web/src/x.tsx')).toBe(`// ${SPDX_TAG}`);
    expect(headerLineFor('db/migrations/R__views.sql')).toBe(`-- ${SPDX_TAG}`);
    expect(headerLineFor('docker/run.sh')).toBe(`# ${SPDX_TAG}`);
    expect(headerLineFor('tools/x.py')).toBe(`# ${SPDX_TAG}`);
  });

  it('reports a missing header for every scanned extension', () => {
    const files = [
      'packages/a/x.ts',
      'apps/b/x.tsx',
      'scripts/x.js',
      'scripts/x.cjs',
      'scripts/x.mjs',
      'tools/x.py',
      'db/migrations/R__v.sql',
      'docker/x.sh',
    ];
    expect(findMissingHeaders(files, () => 'const a = 1;\n')).toEqual(files);
  });

  it('accepts the header on line 5 and rejects it on line 6', () => {
    const onFive = `a\nb\nc\nd\n// ${SPDX_TAG}\n`;
    const onSix = `a\nb\nc\nd\ne\n// ${SPDX_TAG}\n`;
    expect(hasSpdxHeader(onFive)).toBe(true);
    expect(hasSpdxHeader(onSix)).toBe(false);
  });

  it('ignores files outside the scanned roots and generated outputs', () => {
    const files = [
      'docs/x.ts',
      'packages/a/node_modules/x.ts',
      'packages/a/dist/x.js',
      'packages/a/x.d.ts',
      'packages/schemas/json/x.js',
      'README.md',
    ];
    expect(findMissingHeaders(files, () => 'x')).toEqual([]);
  });

  it('requires the header on every versioned and repeatable migration', () => {
    const files = [
      'db/migrations/V009__x.sql',
      'db/migrations/V010__x.sql',
      'db/migrations/R__x.sql',
    ];
    expect(findMissingHeaders(files, () => 'select 1;\n')).toEqual([
      'db/migrations/V009__x.sql',
      'db/migrations/V010__x.sql',
      'db/migrations/R__x.sql',
    ]);
  });

  it('inserts the header after a shebang', () => {
    expect(insertSpdxHeader('docker/x.sh', '#!/bin/sh\nset -e\n')).toBe(
      `#!/bin/sh\n# ${SPDX_TAG}\nset -e\n`,
    );
  });

  it('inserts the header first when there is no shebang and keeps the trailing newline', () => {
    expect(insertSpdxHeader('scripts/x.mjs', 'export {};\n')).toBe(`// ${SPDX_TAG}\nexport {};\n`);
    expect(insertSpdxHeader('scripts/x.mjs', 'export {};')).toBe(`// ${SPDX_TAG}\nexport {};`);
  });

  it('fixing twice changes nothing the second time', () => {
    const once = insertSpdxHeader('tools/x.py', '#!/usr/bin/env python3\nprint(1)\n');
    expect(insertSpdxHeader('tools/x.py', once)).toBe(once);
  });

  it('exits 1 listing missing files and 0 after fix', async () => {
    const store = new Map([['scripts/a.mjs', 'export {};\n']]);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const options = {
      files: ['scripts/a.mjs'],
      readFile: (file) => store.get(file),
      writeFile: (file, text) => store.set(file, text),
    };
    expect(await main([], options)).toBe(1);
    expect(errors).toHaveBeenCalledWith('scripts/a.mjs: missing SPDX header');
    expect(await main(['--fix'], options)).toBe(0);
    expect(await main([], options)).toBe(0);
    errors.mockRestore();
    log.mockRestore();
  });
});
