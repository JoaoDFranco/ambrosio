// SPDX-License-Identifier: Apache-2.0
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Default chosen: Vite's standard dev port.
const DEFAULT_WEB_PORT = 5173;
// Default chosen: the API server listens on localhost only.
const DEFAULT_SERVER_URL = 'http://127.0.0.1:3000';
const serverUrl = process.env.AMBROSIO_SERVER_URL ?? DEFAULT_SERVER_URL;

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: DEFAULT_WEB_PORT,
    strictPort: true,
    proxy: {
      '/api': {
        target: serverUrl,
        changeOrigin: false,
        // http-proxy streams response chunks; it does not buffer SSE events.
        timeout: 0,
        proxyTimeout: 0,
        headers: {
          'x-accel-buffering': 'no',
        },
      },
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    exclude: ['e2e/**', '**/node_modules/**', '**/dist/**'],
  },
});
