// SPDX-License-Identifier: Apache-2.0
// External sidecar storage for packages: files are age-encrypted at rest under an owner-only
// directory and the identity lives only in the workspace keychain. Plaintext never reaches the
// database, notes mirrors or logs.

import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import type { InstallScriptRunner } from '@ambrosio/app-blueprints';
import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { WorkspaceSlug } from '@ambrosio/schemas';
import { Decrypter, Encrypter, generateIdentity, identityToRecipient } from 'age-encryption';

import { writeFileAtomic } from '../fs/atomic.js';
import { resolveInside, safeSegment } from '../fs/safe-path.js';
import { ensureWorkspaceRoot } from '../fs/workspace-roots.js';
import type { SecretStore } from '../secrets/keychain.js';
import { runProcess, type ProcessResult, type ProcessSpec } from '../system/process.js';

export const SIDECAR_DIR_MODE = 0o700;
export const SIDECAR_FILE_MODE = 0o600;
export const SIDECARS_DIRNAME = 'sidecars';
export const INSTALL_SCRIPT_TIMEOUT_MS = 300_000;

const NAMESPACED_KEY = /^[a-z0-9]+(-[a-z0-9]+)*(\/[a-z0-9]+(-[a-z0-9]+)*)*$/;
const INSTALL_ENTRY = /^scripts\/[A-Za-z0-9._-]+$/;
const PLAIN_KEYCHAIN_NAME = /^[a-z][a-z0-9]*$/;
const HASHED_KEYCHAIN_NAME = /^h[0-9a-f]{32}$/;

export type SidecarLogFields = {
  readonly pkg: string;
  readonly relPathHash: string;
  readonly bytes: number;
};

/** Receipt of a consumed `package.activate` approval; the service passes it in. */
export type ActivateReceipt = {
  readonly action: 'package.activate';
  readonly packageKey: string;
  readonly consumedAt: string;
};

export type InstallScriptRequest = {
  readonly workspaceSlug: WorkspaceSlug;
  readonly packageKey: string;
  /** Absolute host directory holding the package tree; mounted read-only. */
  readonly packageDir: string;
  /** Script path inside the package, for example `scripts/install.sh`. */
  readonly entry: string;
  readonly receipt: ActivateReceipt | undefined;
};

export type SidecarReader = { readonly runPackageKey: string };

export interface ExternalSidecarStore {
  provision(workspaceSlug: WorkspaceSlug, packageKey: string): Promise<Result<void, AppError>>;
  write(
    workspaceSlug: WorkspaceSlug,
    packageKey: string,
    relativePath: string,
    bytes: Uint8Array,
  ): Promise<Result<void, AppError>>;
  /** Decrypts for the owning package's run only. */
  read(
    workspaceSlug: WorkspaceSlug,
    packageKey: string,
    relativePath: string,
    reader: SidecarReader,
  ): Promise<Result<Uint8Array, AppError>>;
  runInstallScript(request: InstallScriptRequest): Promise<Result<{ exitCode: number }, AppError>>;
}

export type AgeSidecarStoreDeps = {
  /** Absolute Ambrosio home directory. */
  readonly home: string;
  readonly secretsFor: (workspaceSlug: WorkspaceSlug) => SecretStore;
  readonly sandboxImage: string;
  readonly log?: (fields: SidecarLogFields) => void;
  readonly run?: (spec: ProcessSpec) => Promise<Result<ProcessResult, AppError>>;
};

/** Keychain secret name for one package: `sidecar.<pkg>` when the key allows it, else hashed. */
export function sidecarSecretName(packageKey: string): string {
  const flat = packageKey.replace(/\//g, '');
  if (
    PLAIN_KEYCHAIN_NAME.test(flat) &&
    !HASHED_KEYCHAIN_NAME.test(flat) &&
    !packageKey.includes('/')
  ) {
    return `sidecar.${flat}`;
  }
  const digest = createHash('sha256').update(packageKey).digest('hex').slice(0, 32);
  return `sidecar.h${digest}`;
}

export function sidecarDirectoryName(packageKey: string): string {
  return packageKey.split('/').join('--');
}

function checkKey(packageKey: string): Result<string, AppError> {
  if (!NAMESPACED_KEY.test(packageKey)) {
    return err(appError('validation_failed', 'Package key is not a valid namespaced key'));
  }
  return safeSegment(sidecarDirectoryName(packageKey));
}

export class AgeExternalSidecarStore implements ExternalSidecarStore {
  readonly #deps: AgeSidecarStoreDeps;

  constructor(deps: AgeSidecarStoreDeps) {
    this.#deps = deps;
  }

  async #directory(
    slug: WorkspaceSlug,
    packageKey: string,
    create: boolean,
  ): Promise<Result<string, AppError>> {
    const segment = checkKey(packageKey);
    if (!segment.ok) {
      return segment;
    }
    const root = await ensureWorkspaceRoot(this.#deps.home, slug);
    if (!root.ok) {
      return root;
    }
    const sidecars = path.join(root.value, SIDECARS_DIRNAME);
    const dir = path.join(sidecars, segment.value);
    for (const target of [sidecars, dir]) {
      let info;
      try {
        info = await lstat(target);
      } catch {
        if (!create) {
          return err(appError('precondition_failed', 'Sidecar is not provisioned'));
        }
        await mkdir(target, { mode: SIDECAR_DIR_MODE });
        await chmod(target, SIDECAR_DIR_MODE);
        continue;
      }
      if (info.isSymbolicLink() || !info.isDirectory()) {
        return err(appError('forbidden', 'Sidecar path must be a real directory'));
      }
      if ((info.mode & 0o777) !== SIDECAR_DIR_MODE) {
        await chmod(target, SIDECAR_DIR_MODE);
      }
    }
    const final = await stat(dir);
    if ((final.mode & 0o777) !== SIDECAR_DIR_MODE) {
      return err(appError('forbidden', 'Sidecar directory is not owner-only'));
    }
    return ok(dir);
  }

  async provision(
    workspaceSlug: WorkspaceSlug,
    packageKey: string,
  ): Promise<Result<void, AppError>> {
    const dir = await this.#directory(workspaceSlug, packageKey, true);
    if (!dir.ok) {
      return dir;
    }
    const secrets = this.#deps.secretsFor(workspaceSlug);
    const name = sidecarSecretName(packageKey);
    const existing = await secrets.has(name);
    if (!existing.ok) {
      return existing;
    }
    if (existing.value) {
      return ok(undefined);
    }
    const identity = await generateIdentity();
    return secrets.set(name, identity);
  }

  async #identity(slug: WorkspaceSlug, packageKey: string): Promise<Result<string, AppError>> {
    const fetched = await this.#deps.secretsFor(slug).get(sidecarSecretName(packageKey));
    if (!fetched.ok) {
      return fetched;
    }
    if (fetched.value === null) {
      return err(appError('precondition_failed', 'Sidecar identity is not provisioned'));
    }
    return ok(fetched.value.reveal());
  }

  async write(
    workspaceSlug: WorkspaceSlug,
    packageKey: string,
    relativePath: string,
    bytes: Uint8Array,
  ): Promise<Result<void, AppError>> {
    const dir = await this.#directory(workspaceSlug, packageKey, false);
    if (!dir.ok) {
      return dir;
    }
    const identity = await this.#identity(workspaceSlug, packageKey);
    if (!identity.ok) {
      return identity;
    }
    const target = await resolveInside(dir.value, relativePath);
    if (!target.ok) {
      return target;
    }
    try {
      const encrypter = new Encrypter();
      encrypter.addRecipient(await identityToRecipient(identity.value));
      const ciphertext = await encrypter.encrypt(bytes);
      await mkdir(path.dirname(target.value), { recursive: true, mode: SIDECAR_DIR_MODE });
      const written = await writeFileAtomic(target.value, ciphertext, { mode: SIDECAR_FILE_MODE });
      if (!written.ok) {
        return written;
      }
    } catch (cause) {
      return err(appError('unavailable', 'Could not encrypt sidecar file', undefined, cause));
    }
    this.#deps.log?.({
      pkg: packageKey,
      relPathHash: createHash('sha256').update(relativePath).digest('hex').slice(0, 16),
      bytes: bytes.length,
    });
    return ok(undefined);
  }

  async read(
    workspaceSlug: WorkspaceSlug,
    packageKey: string,
    relativePath: string,
    reader: SidecarReader,
  ): Promise<Result<Uint8Array, AppError>> {
    if (reader.runPackageKey !== packageKey) {
      return err(appError('forbidden', 'Only the owning package may read its sidecar'));
    }
    const dir = await this.#directory(workspaceSlug, packageKey, false);
    if (!dir.ok) {
      return dir;
    }
    const identity = await this.#identity(workspaceSlug, packageKey);
    if (!identity.ok) {
      return identity;
    }
    const target = await resolveInside(dir.value, relativePath);
    if (!target.ok) {
      return target;
    }
    let ciphertext: Buffer;
    try {
      ciphertext = await readFile(target.value);
    } catch (cause) {
      return err(appError('not_found', 'Sidecar file does not exist', undefined, cause));
    }
    try {
      const decrypter = new Decrypter();
      decrypter.addIdentity(identity.value);
      return ok(await decrypter.decrypt(ciphertext));
    } catch (cause) {
      return err(appError('external_failed', 'Could not decrypt sidecar file', undefined, cause));
    }
  }

  async runInstallScript(
    request: InstallScriptRequest,
  ): Promise<Result<{ exitCode: number }, AppError>> {
    const receipt = request.receipt;
    if (
      receipt === undefined ||
      receipt.action !== 'package.activate' ||
      receipt.packageKey !== request.packageKey
    ) {
      return err(
        appError(
          'approval_required',
          'Running an install script needs a consumed package.activate approval',
        ),
      );
    }
    if (!INSTALL_ENTRY.test(request.entry)) {
      return err(appError('validation_failed', 'Install script must live under scripts/'));
    }
    if (!path.isAbsolute(request.packageDir)) {
      return err(appError('validation_failed', 'Package directory must be absolute'));
    }
    const script = await resolveInside(request.packageDir, request.entry);
    if (!script.ok) {
      return script;
    }
    const dir = await this.#directory(request.workspaceSlug, request.packageKey, false);
    if (!dir.ok) {
      return dir;
    }
    const run = this.#deps.run ?? runProcess;
    const ran = await run({
      command: 'docker',
      args: [
        'run',
        '--rm',
        '--network=none',
        '--cap-drop=ALL',
        '--read-only',
        '--security-opt',
        'no-new-privileges',
        '--pids-limit',
        '256',
        '--memory',
        '512m',
        '--mount',
        `type=bind,source=${request.packageDir},target=/package,readonly`,
        '--mount',
        `type=bind,source=${dir.value},target=/sidecar`,
        '-e',
        'SIDECAR_DIR=/sidecar',
        '-w',
        '/sidecar',
        this.#deps.sandboxImage,
        'sh',
        `/package/${request.entry}`,
      ],
      cwd: request.packageDir,
      timeoutMs: INSTALL_SCRIPT_TIMEOUT_MS,
    });
    if (!ran.ok) {
      return ran;
    }
    return ok({ exitCode: ran.value.exitCode });
  }
}

export type InstallScriptTarget = {
  readonly workspaceSlug: WorkspaceSlug;
  readonly packageDir: string;
  readonly entry: string;
  readonly receipt: ActivateReceipt | undefined;
};

/**
 * Adapts the store to the install script runner port. The resolver locates the installed
 * package and the consumed approval receipt; the script hash must match before anything runs.
 */
export function createInstallScriptRunner(
  store: ExternalSidecarStore,
  resolve: (input: { packageKey: string }) => Promise<Result<InstallScriptTarget, AppError>>,
): InstallScriptRunner {
  return {
    async run(input) {
      const target = await resolve({ packageKey: input.packageKey });
      if (!target.ok) {
        return err(target.error);
      }
      const script = await resolveInside(target.value.packageDir, target.value.entry);
      if (!script.ok) {
        return err(script.error);
      }
      let bytes: Buffer;
      try {
        bytes = await readFile(script.value);
      } catch (cause) {
        return err(appError('not_found', 'Install script does not exist', undefined, cause));
      }
      const digest = createHash('sha256').update(bytes).digest('hex');
      const expected = input.scriptSha256.replace(/^sha256:/, '');
      if (digest !== expected) {
        return err(
          appError('payload_hash_mismatch', 'Install script changed since it was approved'),
        );
      }
      return store.runInstallScript({
        workspaceSlug: target.value.workspaceSlug,
        packageKey: input.packageKey,
        packageDir: target.value.packageDir,
        entry: target.value.entry,
        receipt: target.value.receipt,
      });
    },
  };
}
