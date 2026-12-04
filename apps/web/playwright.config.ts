// SPDX-License-Identifier: Apache-2.0
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineConfig, devices } from '@playwright/test';

import { E2E_BASE_URL } from './e2e/support/paths.ts';

const WEB_DIR = path.dirname(fileURLToPath(import.meta.url));

// Default chosen: the stack builds the console, provisions two databases and runs migrations
// before it listens, which takes about a minute on a cold machine.
const SERVER_START_TIMEOUT_MS = 240_000;
// Default chosen: a flow that opens a dialog and waits for an API round trip finishes well inside
// this; a longer wait would only hide a hung request.
const TEST_TIMEOUT_MS = 45_000;
// Default chosen: web-first assertions poll for this long before a locator is reported missing.
const EXPECT_TIMEOUT_MS = 10_000;
// Default chosen: one retry separates a one-off browser hiccup from a real failure and keeps the
// first-retry trace useful.
const CI_RETRIES = 1;

// eslint-disable-next-line no-restricted-syntax -- Playwright loads its configuration from the default export
export default defineConfig({
  testDir: './e2e/specs',
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env['CI']),
  retries: process.env['CI'] ? CI_RETRIES : 0,
  timeout: TEST_TIMEOUT_MS,
  expect: { timeout: EXPECT_TIMEOUT_MS },
  reporter: [['list']],
  use: {
    baseURL: E2E_BASE_URL,
    trace: 'on-first-retry',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command:
      'node --env-file-if-exists=../../.env --experimental-strip-types e2e/support/dev-stack.ts',
    cwd: WEB_DIR,
    url: `${E2E_BASE_URL}/api/v2/health`,
    reuseExistingServer: false,
    timeout: SERVER_START_TIMEOUT_MS,
    stdout: 'pipe',
    stderr: 'pipe',
  },
});
