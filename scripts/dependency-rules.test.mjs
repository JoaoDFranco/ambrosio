// SPDX-License-Identifier: Apache-2.0
// Fixture tests for .dependency-cruiser.cjs: every rule runs against a throw-away tree that holds
// the offending imports next to the allowed ones, and only the offending imports may be reported.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const configPath = join(repoRoot, '.dependency-cruiser.cjs');
const cruiseBinary = join(
  repoRoot,
  'node_modules',
  'dependency-cruiser',
  'bin',
  'dependency-cruise.mjs',
);

const CRUISE_TIMEOUT_MS = 60_000;
const scratchRoots = [];

afterAll(() => {
  for (const root of scratchRoots) rmSync(root, { recursive: true, force: true });
});

const entry = (pkg) => `packages/${pkg}/src/index.ts`;
const src = (pkg, file) => `packages/${pkg}/src/${file}`;
const appFile = (app, file) => `apps/${app}/src/${file}`;

function isBuiltin(specifier) {
  return specifier.startsWith('node:');
}

function importLine(index, edge) {
  const binding = `used${index}`;
  if (isBuiltin(edge.to))
    return `import * as ${binding} from '${edge.to}';\nexport { ${binding} };`;
  const relative = posix.relative(posix.dirname(edge.from), edge.to).replace(/\.ts$/, '');
  const specifier = relative.startsWith('.') ? relative : `./${relative}`;
  if (edge.typeOnly === true) {
    return `import type { value as ${binding} } from '${specifier}';\nexport type { ${binding} };`;
  }
  return `import { value as ${binding} } from '${specifier}';\nexport { ${binding} };`;
}

function writeFixture(root, edges) {
  const importsByFile = new Map();
  const files = new Set();
  for (const edge of edges) {
    files.add(edge.from);
    if (!isBuiltin(edge.to)) files.add(edge.to);
    importsByFile.set(edge.from, [...(importsByFile.get(edge.from) ?? []), edge]);
  }
  for (const file of files) {
    const lines = (importsByFile.get(file) ?? []).map((edge, index) => importLine(index, edge));
    const target = join(root, ...file.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `export const value = 1;\n${lines.join('\n')}\n`);
  }
}

/** Cruise a fixture tree built from the edges with the repository rules and return the violations. */
function cruiseFixture(edges) {
  const root = mkdtempSync(join(tmpdir(), 'ambrosio-depcruise-'));
  scratchRoots.push(root);
  writeFixture(root, edges);
  const result = spawnSync(
    process.execPath,
    [cruiseBinary, '--config', configPath, '--output-type', 'json', '.'],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.error) throw result.error;
  const report = JSON.parse(result.stdout);
  return report.summary.violations.map((violation) => ({
    rule: violation.rule.name,
    from: violation.from,
    to: violation.to,
  }));
}

function describeViolation(violation) {
  return `${violation.rule}: ${violation.from} -> ${violation.to}`;
}

function edge(from, to, options = {}) {
  return { from, to, ...options };
}

const NODE_FS = 'node:fs';

/**
 * Each case lists the imports that must be reported by exactly one named rule and the imports that
 * must pass every rule.
 */
const CASES = [
  {
    rule: 'domain-purity',
    alsoReportedBy: ['harnesses-purity'],
    offending: [
      edge(src('domain-work', 'uses-platform.ts'), entry('domain-platform')),
      edge(src('domain-work', 'uses-compiler.ts'), entry('book-compiler')),
      edge(src('harnesses', 'uses-app.ts'), entry('app-work')),
    ],
    allowed: [
      edge(src('domain-work', 'uses-kernel.ts'), entry('kernel')),
      edge(src('domain-work', 'uses-schemas.ts'), entry('schemas')),
      edge(src('domain-work', 'uses-own.ts'), src('domain-work', 'own-helper.ts')),
      edge(src('domain-work', 'rules.test.ts'), entry('testing')),
      edge(src('domain-work', 'testing/fixtures.ts'), entry('testing')),
      edge(src('sensor-dsl', 'uses-schemas.ts'), entry('schemas')),
    ],
  },
  {
    rule: 'pure-library-boundary',
    offending: [edge(src('temporal-algebra', 'uses-domain.ts'), entry('domain-work'))],
    allowed: [
      edge(src('temporal-algebra', 'uses-kernel.ts'), entry('kernel')),
      edge(src('temporal-algebra', 'uses-schemas.ts'), entry('schemas')),
      edge(src('temporal-algebra', 'uses-own.ts'), src('temporal-algebra', 'own-helper.ts')),
      edge(src('temporal-algebra', 'rules.test.ts'), entry('testing')),
    ],
  },
  {
    rule: 'knowledge-no-temporal-algebra',
    alsoReportedBy: ['domain-purity-with-book-compiler'],
    offending: [edge(src('domain-knowledge', 'uses-algebra.ts'), entry('temporal-algebra'))],
    allowed: [
      edge(src('domain-knowledge', 'uses-kernel.ts'), entry('kernel')),
      edge(src('domain-knowledge', 'uses-schemas.ts'), entry('schemas')),
      edge(src('domain-knowledge', 'uses-compiler.ts'), entry('book-compiler')),
    ],
  },
  {
    rule: 'harnesses-purity',
    alsoReportedBy: ['domain-purity'],
    offending: [
      edge(src('harnesses', 'uses-platform.ts'), entry('domain-platform')),
      edge(src('harnesses', 'uses-adapters.ts'), entry('adapters')),
    ],
    allowed: [
      edge(src('harnesses', 'uses-kernel.ts'), entry('kernel')),
      edge(src('harnesses', 'uses-schemas.ts'), entry('schemas')),
      edge(src('harnesses', 'uses-own.ts'), src('harnesses', 'own-helper.ts')),
    ],
  },
  {
    rule: 'sensor-dsl-purity',
    offending: [edge(src('sensor-dsl', 'uses-kernel.ts'), entry('domain-platform'))],
    allowed: [
      edge(src('sensor-dsl', 'uses-kernel.ts'), entry('kernel')),
      edge(src('sensor-dsl', 'uses-schemas.ts'), entry('schemas')),
      edge(src('sensor-dsl', 'uses-own.ts'), src('sensor-dsl', 'own-helper.ts')),
    ],
  },
  {
    rule: 'domain-purity-with-book-compiler',
    offending: [
      edge(src('domain-knowledge', 'uses-platform.ts'), entry('domain-platform')),
      edge(src('domain-federation', 'uses-knowledge.ts'), entry('domain-knowledge')),
      edge(src('domain-projects', 'uses-app.ts'), entry('app-kit')),
      edge(src('domain-projects', 'uses-algebra.ts'), entry('temporal-algebra')),
      edge(src('domain-federation', 'uses-algebra.ts'), entry('temporal-algebra')),
    ],
    allowed: [
      edge(src('domain-knowledge', 'uses-compiler.ts'), entry('book-compiler')),
      edge(src('domain-projects', 'uses-compiler.ts'), entry('book-compiler')),
      edge(src('domain-federation', 'uses-schemas.ts'), entry('schemas')),
      edge(src('domain-knowledge', 'uses-own.ts'), src('domain-knowledge', 'own-helper.ts')),
      edge(src('domain-knowledge', 'rules.test.ts'), entry('domain-platform')),
    ],
  },
  {
    rule: 'app-context-boundary',
    offending: [
      edge(src('app-tickets', 'uses-work.ts'), entry('app-work')),
      edge(src('app-tickets', 'uses-platform.ts'), entry('domain-platform')),
      edge(src('app-platform', 'uses-tickets.ts'), entry('app-tickets')),
    ],
    allowed: [
      edge(src('app-tickets', 'uses-domain.ts'), entry('domain-tickets')),
      edge(src('app-tickets', 'uses-kit.ts'), entry('app-kit')),
      edge(src('app-tickets', 'uses-kernel.ts'), entry('kernel')),
      edge(src('app-tickets', 'uses-schemas.ts'), entry('schemas')),
      edge(src('app-tickets', 'uses-own.ts'), src('app-tickets', 'own-helper.ts')),
      edge(src('app-tickets', 'flow.test.ts'), entry('app-work')),
      edge(src('app-tickets', 'testing/fakes.ts'), entry('testing')),
    ],
  },
  {
    rule: 'app-context-boundary-knowledge',
    offending: [
      edge(src('app-knowledge', 'uses-work.ts'), entry('app-work')),
      edge(src('app-knowledge', 'uses-harnesses.ts'), entry('harnesses')),
    ],
    allowed: [
      edge(src('app-knowledge', 'uses-platform.ts'), entry('domain-platform')),
      edge(src('app-knowledge', 'uses-domain.ts'), entry('domain-knowledge')),
      edge(src('app-knowledge', 'uses-kit.ts'), entry('app-kit')),
    ],
  },
  {
    rule: 'app-context-boundary-work',
    offending: [
      edge(src('app-work', 'uses-knowledge.ts'), entry('app-knowledge')),
      edge(src('app-work', 'uses-compiler.ts'), entry('book-compiler')),
    ],
    allowed: [
      edge(src('app-work', 'uses-harnesses.ts'), entry('harnesses')),
      edge(src('app-work', 'uses-platform.ts'), entry('domain-platform')),
      edge(src('app-work', 'uses-domain.ts'), entry('domain-work')),
    ],
  },
  {
    rule: 'app-context-boundary-projects',
    offending: [
      edge(src('app-projects', 'uses-platform.ts'), entry('domain-platform')),
      edge(src('app-projects', 'uses-knowledge.ts'), entry('app-knowledge')),
    ],
    allowed: [
      edge(src('app-projects', 'uses-compiler.ts'), entry('book-compiler')),
      edge(src('app-projects', 'uses-domain.ts'), entry('domain-projects')),
    ],
  },
  {
    rule: 'app-context-boundary-federation',
    offending: [
      edge(src('app-federation', 'uses-platform.ts'), entry('domain-platform')),
      edge(src('app-federation', 'uses-projects.ts'), entry('app-projects')),
    ],
    allowed: [
      edge(src('app-federation', 'uses-compiler.ts'), entry('book-compiler')),
      edge(src('app-federation', 'uses-domain.ts'), entry('domain-federation')),
    ],
  },
  {
    rule: 'app-context-boundary-reviews',
    offending: [
      edge(src('app-reviews', 'uses-harnesses.ts'), entry('harnesses')),
      edge(src('app-reviews', 'uses-work.ts'), entry('app-work')),
    ],
    allowed: [
      edge(src('app-reviews', 'uses-sensor-dsl.ts'), entry('sensor-dsl')),
      edge(src('app-reviews', 'uses-domain.ts'), entry('domain-reviews')),
      edge(src('app-reviews', 'uses-kit.ts'), entry('app-kit')),
    ],
  },
  {
    rule: 'app-context-boundary-blueprints',
    offending: [
      edge(src('app-blueprints', 'uses-harnesses.ts'), entry('harnesses')),
      edge(src('app-blueprints', 'uses-work.ts'), entry('app-work')),
    ],
    allowed: [
      edge(src('app-blueprints', 'uses-platform.ts'), entry('domain-platform')),
      edge(src('app-blueprints', 'uses-domain.ts'), entry('domain-blueprints')),
    ],
  },
  {
    rule: 'app-context-boundary-eval',
    offending: [
      edge(src('app-eval', 'uses-platform.ts'), entry('domain-platform')),
      edge(src('app-eval', 'uses-knowledge.ts'), entry('app-knowledge')),
    ],
    allowed: [
      edge(src('app-eval', 'uses-knowledge-domain.ts'), entry('domain-knowledge')),
      edge(src('app-eval', 'uses-algebra.ts'), entry('temporal-algebra')),
      edge(src('app-eval', 'uses-kit.ts'), entry('app-kit')),
    ],
  },
  {
    rule: 'no-node-builtins-in-core',
    offending: [
      edge(src('domain-work', 'reads-file.ts'), NODE_FS),
      edge(src('schemas', 'reads-path.ts'), 'node:path'),
      edge(src('kernel', 'reads-crypto.ts'), 'node:crypto'),
      edge(src('app-tickets', 'reads-file.ts'), NODE_FS),
      edge(src('book-compiler', 'reads-file.ts'), NODE_FS),
    ],
    allowed: [
      edge(src('domain-work', 'reads-file.test.ts'), NODE_FS),
      edge(src('app-tickets', 'testing/fakes.ts'), NODE_FS),
      edge(src('adapters', 'fs/reader.ts'), NODE_FS),
      edge(appFile('server', 'startup.ts'), NODE_FS),
      edge(src('testing', 'clock.ts'), NODE_FS),
    ],
  },
  {
    rule: 'no-database-driver-outside-adapters',
    offending: [
      edge(src('domain-work', 'db.ts'), 'pg'),
      edge(src('app-tickets', 'db.ts'), 'pg'),
      edge(appFile('web', 'db.ts'), 'pg'),
    ],
    allowed: [
      edge(src('adapters', 'postgres/pool.ts'), 'pg'),
      edge(appFile('server', 'pool.ts'), 'pg'),
      edge(src('app-tickets', 'db.test.ts'), 'pg'),
    ],
  },
  {
    rule: 'jira-client-stays-in-tickets-adapters',
    offending: [
      edge(src('adapters', 'github/uses-jira.ts'), src('adapters', 'tickets/jira/http.ts')),
      edge(src('adapters', 'fs/uses-jira.ts'), src('adapters', 'tickets/jira/http.ts')),
    ],
    allowed: [
      edge(src('adapters', 'tickets/linear.ts'), src('adapters', 'tickets/jira/http.ts')),
      edge(src('adapters', 'tickets/jira/own.ts'), src('adapters', 'tickets/jira/http.ts')),
    ],
  },
  {
    rule: 'no-circular',
    offending: [
      edge(src('domain-work', 'cycle-a.ts'), src('domain-work', 'cycle-b.ts')),
      edge(src('domain-work', 'cycle-b.ts'), src('domain-work', 'cycle-a.ts')),
    ],
    allowed: [edge(src('domain-work', 'leaf.ts'), src('domain-work', 'own-helper.ts'))],
  },
  {
    rule: 'no-deep-imports',
    offending: [edge(appFile('server', 'deep.ts'), src('domain-platform', 'model.ts'))],
    allowed: [
      edge(appFile('server', 'entry.ts'), entry('domain-platform')),
      edge(appFile('server', 'subpath.ts'), src('adapters', 'secrets/index.ts')),
      edge(src('domain-platform', 'own.ts'), src('domain-platform', 'model.ts')),
    ],
  },
  {
    rule: 'no-cross-package-deep-imports',
    offending: [
      edge(src('app-work', 'deep.ts'), src('domain-platform', 'model.ts')),
      edge(src('domain-work', 'deep-relative.ts'), src('kernel', 'util.ts')),
    ],
    allowed: [
      edge(src('app-work', 'entry.ts'), entry('domain-platform')),
      edge(src('app-work', 'testing/helper.ts'), src('testing', 'index.ts')),
      edge(src('adapters', 'subpath.ts'), src('adapters', 'secrets/index.ts')),
      edge(src('app-work', 'own.ts'), src('app-work', 'own-helper.ts')),
    ],
  },
  {
    rule: 'packages-never-import-apps',
    offending: [
      edge(src('domain-work', 'uses-app.ts'), appFile('server', 'startup.ts')),
      edge(src('app-work', 'uses-app.ts'), appFile('web', 'main.ts')),
    ],
    allowed: [
      edge(appFile('server', 'uses-package.ts'), entry('domain-work')),
      edge(src('app-work', 'uses-domain.ts'), entry('domain-work')),
    ],
  },
  {
    rule: 'kernel-no-internal',
    offending: [edge(src('kernel', 'uses-schemas.ts'), entry('schemas'))],
    allowed: [edge(src('kernel', 'uses-own.ts'), src('kernel', 'own-helper.ts'))],
  },
  {
    rule: 'schemas-only-kernel',
    offending: [edge(src('schemas', 'uses-domain.ts'), entry('domain-platform'))],
    allowed: [
      edge(src('schemas', 'uses-kernel.ts'), entry('kernel')),
      edge(src('schemas', 'uses-own.ts'), src('schemas', 'own-helper.ts')),
    ],
  },
  {
    rule: 'app-kit-boundary',
    offending: [edge(src('app-kit', 'uses-domain.ts'), entry('domain-platform'))],
    allowed: [
      edge(src('app-kit', 'uses-kernel.ts'), entry('kernel')),
      edge(src('app-kit', 'uses-schemas.ts'), entry('schemas')),
    ],
  },
  {
    rule: 'renderers-boundary',
    offending: [edge(src('renderers', 'uses-domain.ts'), entry('domain-platform'))],
    allowed: [edge(src('renderers', 'uses-schemas.ts'), entry('schemas'))],
  },
  {
    rule: 'adapters-no-runtime-app',
    offending: [edge(src('adapters', 'postgres/runtime.ts'), entry('app-tickets'))],
    allowed: [
      edge(src('adapters', 'postgres/types.ts'), entry('app-tickets'), { typeOnly: true }),
      edge(src('adapters', 'postgres/uses-kernel.ts'), entry('kernel')),
    ],
  },
  {
    rule: 'testing-boundary',
    offending: [edge(src('testing', 'uses-domain.ts'), entry('domain-platform'))],
    allowed: [
      edge(src('testing', 'uses-kit.ts'), entry('app-kit')),
      edge(src('testing', 'uses-kernel.ts'), entry('kernel')),
    ],
  },
  {
    rule: 'web-cli-mcp-boundary',
    offending: [
      edge(appFile('web', 'uses-domain.ts'), entry('domain-platform')),
      edge(appFile('mcp-server', 'uses-kit.ts'), entry('app-kit')),
    ],
    allowed: [
      edge(appFile('web', 'uses-schemas.ts'), entry('schemas')),
      edge(appFile('mcp-server', 'uses-kernel.ts'), entry('kernel')),
      edge(appFile('web', 'page.test.ts'), entry('domain-platform')),
    ],
  },
  {
    rule: 'cli-boundary',
    offending: [
      edge(appFile('cli', 'uses-domain.ts'), entry('domain-platform')),
      edge(appFile('cli', 'uses-system.ts'), src('adapters', 'system/index.ts')),
    ],
    allowed: [
      edge(appFile('cli', 'uses-kernel.ts'), entry('kernel')),
      edge(appFile('cli', 'uses-schemas.ts'), entry('schemas')),
      edge(appFile('cli', 'uses-keychain.ts'), src('adapters', 'secrets/index.ts')),
      edge(appFile('cli', 'program.test.ts'), entry('domain-platform')),
    ],
  },
  {
    rule: 'vscode-ext-boundary',
    offending: [edge(appFile('vscode-ext', 'uses-domain.ts'), entry('domain-platform'))],
    allowed: [
      edge(appFile('vscode-ext', 'uses-kernel.ts'), entry('kernel')),
      edge(appFile('vscode-ext', 'uses-schemas.ts'), entry('schemas')),
    ],
  },
];

describe('dependency-cruiser rules', () => {
  it.each(CASES.map((fixture) => [fixture.rule, fixture]))(
    'reports only the offending imports for %s',
    (rule, fixture) => {
      const reported = cruiseFixture([...fixture.offending, ...fixture.allowed]);
      const expected = fixture.offending.map((offence) => ({
        rule,
        from: offence.from,
        to: isBuiltin(offence.to) ? offence.to.replace(/^node:/, '') : offence.to,
      }));
      if (rule === 'no-circular') {
        expect(reported.map((violation) => violation.rule)).toEqual(
          reported.map(() => 'no-circular'),
        );
        expect(reported.length).toBeGreaterThan(0);
        for (const violation of reported) {
          expect(violation.from).toMatch(/cycle-[ab]\.ts$/);
        }
        return;
      }
      const shared = fixture.alsoReportedBy ?? [];
      expect(
        reported
          .filter((violation) => !shared.includes(violation.rule))
          .map(describeViolation)
          .sort(),
      ).toEqual(expected.map(describeViolation).sort());
    },
    CRUISE_TIMEOUT_MS,
  );

  it('covers every rule in the configuration', () => {
    const config = JSON.parse(
      spawnSync(
        process.execPath,
        ['-e', `console.log(JSON.stringify(require(${JSON.stringify(configPath)}).forbidden))`],
        { encoding: 'utf8' },
      ).stdout,
    );
    const configured = config.map((rule) => rule.name).sort();
    expect(CASES.map((fixture) => fixture.rule).sort()).toEqual(configured);
  });

  it('forbids a domain package from importing another domain package', () => {
    const reported = cruiseFixture([
      edge(src('domain-knowledge', 'a.ts'), entry('domain-platform')),
    ]);
    expect(reported.map((violation) => violation.rule)).toEqual([
      'domain-purity-with-book-compiler',
    ]);
  });

  it('forbids an application package from importing another application context', () => {
    const reported = cruiseFixture([edge(src('app-knowledge', 'a.ts'), entry('app-work'))]);
    expect(reported.map((violation) => violation.rule)).toEqual(['app-context-boundary-knowledge']);
  });

  it('allows app-knowledge to import the pure platform domain helpers', () => {
    const reported = cruiseFixture([edge(src('app-knowledge', 'a.ts'), entry('domain-platform'))]);
    expect(reported).toEqual([]);
  });

  it('forbids a Node built-in import in a domain package', () => {
    const reported = cruiseFixture([edge(src('domain-platform', 'a.ts'), NODE_FS)]);
    expect(reported.map((violation) => violation.rule)).toEqual(['no-node-builtins-in-core']);
  });
});
