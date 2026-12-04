// SPDX-License-Identifier: Apache-2.0
// The real machine behind the server's entry points: the filesystem, standard error and process
// signals.

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { appError, err, ok, type Result } from '@ambrosio/kernel';

import type { ServerDeps, SignalHub } from './server-core.js';

async function readTextFile(file: string): Promise<Result<string>> {
  try {
    return ok(await readFile(file, 'utf8'));
  } catch (cause) {
    const code = cause instanceof Error && 'code' in cause ? String(cause.code) : '';
    return err(
      appError(
        code === 'ENOENT' ? 'not_found' : 'external_failed',
        'A configuration file could not be read',
        { path: file },
        cause,
      ),
    );
  }
}

const processSignals: SignalHub = {
  on(signal, handler) {
    process.on(signal, handler);
    return () => {
      process.off(signal, handler);
    };
  },
};

export function createRealDeps(): ServerDeps {
  return {
    readFile: readTextFile,
    webDistDir: path.resolve(import.meta.dirname, '../../web/dist'),
    stderr: (line) => {
      process.stderr.write(`${line}\n`);
    },
    signals: processSignals,
  };
}
