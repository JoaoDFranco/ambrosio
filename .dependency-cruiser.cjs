/**
 * Test files and each package's `testing/` directory are excluded from the origin side of the
 * boundary rules that use this pattern, so tests may import `@ambrosio/testing` and their own
 * fixtures.
 */
const TEST_FILES = '\\.test\\.(ts|tsx|mjs)$|/testing/';

const ENTRYPOINTS =
  '^packages/[^/]+/src/(testing/)?index\\.ts$|^packages/adapters/src/[a-z-]+/index\\.ts$';

const { readdirSync, statSync } = require('node:fs');
const { join } = require('node:path');

/** Every directory under packages/, so a new package is covered without editing this file. */
const PACKAGE_NAMES = readdirSync(join(__dirname, 'packages'))
  .filter((name) => statSync(join(__dirname, 'packages', name)).isDirectory())
  .sort();
const PACKAGE_ALTERNATION = PACKAGE_NAMES.join('|');

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      comment: 'Circular dependencies are forbidden.',
      from: {},
      to: { circular: true },
    },
    {
      name: 'no-deep-imports',
      severity: 'error',
      comment:
        'Code outside packages/ (apps and tooling) imports package entrypoints only, never another package src/ tree. Entrypoints are src/index.ts, src/testing/index.ts and the src/<area>/index.ts files that the adapters package exports as subpaths.',
      from: {
        pathNot: '^packages/',
      },
      to: {
        path: '^packages/[^/]+/src/',
        pathNot: ENTRYPOINTS,
      },
    },
    {
      name: 'no-cross-package-deep-imports',
      severity: 'error',
      comment:
        'A package may import files of its own src/ tree freely, but reaches into another package only through that package entrypoints. The package list is derived from the packages/ directory, so a new package needs no edit here.',
      from: {
        path: `^packages/(${PACKAGE_ALTERNATION})/`,
      },
      to: {
        path: '^packages/[^/]+/src/',
        pathNot: ['^packages/$1/', ENTRYPOINTS],
      },
    },
    {
      name: 'packages-never-import-apps',
      severity: 'error',
      comment: 'Packages never import anything under apps/; dependencies point from apps to packages.',
      from: { path: '^packages/', pathNot: TEST_FILES },
      to: { path: '^apps/' },
    },
    {
      name: 'kernel-no-internal',
      severity: 'error',
      comment: 'kernel imports no internal package.',
      from: { path: '^packages/kernel/' },
      to: {
        path: '^packages/',
        pathNot: '^packages/kernel/',
      },
    },
    {
      name: 'schemas-only-kernel',
      severity: 'error',
      comment: 'schemas imports only kernel.',
      from: { path: '^packages/schemas/' },
      to: {
        path: '^packages/',
        pathNot: '^packages/(kernel|schemas)/',
      },
    },
    {
      name: 'domain-purity',
      severity: 'error',
      comment:
        'Pure packages (domain-*, harnesses) import kernel, schemas and their own package only; sensor-dsl has a dedicated rule below. book-compiler and temporal-algebra have dedicated library rules below; domain-projects, domain-federation and domain-knowledge that need book-compiler are covered by domain-purity-with-book-compiler.',
      from: {
        path: '^packages/(domain-[a-z-]+|harnesses)/src/',
        pathNot: `${TEST_FILES}|^packages/(domain-projects|domain-federation|domain-knowledge)/`,
      },
      to: {
        path: '^packages/',
        pathNot: '^packages/(kernel|schemas|$1)/',
      },
    },
    {
      name: 'harnesses-purity',
      severity: 'error',
      comment: 'harnesses imports only kernel, schemas and itself.',
      from: { path: '^packages/harnesses/', pathNot: TEST_FILES },
      to: {
        path: '^packages/',
        pathNot: '^packages/(kernel|schemas|harnesses)/',
      },
    },
    {
      name: 'sensor-dsl-purity',
      severity: 'error',
      comment: 'sensor-dsl imports only kernel, schemas and itself.',
      from: { path: '^packages/sensor-dsl/', pathNot: TEST_FILES },
      to: {
        path: '^packages/',
        pathNot: '^packages/(kernel|schemas|sensor-dsl)/',
      },
    },
    {
      name: 'domain-purity-with-book-compiler',
      severity: 'error',
      comment:
        'domain-projects, domain-federation and domain-knowledge import kernel, schemas, book-compiler and their own package only.',
      from: {
        path: '^packages/(domain-projects|domain-federation|domain-knowledge)/src/',
        pathNot: TEST_FILES,
      },
      to: {
        path: '^packages/',
        pathNot: '^packages/(kernel|schemas|book-compiler|$1)/',
      },
    },
    {
      name: 'pure-library-boundary',
      severity: 'error',
      comment:
        'book-compiler and temporal-algebra import only kernel, schemas, themselves and their pinned npm packages; domain-knowledge shares the interval vocabulary through schemas and never imports temporal-algebra.',
      from: {
        path: '^packages/(temporal-algebra|book-compiler)/src/',
        pathNot: TEST_FILES,
      },
      to: {
        path: '^packages/',
        pathNot: '^packages/(kernel|schemas|temporal-algebra|book-compiler)/',
      },
    },
    {
      name: 'knowledge-no-temporal-algebra',
      severity: 'error',
      comment: 'domain-knowledge receives interval relations by injection, not by import.',
      from: { path: '^packages/domain-knowledge/' },
      to: { path: '^packages/temporal-algebra/' },
    },
    {
      name: 'app-kit-boundary',
      severity: 'error',
      comment: 'app-kit imports only kernel and schemas.',
      from: { path: '^packages/app-kit/' },
      to: {
        path: '^packages/',
        pathNot: '^packages/(kernel|schemas|app-kit)/',
      },
    },
    {
      name: 'app-context-boundary',
      severity: 'error',
      comment:
        'app-<ctx> imports kernel, schemas, app-kit, its own package and domain-<same ctx> only. Cross-context application imports stay forbidden. Packages that need one more edge leave this rule through from.pathNot and are listed in the named rules below.',
      from: {
        path: '^packages/app-(?!kit/)([a-z]+)/src/',
        pathNot: `${TEST_FILES}|^packages/app-(knowledge|projects|federation|eval|work|blueprints|reviews)/`,
      },
      to: {
        path: '^packages/',
        pathNot: '^packages/(kernel|schemas|app-kit|app-$1|domain-$1)/',
      },
    },
    {
      name: 'app-context-boundary-knowledge',
      severity: 'error',
      comment:
        'app-knowledge adds two edges to the base boundary: domain-platform, for the pure exact-approval and step-error-policy helpers, and book-compiler, for the pure book tree codecs.',
      from: {
        path: '^packages/app-knowledge/src/',
        pathNot: TEST_FILES,
      },
      to: {
        path: '^packages/',
        pathNot:
          '^packages/(kernel|schemas|app-kit|app-knowledge|domain-knowledge|domain-platform|book-compiler)/',
      },
    },
    {
      name: 'app-context-boundary-work',
      severity: 'error',
      comment:
        'app-work adds two edges to the base boundary: harnesses and domain-platform, for the pure stage engine and the routing helpers.',
      from: {
        path: '^packages/app-work/src/',
        pathNot: TEST_FILES,
      },
      to: {
        path: '^packages/',
        pathNot:
          '^packages/(kernel|schemas|app-kit|app-work|domain-work|harnesses|domain-platform)/',
      },
    },
    {
      name: 'app-context-boundary-projects',
      severity: 'error',
      comment: 'app-projects adds one edge to the base boundary: book-compiler.',
      from: {
        path: '^packages/app-projects/src/',
        pathNot: TEST_FILES,
      },
      to: {
        path: '^packages/',
        pathNot: '^packages/(kernel|schemas|app-kit|app-projects|domain-projects|book-compiler)/',
      },
    },
    {
      name: 'app-context-boundary-federation',
      severity: 'error',
      comment: 'app-federation adds one edge to the base boundary: book-compiler.',
      from: {
        path: '^packages/app-federation/src/',
        pathNot: TEST_FILES,
      },
      to: {
        path: '^packages/',
        pathNot:
          '^packages/(kernel|schemas|app-kit|app-federation|domain-federation|book-compiler)/',
      },
    },
    {
      name: 'app-context-boundary-reviews',
      severity: 'error',
      comment:
        'app-reviews adds one edge to the base boundary: sensor-dsl, for sensor compilation and the output lint.',
      from: {
        path: '^packages/app-reviews/src/',
        pathNot: TEST_FILES,
      },
      to: {
        path: '^packages/',
        pathNot: '^packages/(kernel|schemas|app-kit|app-reviews|domain-reviews|sensor-dsl)/',
      },
    },
    {
      name: 'app-context-boundary-blueprints',
      severity: 'error',
      comment:
        'app-blueprints adds one edge to the base boundary: domain-platform, for the pure exact-approval binding and payload-hash helpers used when a bag is accepted.',
      from: {
        path: '^packages/app-blueprints/src/',
        pathNot: TEST_FILES,
      },
      to: {
        path: '^packages/',
        pathNot:
          '^packages/(kernel|schemas|app-kit|app-blueprints|domain-blueprints|domain-platform)/',
      },
    },
    {
      name: 'app-context-boundary-eval',
      severity: 'error',
      comment:
        'app-eval adds two edges to the base boundary: domain-knowledge and temporal-algebra.',
      from: {
        path: '^packages/app-eval/src/',
        pathNot: TEST_FILES,
      },
      to: {
        path: '^packages/',
        pathNot:
          '^packages/(kernel|schemas|app-kit|app-eval|domain-eval|domain-knowledge|temporal-algebra)/',
      },
    },
    {
      name: 'renderers-boundary',
      severity: 'error',
      comment: 'renderers imports only kernel and schemas.',
      from: { path: '^packages/renderers/' },
      to: {
        path: '^packages/',
        pathNot: '^packages/(kernel|schemas|renderers)/',
      },
    },
    {
      name: 'adapters-no-runtime-app',
      severity: 'error',
      comment: 'adapters may import app-* only as type-only.',
      from: { path: '^packages/adapters/' },
      to: {
        path: '^packages/app-',
        dependencyTypesNot: ['type-only'],
      },
    },
    {
      name: 'testing-boundary',
      severity: 'error',
      comment: 'testing imports only kernel, schemas and app-kit.',
      from: { path: '^packages/testing/' },
      to: {
        path: '^packages/',
        pathNot: '^packages/(kernel|schemas|app-kit|testing)/',
      },
    },
    {
      name: 'web-cli-mcp-boundary',
      severity: 'error',
      comment:
        'apps/web and apps/mcp-server import only kernel and schemas; apps/cli and apps/vscode-ext have rules of their own.',
      from: {
        path: '^apps/(web|mcp-server)/',
        pathNot: TEST_FILES,
      },
      to: {
        path: '^packages/',
        pathNot: '^packages/(kernel|schemas)/',
      },
    },
    {
      name: 'cli-boundary',
      severity: 'error',
      comment:
        'apps/cli imports kernel, schemas and the keychain adapter in packages/adapters/src/secrets/ only.',
      from: {
        path: '^apps/cli/',
        pathNot: TEST_FILES,
      },
      to: {
        path: '^packages/',
        pathNot: '^packages/(kernel|schemas|adapters/src/secrets/)',
      },
    },
    {
      name: 'vscode-ext-boundary',
      severity: 'error',
      comment: 'apps/vscode-ext imports only kernel and schemas.',
      from: {
        path: '^apps/vscode-ext/',
        pathNot: TEST_FILES,
      },
      to: {
        path: '^packages/',
        pathNot: '^packages/(kernel|schemas)/',
      },
    },
    {
      name: 'no-database-driver-outside-adapters',
      severity: 'error',
      comment:
        'Only the adapters package and the server app import the pg driver; pure and application packages reach the database through ports.',
      from: { path: '^(packages|apps)/', pathNot: `${TEST_FILES}|^packages/adapters/|^apps/server/` },
      to: { path: '^pg$|(^|/)node_modules/pg/' },
    },
    {
      name: 'jira-client-stays-in-tickets-adapters',
      severity: 'error',
      comment:
        'The Jira client lives under packages/adapters/src/tickets/jira; only code inside packages/adapters/src/tickets imports it.',
      from: { pathNot: '^packages/adapters/src/tickets/' },
      to: { path: '^packages/adapters/src/tickets/jira/' },
    },
    {
      name: 'no-node-builtins-in-core',
      severity: 'error',
      comment:
        'Pure and application packages never import Node built-ins; only adapters and apps touch the filesystem, processes, network or environment.',
      from: {
        path: '^packages/(kernel|schemas|domain-[a-z-]+|app-[a-z]+|temporal-algebra|book-compiler|harnesses|sensor-dsl)/src/',
        pathNot: TEST_FILES,
      },
      to: {
        dependencyTypes: ['core'],
      },
    },
  ],
  options: {
    tsPreCompilationDeps: true,
    doNotFollow: {
      path: 'node_modules',
    },
    exclude: {
      path: '(^node_modules)|(^|/)dist(/|$)|(^coverage)',
    },
  },
};
