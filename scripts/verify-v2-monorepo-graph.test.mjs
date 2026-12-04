// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  EXIT_CANNOT_RUN,
  EXIT_CLEAN,
  EXIT_FINDINGS,
  checkImports,
  exportedNames,
  scanAmbrosioImports,
  verifyGraph,
} from './verify-v2-monorepo-graph.mjs';

const roots = [];

function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'graph-check-'));
  roots.push(root);
  for (const [path, contents] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, typeof contents === 'string' ? contents : `${JSON.stringify(contents)}\n`);
  }
  return root;
}

function pkg(name, exportsMap) {
  return { name, version: '0.0.0', exports: exportsMap };
}

const BASE = {
  'packages/kernel/package.json': pkg('@ambrosio/kernel', { '.': './src/index.ts' }),
  'packages/kernel/src/index.ts':
    "export const ok = 1;\nexport type Result = number;\nexport { helper } from './helper.js';\nexport type { Hidden } from './helper.js';\n",
  'packages/kernel/src/helper.ts':
    'export function helper(): number { return 1; }\nexport interface Hidden { a: number }\n',
  'packages/app-work/package.json': pkg('@ambrosio/app-work', { '.': './src/index.ts' }),
  'packages/app-work/src/index.ts': 'export {};\n',
  'packages/adapters/package.json': pkg('@ambrosio/adapters', {
    '.': './src/index.ts',
    './fs': './src/fs/index.ts',
  }),
  'packages/adapters/src/index.ts': 'export {};\n',
  'packages/adapters/src/fs/index.ts': 'export const fsThing = 1;\n',
};

function kinds(root) {
  return checkImports(root).map((finding) => finding.kind);
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('scanAmbrosioImports', () => {
  it('reads named, type-only, side-effect, dynamic and re-export specifiers', () => {
    const found = scanAmbrosioImports(
      [
        "import { a, type B } from '@ambrosio/kernel';",
        "import type { C } from '@ambrosio/schemas';",
        "import '@ambrosio/adapters/fs';",
        "const m = await import('@ambrosio/app-work');",
        "export { d } from '@ambrosio/kernel';",
        "// import { ignored } from '@ambrosio/nothing';",
      ].join('\n'),
    );
    expect(found.map((item) => item.specifier)).toEqual([
      '@ambrosio/kernel',
      '@ambrosio/schemas',
      '@ambrosio/kernel',
      '@ambrosio/adapters/fs',
      '@ambrosio/app-work',
    ]);
    expect(found[0].names).toEqual([
      { name: 'a', typeOnly: false },
      { name: 'B', typeOnly: true },
    ]);
    expect(found[1].typeOnlyStatement).toBe(true);
  });
});

describe('exportedNames', () => {
  it('follows re-exports and keeps the value or type kind of each name', () => {
    const root = fixture(BASE);
    const names = exportedNames(join(root, 'packages/kernel/src/index.ts'), new Map());
    expect(Object.fromEntries(names)).toEqual({
      ok: 'value',
      Result: 'type',
      helper: 'value',
      Hidden: 'type',
    });
  });
});

describe('checkImports', () => {
  it('accepts imports that resolve to declared exports', () => {
    const root = fixture({
      ...BASE,
      'apps/server/package.json': pkg('@ambrosio/server', {}),
      'apps/server/src/main.ts':
        "import { ok, helper, type Result } from '@ambrosio/kernel';\nimport type { Hidden } from '@ambrosio/kernel';\nimport { fsThing } from '@ambrosio/adapters/fs';\n",
    });
    expect(checkImports(root)).toEqual([]);
  });

  it('reports a package that does not exist', () => {
    const root = fixture({
      ...BASE,
      'apps/server/src/main.ts': "import { x } from '@ambrosio/ghost';\n",
      'apps/server/package.json': pkg('@ambrosio/server', {}),
    });
    expect(kinds(root)).toEqual(['unknown-package']);
  });

  it('reports a subpath the package does not declare', () => {
    const root = fixture({
      ...BASE,
      'apps/server/src/main.ts': "import { x } from '@ambrosio/adapters/jira';\n",
      'apps/server/package.json': pkg('@ambrosio/server', {}),
    });
    expect(kinds(root)).toEqual(['undeclared-subpath']);
  });

  it('reports imports that reach into package internals', () => {
    const root = fixture({
      ...BASE,
      'apps/server/src/main.ts': "import { x } from '@ambrosio/kernel/src/helper';\n",
      'apps/server/package.json': pkg('@ambrosio/server', {}),
    });
    expect(kinds(root)).toEqual(['deep-import']);
  });

  it('reports a name the target does not export', () => {
    const root = fixture({
      ...BASE,
      'apps/server/src/main.ts': "import { missing } from '@ambrosio/kernel';\n",
      'apps/server/package.json': pkg('@ambrosio/server', {}),
    });
    expect(kinds(root)).toEqual(['missing-export']);
  });

  it('reports a type imported without import type', () => {
    const root = fixture({
      ...BASE,
      'apps/server/src/main.ts': "import { Result } from '@ambrosio/kernel';\n",
      'apps/server/package.json': pkg('@ambrosio/server', {}),
    });
    expect(kinds(root)).toEqual(['type-needs-import-type']);
  });

  it('reports an exports entry whose file is missing', () => {
    const root = fixture({
      ...BASE,
      'packages/adapters/package.json': pkg('@ambrosio/adapters', {
        '.': './src/index.ts',
        './gone': './src/gone/index.ts',
      }),
    });
    expect(kinds(root)).toEqual(['orphan-export-entry']);
  });

  it('reports a pure package that imports adapters', () => {
    const root = fixture({
      ...BASE,
      'packages/domain-x/package.json': pkg('@ambrosio/domain-x', { '.': './src/index.ts' }),
      'packages/domain-x/src/index.ts':
        "import { fsThing } from '@ambrosio/adapters/fs';\nexport const y = fsThing;\n",
    });
    expect(kinds(root)).toEqual(['layer-violation']);
  });

  it('allows tests to import across layers', () => {
    const root = fixture({
      ...BASE,
      'packages/domain-x/package.json': pkg('@ambrosio/domain-x', { '.': './src/index.ts' }),
      'packages/domain-x/src/index.ts': 'export {};\n',
      'packages/domain-x/src/index.test.ts':
        "import { fsThing } from '@ambrosio/adapters/fs';\nvoid fsThing;\n",
    });
    expect(checkImports(root)).toEqual([]);
  });

  it('reports a browser app that imports application packages', () => {
    const root = fixture({
      ...BASE,
      'apps/web/package.json': pkg('@ambrosio/web', {}),
      'apps/web/src/main.ts': "import type {} from '@ambrosio/app-work';\n",
    });
    expect(kinds(root)).toEqual(['layer-violation']);
  });
});

describe('verifyGraph', () => {
  it('exits clean when imports resolve and the typecheck passes', () => {
    const root = fixture(BASE);
    const result = verifyGraph({
      root,
      typecheckCommands: [{ command: process.execPath, args: ['-e', ''] }],
    });
    expect(result.code).toBe(EXIT_CLEAN);
  });

  it('exits with findings when the typecheck fails', () => {
    const root = fixture(BASE);
    const result = verifyGraph({
      root,
      typecheckCommands: [{ command: process.execPath, args: ['-e', 'process.exit(3)'] }],
    });
    expect(result.code).toBe(EXIT_FINDINGS);
    expect(result.findings.map((finding) => finding.kind)).toEqual(['typecheck-failed']);
  });

  it('exits with findings when an import does not resolve', () => {
    const root = fixture({
      ...BASE,
      'apps/server/package.json': pkg('@ambrosio/server', {}),
      'apps/server/src/main.ts': "import { x } from '@ambrosio/ghost';\n",
    });
    expect(verifyGraph({ root, typecheckCommands: null }).code).toBe(EXIT_FINDINGS);
  });

  it('fails closed when the typecheck command cannot start', () => {
    const root = fixture(BASE);
    const result = verifyGraph({
      root,
      typecheckCommands: [{ command: join(root, 'missing-binary'), args: [] }],
    });
    expect(result.code).toBe(EXIT_CANNOT_RUN);
  });

  it('fails closed when the root has no packages directory', () => {
    const root = fixture({ 'README.md': 'empty\n' });
    expect(verifyGraph({ root, typecheckCommands: null }).code).toBe(EXIT_CANNOT_RUN);
  });
});
