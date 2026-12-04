// Workspace test projects and deterministic coverage defaults.
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

const repoRoot = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'packages',
          include: ['packages/**/*.test.ts', 'packages/**/*.test.tsx', 'packages/**/*.test.mjs'],
          exclude: ['**/node_modules/**'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'apps',
          include: ['apps/**/*.test.ts', 'apps/**/*.test.tsx'],
          exclude: ['**/node_modules/**', 'apps/web/**', 'apps/web/e2e/**', 'apps/vscode-ext/**'],
          environment: 'node',
        },
      },
      {
        resolve: {
          alias: {
            vscode: resolve(repoRoot, 'apps/vscode-ext/test/vscode-fake.ts'),
          },
        },
        test: {
          name: 'apps-vscode-ext',
          include: ['apps/vscode-ext/**/*.test.ts'],
          exclude: ['**/node_modules/**'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'apps-web',
          include: ['apps/web/**/*.test.ts', 'apps/web/**/*.test.tsx'],
          exclude: ['**/node_modules/**', 'apps/web/e2e/**'],
          environment: 'jsdom',
          setupFiles: ['apps/web/src/test/setup.ts'],
        },
      },
      {
        test: {
          name: 'db-migrations',
          include: ['db/migrations/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'packs-core',
          include: ['packs/core/**/*.test.ts', 'packs/core/**/*.test.mjs'],
          exclude: ['**/node_modules/**'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'root-scripts',
          include: ['scripts/**/*.test.mjs'],
          environment: 'node',
        },
      },
    ],
    coverage: {
      provider: 'v8',
      include: ['packages/**/src/**/*.{ts,tsx}', 'apps/**/src/**/*.{ts,tsx}'],
      exclude: ['**/*.test.{ts,tsx}', 'apps/web/e2e/**'],
    },
  },
});
