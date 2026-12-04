// SPDX-License-Identifier: Apache-2.0
// Per-workspace database backups: `pg_dump -Fc` of one workspace database inside the compose
// stack, sealed into an encrypted owner-only archive under that workspace's own root. A restore
// verifies the archive before `pg_restore` is ever invoked and never reads across workspaces.

import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  appError,
  err,
  ok,
  sha256Hex,
  toIso,
  type Clock,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import { HOME_DIR_MODE, WORKSPACE_SLUG_PATTERN, type WorkspaceSlug } from '@ambrosio/schemas';

import {
  createArchive,
  extractArchive,
  timestampedArchiveName,
  verifyArchive,
} from '../fs/archive.js';
import { isInside } from '../fs/safe-path.js';
import { ensureWorkspaceRoot } from '../fs/workspace-roots.js';
import type { SecretStore } from '../secrets/keychain.js';

import { buildMinimalEnv } from '../system/env.js';
import { composeArgs, runDocker } from './compose.js';

const SLUG_REGEX = new RegExp(WORKSPACE_SLUG_PATTERN);

function parseWorkspaceSlug(raw: string): Result<WorkspaceSlug> {
  if (!SLUG_REGEX.test(raw)) {
    return err(
      appError(
        'validation_failed',
        'Workspace slug must be 2 to 31 characters of lower-case letters, digits and dashes, and must not start with a dash.',
        { slug: raw },
      ),
    );
  }
  return ok(raw);
}

function workspaceDatabaseName(slug: WorkspaceSlug): string {
  return `ambrosio_ws_${slug.replaceAll('-', '_')}`;
}

/** Default chosen: a dump of a workspace database can be large, so allow thirty minutes. */
export const BACKUP_TIMEOUT_MS = 1_800_000;

/** Keychain secret name of the archive encryption key of one workspace. */
export const BACKUP_KEY_SECRET = 'backup.key';

const BACKUPS_DIR = 'backups';
const DUMP_FILE = 'database.dump';
const ARCHIVE_KEY_BYTES = 32;
const CONTAINER_SERVICE = 'postgres';

export type WorkspaceBackup = {
  readonly id: string;
  readonly path: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly createdAt: Iso8601;
};

/** What the supervisor registry knows about one workspace database. */
export type WorkspaceDatabaseEntry = {
  readonly database: string;
  readonly ownerLogin: string;
  /** Name of the keychain secret that holds the owner login's password. */
  readonly ownerPasswordSecret: string;
};

export type WorkspaceBackupDeps = {
  readonly home: string;
  /** Directory that holds the compose file of the local stack. */
  readonly projectDirectory: string;
  readonly clock: Clock;
  readonly secretsFor: (slug: WorkspaceSlug) => Pick<SecretStore, 'get' | 'set'>;
  readonly registry: { entryFor(slug: WorkspaceSlug): WorkspaceDatabaseEntry | null };
};

const ARCHIVE_NAME_PATTERN = /^backup-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/;

function archiveCreatedAt(name: string): Iso8601 | null {
  const match = ARCHIVE_NAME_PATTERN.exec(name);
  if (match === null) {
    return null;
  }
  const [, date, hours, minutes, seconds, millis] = match;
  return `${date ?? ''}T${hours ?? ''}:${minutes ?? ''}:${seconds ?? ''}.${millis ?? ''}Z`;
}

function backupId(slug: WorkspaceSlug, name: string): string {
  const hex = sha256Hex(`${slug}/${name}`).slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export class WorkspaceBackupAdapter {
  readonly #deps: WorkspaceBackupDeps;

  constructor(deps: WorkspaceBackupDeps) {
    this.#deps = deps;
  }

  async backup(input: { readonly workspaceSlug: string }): Promise<Result<WorkspaceBackup>> {
    const context = await this.#context(input.workspaceSlug);
    if (!context.ok) {
      return context;
    }
    const { slug, entry, password, backupsDir } = context.value;
    const key = await this.#archiveKey(slug, true);
    if (!key.ok) {
      return key;
    }
    const name = timestampedArchiveName('backup', this.#deps.clock.now());
    if (!name.ok) {
      return name;
    }
    const outFile = path.join(backupsDir, name.value);
    const containerFile = `/tmp/ambrosio-${randomBytes(8).toString('hex')}.dump`;
    const staging = await this.#stagingDir();
    if (!staging.ok) {
      return staging;
    }
    try {
      const dumped = await this.#dockerExec(entry, password, [
        'pg_dump',
        '-Fc',
        '--file',
        containerFile,
      ]);
      if (!dumped.ok) {
        return dumped;
      }
      const copied = await runDocker({
        args: composeArgs(this.#deps.projectDirectory, [
          'cp',
          `${CONTAINER_SERVICE}:${containerFile}`,
          path.join(staging.value, DUMP_FILE),
        ]),
        cwd: this.#deps.projectDirectory,
        timeoutMs: BACKUP_TIMEOUT_MS,
      });
      if (!copied.ok) {
        return copied;
      }
      const archived = await createArchive({
        sourceRoot: staging.value,
        entries: [DUMP_FILE],
        outFile,
        key: key.value,
        clock: this.#deps.clock,
      });
      if (!archived.ok) {
        return archived;
      }
      return this.#describe(slug, backupsDir, name.value);
    } finally {
      await this.#removeContainerFile(containerFile);
      await rm(staging.value, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async restore(input: {
    readonly workspaceSlug: string;
    readonly path: string;
  }): Promise<Result<void>> {
    const context = await this.#context(input.workspaceSlug);
    if (!context.ok) {
      return context;
    }
    const { slug, entry, password, backupsDir } = context.value;
    if (
      !path.isAbsolute(input.path) ||
      !isInside(backupsDir, input.path) ||
      input.path === backupsDir
    ) {
      return err(appError('forbidden', 'Backup path is outside this workspace backups directory'));
    }
    const key = await this.#archiveKey(slug, false);
    if (!key.ok) {
      return key;
    }
    const verified = await verifyArchive(input.path, key.value);
    if (!verified.ok) {
      return err(
        appError(
          'validation_failed',
          'Backup archive failed verification',
          undefined,
          verified.error,
        ),
      );
    }
    const staging = await this.#stagingDir();
    if (!staging.ok) {
      return staging;
    }
    const containerFile = `/tmp/ambrosio-${randomBytes(8).toString('hex')}.dump`;
    try {
      const extracted = await extractArchive({
        archiveFile: input.path,
        targetRoot: staging.value,
        key: key.value,
      });
      if (!extracted.ok) {
        return err(
          appError(
            'validation_failed',
            'Backup archive could not be extracted',
            undefined,
            extracted.error,
          ),
        );
      }
      const copied = await runDocker({
        args: composeArgs(this.#deps.projectDirectory, [
          'cp',
          path.join(staging.value, DUMP_FILE),
          `${CONTAINER_SERVICE}:${containerFile}`,
        ]),
        cwd: this.#deps.projectDirectory,
        timeoutMs: BACKUP_TIMEOUT_MS,
      });
      if (!copied.ok) {
        return copied;
      }
      const restored = await this.#dockerExec(entry, password, [
        'pg_restore',
        '--clean',
        '--if-exists',
        '--no-owner',
        containerFile,
      ]);
      return restored.ok ? ok(undefined) : restored;
    } finally {
      await this.#removeContainerFile(containerFile);
      await rm(staging.value, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async list(input: {
    readonly workspaceSlug: string;
  }): Promise<Result<readonly WorkspaceBackup[]>> {
    const context = await this.#context(input.workspaceSlug);
    if (!context.ok) {
      return context;
    }
    const { slug, backupsDir } = context.value;
    let names: string[];
    try {
      names = await readdir(backupsDir);
    } catch (cause) {
      return err(appError('unavailable', 'Could not list backups', undefined, cause));
    }
    const backups: WorkspaceBackup[] = [];
    for (const name of names) {
      if (archiveCreatedAt(name) === null) {
        continue;
      }
      const described = await this.#describe(slug, backupsDir, name);
      if (!described.ok) {
        return described;
      }
      backups.push(described.value);
    }
    backups.sort((left, right) => {
      if (left.createdAt !== right.createdAt) {
        return left.createdAt < right.createdAt ? 1 : -1;
      }
      if (left.id === right.id) {
        return 0;
      }
      return left.id < right.id ? 1 : -1;
    });
    return ok(backups);
  }

  async #context(rawSlug: string): Promise<
    Result<{
      readonly slug: WorkspaceSlug;
      readonly entry: WorkspaceDatabaseEntry;
      readonly password: string;
      readonly backupsDir: string;
    }>
  > {
    const slug = parseWorkspaceSlug(rawSlug);
    if (!slug.ok) {
      return slug;
    }
    const entry = this.#deps.registry.entryFor(slug.value);
    if (entry === null) {
      return err(appError('not_found', 'Workspace is not registered'));
    }
    if (entry.database !== workspaceDatabaseName(slug.value)) {
      return err(appError('forbidden', 'Registered database does not belong to this workspace'));
    }
    const secret = await this.#deps.secretsFor(slug.value).get(entry.ownerPasswordSecret);
    if (!secret.ok) {
      return secret;
    }
    if (secret.value === null) {
      return err(
        appError('unavailable', 'Workspace owner credential is missing from the keychain'),
      );
    }
    const root = await ensureWorkspaceRoot(this.#deps.home, slug.value);
    if (!root.ok) {
      return root;
    }
    const backupsDir = path.join(root.value, BACKUPS_DIR);
    try {
      await mkdir(backupsDir, { recursive: true, mode: HOME_DIR_MODE });
    } catch (cause) {
      return err(
        appError('unavailable', 'Could not prepare the backups directory', undefined, cause),
      );
    }
    return ok({ slug: slug.value, entry, password: secret.value.reveal(), backupsDir });
  }

  async #archiveKey(slug: WorkspaceSlug, createIfMissing: boolean): Promise<Result<Uint8Array>> {
    const store = this.#deps.secretsFor(slug);
    const existing = await store.get(BACKUP_KEY_SECRET);
    if (!existing.ok) {
      return existing;
    }
    if (existing.value !== null) {
      const decoded = Buffer.from(existing.value.reveal(), 'hex');
      if (decoded.length !== ARCHIVE_KEY_BYTES) {
        return err(appError('validation_failed', 'Stored backup key has the wrong length'));
      }
      return ok(decoded);
    }
    if (!createIfMissing) {
      return err(appError('validation_failed', 'No backup key exists for this workspace'));
    }
    const fresh = randomBytes(ARCHIVE_KEY_BYTES);
    const stored = await store.set(BACKUP_KEY_SECRET, fresh.toString('hex'));
    if (!stored.ok) {
      return stored;
    }
    return ok(fresh);
  }

  async #stagingDir(): Promise<Result<string>> {
    try {
      return ok(await mkdtemp(path.join(os.tmpdir(), 'ambrosio-backup-')));
    } catch (cause) {
      return err(appError('unavailable', 'Could not create a staging directory', undefined, cause));
    }
  }

  /** The password travels through the process environment into the container, never argv. */
  async #dockerExec(
    entry: WorkspaceDatabaseEntry,
    password: string,
    tool: readonly string[],
  ): Promise<Result<void>> {
    const [command, ...rest] = tool;
    if (command === undefined) {
      return err(appError('validation_failed', 'Tool command must not be empty'));
    }
    const baseEnv = buildMinimalEnv();
    if (!baseEnv.ok) {
      return baseEnv;
    }
    const ran = await runDocker({
      args: composeArgs(this.#deps.projectDirectory, [
        'exec',
        '-T',
        '-e',
        'PGPASSWORD',
        CONTAINER_SERVICE,
        command,
        '--dbname',
        entry.database,
        '--username',
        entry.ownerLogin,
        ...rest,
      ]),
      cwd: this.#deps.projectDirectory,
      timeoutMs: BACKUP_TIMEOUT_MS,
      env: { ...baseEnv.value, PGPASSWORD: password },
    });
    return ran.ok ? ok(undefined) : ran;
  }

  async #removeContainerFile(containerFile: string): Promise<void> {
    await runDocker({
      args: composeArgs(this.#deps.projectDirectory, [
        'exec',
        '-T',
        CONTAINER_SERVICE,
        'rm',
        '-f',
        containerFile,
      ]),
      cwd: this.#deps.projectDirectory,
      timeoutMs: 60_000,
    });
  }

  async #describe(
    slug: WorkspaceSlug,
    backupsDir: string,
    name: string,
  ): Promise<Result<WorkspaceBackup>> {
    const file = path.join(backupsDir, name);
    const createdAt = archiveCreatedAt(name);
    if (createdAt === null) {
      return err(appError('validation_failed', 'Backup file name is not recognised'));
    }
    try {
      const bytes = await readFile(file);
      return ok({
        id: backupId(slug, name),
        path: file,
        sizeBytes: bytes.length,
        sha256: sha256Hex(bytes),
        createdAt: toIso(new Date(createdAt)),
      });
    } catch (cause) {
      return err(appError('unavailable', 'Could not read the backup archive', undefined, cause));
    }
  }
}
