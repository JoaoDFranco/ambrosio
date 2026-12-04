// SPDX-License-Identifier: Apache-2.0
// Ambrosio home directory layout: resolution, creation, and typed path builders.

import * as fs from 'node:fs/promises';
import path from 'node:path';

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { HOME_DIR_MODE, HOME_DIRS } from '@ambrosio/schemas';

import { safeSegment } from './safe-path.js';

export const DEFAULT_HOME_DIRNAME = '.ambrosio';

export type HomeLayout = {
  readonly home: string;
  configFile(): Result<string>;
  sessionTokenFile(): Result<string>;
  runDir(runId: string): Result<string>;
  archiveDir(date: string): Result<string>;
  scratchDir(session: string): Result<string>;
  catalogueDir(id: string): Result<string>;
  agentDir(key: string, version: string): Result<string>;
};

type AmbrosioHomeEnv = Readonly<{ AMBROSIO_HOME?: string | undefined }>;

/** Resolves the Ambrosio home directory from environment overrides and the user homedir. */
export function resolveHomeDir(env: AmbrosioHomeEnv, homedir: string): Result<string> {
  const raw = env.AMBROSIO_HOME;
  if (raw !== undefined && raw.trim() !== '') {
    const trimmed = raw.trim();
    if (!path.isAbsolute(trimmed)) {
      return err(appError('validation_failed', 'AMBROSIO_HOME must be an absolute path when set'));
    }
    return ok(trimmed);
  }
  return ok(path.join(homedir, DEFAULT_HOME_DIRNAME));
}

function buildLayout(home: string): HomeLayout {
  return {
    home,
    configFile(): Result<string> {
      return ok(path.join(home, 'config.yaml'));
    },
    sessionTokenFile(): Result<string> {
      return ok(path.join(home, 'session-token'));
    },
    runDir(runId: string): Result<string> {
      const id = safeSegment(runId);
      if (!id.ok) {
        return id;
      }
      return ok(path.join(home, 'runs', id.value));
    },
    archiveDir(date: string): Result<string> {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return err(appError('validation_failed', 'Archive date must be YYYY-MM-DD'));
      }
      return ok(path.join(home, 'archive', date));
    },
    scratchDir(session: string): Result<string> {
      const segment = safeSegment(session);
      if (!segment.ok) {
        return segment;
      }
      return ok(path.join(home, 'scratch', segment.value));
    },
    catalogueDir(id: string): Result<string> {
      const segment = safeSegment(id);
      if (!segment.ok) {
        return segment;
      }
      return ok(path.join(home, 'catalogues', segment.value));
    },
    agentDir(key: string, version: string): Result<string> {
      const keySegment = safeSegment(key);
      if (!keySegment.ok) {
        return keySegment;
      }
      const versionSegment = safeSegment(version);
      if (!versionSegment.ok) {
        return versionSegment;
      }
      return ok(path.join(home, 'agents', keySegment.value, versionSegment.value));
    },
  };
}

async function inspectLayoutPath(target: string): Promise<Result<'missing' | 'directory'>> {
  try {
    const stat = await fs.lstat(target);
    if (stat.isSymbolicLink()) {
      return err(
        appError('precondition_failed', 'Home path must not be a symbolic link', { path: target }),
      );
    }
    if (!stat.isDirectory()) {
      return err(
        appError('precondition_failed', 'Home path must be a directory', { path: target }),
      );
    }
    return ok('directory');
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return ok('missing');
    }
    return err(appError('unavailable', 'Could not stat home path', { path: target }, cause));
  }
}

async function mkdirDirMode(target: string): Promise<Result<void>> {
  try {
    await fs.mkdir(target, { recursive: true });
    await fs.chmod(target, HOME_DIR_MODE);
    return ok(undefined);
  } catch (cause) {
    return err(appError('unavailable', 'Could not create home directory', { path: target }, cause));
  }
}

/** Creates the home root and every standard subdirectory with mode 0700; idempotent. */
export async function ensureHomeLayout(home: string): Promise<Result<HomeLayout>> {
  const rootState = await inspectLayoutPath(home);
  if (!rootState.ok) {
    return rootState;
  }
  if (rootState.value === 'missing') {
    const created = await mkdirDirMode(home);
    if (!created.ok) {
      return created;
    }
  } else {
    try {
      await fs.chmod(home, HOME_DIR_MODE);
    } catch (cause) {
      return err(
        appError('unavailable', 'Could not tighten home root mode', { path: home }, cause),
      );
    }
  }

  for (const dir of HOME_DIRS) {
    const dirPath = path.join(home, dir);
    const state = await inspectLayoutPath(dirPath);
    if (!state.ok) {
      return state;
    }
    if (state.value === 'missing') {
      const created = await mkdirDirMode(dirPath);
      if (!created.ok) {
        return created;
      }
    } else {
      try {
        await fs.chmod(dirPath, HOME_DIR_MODE);
      } catch (cause) {
        return err(
          appError(
            'unavailable',
            'Could not tighten home directory mode',
            { path: dirPath },
            cause,
          ),
        );
      }
    }
  }

  return ok(buildLayout(home));
}
