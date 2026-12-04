// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from 'tsup';

// VS Code loads CommonJS extension entries, so the bundle is CJS with `vscode` left external.
export default defineConfig({
  entry: { extension: 'src/extension.ts' },
  format: ['cjs'],
  target: 'node22',
  platform: 'node',
  outDir: 'dist',
  outExtension: () => ({ js: '.cjs' }),
  external: ['vscode'],
  noExternal: [/^@ambrosio\//],
  clean: false,
  sourcemap: true,
});
