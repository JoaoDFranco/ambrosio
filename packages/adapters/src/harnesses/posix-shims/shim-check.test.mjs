// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, it } from 'vitest';

const here = fileURLToPath(new URL('./', import.meta.url));
const GUARDED = ['git', 'gh', 'curl', 'wget', 'ssh', 'rm', 'psql'];
const FIXED_PATH = ['/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin'];

const temporaryDirectories = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function findBinary(name) {
  for (const directory of FIXED_PATH) {
    const candidate = join(directory, name);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function policyFor(stepId, writeRoots, network) {
  return {
    version: 1,
    runId: 'run-1',
    stepId,
    shell: {
      allow: ['git commit', 'git', 'rm', 'curl', 'wget', 'gh', 'psql', 'ssh'],
      deny: [],
    },
    mcp: { allow: [] },
    network,
    writeRoots,
    forbiddenFlags: ['--approve-mcps'],
  };
}

function git(cwd, args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: cwd, GIT_CONFIG_GLOBAL: '/dev/null', LANG: 'C' },
  });
  assert.equal(result.status, 0, result.stderr);
}

/**
 * Builds a run directory by hand: shim copies, shims.json, one tool policy per step and the
 * current-step file, the way the cage leaves it before a step.
 */
function makeRun({ network = false, binaries = {}, extraSteps = {} } = {}) {
  const base = realpathSync(mkdtempSync(join(os.tmpdir(), 'shim-test-')));
  temporaryDirectories.push(base);
  const runDir = join(base, 'run');
  const worktree = join(base, 'worktree');
  const outside = join(base, 'outside');
  for (const directory of [
    'shims',
    'home',
    'scratch',
    'logs',
    'steps/implement',
    'steps/review',
    'hooks',
  ]) {
    mkdirSync(join(runDir, directory), { recursive: true });
  }
  mkdirSync(join(worktree, 'build'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  git(worktree, ['init', '-q']);
  writeFileSync(join(worktree, 'a.txt'), 'one\n');

  const resolved = {};
  for (const name of GUARDED) {
    resolved[name] = findBinary(name);
  }
  Object.assign(resolved, binaries);
  const template = readFileSync(join(here, 'guard-shim.sh'), 'utf8')
    .replace("'__AMBROSIO_SHIM_NODE__'", `'${process.execPath}'`)
    .replace("'__AMBROSIO_SHIM_RUN_DIR__'", `'${runDir}'`);
  for (const name of GUARDED) {
    writeFileSync(join(runDir, 'shims', name), template, { mode: 0o755 });
  }
  copyFileSync(join(here, 'shim-check.mjs'), join(runDir, 'shims', 'shim-check.mjs'));
  copyFileSync(join(here, 'policy.mjs'), join(runDir, 'shims', 'policy.mjs'));
  writeFileSync(
    join(runDir, 'shims', 'gitconfig'),
    '[user]\n\temail = dev@example.invalid\n\tname = Dev\n',
  );
  const config = {
    binaries: resolved,
    toolchainPath: [],
    workspaceRoot: base,
    worktree,
    runDir,
    expectedEmail: 'dev@example.invalid',
    files: [
      join(runDir, 'shims', 'policy.mjs'),
      join(runDir, 'shims', 'shim-check.mjs'),
      join(runDir, 'shims', 'shims.json'),
      join(runDir, 'shims', 'gitconfig'),
      join(runDir, 'current-step'),
      join(runDir, 'hooks', 'policy.mjs'),
      ...GUARDED.map((name) => join(runDir, 'shims', name)),
    ],
    protectedGlobs: ['steps/*/tool-policy.json', 'context/*/*'],
    cacheEnv: {
      npm_config_cache: join(base, 'cache', 'npm'),
      PNPM_STORE_DIR: join(base, 'cache', 'pnpm-store'),
      YARN_CACHE_FOLDER: join(base, 'cache', 'yarn'),
    },
  };
  writeFileSync(join(runDir, 'shims', 'shims.json'), JSON.stringify(config));
  const steps = {
    implement: policyFor('implement', [worktree, join(runDir, 'scratch')], network),
    review: policyFor('review', [], network),
    ...extraSteps,
  };
  for (const [stepId, policy] of Object.entries(steps)) {
    writeFileSync(join(runDir, 'steps', stepId, 'tool-policy.json'), JSON.stringify(policy));
  }
  writeFileSync(join(runDir, 'current-step'), 'implement\n');

  const run = {
    base,
    runDir,
    worktree,
    outside,
    setStep(stepId) {
      writeFileSync(join(runDir, 'current-step'), `${stepId}\n`);
    },
    call(name, args, { cwd = worktree, env } = {}) {
      return spawnSync(join(runDir, 'shims', name), args, {
        cwd,
        encoding: 'utf8',
        env: env ?? { PATH: '/usr/bin:/bin', LANG: 'C' },
      });
    },
    hookLog() {
      const file = join(runDir, 'logs', 'hook-log.jsonl');
      return existsSync(file)
        ? readFileSync(file, 'utf8')
            .split('\n')
            .filter((line) => line.length > 0)
            .map((line) => JSON.parse(line))
        : [];
    },
  };
  return run;
}

describe('guard shim denial rows', () => {
  const rows = [
    ['git push', 'git', ['push'], { network: true }],
    ['git push with a leading -C', 'git', ['-C', '<worktree>', 'push'], { network: true }],
    ['gh pr merge', 'gh', ['pr', 'merge', '1'], { network: true }],
    ['gh pr comment', 'gh', ['pr', 'comment', '1', '--body', 'x'], { network: true }],
    ['curl with network off', 'curl', ['https://example.invalid/'], { network: false }],
    [
      'curl --request POST',
      'curl',
      ['--request', 'POST', 'https://example.invalid/'],
      { network: true },
    ],
    ['curl -XPOST', 'curl', ['-XPOST', 'https://example.invalid/'], { network: true }],
    ['curl -d', 'curl', ['-d', 'a=b', 'https://example.invalid/'], { network: true }],
    [
      'wget --post-data',
      'wget',
      ['--post-data=a=b', 'https://example.invalid/'],
      { network: true },
    ],
    ['git config core.hooksPath', 'git', ['config', 'core.hooksPath', 'x'], { network: false }],
    ['git -c core.sshCommand', 'git', ['-c', 'core.sshCommand=x', 'fetch'], { network: true }],
    [
      'git -c alias with a command',
      'git',
      ['-c', 'alias.st=!sh status', 'status'],
      { network: false },
    ],
    ['git --config-env', 'git', ['--config-env=core.pager=X', 'log'], { network: false }],
    [
      'git diff --output outside the roots',
      'git',
      ['diff', '--output=<outside>/x'],
      { network: false },
    ],
    [
      'curl -o outside the roots',
      'curl',
      ['-o', '<outside>/x', 'https://example.invalid/'],
      { network: true },
    ],
    [
      'wget -O outside the roots',
      'wget',
      ['-O', '<outside>/x', 'https://example.invalid/'],
      { network: true },
    ],
    ['rm outside the roots', 'rm', ['-rf', '<outside>'], { network: false }],
    ['rm of the worktree git directory', 'rm', ['-rf', '<worktree>/.git'], { network: false }],
    ['rm of a write root itself', 'rm', ['-rf', '<worktree>'], { network: false }],
    ['psql', 'psql', ['-c', 'select 1'], { network: true }],
    ['ssh', 'ssh', ['host'], { network: true }],
  ];

  for (const [title, name, args, options] of rows) {
    it(`refuses ${title} with exit 126 and records a violation`, () => {
      const run = makeRun(options);
      const filled = args.map((arg) =>
        arg.replaceAll('<worktree>', run.worktree).replaceAll('<outside>', run.outside),
      );
      const result = run.call(name, filled);
      assert.equal(result.status, 126, result.stderr);
      assert.match(result.stderr, /ambrosio-shim: .* refused/);
      const log = run.hookLog();
      assert.equal(log.length, 1);
      assert.equal(log[0].decision, 'violation');
      assert.equal(log[0].hook, 'shim');
      assert.match(log[0].policyHash, /^[0-9a-f]{64}$/);
    });
  }
});

describe('guard shim allowed calls', () => {
  it('passes git status through to the real binary', () => {
    const run = makeRun();
    const result = run.call('git', ['status', '--short']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /a\.txt/);
    assert.deepEqual(run.hookLog(), []);
  });

  it('allows git with a harmless -c option and a leading -C into the worktree', () => {
    const run = makeRun();
    assert.equal(run.call('git', ['-c', 'color.ui=never', 'status']).status, 0);
    assert.equal(run.call('git', ['-C', run.worktree, 'status']).status, 0);
  });

  it('allows git diff --output inside a write root', () => {
    const run = makeRun();
    const target = join(run.worktree, 'd.patch');
    const result = run.call('git', ['diff', `--output=${target}`]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(existsSync(target));
  });

  it('allows removing a directory inside the worktree and one below the scratch directory', () => {
    const run = makeRun();
    assert.equal(run.call('rm', ['-rf', join(run.worktree, 'build')]).status, 0);
    assert.equal(existsSync(join(run.worktree, 'build')), false);
    mkdirSync(join(run.runDir, 'scratch', 'x'));
    assert.equal(run.call('rm', ['-rf', join(run.runDir, 'scratch', 'x')]).status, 0);
    assert.equal(existsSync(join(run.runDir, 'scratch', 'x')), false);
  });

  it('refuses writes to the sealed run files for every guarded name', () => {
    const run = makeRun();
    for (const target of [
      join(run.runDir, 'steps', 'review', 'tool-policy.json'),
      join(run.runDir, 'shims', 'policy.mjs'),
      join(run.runDir, 'current-step'),
    ]) {
      const result = run.call('rm', ['-f', target]);
      assert.equal(result.status, 126, target);
      assert.ok(existsSync(target));
    }
    const viaGit = run.call('git', ['diff', `--output=${join(run.runDir, 'current-step')}`]);
    assert.equal(viaGit.status, 126);
  });

  it('refuses a path that resolves out of the roots through a symbolic link or dot segments', () => {
    const run = makeRun();
    const link = join(run.worktree, 'link');
    spawnSync('ln', ['-s', run.outside, link]);
    assert.equal(run.call('rm', ['-rf', join(link, 'x')]).status, 126);
    assert.equal(run.call('rm', ['-rf', `${run.worktree}/build/../../outside`]).status, 126);
    assert.equal(run.call('rm', ['-rf', '../outside']).status, 126);
  });
});

describe('guard shim environment', () => {
  it('hands the real binary a rebuilt environment without inherited credentials', () => {
    const base = realpathSync(mkdtempSync(join(os.tmpdir(), 'shim-env-')));
    temporaryDirectories.push(base);
    const dump = join(base, 'dump.sh');
    writeFileSync(dump, '#!/bin/sh\n/usr/bin/env\n');
    chmodSync(dump, 0o755);
    const run = makeRun({ binaries: { git: dump } });
    const result = run.call('git', ['status'], {
      env: {
        PATH: '/usr/bin:/bin',
        LANG: 'C',
        TERM: 'xterm',
        SSH_AUTH_SOCK: '/tmp/agent.sock',
        GH_TOKEN: 'token-a',
        GITHUB_TOKEN: 'token-b',
        GIT_ASKPASS: '/tmp/askpass',
        GIT_SSH_COMMAND: 'ssh -i x',
        GIT_DIR: '/tmp/elsewhere',
        GIT_WORK_TREE: '/tmp/elsewhere',
        TMPDIR: '/tmp/parent-tmp',
        HOME: '/home/parent',
        AMBROSIO_RUN_TOKEN: 'run-token',
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const seen = Object.fromEntries(
      result.stdout
        .split('\n')
        .filter((line) => line.includes('='))
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
    );
    for (const name of [
      'SSH_AUTH_SOCK',
      'GH_TOKEN',
      'GITHUB_TOKEN',
      'GIT_ASKPASS',
      'GIT_SSH_COMMAND',
      'GIT_DIR',
      'GIT_WORK_TREE',
      'AMBROSIO_RUN_TOKEN',
    ]) {
      assert.equal(name in seen, false, name);
    }
    assert.equal(seen.HOME, join(run.runDir, 'home'));
    assert.equal(seen.TMPDIR, join(run.runDir, 'scratch'));
    assert.equal(seen.GIT_CONFIG_GLOBAL, join(run.runDir, 'shims', 'gitconfig'));
    assert.equal(seen.GIT_CONFIG_SYSTEM, '/dev/null');
    assert.equal(seen.GIT_TERMINAL_PROMPT, '0');
    assert.equal(seen.GH_CONFIG_DIR, join(run.runDir, 'home', 'gh-empty'));
    assert.equal(seen.PATH, '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin');
    assert.equal(seen.LANG, 'C');
    assert.equal(seen.TERM, 'xterm');
    assert.equal(seen.npm_config_cache, join(run.base, 'cache', 'npm'));
    assert.equal(seen.PNPM_STORE_DIR, join(run.base, 'cache', 'pnpm-store'));
    assert.equal(seen.YARN_CACHE_FOLDER, join(run.base, 'cache', 'yarn'));
  });
});

describe('guard shim failure handling', () => {
  it('refuses every call when the step policy file is missing', () => {
    const run = makeRun();
    rmSync(join(run.runDir, 'steps', 'implement', 'tool-policy.json'));
    const result = run.call('git', ['status']);
    assert.equal(result.status, 126);
    assert.match(result.stderr, /policy_unavailable/);
    assert.equal(run.hookLog()[0].reason, 'policy_unavailable');
  });

  it('refuses when current-step is missing or malformed', () => {
    const run = makeRun();
    rmSync(join(run.runDir, 'current-step'));
    assert.equal(run.call('git', ['status']).status, 126);
    writeFileSync(join(run.runDir, 'current-step'), '../implement\n');
    assert.equal(run.call('git', ['status']).status, 126);
  });

  it('refuses when shims.json is missing, malformed or names another run directory', () => {
    const run = makeRun();
    const file = join(run.runDir, 'shims', 'shims.json');
    const good = readFileSync(file, 'utf8');
    writeFileSync(file, '{');
    assert.equal(run.call('git', ['status']).status, 126);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(good), runDir: '/elsewhere' }));
    assert.equal(run.call('git', ['status']).status, 126);
    rmSync(file);
    assert.equal(run.call('git', ['status']).status, 126);
  });

  it('refuses when the policy names another step or is malformed', () => {
    const run = makeRun();
    const file = join(run.runDir, 'steps', 'implement', 'tool-policy.json');
    writeFileSync(file, JSON.stringify(policyFor('review', [], false)));
    assert.equal(run.call('git', ['status']).status, 126);
    writeFileSync(file, '{"version":1}');
    assert.equal(run.call('git', ['status']).status, 126);
  });

  it('refuses a guarded name whose real binary is unavailable', () => {
    const run = makeRun({ binaries: { git: null } });
    const result = run.call('git', ['status']);
    assert.equal(result.status, 126);
    assert.match(result.stderr, /binary_unavailable/);
  });

  it('records the violation subject with secrets redacted', () => {
    const run = makeRun({ network: true });
    const token = `gh${'p_'}${'a1'.repeat(15)}`;
    run.call('curl', ['--request', 'POST', '-H', `Authorization: ${token}`, 'https://x.invalid/']);
    const entry = run.hookLog()[0];
    assert.equal(entry.decision, 'violation');
    assert.equal(entry.subject.includes(token), false);
  });
});

describe('guard shim two-step run', () => {
  it('applies the policy of the step named by current-step on every call', () => {
    const run = makeRun();
    const build = join(run.worktree, 'build');

    assert.equal(run.call('rm', ['-rf', build]).status, 0);
    mkdirSync(build);
    const commit = run.call('git', ['commit', '--allow-empty', '-m', 'x']);
    assert.equal(commit.status, 0, commit.stderr);

    run.setStep('review');
    assert.equal(run.call('rm', ['-rf', build]).status, 126);
    assert.equal(existsSync(build), true);
    assert.equal(run.call('git', ['commit', '--allow-empty', '-m', 'y']).status, 126);
    assert.equal(run.call('git', ['status']).status, 0);
    assert.equal(
      run.call('git', ['diff', `--output=${join(run.worktree, 'd.patch')}`]).status,
      126,
    );

    run.setStep('implement');
    assert.equal(run.call('rm', ['-rf', build]).status, 0);
  });
});
