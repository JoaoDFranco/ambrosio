import eslint from '@eslint/js';
import prettier from 'eslint-config-prettier';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const nodeBuiltinImports = [
  'assert',
  'assert/strict',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'constants',
  'crypto',
  'dgram',
  'diagnostics_channel',
  'dns',
  'domain',
  'events',
  'fs',
  'fs/promises',
  'http',
  'http2',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'path',
  'path/posix',
  'path/win32',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'repl',
  'stream',
  'stream/promises',
  'string_decoder',
  'timers',
  'timers/promises',
  'tls',
  'trace_events',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'wasi',
  'worker_threads',
  'zlib',
];

const baseRestrictedSyntax = [
  { selector: 'TSEnumDeclaration', message: 'Use an as-const object and a union type.' },
  { selector: 'TSModuleDeclaration', message: 'Namespaces are not allowed.' },
  { selector: 'TSParameterProperty', message: 'Assign constructor parameters explicitly.' },
];

const evalTxMintingMessage =
  'Only the eval sandbox schema module may create an EvalTx; run work through EvalUnitOfWork.run.';

const evalTxMintingSyntax = [
  {
    selector: "TSAsExpression[typeAnnotation.typeName.name='EvalTx']",
    message: evalTxMintingMessage,
  },
  {
    selector: "TSTypeAssertion[typeAnnotation.typeName.name='EvalTx']",
    message: evalTxMintingMessage,
  },
];

const restrictedSyntax = [...baseRestrictedSyntax, ...evalTxMintingSyntax];

const defaultExportSyntax = { selector: 'ExportDefaultDeclaration', message: 'Use named exports.' };

const noDefaultExportSyntax = [...restrictedSyntax, defaultExportSyntax];

const domainPurityRules = {
  'no-restricted-imports': [
    'error',
    {
      paths: nodeBuiltinImports.map((name) => ({ name, message: 'Domain packages must be pure.' })),
      patterns: [{ group: ['node:*'], message: 'Domain packages must be pure.' }],
    },
  ],
  'no-restricted-globals': [
    'error',
    { name: 'process', message: 'Domain packages must not read process state.' },
    { name: 'fetch', message: 'Domain packages must not perform network I/O.' },
    { name: 'crypto', message: 'Domain packages must receive generated identifiers.' },
  ],
  'no-restricted-properties': [
    'error',
    { object: 'Date', property: 'now', message: 'Inject a Clock.' },
    { object: 'Math', property: 'random', message: 'Inject an IdGenerator.' },
  ],
  'no-restricted-syntax': [
    'error',
    ...noDefaultExportSyntax,
    {
      selector: "NewExpression[callee.name='Date'][arguments.length=0]",
      message: 'Inject a Clock instead of reading the current time.',
    },
  ],
};

const configFiles = [
  '**/vite.config.{js,ts,mjs,cjs}',
  '**/vitest.config.{js,ts,mjs,cjs}',
  '**/eslint.config.{js,ts,mjs,cjs}',
  '**/tsup.config.{js,ts,mjs,cjs}',
];

export default tseslint.config(
  {
    ignores: [
      '.dev/**',
      '**/.dependency-cruiser.cjs',
      'eslint.config.js',
      'vitest.config.ts',
      '**/tsup.config.ts',
      '**/dist/**',
      '**/coverage/**',
      '**/node_modules/**',
      'packages/schemas/generated/**',
      'packages/schemas/src/generated/**',
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked.map((config) => ({
    ...config,
    files: ['**/*.ts', '**/*.tsx'],
  })),
  {
    files: ['**/*.{js,cjs,mjs}'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: globals.node,
    },
    rules: {
      'no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      'no-restricted-syntax': ['error', ...noDefaultExportSyntax],
    },
  },
  {
    files: ['**/*.ts', '**/*.tsx'],
    rules: {
      '@typescript-eslint/ban-ts-comment': [
        'error',
        {
          'ts-expect-error': true,
          'ts-ignore': true,
          'ts-nocheck': true,
          'ts-check': false,
        },
      ],
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/explicit-module-boundary-types': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-non-null-assertion': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      'no-restricted-syntax': ['error', ...noDefaultExportSyntax],
    },
  },
  {
    files: ['**/*.ts', '**/*.tsx'],
    languageOptions: {
      parserOptions: {
        projectService: true,
      },
    },
  },
  {
    files: ['db/migrations/**/*.test.ts'],
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: './db/migrations/tsconfig.json',
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
    },
  },
  {
    files: ['**/*.test.ts', '**/*.test.tsx'],
    rules: {
      '@typescript-eslint/ban-ts-comment': [
        'error',
        {
          'ts-expect-error': 'allow-with-description',
          'ts-ignore': true,
          'ts-nocheck': true,
          'ts-check': false,
          minimumDescriptionLength: 10,
        },
      ],
    },
  },
  {
    files: [
      'packages/domain-*/src/**/*.{ts,tsx}',
      'packages/harnesses/src/**/*.{ts,tsx}',
      'packages/sensor-dsl/src/**/*.{ts,tsx}',
    ],
    rules: domainPurityRules,
  },
  {
    files: ['packages/domain-blueprints/src/core-packages.test.ts'],
    rules: { 'no-restricted-imports': 'off' },
  },
  {
    files: ['apps/web/**/*.{js,ts,tsx}'],
    languageOptions: {
      globals: {
        ...Object.fromEntries(Object.keys(globals.node).map((name) => [name, 'off'])),
        ...globals.browser,
      },
    },
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'react-refresh/only-export-components': 'error',
    },
  },
  {
    files: ['packages/adapters/src/postgres/eval-sandbox-schema.ts'],
    rules: {
      'no-restricted-syntax': ['error', ...baseRestrictedSyntax, defaultExportSyntax],
    },
  },
  {
    files: configFiles,
    rules: {
      'no-restricted-syntax': ['error', ...restrictedSyntax],
    },
  },
  prettier,
);
