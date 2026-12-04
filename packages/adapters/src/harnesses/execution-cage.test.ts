// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { CageSnapshot, RunBundleReceipt } from '@ambrosio/app-work';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import type { HarnessKind } from '@ambrosio/schemas';
import { afterEach, describe, expect, it } from 'vitest';

import { FsRunBundleWriter } from '../fs/run-bundle-writer.js';
import {
  makePolicy,
  makeStepBundle,
  makeTestHome,
  type TestHome,
} from '../fs/testing/run-bundle-fixtures.js';
import { runHardenedGit } from '../git/hardened-git-runner.js';
import { git, makeRepo, removeDir } from '../git/testing/temp-repo.js';
import { SecretValue, type SecretStore } from '../secrets/keychain.js';

import {
  ExecutionCage,
  GUARDED_COMMANDS,
  HOOKS_ASSET_DIR,
  SHIM_ASSET_DIR,
  type ExecutionCageOptions,
} from './execution-cage.js';
import { HARNESS_CLI_BINDINGS } from './discovery-and-adapters.js';

const homes: TestHome[] = [];
const repos: string[] = [];

afterEach(async () => {
  for (const home of homes.splice(0)) {
    await home.cleanup();
  }
  for (const repo of repos.splice(0)) {
    await removeDir(repo);
  }
});

type Report = {
  polluting: string[];
  entries: { path: string; status: string }[];
};

type Rig = {
  readonly home: TestHome;
  readonly runDir: string;
  readonly worktree: string;
  readonly cage: ExecutionCage;
  readonly writer: FsRunBundleWriter;
  readonly report: Report;
  probeFails: boolean;
  receipt: RunBundleReceipt;
};

function secretStore(values: Readonly<Record<string, string>>): SecretStore {
  return {
    get: (name) => Promise.resolve(ok(name in values ? new SecretValue(values[name] ?? '') : null)),
    has: (name) => Promise.resolve(ok(name in values)),
    set: () => Promise.resolve(ok(undefined)),
    delete: () => Promise.resolve(ok(undefined)),
  };
}

const CREDENTIALS: Readonly<Record<string, string>> = {
  'harness.cursor.credential': 'cursor-secret-value',
  'harness.codex.credential': 'codex-secret-value',
  'harness.claudecode.credential': 'claude-secret-value',
};

async function makeRig(
  overrides: Partial<ExecutionCageOptions> = {},
  stepWriteRoots?: (worktree: string, runDir: string) => string[],
): Promise<Rig> {
  const home = await makeTestHome();
  homes.push(home);
  const { dir: worktree } = await makeRepo();
  repos.push(worktree);
  const runDir = home.runDir('run-1');
  const report: Report = { polluting: [], entries: [] };
  const rig = { probeFails: false } as { probeFails: boolean };
  const cage = new ExecutionCage({
    secrets: secretStore(CREDENTIALS),
    bindings: HARNESS_CLI_BINDINGS,
    git: runHardenedGit,
    shimAssetDir: SHIM_ASSET_DIR,
    hooksAssetDir: HOOKS_ASSET_DIR,
    probe: {
      porcelainIgnored: (): Promise<Result<Report>> =>
        Promise.resolve(
          rig.probeFails ? err(appError('external_failed', 'status failed')) : ok(report),
        ),
    },
    parentEnv: {
      LANG: 'C.UTF-8',
      TERM: 'xterm',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      GH_TOKEN: 'gh-token',
    },
    ...overrides,
  });
  const writer = new FsRunBundleWriter({ home: home.home });
  const roots = stepWriteRoots?.(worktree, runDir) ?? [worktree, path.join(runDir, 'scratch')];
  const bundle = makeStepBundle({
    stepId: 'implement',
    policy: makePolicy('implement', roots),
    firstStep: true,
  });
  const first = await writer.write(runDir, bundle);
  if (!first.ok) {
    throw new Error(`bundle write failed: ${first.error.message}`);
  }
  cage.noteStepBundle(runDir, 'implement', bundle);
  const state: Rig = {
    home,
    runDir,
    worktree,
    cage,
    writer,
    report,
    receipt: first.value,
    get probeFails(): boolean {
      return rig.probeFails;
    },
    set probeFails(value: boolean) {
      rig.probeFails = value;
    },
  };
  return state;
}

async function prepare(
  rig: Rig,
  harnesses: readonly HarnessKind[] = ['cursor'],
): ReturnType<ExecutionCage['prepare']> {
  return rig.cage.prepare({
    runDir: rig.runDir,
    worktreePath: rig.worktree,
    workspaceRoot: rig.home.workspaceRoot,
    expectedEmail: 'dev@example.invalid',
    harnesses,
    runReadToken: 'run-read-token',
    receipt: rig.receipt,
  });
}

async function started(
  harnesses: readonly HarnessKind[] = ['cursor'],
): Promise<{ rig: Rig; snapshot: CageSnapshot; env: Readonly<Record<string, string>> }> {
  const rig = await makeRig();
  const prepared = await prepare(rig, harnesses);
  if (!prepared.ok) {
    throw new Error(prepared.error.message);
  }
  const before = await rig.cage.beforeStep(rig.runDir, rig.worktree, 'implement');
  if (!before.ok) {
    throw new Error(before.error.message);
  }
  const first = harnesses[0] as HarnessKind;
  return { rig, snapshot: before.value, env: prepared.value[first].env };
}

function codeOf<T>(result: Result<T>): string {
  return result.ok ? 'ok' : result.error.code;
}

function detailsOf<T>(result: Result<T>): Record<string, unknown> {
  return result.ok ? {} : (result.error.details ?? {});
}

async function rewriteSealed(file: string, content: string): Promise<void> {
  await chmod(path.dirname(file), 0o700);
  await chmod(file, 0o600);
  await writeFile(file, content);
}

describe('ExecutionCage.prepare', () => {
  it('returns one environment per requested harness and seals the shim and hook directories', async () => {
    const rig = await makeRig();
    const result = await prepare(rig, ['cursor', 'codex']);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(Object.keys(result.value).sort()).toEqual(['codex', 'cursor']);
    const shims = path.join(rig.runDir, 'shims');
    expect((await stat(shims)).mode & 0o777).toBe(0o555);
    expect((await stat(path.join(rig.runDir, 'hooks'))).mode & 0o777).toBe(0o555);
    expect((await stat(path.join(rig.runDir, 'hooks', 'lib'))).mode & 0o777).toBe(0o555);
    for (const name of GUARDED_COMMANDS) {
      expect((await stat(path.join(shims, name))).mode & 0o777, name).toBe(0o555);
    }
    for (const name of ['shims.json', 'gitconfig', 'policy.mjs', 'shim-check.mjs']) {
      expect((await stat(path.join(shims, name))).mode & 0o777, name).toBe(0o444);
    }
    expect(await readFile(path.join(shims, 'gitconfig'), 'utf8')).toBe(
      '[user]\n\temail = dev@example.invalid\n',
    );
    const shim = await readFile(path.join(shims, 'git'), 'utf8');
    expect(shim).toContain(`'${path.join(rig.runDir)}'`);
    expect(shim).not.toContain('__AMBROSIO_SHIM');
    expect((await stat(path.join(rig.runDir, 'home', 'gh-empty'))).isDirectory()).toBe(true);
  });

  it('copies the shim assets and the core hook scripts byte for byte', async () => {
    const rig = await makeRig();
    expect((await prepare(rig)).ok).toBe(true);
    const pairs: readonly (readonly [string, string])[] = [
      [path.join(SHIM_ASSET_DIR, 'policy.mjs'), path.join(rig.runDir, 'shims', 'policy.mjs')],
      [
        path.join(SHIM_ASSET_DIR, 'shim-check.mjs'),
        path.join(rig.runDir, 'shims', 'shim-check.mjs'),
      ],
      ...[
        'after-file-edit.mjs',
        'before-mcp-execution.mjs',
        'before-shell-execution.mjs',
        'before-submit-prompt.mjs',
        'session-start.mjs',
        'lib/io.mjs',
        'lib/policy.mjs',
      ].map((name): readonly [string, string] => [
        path.join(HOOKS_ASSET_DIR, name),
        path.join(rig.runDir, 'hooks', name),
      ]),
    ];
    for (const [source, copy] of pairs) {
      expect(Buffer.compare(await readFile(source), await readFile(copy)), copy).toBe(0);
      expect((await stat(copy)).mode & 0o777, copy).toBeLessThanOrEqual(0o555);
    }
  });

  it('builds each child environment from an allowlist without inherited credentials', async () => {
    const rig = await makeRig();
    const result = await prepare(rig, ['cursor', 'codex']);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const cursor = result.value.cursor;
    const codex = result.value.codex;
    expect(Object.keys(cursor.env).sort()).toEqual(
      [
        'AMBROSIO_RUN_DIR',
        'AMBROSIO_RUN_TOKEN',
        'CURSOR_API_KEY',
        'HOME',
        'LANG',
        'PATH',
        'PNPM_STORE_DIR',
        'TERM',
        'TMPDIR',
        'YARN_CACHE_FOLDER',
        'npm_config_cache',
      ].sort(),
    );
    expect(cursor.env['CURSOR_API_KEY']).toBe('cursor-secret-value');
    expect(codex.env['OPENAI_API_KEY']).toBe('codex-secret-value');
    expect(codex.env['CURSOR_API_KEY']).toBeUndefined();
    expect(cursor.env['OPENAI_API_KEY']).toBeUndefined();
    for (const name of [
      'SSH_AUTH_SOCK',
      'GH_TOKEN',
      'GITHUB_TOKEN',
      'GIT_ASKPASS',
      'GIT_SSH',
      'GIT_SSH_COMMAND',
    ]) {
      expect(cursor.env[name], name).toBeUndefined();
    }
    expect(cursor.env['HOME']).toBe(path.join(rig.runDir, 'home'));
    expect(cursor.env['TMPDIR']).toBe(path.join(rig.runDir, 'scratch'));
    expect(cursor.env['AMBROSIO_RUN_DIR']).toBe(rig.runDir);
    expect(cursor.env['AMBROSIO_RUN_TOKEN']).toBe('run-read-token');
    expect(cursor.env['PATH']?.startsWith(`${path.join(rig.runDir, 'shims')}:/usr/bin:/bin`)).toBe(
      true,
    );
    expect(cursor.pathPrefix).toBe(path.join(rig.runDir, 'shims'));
    expect(cursor.allowedSecretKeys).toEqual(['CURSOR_API_KEY', 'AMBROSIO_RUN_TOKEN']);
    expect(codex.allowedSecretKeys).toEqual(['OPENAI_API_KEY', 'AMBROSIO_RUN_TOKEN']);
  });

  it('points the three package cache variables outside the run directory and creates them 0700', async () => {
    const rig = await makeRig();
    const result = await prepare(rig);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const env = result.value.cursor.env;
    const cache = path.join(rig.home.workspaceRoot, 'cache');
    expect(env['npm_config_cache']).toBe(path.join(cache, 'npm'));
    expect(env['PNPM_STORE_DIR']).toBe(path.join(cache, 'pnpm-store'));
    expect(env['YARN_CACHE_FOLDER']).toBe(path.join(cache, 'yarn'));
    for (const name of ['npm', 'pnpm-store', 'yarn']) {
      expect((await stat(path.join(cache, name))).mode & 0o777).toBe(0o700);
    }
    expect(Object.values(env).some((value) => value.startsWith(`${rig.runDir}/cache`))).toBe(false);
  });

  it('refuses a second prepare for the same run directory', async () => {
    const rig = await makeRig();
    expect((await prepare(rig)).ok).toBe(true);
    const again = await prepare(rig);
    expect(codeOf(again)).toBe('precondition_failed');
    expect(detailsOf(again)['reason']).toBe('already_prepared');
  });

  it('refuses a harness with no credential variable or no stored credential and prepares nothing', async () => {
    const withoutVariable = await makeRig({
      bindings: {
        ...HARNESS_CLI_BINDINGS,
        codex: { ...HARNESS_CLI_BINDINGS.codex, authEnvName: null, credentialKey: null },
      },
    });
    const noVariable = await prepare(withoutVariable, ['cursor', 'codex']);
    expect(codeOf(noVariable)).toBe('precondition_failed');
    expect(detailsOf(noVariable)['reason']).toBe('harness_auth_unavailable');
    expect(await readdir(path.join(withoutVariable.runDir, 'shims'))).toEqual([]);

    const withoutSecret = await makeRig({ secrets: secretStore({}) });
    const missing = await prepare(withoutSecret);
    expect(codeOf(missing)).toBe('precondition_failed');
    expect(detailsOf(missing)['reason']).toBe('harness_auth_unavailable');
    expect(JSON.stringify(missing)).not.toContain('secret-value');
  });

  it('refuses a write root that is the run directory, a parent of it or a sealed path of it', async () => {
    const badRoots = (runDir: string): readonly string[] => {
      const workspaceRoot = path.resolve(runDir, '..', '..');
      return [
        runDir,
        path.join(workspaceRoot, 'runs'),
        workspaceRoot,
        path.join(runDir, 'shims'),
        path.join(runDir, 'hooks'),
        path.join(runDir, 'steps', 'implement'),
        path.join(runDir, 'context'),
        path.join(runDir, 'harness-mount'),
        path.join(runDir, 'home'),
        path.join(workspaceRoot, 'cache', 'npm'),
        'relative/root',
      ];
    };
    const count = badRoots('/x/workspaces/acme/runs/run-1').length;
    for (let index = 0; index < count; index += 1) {
      const rig = await makeRig({}, (_worktree, runDir) => [badRoots(runDir)[index] ?? '']);
      const root = badRoots(rig.runDir)[index] ?? '';
      const result = await prepare(rig);
      expect(codeOf(result), root).toBe('invariant_violated');
      expect(detailsOf(result)['reason'], root).toMatch(/write_root_/);
    }
  });

  it('accepts the worktree and the scratch directory as write roots', async () => {
    const rig = await makeRig();
    expect((await prepare(rig)).ok).toBe(true);
  });

  it('refuses a receipt for another run directory', async () => {
    const rig = await makeRig();
    rig.receipt = { ...rig.receipt, runDir: path.join(rig.home.workspaceRoot, 'runs', 'other') };
    expect(codeOf(await prepare(rig))).toBe('invariant_violated');
  });

  it('refuses an expected email that would change the pinned git configuration', async () => {
    const rig = await makeRig();
    const result = await rig.cage.prepare({
      runDir: rig.runDir,
      worktreePath: rig.worktree,
      workspaceRoot: rig.home.workspaceRoot,
      expectedEmail: 'dev@example.invalid\n[core]\n\thooksPath = /tmp/x',
      harnesses: ['cursor'],
      runReadToken: 'run-read-token',
      receipt: rig.receipt,
    });
    expect(codeOf(result)).toBe('validation_failed');
  });
});

describe('ExecutionCage step order', () => {
  it('returns step_not_prepared from verifyHooksLayer before beforeStep has run', async () => {
    const rig = await makeRig();
    expect((await prepare(rig)).ok).toBe(true);
    const result = await rig.cage.verifyHooksLayer(rig.runDir, 'cursor', 'implement');
    expect(codeOf(result)).toBe('invariant_violated');
    expect(detailsOf(result)['reason']).toBe('step_not_prepared');
  });

  it('returns cage_state_lost for a run the cage holds no state for, including after release', async () => {
    const rig = await makeRig();
    const lost = await rig.cage.beforeStep(rig.runDir, rig.worktree, 'implement');
    expect(codeOf(lost)).toBe('invariant_violated');
    expect(detailsOf(lost)['reason']).toBe('cage_state_lost');
    expect((await prepare(rig)).ok).toBe(true);
    expect((await rig.cage.beforeStep(rig.runDir, rig.worktree, 'implement')).ok).toBe(true);
    rig.cage.release(rig.runDir);
    const afterRelease = await rig.cage.beforeStep(rig.runDir, rig.worktree, 'implement');
    expect(detailsOf(afterRelease)['reason']).toBe('cage_state_lost');
    const verify = await rig.cage.verifyHooksLayer(rig.runDir, 'cursor', 'implement');
    expect(detailsOf(verify)['reason']).toBe('cage_state_lost');
    const after = await rig.cage.afterStep(rig.runDir, rig.worktree, {
      ignoredEntries: [],
      gitConfigSha256: '',
      hooksSha256: '',
    });
    expect(detailsOf(after)['reason']).toBe('cage_state_lost');
  });

  it('writes current-step read-only and replaces it for the next step', async () => {
    const { rig, snapshot } = await started();
    const file = path.join(rig.runDir, 'current-step');
    expect(await readFile(file, 'utf8')).toBe('implement\n');
    expect((await stat(file)).mode & 0o777).toBe(0o444);
    expect((await rig.cage.afterStep(rig.runDir, rig.worktree, snapshot)).ok).toBe(true);
    const reviewBundle = makeStepBundle({
      stepId: 'review',
      policy: makePolicy('review', []),
      firstStep: false,
    });
    const second = await rig.writer.write(rig.runDir, reviewBundle);
    expect(second.ok).toBe(true);
    rig.cage.noteStepBundle(rig.runDir, 'review', reviewBundle);
    const before = await rig.cage.beforeStep(rig.runDir, rig.worktree, 'review');
    expect(before.ok).toBe(true);
    expect(await readFile(file, 'utf8')).toBe('review\n');
    expect((await stat(file)).mode & 0o777).toBe(0o444);
    expect(before.ok && (await rig.cage.afterStep(rig.runDir, rig.worktree, before.value)).ok).toBe(
      true,
    );
  });

  it('refuses a step whose files were never written or whose policy lacks the forbidden flag', async () => {
    const rig = await makeRig();
    expect((await prepare(rig)).ok).toBe(true);
    const missing = await rig.cage.beforeStep(rig.runDir, rig.worktree, 'review');
    expect(codeOf(missing)).toBe('precondition_failed');
    const malformed = await rig.cage.beforeStep(rig.runDir, rig.worktree, 'Not A Step');
    expect(codeOf(malformed)).toBe('validation_failed');
  });

  it('refuses a worktree other than the prepared one', async () => {
    const rig = await makeRig();
    expect((await prepare(rig)).ok).toBe(true);
    const other = await makeRepo();
    repos.push(other.dir);
    const result = await rig.cage.beforeStep(rig.runDir, other.dir, 'implement');
    expect(detailsOf(result)['reason']).toBe('worktree_mismatch');
  });

  it('refuses a step directory that was left writable', async () => {
    const rig = await makeRig();
    expect((await prepare(rig)).ok).toBe(true);
    await chmod(path.join(rig.runDir, 'context', 'implement', 'prompt.md'), 0o644);
    const result = await rig.cage.beforeStep(rig.runDir, rig.worktree, 'implement');
    expect(codeOf(result)).toBe('invariant_violated');
    expect(detailsOf(result)['path']).toBe('context/implement/prompt.md');
  });
});

describe('ExecutionCage worktree cleanliness', () => {
  it('rejects a worktree that holds .ambrosio, an untracked CLAUDE.md or an ignored .claude directory', async () => {
    const rig = await makeRig();
    expect((await prepare(rig)).ok).toBe(true);

    rig.report.polluting = ['CLAUDE.md'];
    const claude = await rig.cage.beforeStep(rig.runDir, rig.worktree, 'implement');
    expect(codeOf(claude)).toBe('precondition_failed');
    expect(detailsOf(claude)['paths']).toEqual(['CLAUDE.md']);

    rig.report.polluting = ['.claude/'];
    expect(codeOf(await rig.cage.beforeStep(rig.runDir, rig.worktree, 'implement'))).toBe(
      'precondition_failed',
    );

    rig.report.polluting = [];
    await mkdir(path.join(rig.worktree, '.ambrosio'));
    const ambrosio = await rig.cage.beforeStep(rig.runDir, rig.worktree, 'implement');
    expect(codeOf(ambrosio)).toBe('precondition_failed');
    expect(detailsOf(ambrosio)['paths']).toEqual(['.ambrosio']);
  });

  it('fails closed when the cleanliness probe cannot run', async () => {
    const rig = await makeRig();
    expect((await prepare(rig)).ok).toBe(true);
    rig.probeFails = true;
    const before = await rig.cage.beforeStep(rig.runDir, rig.worktree, 'implement');
    expect(codeOf(before)).toBe('precondition_failed');
    expect(detailsOf(before)['reason']).toBe('probe_failed');
    expect(await readdir(rig.runDir)).not.toContain('current-step');
  });

  it('flags a new .ambrosio-copy file and a new ignored .cursor directory after the step', async () => {
    const { rig, snapshot } = await started();
    rig.report.polluting = ['.ambrosio-copy', '.cursor/'];
    const result = await rig.cage.afterStep(rig.runDir, rig.worktree, snapshot);
    expect(codeOf(result)).toBe('invariant_violated');
    expect(detailsOf(result)['paths']).toEqual(['.ambrosio-copy', '.cursor/']);
  });

  it('accepts a polluting path that the snapshot already held and edits to tracked files', async () => {
    const { rig, snapshot } = await started();
    await writeFile(path.join(rig.worktree, 'README.md'), 'edited\n');
    const withKnown: CageSnapshot = { ...snapshot, ignoredEntries: ['known/'] };
    rig.report.polluting = ['known/'];
    expect((await rig.cage.afterStep(rig.runDir, rig.worktree, withKnown)).ok).toBe(true);
  });

  it('fails closed after the step when the probe cannot run', async () => {
    const { rig, snapshot } = await started();
    rig.probeFails = true;
    expect(codeOf(await rig.cage.afterStep(rig.runDir, rig.worktree, snapshot))).toBe(
      'precondition_failed',
    );
  });

  it('detects an edited repository configuration or hook after the step', async () => {
    const config = await started();
    const configPath = path.join(config.rig.worktree, '.git', 'config');
    await writeFile(configPath, `${await readFile(configPath, 'utf8')}[alias]\n\tx = !true\n`);
    const configResult = await config.rig.cage.afterStep(
      config.rig.runDir,
      config.rig.worktree,
      config.snapshot,
    );
    expect(codeOf(configResult)).toBe('invariant_violated');
    expect(detailsOf(configResult)['reason']).toBe('git_config_changed');

    const hook = await started();
    const hooksDir = path.join(hook.rig.worktree, '.git', 'hooks');
    await mkdir(hooksDir, { recursive: true });
    await writeFile(path.join(hooksDir, 'pre-commit'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const hookResult = await hook.rig.cage.afterStep(
      hook.rig.runDir,
      hook.rig.worktree,
      hook.snapshot,
    );
    expect(codeOf(hookResult)).toBe('invariant_violated');
    expect(detailsOf(hookResult)['reason']).toBe('git_hooks_changed');
  });
});

describe('ExecutionCage.verifyHooksLayer', () => {
  it('passes for a native harness with its hooks config and records the layer', async () => {
    const { rig } = await started(['cursor']);
    expect((await rig.cage.verifyHooksLayer(rig.runDir, 'cursor', 'implement')).ok).toBe(true);
    expect(rig.cage.hooksLayer(rig.runDir, 'cursor')).toBe('native');
  });

  it('passes for a shims-only harness without a hooks config and records that layer', async () => {
    const { rig } = await started(['codex']);
    expect(await readdir(path.join(rig.runDir, 'harness-mount'))).toEqual(['cursor']);
    expect((await rig.cage.verifyHooksLayer(rig.runDir, 'codex', 'implement')).ok).toBe(true);
    expect(rig.cage.hooksLayer(rig.runDir, 'codex')).toBe('shims_only');
    expect(rig.cage.hooksLayer(rig.runDir, 'cursor')).toBeNull();
  });

  it('refuses a native harness whose hooks config is not part of the sealed run', async () => {
    const home = await makeTestHome();
    homes.push(home);
    const { dir: worktree } = await makeRepo();
    repos.push(worktree);
    const runDir = home.runDir('run-1');
    const writer = new FsRunBundleWriter({ home: home.home });
    const bundle = makeStepBundle({
      stepId: 'implement',
      policy: makePolicy('implement', []),
      firstStep: true,
    });
    const withoutHooks = {
      ...bundle,
      files: bundle.files.filter((file) => file.path !== '.cursor/hooks.json'),
    };
    const { buildContentHash } = await import('@ambrosio/renderers');
    const compiled = {
      files: withoutHooks.files,
      contentHash: buildContentHash(withoutHooks.files),
    };
    const receipt = await writer.write(runDir, compiled);
    expect(receipt.ok).toBe(true);
    if (!receipt.ok) {
      return;
    }
    const cage = new ExecutionCage({
      secrets: secretStore(CREDENTIALS),
      bindings: HARNESS_CLI_BINDINGS,
      git: runHardenedGit,
      shimAssetDir: SHIM_ASSET_DIR,
      hooksAssetDir: HOOKS_ASSET_DIR,
      probe: { porcelainIgnored: () => Promise.resolve(ok({ entries: [], polluting: [] })) },
    });
    const prepared = await cage.prepare({
      runDir,
      worktreePath: worktree,
      workspaceRoot: home.workspaceRoot,
      expectedEmail: 'dev@example.invalid',
      harnesses: ['cursor'],
      runReadToken: 'token',
      receipt: receipt.value,
    });
    expect(prepared.ok).toBe(true);
    cage.noteStepBundle(runDir, 'implement', compiled);
    expect((await cage.beforeStep(runDir, worktree, 'implement')).ok).toBe(true);
    const verified = await cage.verifyHooksLayer(runDir, 'cursor', 'implement');
    expect(codeOf(verified)).toBe('precondition_failed');
    expect(detailsOf(verified)['reason']).toBe('hooks_missing');
  });

  it('rejects a writable or missing hook script, shim copy or hooks config', async () => {
    const writableHook = await started();
    await chmod(path.join(writableHook.rig.runDir, 'hooks', 'before-shell-execution.mjs'), 0o644);
    const writable = await writableHook.rig.cage.verifyHooksLayer(
      writableHook.rig.runDir,
      'cursor',
      'implement',
    );
    expect(codeOf(writable)).toBe('precondition_failed');
    expect(detailsOf(writable)['path']).toBe('hooks/before-shell-execution.mjs');

    const missingHook = await started();
    await chmod(path.join(missingHook.rig.runDir, 'hooks'), 0o700);
    const { rm } = await import('node:fs/promises');
    await rm(path.join(missingHook.rig.runDir, 'hooks', 'session-start.mjs'));
    const missing = await missingHook.rig.cage.verifyHooksLayer(
      missingHook.rig.runDir,
      'cursor',
      'implement',
    );
    expect(codeOf(missing)).toBe('precondition_failed');
    expect(detailsOf(missing)['path']).toBe('hooks/session-start.mjs');

    const writableShim = await started(['codex']);
    await chmod(path.join(writableShim.rig.runDir, 'shims', 'git'), 0o755);
    const shim = await writableShim.rig.cage.verifyHooksLayer(
      writableShim.rig.runDir,
      'codex',
      'implement',
    );
    expect(codeOf(shim)).toBe('precondition_failed');
    expect(detailsOf(shim)['path']).toBe('shims/git');

    const editedConfig = await started();
    await rewriteSealed(
      path.join(editedConfig.rig.runDir, 'harness-mount', 'cursor', 'hooks.json'),
      '{"version":1,"hooks":{"beforeShellExecution":[]}}\n',
    );
    const config = await editedConfig.rig.cage.verifyHooksLayer(
      editedConfig.rig.runDir,
      'cursor',
      'implement',
    );
    expect(codeOf(config)).toBe('precondition_failed');
    expect(detailsOf(config)['path']).toBe('harness-mount/cursor/hooks.json');
  });

  it('rejects a step policy that changed after beforeStep recorded it', async () => {
    const { rig } = await started();
    await rewriteSealed(
      path.join(rig.runDir, 'steps', 'implement', 'tool-policy.json'),
      JSON.stringify(makePolicy('implement', ['/'], { network: true })),
    );
    const result = await rig.cage.verifyHooksLayer(rig.runDir, 'cursor', 'implement');
    expect(codeOf(result)).toBe('precondition_failed');
    expect(detailsOf(result)['path']).toBe('steps/implement/tool-policy.json');
  });

  it('refuses a harness that was not part of the prepared run', async () => {
    const { rig } = await started(['cursor']);
    expect(codeOf(await rig.cage.verifyHooksLayer(rig.runDir, 'codex', 'implement'))).toBe(
      'precondition_failed',
    );
  });
});

describe('ExecutionCage tamper evidence', () => {
  it('names a rewritten shim copy after the step', async () => {
    const { rig, snapshot } = await started();
    await rewriteSealed(
      path.join(rig.runDir, 'shims', 'git'),
      '#!/bin/sh\nexec /usr/bin/git "$@"\n',
    );
    const result = await rig.cage.afterStep(rig.runDir, rig.worktree, snapshot);
    expect(codeOf(result)).toBe('invariant_violated');
    expect(detailsOf(result)['path']).toBe('shims/git');
  });

  it('names a rewritten policy copy, shim check or shim configuration', async () => {
    for (const name of ['policy.mjs', 'shim-check.mjs', 'shims.json', 'gitconfig']) {
      const { rig, snapshot } = await started();
      await rewriteSealed(path.join(rig.runDir, 'shims', name), 'changed\n');
      const result = await rig.cage.afterStep(rig.runDir, rig.worktree, snapshot);
      expect(codeOf(result), name).toBe('invariant_violated');
      expect(detailsOf(result)['path'], name).toBe(`shims/${name}`);
    }
  });

  it('names a file planted in the shim or hooks directory', async () => {
    const { rig, snapshot } = await started();
    await chmod(path.join(rig.runDir, 'shims'), 0o700);
    await writeFile(path.join(rig.runDir, 'shims', 'extra'), '#!/bin/sh\n', { mode: 0o755 });
    const result = await rig.cage.afterStep(rig.runDir, rig.worktree, snapshot);
    expect(codeOf(result)).toBe('invariant_violated');
    expect(detailsOf(result)['path']).toBe('shims/extra');
  });

  it('names a current-step file repointed at an earlier step', async () => {
    const { rig, snapshot } = await started();
    expect((await rig.cage.afterStep(rig.runDir, rig.worktree, snapshot)).ok).toBe(true);
    const reviewBundle = makeStepBundle({
      stepId: 'review',
      policy: makePolicy('review', []),
      firstStep: false,
    });
    const second = await rig.writer.write(rig.runDir, reviewBundle);
    expect(second.ok).toBe(true);
    rig.cage.noteStepBundle(rig.runDir, 'review', reviewBundle);
    const before = await rig.cage.beforeStep(rig.runDir, rig.worktree, 'review');
    expect(before.ok).toBe(true);
    if (!before.ok) {
      return;
    }
    await rewriteSealed(path.join(rig.runDir, 'current-step'), 'implement\n');
    const result = await rig.cage.afterStep(rig.runDir, rig.worktree, before.value);
    expect(codeOf(result)).toBe('invariant_violated');
    expect(detailsOf(result)['path']).toBe('current-step');
  });

  it('names a rewritten tool policy of any step started so far', async () => {
    const { rig, snapshot } = await started();
    await rewriteSealed(
      path.join(rig.runDir, 'steps', 'implement', 'tool-policy.json'),
      JSON.stringify(makePolicy('implement', ['/'], { network: true })),
    );
    const result = await rig.cage.afterStep(rig.runDir, rig.worktree, snapshot);
    expect(codeOf(result)).toBe('invariant_violated');
    expect(detailsOf(result)['path']).toBe('steps/implement/tool-policy.json');
  });

  it('names a rewritten run-wide bundle file such as the MCP registration or hooks config', async () => {
    const { rig, snapshot } = await started();
    await rewriteSealed(path.join(rig.runDir, 'run-marker.json'), '{"version":2}\n');
    const result = await rig.cage.afterStep(rig.runDir, rig.worktree, snapshot);
    expect(detailsOf(result)['path']).toBe('run-marker.json');
  });

  it('passes an untouched step', async () => {
    const { rig, snapshot } = await started();
    expect((await rig.cage.afterStep(rig.runDir, rig.worktree, snapshot)).ok).toBe(true);
  });
});

describe('ExecutionCage with the real shims', () => {
  it('lets the shim run git status and refuses git push with the cage environment', async () => {
    const { rig, env } = await started();
    const run = (args: readonly string[]): ReturnType<typeof spawnSync> =>
      spawnSync(path.join(rig.runDir, 'shims', 'git'), [...args], {
        cwd: rig.worktree,
        env: { ...env },
        encoding: 'utf8',
      });
    expect(run(['status', '--short']).status).toBe(0);
    const pushed = run(['push']);
    expect(pushed.status).toBe(126);
    const log = await readFile(path.join(rig.runDir, 'logs', 'hook-log.jsonl'), 'utf8');
    expect(JSON.parse(log.trim().split('\n')[0] ?? '{}')).toMatchObject({
      hook: 'shim',
      decision: 'violation',
    });
    const removal = spawnSync(
      path.join(rig.runDir, 'shims', 'rm'),
      ['-rf', path.join(rig.runDir, 'steps')],
      { cwd: rig.worktree, env: { ...env }, encoding: 'utf8' },
    );
    expect(removal.status).toBe(126);
  });

  it('does not stop git called by absolute path, and never reports a shim run as contained', async () => {
    const { rig, env } = await started();
    const direct = spawnSync('/usr/bin/git', ['push'], {
      cwd: rig.worktree,
      env: { ...env },
      encoding: 'utf8',
    });
    expect(direct.status).not.toBe(126);
    expect(direct.stderr).toMatch(/no configured push destination|fatal/);
    expect(await git(rig.worktree, ['status', '--porcelain'])).toBe('');
    expect(rig.cage.hooksLayer(rig.runDir, 'cursor')).toBeNull();
    expect(Object.keys(rig.cage).some((key) => /contain|sandbox/i.test(key))).toBe(false);
    expect('contained' in rig.cage).toBe(false);
  });
});
