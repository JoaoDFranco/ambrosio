// SPDX-License-Identifier: Apache-2.0
// Atomic file writes under the Ambrosio home: readers see either the old or the new content.

import { randomBytes } from 'node:crypto';
import path from 'node:path';

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { HOME_FILE_MODE } from '@ambrosio/schemas';

async function fsyncPath(target: string): Promise<void> {
  const fs = await import('node:fs/promises');
  const handle = await fs.open(target, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function fsyncDirectory(dir: string): Promise<void> {
  const fs = await import('node:fs/promises');
  const handle = await fs.open(dir, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function tempNameFor(target: string): string {
  const base = path.basename(target);
  const token = randomBytes(8).toString('hex');
  return `.${base}.${token}.tmp`;
}

/** Writes data atomically via a same-directory temp file, fsync, and rename. */
export async function writeFileAtomic(
  target: string,
  data: string | Uint8Array,
  options?: { mode?: number },
): Promise<Result<void>> {
  const mode = options?.mode ?? HOME_FILE_MODE;
  const dir = path.dirname(target);
  const tempPath = path.join(dir, tempNameFor(target));
  const fs = await import('node:fs/promises');
  let handle;
  try {
    handle = await fs.open(tempPath, 'wx', mode);
    const buffer = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
    await handle.write(buffer);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(tempPath, target);
    await fs.chmod(target, mode);
    await fsyncPath(target);
    await fsyncDirectory(dir);
    return ok(undefined);
  } catch (cause) {
    if (handle !== undefined) {
      await handle.close().catch(() => undefined);
    }
    await fs.unlink(tempPath).catch(() => undefined);
    return err(appError('unavailable', 'Atomic write failed', undefined, cause));
  }
}

/** Serialises JSON with a trailing newline and writes through {@link writeFileAtomic}. */
export async function writeJsonAtomic(target: string, value: unknown): Promise<Result<void>> {
  const serialised = `${JSON.stringify(value)}\n`;
  return writeFileAtomic(target, serialised);
}
