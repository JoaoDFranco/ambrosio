// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    main: 'src/main.ts',
    'start-server-detached': 'src/start-server-detached.mjs',
  },
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  outDir: 'dist',
  clean: false,
  sourcemap: true,
  banner: {
    js: '#!/usr/bin/env node',
  },
});
