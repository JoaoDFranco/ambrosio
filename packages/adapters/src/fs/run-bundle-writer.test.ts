// SPDX-License-Identifier: Apache-2.0
import { mkdir, readFile, readdir, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { afterEach, describe, expect, it } from 'vitest';

import type { runHardenedGit } from '../git/hardened-git-runner.js';
import { type HardenedGitResult } from '../git/hardened-git-runner.js';
import { git, makeRepo, makeTempDir, removeDir } from '../git/testing/temp-repo.js';

import {
  FsRunBundleWriter,
  RUN_DIR_PATH_MAP,
  RUN_DIR_RETENTION_DAYS,
  pruneRunDirectories,
  runDirFor,
} from './run-bundle-writer.js';
import {
  bundleFile,
  makeBundle,
  makePolicy,
  makeStepBundle,
  makeTestHome,
  policyFile,
  type TestHome,
} from './testing/run-bundle-fixtures.js';

const homes: TestHome[] = [];
const extraDirs: string[] = [];

afterEach(async () => {
  for (const home of homes.splice(0)) {
    await home.cleanup();
  }
  for (const dir of extraDirs.splice(0)) {
    await removeDir(dir);
  }
});

async function newHome(): Promise<TestHome> {
  const home = await makeTestHome();
  homes.push(home);
  return home;
}

async function mode(target: string): Promise<number> {
  return (await stat(target)).mode & 0o777;
}

async function exists(target: string): Promise<boolean> {
  return stat(target).then(
    () => true,
    () => false,
  );
}

const implementer = (worktree: string, scratch: string) =>
  makePolicy('implement', [worktree, scratch]);

describe('runDirFor and RUN_DIR_PATH_MAP', () => {
  it('computes the run directory below the workspace root', () => {
    expect(runDirFor('/h/workspaces/acme', 'run-1')).toBe('/h/workspaces/acme/runs/run-1');
  });

  it('maps the accepted bundle paths into the run directory', () => {
    const run = '/r';
    const rows: readonly (readonly [string, string])[] = [
      ['.ambrosio/run-marker.json', '/r/run-marker.json'],
      ['.ambrosio/context/implement/prompt.md', '/r/context/implement/prompt.md'],
      ['.ambrosio/context/implement/skills/a/SKILL.md', '/r/context/implement/skills/a/SKILL.md'],
      ['.ambrosio/steps/implement/tool-policy.json', '/r/steps/implement/tool-policy.json'],
      ['.cursor/hooks.json', '/r/harness-mount/cursor/hooks.json'],
      ['harness-mount/claude-code/settings.json', '/r/harness-mount/claude-code/settings.json'],
      ['mcp.json', '/r/mcp.json'],
    ];
    for (const [from, to] of rows) {
      const mapped = RUN_DIR_PATH_MAP(run, from);
      expect(mapped.ok ? mapped.value : mapped.error.code, from).toBe(to);
    }
  });

  it('refuses every path the cage or the run service owns', () => {
    const rejected = [
      '.ambrosio/tool-policy.json',
      '.ambrosio/current-step',
      '.ambrosio/shims/git',
      '.ambrosio/hooks/policy.mjs',
      '.ambrosio/home/x',
      '.ambrosio/logs/hook-log.jsonl',
      '.ambrosio/scratch/x',
      '.ambrosio/steps/implement/other.json',
      '.ambrosio/steps/Implement/tool-policy.json',
      '.ambrosio/steps/implement/x/tool-policy.json',
      '.ambrosio/context/implement',
      '.ambrosio/context/Bad_Step/prompt.md',
      '.ambrosio/context/implement/../../x',
      '.ambrosio/run-marker.json/x',
      '.cursor/rules/x.mdc',
      'harness-mount/cursor',
      'harness-mount/../x',
      'shims/git',
      'current-step',
      '../outside',
      '/abs/path',
      'src/main.ts',
      '.ambrosio\\run-marker.json',
    ];
    for (const bundlePath of rejected) {
      const mapped = RUN_DIR_PATH_MAP('/r', bundlePath);
      expect(mapped.ok ? 'mapped' : mapped.error.code, bundlePath).toBe('forbidden');
    }
  });
});

describe('FsRunBundleWriter', () => {
  it('writes the first-step bundle, a receipt and the working directories', async () => {
    const home = await newHome();
    const runDir = home.runDir('run-1');
    const worktree = path.join(home.workspaceRoot, 'worktrees', 'w1');
    const bundle = makeStepBundle({
      stepId: 'implement',
      policy: implementer(worktree, path.join(runDir, 'scratch')),
      firstStep: true,
      extra: {
        'harness-mount/codex/config.toml': 'x = 1\n',
        'mcp.json': '{"mcpServers":{"ambrosio":{"env":["AMBROSIO_RUN_TOKEN"]}}}\n',
      },
    });
    const writer = new FsRunBundleWriter({ home: home.home });
    const receipt = await writer.write(runDir, bundle);
    expect(receipt.ok).toBe(true);
    if (!receipt.ok) {
      return;
    }
    expect(receipt.value.runDir).toBe(runDir);
    expect(receipt.value.contentHash).toBe(bundle.contentHash);
    expect(receipt.value.paths).toEqual([
      'context/implement/manifest.json',
      'context/implement/prompt.md',
      'harness-mount/codex/config.toml',
      'harness-mount/cursor/hooks.json',
      'mcp.json',
      'run-marker.json',
      'steps/implement/tool-policy.json',
    ]);
    expect(await readFile(path.join(runDir, 'context/implement/prompt.md'), 'utf8')).toBe(
      '# implement\n',
    );
    for (const dir of ['shims', 'home', 'logs', 'scratch', 'context', 'steps']) {
      expect(await mode(path.join(runDir, dir)), dir).toBe(0o700);
    }
    expect(await exists(path.join(runDir, 'current-step'))).toBe(false);
  });

  it('seals bundle files read-only and their step directories 0555', async () => {
    const home = await newHome();
    const runDir = home.runDir('run-1');
    const writer = new FsRunBundleWriter({ home: home.home });
    const bundle = makeStepBundle({
      stepId: 'implement',
      policy: makePolicy('implement', []),
      firstStep: true,
    });
    expect((await writer.write(runDir, bundle)).ok).toBe(true);
    expect(await mode(path.join(runDir, 'context/implement/prompt.md'))).toBe(0o444);
    expect(await mode(path.join(runDir, 'steps/implement/tool-policy.json'))).toBe(0o444);
    expect(await mode(path.join(runDir, 'run-marker.json'))).toBe(0o444);
    expect(await mode(path.join(runDir, 'harness-mount/cursor/hooks.json'))).toBe(0o444);
    expect(await mode(path.join(runDir, 'context/implement'))).toBe(0o555);
    expect(await mode(path.join(runDir, 'steps/implement'))).toBe(0o555);
    expect(await mode(path.join(runDir, 'harness-mount/cursor'))).toBe(0o555);
    expect(await mode(path.join(runDir, 'harness-mount'))).toBe(0o555);
    expect(await mode(runDir)).toBe(0o700);
    expect(await mode(path.join(runDir, 'context'))).toBe(0o700);
  });

  it('writes no mcp.json when the bundle carries none and refuses one with a credential value', async () => {
    const home = await newHome();
    const writer = new FsRunBundleWriter({ home: home.home });
    const base = makeStepBundle({
      stepId: 'implement',
      policy: makePolicy('implement', []),
      firstStep: true,
    });
    expect((await writer.write(home.runDir('run-1'), base)).ok).toBe(true);
    expect(await exists(path.join(home.runDir('run-1'), 'mcp.json'))).toBe(false);

    const token = `gh${'p_'}${'a1'.repeat(15)}`;
    const leaking = makeStepBundle({
      stepId: 'implement',
      policy: makePolicy('implement', []),
      firstStep: true,
      extra: { 'mcp.json': `{"env":{"AMBROSIO_RUN_TOKEN":"${token}"}}\n` },
    });
    const refused = await writer.write(home.runDir('run-2'), leaking);
    expect(refused.ok ? 'ok' : refused.error.code).toBe('invariant_violated');
    expect(await exists(home.runDir('run-2'))).toBe(false);
  });

  it('refuses a path outside the map and writes nothing', async () => {
    const home = await newHome();
    const runDir = home.runDir('run-1');
    const writer = new FsRunBundleWriter({ home: home.home });
    const bundle = makeBundle({
      '.ambrosio/run-marker.json': '{"version":1}\n',
      '.ambrosio/current-step': 'implement\n',
    });
    const result = await writer.write(runDir, bundle);
    expect(result.ok ? 'ok' : result.error.code).toBe('forbidden');
    expect(await exists(runDir)).toBe(false);
  });

  it('refuses a run directory outside the workspace runs directory', async () => {
    const home = await newHome();
    const writer = new FsRunBundleWriter({ home: home.home });
    const bundle = makeBundle({ '.ambrosio/run-marker.json': '{"version":1}\n' });
    for (const target of [
      path.join(home.home, 'runs', 'run-1'),
      path.join(home.workspaceRoot, 'run-1'),
      path.join(home.workspaceRoot, 'runs', 'a', 'b'),
      path.join(home.workspaceRoot, 'runs'),
      path.join(home.workspaceRoot, 'runs', '..', 'x'),
      '/tmp/elsewhere/runs/run-1',
    ]) {
      const result = await writer.write(target, bundle);
      expect(result.ok ? 'ok' : result.error.code, target).toBe('forbidden');
    }
    const relative = await writer.write('runs/run-1', bundle);
    expect(relative.ok ? 'ok' : relative.error.code).toBe('validation_failed');
  });

  it('refuses a run directory inside a git working tree and writes nothing there', async () => {
    const { dir: repo } = await makeRepo();
    extraDirs.push(repo);
    const writer = new FsRunBundleWriter({ home: repo });
    const runDir = path.join(repo, 'workspaces', 'acme', 'runs', 'run-1');
    const bundle = makeBundle({ '.ambrosio/run-marker.json': '{"version":1}\n' });
    const result = await writer.write(runDir, bundle);
    expect(result.ok ? 'ok' : result.error.code).toBe('forbidden');
    expect(await exists(path.join(repo, 'workspaces'))).toBe(false);
    expect(await git(repo, ['status', '--porcelain'])).toBe('');
  });

  it('continues only on the not-a-git-repository answer and fails closed on any other probe result', async () => {
    const home = await newHome();
    const bundle = makeBundle({ '.ambrosio/run-marker.json': '{"version":1}\n' });
    const probe = (answer: Result<HardenedGitResult>): typeof runHardenedGit => {
      return () => Promise.resolve(answer);
    };
    const okWriter = new FsRunBundleWriter({
      home: home.home,
      git: probe(
        ok({ exitCode: 128, stdout: '', stderr: 'fatal: not a git repository (or any parent)' }),
      ),
    });
    expect((await okWriter.write(home.runDir('ok'), bundle)).ok).toBe(true);

    const failing: readonly (readonly [string, Result<HardenedGitResult>])[] = [
      [
        'dubious-ownership',
        ok({ exitCode: 128, stdout: '', stderr: 'fatal: detected dubious ownership' }),
      ],
      ['other-128', ok({ exitCode: 128, stdout: '', stderr: 'fatal: cannot change' })],
      ['other-exit', ok({ exitCode: 1, stdout: '', stderr: '' })],
      ['unexpected-output', ok({ exitCode: 0, stdout: 'false\n', stderr: '' })],
      ['spawn-failure', err(appError('unavailable', 'no git'))],
    ];
    for (const [label, answer] of failing) {
      const writer = new FsRunBundleWriter({ home: home.home, git: probe(answer) });
      const result = await writer.write(home.runDir(`probe-${label}`), bundle);
      expect(result.ok ? 'ok' : result.error.code, label).toBe('precondition_failed');
    }
    expect(await readdir(path.join(home.workspaceRoot, 'runs'))).toEqual(['ok']);
  });

  it('refuses content that does not match its pinned hash', async () => {
    const home = await newHome();
    const writer = new FsRunBundleWriter({ home: home.home });
    const good = makeStepBundle({
      stepId: 'implement',
      policy: makePolicy('implement', []),
      firstStep: false,
    });
    const tampered = {
      ...good,
      files: good.files.map((file) =>
        file.path.endsWith('prompt.md') ? { ...file, content: 'tampered\n' } : file,
      ),
    };
    const result = await writer.write(home.runDir('run-1'), tampered);
    expect(result.ok ? 'ok' : result.error.code).toBe('invariant_violated');
    expect(JSON.stringify(result)).toContain('prompt.md');
    expect(await exists(home.runDir('run-1'))).toBe(false);

    const wrongTotal = { ...good, contentHash: `sha256:${'0'.repeat(64)}` };
    const second = await writer.write(home.runDir('run-2'), wrongTotal);
    expect(second.ok ? 'ok' : second.error.code).toBe('invariant_violated');
  });

  it('refuses a tool policy that does not forbid --approve-mcps or does not match its schema', async () => {
    const home = await newHome();
    const writer = new FsRunBundleWriter({ home: home.home });
    const policy = makePolicy('implement', []);
    const cases: readonly [string, string][] = [
      ['missing flag', policyFile({ ...policy, forbiddenFlags: [] })],
      ['not json', 'nope\n'],
      ['extra field', `${JSON.stringify({ ...policy, surprise: true })}\n`],
      ['wrong step', policyFile({ ...policy, stepId: 'review' })],
    ];
    for (const [label, content] of cases) {
      const bundle = makeBundle({ '.ambrosio/steps/implement/tool-policy.json': content });
      const result = await writer.write(home.runDir(`policy-${label.replace(' ', '-')}`), bundle);
      expect(result.ok ? 'ok' : result.error.code, label).toBe('invariant_violated');
    }
    expect(await readdir(path.join(home.workspaceRoot, 'runs'))).toEqual([]);
  });

  it('refuses a policy whose compiler output lacks mandatory shell denials', async () => {
    const home = await newHome();
    const writer = new FsRunBundleWriter({ home: home.home });
    const policy = {
      ...makePolicy('implement', []),
      shell: { allow: ['rg'], deny: ['git commit'] },
    };
    const bundle = makeBundle({
      '.ambrosio/steps/implement/tool-policy.json': policyFile(policy),
    });
    expect((await writer.write(home.runDir('run-1'), bundle)).ok).toBe(false);
  });

  it('writes a policy byte-for-byte when mandatory denials are already present', async () => {
    const home = await newHome();
    const writer = new FsRunBundleWriter({ home: home.home });
    const policy = makePolicy('implement', []);
    const bundle = makeBundle({
      '.ambrosio/steps/implement/tool-policy.json': policyFile(policy),
    });
    expect((await writer.write(home.runDir('run-1'), bundle)).ok).toBe(true);
    const written = await readFile(
      path.join(home.runDir('run-1'), 'steps/implement/tool-policy.json'),
      'utf8',
    );
    expect(written).toBe(policyFile(policy));
  });

  it('is idempotent for an identical repeat call and refuses changed content for a written file', async () => {
    const home = await newHome();
    const writer = new FsRunBundleWriter({ home: home.home });
    const runDir = home.runDir('run-1');
    const bundle = makeStepBundle({
      stepId: 'implement',
      policy: makePolicy('implement', []),
      firstStep: true,
    });
    expect((await writer.write(runDir, bundle)).ok).toBe(true);
    const before = await stat(path.join(runDir, 'context/implement/prompt.md'));
    expect((await writer.write(runDir, bundle)).ok).toBe(true);
    const after = await stat(path.join(runDir, 'context/implement/prompt.md'));
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.mode & 0o777).toBe(0o444);

    const changed = makeStepBundle({
      stepId: 'implement',
      policy: makePolicy('implement', []),
      firstStep: true,
      extra: { '.ambrosio/context/implement/prompt.md': '# changed\n' },
    });
    const refused = await writer.write(runDir, changed);
    expect(refused.ok ? 'ok' : refused.error.code).toBe('invariant_violated');
  });

  it('lets step two write, and refuses bundles that alter or add to step one files', async () => {
    const home = await newHome();
    const writer = new FsRunBundleWriter({ home: home.home });
    const runDir = home.runDir('run-1');
    const worktree = path.join(home.workspaceRoot, 'worktrees', 'w1');
    const one = makeStepBundle({
      stepId: 'implement',
      policy: implementer(worktree, path.join(runDir, 'scratch')),
      firstStep: true,
    });
    expect((await writer.write(runDir, one)).ok).toBe(true);
    const two = makeStepBundle({
      stepId: 'review',
      policy: makePolicy('review', []),
      firstStep: false,
    });
    const receipt = await writer.write(runDir, two);
    expect(receipt.ok).toBe(true);
    expect(await mode(path.join(runDir, 'steps/review/tool-policy.json'))).toBe(0o444);
    expect(await mode(path.join(runDir, 'steps/review'))).toBe(0o555);

    const planted = makeBundle({
      '.ambrosio/context/review/prompt.md': '# review\n',
      '.ambrosio/steps/implement/tool-policy.json': policyFile(
        makePolicy('implement', [worktree, '/'], { network: true }),
      ),
    });
    const alteredOne = await writer.write(runDir, planted);
    expect(alteredOne.ok ? 'ok' : alteredOne.error.code).toBe('invariant_violated');

    const unlisted = await writer.write(
      runDir,
      makeBundle({ '.ambrosio/context/implement/extra.md': 'planted for later\n' }),
    );
    expect(unlisted.ok ? 'ok' : unlisted.error.code).toBe('invariant_violated');
    expect(await exists(path.join(runDir, 'context/implement/extra.md'))).toBe(false);
  });

  it('refuses a step directory planted before its step writes', async () => {
    const home = await newHome();
    const writer = new FsRunBundleWriter({ home: home.home });
    const runDir = home.runDir('run-1');
    const first = makeStepBundle({
      stepId: 'implement',
      policy: makePolicy('implement', []),
      firstStep: true,
    });
    expect((await writer.write(runDir, first)).ok).toBe(true);
    await mkdir(path.join(runDir, 'context/review'), { recursive: true });
    await writeFile(path.join(runDir, 'context/review/planted.md'), 'planted\n');
    const second = makeStepBundle({
      stepId: 'review',
      policy: makePolicy('review', []),
      firstStep: false,
    });
    const result = await writer.write(runDir, second);
    expect(result.ok ? 'ok' : result.error.code).toBe('invariant_violated');
    expect(await exists(path.join(runDir, 'steps/review'))).toBe(false);

    const differing = bundleFile('.ambrosio/context/review/planted.md', 'different\n');
    const bundle = {
      files: [differing],
      contentHash: makeBundle({ [differing.path]: 'different\n' }).contentHash,
    };
    const refused = await writer.write(runDir, bundle);
    expect(refused.ok ? 'ok' : refused.error.code).toBe('invariant_violated');
  });
});

describe('pruneRunDirectories', () => {
  const NOW = '2026-06-30T00:00:00.000Z';
  const daysAgo = (days: number): string =>
    new Date(Date.parse(NOW) - days * 86_400_000).toISOString();

  async function sealedRun(home: TestHome, runId: string): Promise<string> {
    const writer = new FsRunBundleWriter({ home: home.home });
    const runDir = home.runDir(runId);
    const bundle = makeStepBundle({
      stepId: 'implement',
      policy: makePolicy('implement', []),
      firstStep: true,
    });
    expect((await writer.write(runDir, bundle)).ok).toBe(true);
    await utimes(runDir, new Date(), new Date());
    return runDir;
  }

  it('removes a sealed run directory ended 15 days ago and keeps newer and held ones', async () => {
    const home = await newHome();
    const runsRoot = path.join(home.workspaceRoot, 'runs');
    const old = await sealedRun(home, 'old');
    const recent = await sealedRun(home, 'recent');
    const held = await sealedRun(home, 'held');
    expect(RUN_DIR_RETENTION_DAYS).toBe(14);
    const result = await pruneRunDirectories({
      runsRoot,
      endedRuns: [
        { runDir: old, endedAt: daysAgo(15) },
        { runDir: recent, endedAt: daysAgo(13) },
        { runDir: held, endedAt: daysAgo(40) },
      ],
      activeRunDirs: new Set([held]),
      now: NOW,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.removed).toBe(1);
    expect(result.value.bytesFreed).toBeGreaterThan(0);
    expect(result.value.totalBytes).toBeGreaterThan(0);
    expect((await readdir(runsRoot)).sort()).toEqual(['held', 'recent']);
  });

  it('refuses a path outside the runs root before it removes anything', async () => {
    const home = await newHome();
    const runsRoot = path.join(home.workspaceRoot, 'runs');
    const old = await sealedRun(home, 'old');
    const outside = await makeTempDir();
    extraDirs.push(outside);
    const result = await pruneRunDirectories({
      runsRoot,
      endedRuns: [
        { runDir: old, endedAt: daysAgo(30) },
        { runDir: outside, endedAt: daysAgo(30) },
      ],
      activeRunDirs: new Set(),
      now: NOW,
    });
    expect(result.ok ? 'ok' : result.error.code).toBe('forbidden');
    expect(await exists(old)).toBe(true);
    expect(await exists(outside)).toBe(true);
    const root = await pruneRunDirectories({
      runsRoot,
      endedRuns: [{ runDir: runsRoot, endedAt: daysAgo(30) }],
      activeRunDirs: new Set(),
      now: NOW,
    });
    expect(root.ok ? 'ok' : root.error.code).toBe('forbidden');
  });

  it('reports zero for a runs root that does not exist yet', async () => {
    const result = await pruneRunDirectories({
      runsRoot: '/nonexistent/ambrosio/runs',
      endedRuns: [],
      activeRunDirs: new Set(),
      now: NOW,
    });
    expect(result).toEqual(ok({ removed: 0, bytesFreed: 0, totalBytes: 0 }));
  });
});
