// SPDX-License-Identifier: Apache-2.0
// The policy layer around every harness step: POSIX guard shims on the child's PATH, harness-native
// pre-tool hooks where the harness has them, an environment built from an allowlist and hashes that
// make tampering with the sealed run files visible. The cage never claims containment: a child
// running as the same user can change modes and call binaries by absolute path, so the seal is
// tamper-evident only and the container sandbox is what contains the child.

import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import {
  access,
  chmod,
  constants,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  stat,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type {
  CageEnvironment,
  CageSnapshot,
  CompiledRunBundle,
  RunBundleReceipt,
  RunCage,
} from '@ambrosio/app-work';
import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import { FORBIDDEN_CLI_FLAGS, ToolPolicy, type HarnessKind } from '@ambrosio/schemas';
import { Value } from '@sinclair/typebox/value';

import { writeFileAtomic } from '../fs/atomic.js';
import { isInside } from '../fs/safe-path.js';
import type { HardenedGitResult, runHardenedGit } from '../git/hardened-git-runner.js';
import type { GitWorktrees } from '../git/worktrees.js';
import type { SecretStore } from '../secrets/keychain.js';

import { RUN_TOKEN_ENV_NAME, type HarnessCliBinding } from './cli-turn.js';

/** Directory that holds `guard-shim.sh`, `shim-check.mjs` and the policy module copy. */
export const SHIM_ASSET_DIR: string = fileURLToPath(new URL('./posix-shims/', import.meta.url));

/** Directory of the core hook scripts that every run gets a sealed copy of. */
export const HOOKS_ASSET_DIR: string = fileURLToPath(
  new URL('../../../../packs/core/hooks/', import.meta.url),
);

/** Commands that get a guard shim, in the order their copies are written. */
export const GUARDED_COMMANDS = ['git', 'gh', 'curl', 'wget', 'ssh', 'rm', 'psql'] as const;

/** Search path of the real binaries; the same list leads the PATH of every child. */
export const FIXED_PATH_DIRECTORIES: readonly string[] = [
  '/usr/bin',
  '/bin',
  '/usr/local/bin',
  '/opt/homebrew/bin',
];

/** Tools whose directories are discovered in the parent and appended to the child's PATH. */
export const TOOLCHAIN_COMMANDS = [
  'node',
  'pnpm',
  'npm',
  'corepack',
  'cargo',
  'go',
  'python3',
] as const;

const HOOK_SCRIPTS: readonly string[] = [
  'after-file-edit.mjs',
  'before-mcp-execution.mjs',
  'before-shell-execution.mjs',
  'before-submit-prompt.mjs',
  'session-start.mjs',
  'lib/io.mjs',
  'lib/policy.mjs',
];

const SHIM_SUPPORT_FILES: readonly string[] = ['policy.mjs', 'shim-check.mjs'];

const STEP_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const EMAIL_PATTERN = /^[^\s"\\<>]+@[^\s"\\<>]+$/;
const PROTECTED_GLOBS: readonly string[] = ['steps/*/tool-policy.json', 'context/*/*'];

const NODE_PLACEHOLDER = '__AMBROSIO_SHIM_NODE__';
const RUN_DIR_PLACEHOLDER = '__AMBROSIO_SHIM_RUN_DIR__';

const DIR_WRITE_MODE = 0o700;
const DIR_SEALED_MODE = 0o555;
const FILE_SEALED_MODE = 0o444;
const EXECUTABLE_SEALED_MODE = 0o555;

export type HooksLayer = 'native' | 'shims_only';

export type ExecutionCageOptions = {
  readonly secrets: SecretStore;
  readonly bindings: Readonly<Record<HarnessKind, HarnessCliBinding>>;
  readonly git: typeof runHardenedGit;
  readonly shimAssetDir: string;
  readonly hooksAssetDir: string;
  readonly probe: Pick<GitWorktrees, 'porcelainIgnored'>;
  /** Search path of the parent used to discover toolchain directories; defaults to `PATH`. */
  readonly parentPath?: string;
  /** Node executable the shims run under; defaults to the running one. */
  readonly nodeExecutable?: string;
  /** Environment values that pass through to children (`LANG`, `TERM`); defaults to the parent's. */
  readonly parentEnv?: Readonly<Record<string, string | undefined>>;
};

type RunState = {
  readonly worktreePath: string;
  readonly workspaceRoot: string;
  readonly sealed: ReadonlyMap<string, string>;
  readonly harnesses: ReadonlySet<HarnessKind>;
  readonly steps: Map<string, string>;
  currentStep: string | null;
  readonly layers: Map<HarnessKind, HooksLayer>;
};

type GitSections = { readonly gitConfigSha256: string; readonly hooksSha256: string };

function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function errorCode(cause: unknown): string | undefined {
  if (typeof cause === 'object' && cause !== null && 'code' in cause) {
    const code = (cause as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function precondition(message: string, reason: string, extra?: Record<string, unknown>): AppError {
  return appError('precondition_failed', message, { reason, ...extra });
}

function invariant(message: string, reason: string, extra?: Record<string, unknown>): AppError {
  return appError('invariant_violated', message, { reason, ...extra });
}

async function lstatOrNull(target: string): Promise<Stats | null> {
  try {
    return await lstat(target);
  } catch (cause) {
    const code = errorCode(cause);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return null;
    }
    throw cause;
  }
}

async function isExecutableFile(target: string): Promise<boolean> {
  try {
    const stats = await stat(target);
    if (!stats.isFile()) {
      return false;
    }
    await access(target, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findOnPath(name: string, directories: readonly string[]): Promise<string | null> {
  for (const directory of directories) {
    if (!path.isAbsolute(directory)) {
      continue;
    }
    const candidate = path.join(directory, name);
    if (await isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

/** Every regular file below `dir` as `/`-separated relative paths, sorted; a link is an error. */
async function listFiles(dir: string, prefix = ''): Promise<readonly string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isSymbolicLink()) {
      throw new Error(`symbolic link at ${relative}`);
    }
    if (entry.isDirectory()) {
      found.push(...(await listFiles(path.join(dir, entry.name), relative)));
    } else {
      found.push(relative);
    }
  }
  return found.sort();
}

/** `sha256(content)` and the octal permission bits, the value recorded for every sealed file. */
async function fileFingerprint(target: string): Promise<string | null> {
  const stats = await lstatOrNull(target);
  if (stats === null || !stats.isFile()) {
    return null;
  }
  const content = await readFile(target);
  return `${sha256(content)}:${(stats.mode & 0o777).toString(8)}`;
}

async function realpathOrResolved(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch (cause) {
    const code = errorCode(cause);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      const parent = path.dirname(target);
      if (parent === target) {
        return target;
      }
      return path.join(await realpathOrResolved(parent), path.basename(target));
    }
    throw cause;
  }
}

function shellQuoted(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function renderShim(template: string, nodeExecutable: string, runDir: string): string {
  return template
    .replace(`'${NODE_PLACEHOLDER}'`, shellQuoted(nodeExecutable))
    .replace(`'${RUN_DIR_PLACEHOLDER}'`, shellQuoted(runDir));
}

function describeCause(cause: unknown): string {
  return cause instanceof Error ? cause.message : 'unknown error';
}

export class ExecutionCage implements RunCage {
  private readonly options: ExecutionCageOptions;
  private readonly runs = new Map<string, RunState>();
  private readonly stepBundles = new Map<string, Map<string, CompiledRunBundle>>();
  private readonly preparing = new Set<string>();

  constructor(options: ExecutionCageOptions) {
    this.options = options;
  }

  /** Which protection layers a harness runs under in this run, once `verifyHooksLayer` passed. */
  hooksLayer(runDir: string, harness: HarnessKind): HooksLayer | null {
    return this.runs.get(path.resolve(runDir))?.layers.get(harness) ?? null;
  }

  async prepare(input: {
    readonly runDir: string;
    readonly worktreePath: string;
    readonly workspaceRoot: string;
    readonly expectedEmail: string;
    readonly harnesses: readonly HarnessKind[];
    readonly runReadToken: string;
    readonly receipt: RunBundleReceipt;
  }): Promise<Result<Readonly<Record<HarnessKind, CageEnvironment>>>> {
    if (
      !path.isAbsolute(input.runDir) ||
      !path.isAbsolute(input.worktreePath) ||
      !path.isAbsolute(input.workspaceRoot)
    ) {
      return err(
        appError('validation_failed', 'The run, worktree and workspace paths must be absolute'),
      );
    }
    if (!EMAIL_PATTERN.test(input.expectedEmail)) {
      return err(appError('validation_failed', 'The expected email address is not usable'));
    }
    if (input.runReadToken.length === 0 || /[\0\r\n]/.test(input.runReadToken)) {
      return err(appError('validation_failed', 'The run read token is not usable'));
    }
    if (input.harnesses.length === 0) {
      return err(appError('validation_failed', 'At least one harness is required'));
    }
    const key = path.resolve(input.runDir);
    if (this.runs.has(key) || this.preparing.has(key)) {
      return err(precondition('The run directory is already prepared', 'already_prepared'));
    }
    this.preparing.add(key);
    try {
      return await this.prepareRun(key, input);
    } catch (cause) {
      return err(appError('unavailable', 'Could not prepare the execution cage', undefined, cause));
    } finally {
      this.preparing.delete(key);
    }
  }

  /** Records the bundle a step's `write` just sealed so `beforeStep` can verify hashes. */
  noteStepBundle(runDir: string, stepId: string, bundle: CompiledRunBundle): void {
    const key = path.resolve(runDir);
    let map = this.stepBundles.get(key);
    if (map === undefined) {
      map = new Map();
      this.stepBundles.set(key, map);
    }
    map.set(stepId, bundle);
  }

  async verifyHooksLayer(
    runDir: string,
    harness: HarnessKind,
    stepId: string,
  ): Promise<Result<void>> {
    const state = this.runs.get(path.resolve(runDir));
    if (state === undefined) {
      return err(invariant('The cage holds no state for this run', 'cage_state_lost'));
    }
    if (!STEP_ID_PATTERN.test(stepId)) {
      return err(appError('validation_failed', 'The step id is not well formed'));
    }
    if (!state.steps.has(stepId) || state.currentStep !== stepId) {
      return err(invariant('No step has been prepared for this run', 'step_not_prepared'));
    }
    if (!state.harnesses.has(harness)) {
      return err(
        precondition('The harness was not part of the prepared run', 'harness_not_prepared'),
      );
    }
    const binding = this.options.bindings[harness];
    try {
      const mismatch = await this.firstSealedMismatch(path.resolve(runDir), state);
      if (mismatch !== null) {
        return err(
          precondition('A sealed run file is missing or changed', 'sealed_file_changed', {
            path: mismatch,
          }),
        );
      }
      const policyMismatch = await this.firstPolicyMismatch(path.resolve(runDir), state);
      if (policyMismatch !== null) {
        return err(
          precondition('A step policy is missing or changed', 'policy_changed', {
            path: policyMismatch,
          }),
        );
      }
      if (binding.hookLayer === 'native') {
        const hooksConfig = `harness-mount/${harness}/hooks.json`;
        if (!state.sealed.has(hooksConfig)) {
          return err(
            precondition('The native hooks config is not part of the sealed run', 'hooks_missing', {
              path: hooksConfig,
            }),
          );
        }
        if (![...state.sealed.keys()].some((entry) => entry.startsWith('hooks/'))) {
          return err(precondition('The hook scripts are not in place', 'hooks_missing'));
        }
      }
    } catch (cause) {
      return err(
        precondition('The hooks layer could not be verified', 'verification_failed', {
          cause: describeCause(cause),
        }),
      );
    }
    state.layers.set(harness, binding.hookLayer);
    return ok(undefined);
  }

  async beforeStep(
    runDir: string,
    worktreePath: string,
    stepId: string,
  ): Promise<Result<CageSnapshot>> {
    const key = path.resolve(runDir);
    const state = this.runs.get(key);
    if (state === undefined) {
      return err(invariant('The cage holds no state for this run', 'cage_state_lost'));
    }
    if (!STEP_ID_PATTERN.test(stepId)) {
      return err(appError('validation_failed', 'The step id is not well formed'));
    }
    try {
      if ((await realpathOrResolved(worktreePath)) !== state.worktreePath) {
        return err(invariant('The worktree differs from the prepared one', 'worktree_mismatch'));
      }
      const policy = await this.readStepPolicy(key, state, stepId);
      if (!policy.ok) {
        return policy;
      }
      const recorded = state.steps.get(stepId);
      if (recorded !== undefined && recorded !== policy.value.sha256) {
        return err(
          invariant(
            'The policy of this step changed since it was first recorded',
            'policy_changed',
            {
              path: `steps/${stepId}/tool-policy.json`,
            },
          ),
        );
      }
      const bundle = this.stepBundles.get(key)?.get(stepId);
      if (bundle === undefined) {
        return err(
          precondition('The step bundle was not recorded before the step started', 'bundle_missing'),
        );
      }
      const hashes = await this.verifyStepBundleHashes(key, stepId, bundle);
      if (!hashes.ok) {
        return hashes;
      }
      const structure = await this.checkStepFiles(key, stepId);
      if (!structure.ok) {
        return structure;
      }
      const ignored = await this.worktreeStatus(state.worktreePath);
      if (!ignored.ok) {
        return ignored;
      }
      if (ignored.value.polluting.length > 0) {
        return err(
          precondition('The worktree holds files that steer the harness', 'worktree_polluted', {
            paths: ignored.value.polluting,
          }),
        );
      }
      const sections = await this.gitSections(state.worktreePath);
      if (!sections.ok) {
        return sections;
      }
      const written = await writeFileAtomic(path.join(key, 'current-step'), `${stepId}\n`, {
        mode: FILE_SEALED_MODE,
      });
      if (!written.ok) {
        return written;
      }
      state.steps.set(stepId, policy.value.sha256);
      state.currentStep = stepId;
      return ok({
        ignoredEntries: ignored.value.ignoredEntries,
        gitConfigSha256: sections.value.gitConfigSha256,
        hooksSha256: sections.value.hooksSha256,
      });
    } catch (cause) {
      return err(appError('unavailable', 'Could not prepare the step', undefined, cause));
    }
  }

  async afterStep(
    runDir: string,
    worktreePath: string,
    before: CageSnapshot,
  ): Promise<Result<void>> {
    const key = path.resolve(runDir);
    const state = this.runs.get(key);
    if (state === undefined) {
      return err(invariant('The cage holds no state for this run', 'cage_state_lost'));
    }
    try {
      const changed = await this.firstSealedMismatch(key, state);
      if (changed !== null) {
        return err(
          invariant('A sealed run file changed during the step', 'sealed_file_changed', {
            path: changed,
          }),
        );
      }
      const currentStep = await this.readCurrentStep(key);
      if (currentStep !== state.currentStep) {
        return err(
          invariant('The current-step file changed during the step', 'current_step_changed', {
            path: 'current-step',
          }),
        );
      }
      const policyMismatch = await this.firstPolicyMismatch(key, state);
      if (policyMismatch !== null) {
        return err(
          invariant('A step policy changed during the step', 'policy_changed', {
            path: policyMismatch,
          }),
        );
      }
      const sections = await this.gitSections(state.worktreePath);
      if (!sections.ok) {
        return sections;
      }
      if (sections.value.gitConfigSha256 !== before.gitConfigSha256) {
        return err(
          invariant(
            'The repository git configuration changed during the step',
            'git_config_changed',
            {
              path: 'git config',
            },
          ),
        );
      }
      if (sections.value.hooksSha256 !== before.hooksSha256) {
        return err(
          invariant('The repository git hooks changed during the step', 'git_hooks_changed', {
            path: 'git hooks',
          }),
        );
      }
      const status = await this.worktreeStatus(state.worktreePath);
      if (!status.ok) {
        return status;
      }
      const known = new Set(before.ignoredEntries);
      const added = status.value.polluting.filter((entry) => !known.has(entry));
      if (added.length > 0) {
        return err(
          invariant(
            'The step left files that steer the harness in the worktree',
            'worktree_polluted',
            {
              paths: added,
            },
          ),
        );
      }
      return ok(undefined);
    } catch (cause) {
      return err(appError('unavailable', 'Could not check the step', undefined, cause));
    }
  }

  release(runDir: string): void {
    const key = path.resolve(runDir);
    this.runs.delete(key);
    this.stepBundles.delete(key);
  }

  private async verifyStepBundleHashes(
    runDir: string,
    stepId: string,
    bundle: CompiledRunBundle,
  ): Promise<Result<void>> {
    for (const file of bundle.files) {
      const relative = file.path;
      const stepScoped =
        relative.startsWith(`context/${stepId}/`) || relative === `steps/${stepId}/tool-policy.json`;
      const runWide =
        relative === 'run-marker.json' ||
        relative === 'mcp.json' ||
        relative.startsWith('harness-mount/');
      if (!stepScoped && !runWide) {
        continue;
      }
      const target = path.join(runDir, relative);
      let content: string;
      try {
        content = await readFile(target, 'utf8');
      } catch {
        return err(
          invariant('A bundle file is missing on disk', 'bundle_tampered', { path: relative }),
        );
      }
      if (sha256(content) !== file.sha256) {
        return err(
          invariant('A bundle file changed after write', 'bundle_tampered', { path: relative }),
        );
      }
    }
    return ok(undefined);
  }

  private async prepareRun(
    runDir: string,
    input: {
      readonly worktreePath: string;
      readonly workspaceRoot: string;
      readonly expectedEmail: string;
      readonly harnesses: readonly HarnessKind[];
      readonly runReadToken: string;
      readonly receipt: RunBundleReceipt;
    },
  ): Promise<Result<Readonly<Record<HarnessKind, CageEnvironment>>>> {
    const { bindings, secrets } = this.options;
    const credentials = new Map<HarnessKind, { readonly name: string; readonly value: string }>();
    for (const harness of new Set(input.harnesses)) {
      const binding = bindings[harness];
      if (binding.authEnvName === null || binding.credentialKey === null) {
        return err(
          precondition(
            'The harness has no credential variable the cage can set',
            'harness_auth_unavailable',
            {
              harness,
            },
          ),
        );
      }
      const secret = await secrets.get(binding.credentialKey);
      if (!secret.ok) {
        return secret;
      }
      if (secret.value === null) {
        return err(
          precondition('The harness credential is not stored', 'harness_auth_unavailable', {
            harness,
          }),
        );
      }
      credentials.set(harness, { name: binding.authEnvName, value: secret.value.reveal() });
    }

    const worktreePath = await realpathOrResolved(input.worktreePath);
    const workspaceRoot = await realpathOrResolved(input.workspaceRoot);
    const receiptCheck = await this.checkReceipt(runDir, workspaceRoot, input.receipt);
    if (!receiptCheck.ok) {
      return receiptCheck;
    }
    const layout = await this.checkLayout(runDir);
    if (!layout.ok) {
      return layout;
    }

    const nodeExecutable = await realpathOrResolved(
      this.options.nodeExecutable ?? process.execPath,
    );
    const binaries: Record<string, string | null> = {};
    for (const name of GUARDED_COMMANDS) {
      binaries[name] = await findOnPath(name, FIXED_PATH_DIRECTORIES);
    }
    const toolchainPath = await this.discoverToolchain(runDir, worktreePath);
    const cacheEnv = {
      npm_config_cache: path.join(workspaceRoot, 'cache', 'npm'),
      PNPM_STORE_DIR: path.join(workspaceRoot, 'cache', 'pnpm-store'),
      YARN_CACHE_FOLDER: path.join(workspaceRoot, 'cache', 'yarn'),
    };
    for (const directory of Object.values(cacheEnv)) {
      await mkdir(directory, { recursive: true, mode: DIR_WRITE_MODE });
    }

    const shimsDir = path.join(runDir, 'shims');
    const hooksDir = path.join(runDir, 'hooks');
    const shimTemplate = await readFile(
      path.join(this.options.shimAssetDir, 'guard-shim.sh'),
      'utf8',
    );
    if (
      !shimTemplate.includes(`'${NODE_PLACEHOLDER}'`) ||
      !shimTemplate.includes(`'${RUN_DIR_PLACEHOLDER}'`)
    ) {
      return err(
        precondition('The guard shim template lacks its placeholders', 'shim_template_invalid'),
      );
    }
    const runWideFiles = input.receipt.paths.filter(
      (entry) => !entry.startsWith('context/') && !entry.startsWith('steps/'),
    );
    const shimFiles = [
      ...GUARDED_COMMANDS.map((name) => `shims/${name}`),
      ...SHIM_SUPPORT_FILES.map((name) => `shims/${name}`),
      'shims/shims.json',
      'shims/gitconfig',
    ];
    const hookFiles = HOOK_SCRIPTS.map((name) => `hooks/${name}`);
    const config = {
      binaries,
      toolchainPath,
      workspaceRoot,
      worktree: worktreePath,
      runDir,
      expectedEmail: input.expectedEmail,
      files: [...shimFiles, ...hookFiles, 'current-step', ...runWideFiles].map((entry) =>
        path.join(runDir, entry),
      ),
      protectedGlobs: [...PROTECTED_GLOBS],
      cacheEnv,
    };

    for (const name of GUARDED_COMMANDS) {
      const written = await writeFileAtomic(
        path.join(shimsDir, name),
        renderShim(shimTemplate, nodeExecutable, runDir),
        { mode: 0o755 },
      );
      if (!written.ok) {
        return written;
      }
    }
    for (const name of SHIM_SUPPORT_FILES) {
      const copied = await this.copyAsset(
        this.options.shimAssetDir,
        name,
        path.join(shimsDir, name),
      );
      if (!copied.ok) {
        return copied;
      }
    }
    for (const [name, content] of [
      ['shims.json', `${JSON.stringify(config, null, 2)}\n`],
      ['gitconfig', `[user]\n\temail = ${input.expectedEmail}\n`],
    ] as const) {
      const written = await writeFileAtomic(path.join(shimsDir, name), content, {
        mode: FILE_SEALED_MODE,
      });
      if (!written.ok) {
        return written;
      }
    }
    await mkdir(path.join(runDir, 'home', 'gh-empty'), { recursive: true, mode: DIR_WRITE_MODE });

    await mkdir(path.join(hooksDir, 'lib'), { recursive: true, mode: DIR_WRITE_MODE });
    for (const name of HOOK_SCRIPTS) {
      const copied = await this.copyAsset(
        this.options.hooksAssetDir,
        name,
        path.join(hooksDir, name),
      );
      if (!copied.ok) {
        return copied;
      }
      await chmod(path.join(hooksDir, name), FILE_SEALED_MODE);
    }
    for (const name of GUARDED_COMMANDS) {
      await chmod(path.join(shimsDir, name), EXECUTABLE_SEALED_MODE);
    }
    for (const name of SHIM_SUPPORT_FILES) {
      await chmod(path.join(shimsDir, name), FILE_SEALED_MODE);
    }
    await chmod(path.join(hooksDir, 'lib'), DIR_SEALED_MODE);
    await chmod(hooksDir, DIR_SEALED_MODE);
    await chmod(shimsDir, DIR_SEALED_MODE);

    const sealed = new Map<string, string>();
    for (const relative of [...runWideFiles, ...shimFiles, ...hookFiles]) {
      const fingerprint = await fileFingerprint(path.join(runDir, relative));
      if (fingerprint === null) {
        return err(
          precondition('A file of the sealed set is missing', 'sealed_file_missing', {
            path: relative,
          }),
        );
      }
      sealed.set(relative, fingerprint);
    }

    const fixedAndToolchain = [...FIXED_PATH_DIRECTORIES, ...toolchainPath].join(':');
    const passThrough: Record<string, string> = {};
    const parentEnv = this.options.parentEnv ?? process.env;
    for (const name of ['LANG', 'TERM']) {
      const value = parentEnv[name];
      if (typeof value === 'string') {
        passThrough[name] = value;
      }
    }
    const environments: Partial<Record<HarnessKind, CageEnvironment>> = {};
    for (const [harness, credential] of credentials) {
      environments[harness] = {
        env: {
          PATH: `${shimsDir}:${fixedAndToolchain}`,
          HOME: path.join(runDir, 'home'),
          TMPDIR: path.join(runDir, 'scratch'),
          AMBROSIO_RUN_DIR: runDir,
          [RUN_TOKEN_ENV_NAME]: input.runReadToken,
          ...cacheEnv,
          ...passThrough,
          [credential.name]: credential.value,
        },
        pathPrefix: shimsDir,
        allowedSecretKeys: [credential.name, RUN_TOKEN_ENV_NAME],
      };
    }
    this.runs.set(runDir, {
      worktreePath,
      workspaceRoot,
      sealed,
      harnesses: new Set(credentials.keys()),
      steps: new Map(),
      currentStep: null,
      layers: new Map(),
    });
    // The result type is keyed by every harness kind; only the requested ones are present.
    return ok(environments as Readonly<Record<HarnessKind, CageEnvironment>>);
  }

  private async copyAsset(sourceDir: string, name: string, target: string): Promise<Result<void>> {
    const content = await readFile(path.join(sourceDir, name));
    return writeFileAtomic(target, content, { mode: FILE_SEALED_MODE });
  }

  private async checkLayout(runDir: string): Promise<Result<void>> {
    const root = await lstatOrNull(runDir);
    if (root === null || !root.isDirectory() || root.isSymbolicLink()) {
      return err(precondition('The run directory does not exist', 'run_dir_missing'));
    }
    const shims = await lstatOrNull(path.join(runDir, 'shims'));
    if (shims === null || !shims.isDirectory() || shims.isSymbolicLink()) {
      return err(
        precondition(
          'The shim directory was not created by the bundle writer',
          'shims_dir_missing',
        ),
      );
    }
    if ((await readdir(path.join(runDir, 'shims'))).length > 0) {
      return err(precondition('The shim directory is not empty', 'shims_dir_not_empty'));
    }
    if ((await lstatOrNull(path.join(runDir, 'hooks'))) !== null) {
      return err(precondition('The hooks directory already exists', 'hooks_dir_exists'));
    }
    for (const name of ['home', 'scratch', 'logs']) {
      const stats = await lstatOrNull(path.join(runDir, name));
      if (stats === null || !stats.isDirectory() || stats.isSymbolicLink()) {
        return err(
          precondition('A working directory is missing', 'work_dir_missing', { path: name }),
        );
      }
    }
    return ok(undefined);
  }

  private async checkReceipt(
    runDir: string,
    workspaceRoot: string,
    receipt: RunBundleReceipt,
  ): Promise<Result<void>> {
    if (path.resolve(receipt.runDir) !== runDir) {
      return err(
        invariant('The bundle receipt names a different run directory', 'receipt_mismatch'),
      );
    }
    for (const relative of receipt.paths) {
      const segments = relative.split('/');
      if (
        relative.length === 0 ||
        relative.startsWith('/') ||
        segments.some((segment) => segment === '' || segment === '.' || segment === '..')
      ) {
        return err(
          invariant('The bundle receipt lists an unusable path', 'receipt_invalid', {
            path: relative,
          }),
        );
      }
      const stats = await lstatOrNull(path.join(runDir, relative));
      if (stats === null || !stats.isFile()) {
        return err(
          precondition('A file of the bundle receipt is missing', 'sealed_file_missing', {
            path: relative,
          }),
        );
      }
    }
    for (const relative of receipt.paths) {
      const match = /^steps\/([^/]+)\/tool-policy\.json$/.exec(relative);
      if (match === null) {
        continue;
      }
      const policy = await this.parsePolicyFile(path.join(runDir, relative), match[1] ?? '');
      if (!policy.ok) {
        return policy;
      }
      const roots = await this.checkWriteRoots(runDir, workspaceRoot, policy.value.policy);
      if (!roots.ok) {
        return roots;
      }
    }
    return ok(undefined);
  }

  /**
   * A write root is never the run directory, a parent of it, the workspace caches or any place
   * inside the run directory other than `scratch`, so a policy cannot name what the cage seals.
   */
  private async checkWriteRoots(
    runDir: string,
    workspaceRoot: string,
    policy: ToolPolicy,
  ): Promise<Result<void>> {
    const scratch = path.join(runDir, 'scratch');
    const caches = path.join(workspaceRoot, 'cache');
    for (const root of policy.writeRoots) {
      if (!path.isAbsolute(root)) {
        return err(
          invariant('A write root is not an absolute path', 'write_root_invalid', { root }),
        );
      }
      const resolved = await realpathOrResolved(root);
      const insideRun = isInside(runDir, resolved);
      const allowedInside = isInside(scratch, resolved);
      if (
        resolved === runDir ||
        isInside(resolved, runDir) ||
        (insideRun && !allowedInside) ||
        isInside(caches, resolved)
      ) {
        return err(
          invariant('A write root names a place the cage seals', 'write_root_sealed', { root }),
        );
      }
    }
    return ok(undefined);
  }

  private async parsePolicyFile(
    file: string,
    stepId: string,
  ): Promise<Result<{ readonly policy: ToolPolicy; readonly sha256: string }>> {
    let raw: Buffer;
    try {
      raw = await readFile(file);
    } catch {
      return err(precondition('The step policy is missing', 'policy_missing', { path: file }));
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      return err(invariant('The step policy is not valid JSON', 'policy_invalid'));
    }
    if (!Value.Check(ToolPolicy, parsed) || parsed.stepId !== stepId) {
      return err(invariant('The step policy does not match its schema or step', 'policy_invalid'));
    }
    for (const flag of FORBIDDEN_CLI_FLAGS) {
      if (!parsed.forbiddenFlags.includes(flag)) {
        return err(
          invariant(
            'The step policy does not forbid a flag that widens MCP access',
            'policy_invalid',
            { flag },
          ),
        );
      }
    }
    return ok({ policy: parsed, sha256: sha256(raw) });
  }

  private async readStepPolicy(
    runDir: string,
    state: RunState,
    stepId: string,
  ): Promise<Result<{ readonly policy: ToolPolicy; readonly sha256: string }>> {
    const file = path.join(runDir, 'steps', stepId, 'tool-policy.json');
    const parsed = await this.parsePolicyFile(file, stepId);
    if (!parsed.ok) {
      return parsed;
    }
    const roots = await this.checkWriteRoots(runDir, state.workspaceRoot, parsed.value.policy);
    if (!roots.ok) {
      return roots;
    }
    return parsed;
  }

  /** Step files are sealed by the bundle writer; the cage only refuses links and writable files. */
  private async checkStepFiles(runDir: string, stepId: string): Promise<Result<void>> {
    for (const top of ['context', 'steps']) {
      const directory = path.join(runDir, top, stepId);
      const stats = await lstatOrNull(directory);
      if (stats === null || !stats.isDirectory() || stats.isSymbolicLink()) {
        return err(
          precondition('A step directory is missing', 'step_files_missing', {
            path: `${top}/${stepId}`,
          }),
        );
      }
      if ((stats.mode & 0o222) !== 0) {
        return err(
          invariant('A step directory is not sealed', 'step_files_unsealed', {
            path: `${top}/${stepId}`,
          }),
        );
      }
      let files: readonly string[];
      try {
        files = await listFiles(directory);
      } catch {
        return err(
          invariant('A step directory holds a symbolic link', 'step_files_unsealed', {
            path: `${top}/${stepId}`,
          }),
        );
      }
      for (const name of files) {
        const fileStats = await lstat(path.join(directory, name));
        if ((fileStats.mode & 0o222) !== 0) {
          return err(
            invariant('A step file is not sealed', 'step_files_unsealed', {
              path: `${top}/${stepId}/${name}`,
            }),
          );
        }
      }
    }
    return ok(undefined);
  }

  private async firstSealedMismatch(runDir: string, state: RunState): Promise<string | null> {
    for (const [relative, expected] of state.sealed) {
      if ((await fileFingerprint(path.join(runDir, relative))) !== expected) {
        return relative;
      }
    }
    for (const directory of ['shims', 'hooks']) {
      const present = await listFiles(path.join(runDir, directory));
      for (const name of present) {
        if (!state.sealed.has(`${directory}/${name}`)) {
          return `${directory}/${name}`;
        }
      }
    }
    return null;
  }

  private async firstPolicyMismatch(runDir: string, state: RunState): Promise<string | null> {
    for (const [stepId, expected] of state.steps) {
      const relative = `steps/${stepId}/tool-policy.json`;
      const fingerprint = await fileFingerprint(path.join(runDir, relative));
      if (fingerprint === null || fingerprint.split(':')[0] !== expected) {
        return relative;
      }
    }
    return null;
  }

  private async readCurrentStep(runDir: string): Promise<string | null> {
    try {
      return (await readFile(path.join(runDir, 'current-step'), 'utf8')).trim();
    } catch {
      return null;
    }
  }

  private async worktreeStatus(
    worktreePath: string,
  ): Promise<
    Result<{ readonly polluting: readonly string[]; readonly ignoredEntries: readonly string[] }>
  > {
    if ((await lstatOrNull(path.join(worktreePath, '.ambrosio'))) !== null) {
      return err(
        precondition('The worktree holds a run directory', 'worktree_polluted', {
          paths: ['.ambrosio'],
        }),
      );
    }
    const report = await this.options.probe.porcelainIgnored(worktreePath);
    if (!report.ok) {
      return err(precondition('The worktree status could not be read', 'probe_failed'));
    }
    return ok({
      polluting: report.value.polluting,
      ignoredEntries: report.value.entries
        .filter((entry) => entry.status === '!!' || entry.status === '??')
        .map((entry) => entry.path),
    });
  }

  /**
   * Hashes of the repository configuration and the hooks of its common git directory, which the
   * parent compares across a step; the child may run git inside the worktree.
   */
  private async gitSections(worktreePath: string): Promise<Result<GitSections>> {
    const located = await this.options.git({
      cwd: worktreePath,
      args: ['rev-parse', '--git-common-dir'],
    });
    if (!located.ok) {
      return err(precondition('The git directory could not be located', 'probe_failed'));
    }
    const result: HardenedGitResult = located.value;
    const raw = result.stdout.trim();
    if (result.exitCode !== 0 || raw.length === 0) {
      return err(precondition('The git directory could not be located', 'probe_failed'));
    }
    const commonDir = path.isAbsolute(raw) ? raw : path.join(worktreePath, raw);
    const config = await fileFingerprintContent(path.join(commonDir, 'config'));
    const hooksDir = path.join(commonDir, 'hooks');
    const hooks = createHash('sha256');
    const stats = await lstatOrNull(hooksDir);
    if (stats !== null && stats.isDirectory()) {
      for (const name of await listFiles(hooksDir)) {
        hooks.update(`${name}\0${sha256(await readFile(path.join(hooksDir, name)))}\0`);
      }
    }
    return ok({ gitConfigSha256: config, hooksSha256: hooks.digest('hex') });
  }

  private async discoverToolchain(runDir: string, worktreePath: string): Promise<string[]> {
    const parentPath = this.options.parentPath ?? process.env['PATH'] ?? '';
    const search = parentPath.split(path.delimiter).filter((entry) => path.isAbsolute(entry));
    const directories: string[] = [];
    for (const name of TOOLCHAIN_COMMANDS) {
      const found = await findOnPath(name, search);
      if (found === null) {
        continue;
      }
      const directory = await realpathOrResolved(path.dirname(found));
      if (
        isInside(runDir, directory) ||
        isInside(worktreePath, directory) ||
        FIXED_PATH_DIRECTORIES.includes(directory) ||
        directories.includes(directory)
      ) {
        continue;
      }
      directories.push(directory);
    }
    return directories;
  }
}

async function fileFingerprintContent(target: string): Promise<string> {
  const stats = await lstatOrNull(target);
  if (stats === null || !stats.isFile()) {
    return sha256('absent');
  }
  return sha256(await readFile(target));
}
