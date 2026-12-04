// SPDX-License-Identifier: Apache-2.0
// Locations and addresses shared by the Playwright configuration, the dev stack launcher and the
// session fixture. Every address is on the loopback interface.

import os from 'node:os';
import path from 'node:path';

// Default chosen: an unprivileged port next to Vite's preview port that other local tools rarely use.
const DEFAULT_E2E_PORT = 4179;

export const E2E_PORT: number = Number(process.env['AMBROSIO_E2E_PORT'] ?? DEFAULT_E2E_PORT);
export const E2E_HOST = '127.0.0.1';
export const E2E_BASE_URL = `http://${E2E_HOST}:${String(E2E_PORT)}`;

/** The temporary Ambrosio home of one run; the launcher recreates it empty on every start. */
export const E2E_HOME: string =
  process.env['AMBROSIO_E2E_HOME'] ??
  path.join(os.tmpdir(), `ambrosio-e2e-home-${String(E2E_PORT)}`);

export const FEATURE_WORKSPACE = 'ws-oss-feature';
export const STUDY_WORKSPACE = 'ws-oss-study';
