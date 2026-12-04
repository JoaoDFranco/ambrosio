// SPDX-License-Identifier: Apache-2.0
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ok } from '@ambrosio/kernel';

import type { CliContext, ExecRequest } from '../context.js';
import { createCliContext } from '../context.js';
import { buildProgram, runCli } from '../program.js';

import { knowledgeInitCommand, knowledgeRepoPath } from './knowledge-init.js';

type RecordedExec = ExecRequest & { readonly exitCode: number };

function fakeContext(
  onExec?: (req: ExecRequest) => number | Promise<number>,
  homeDir?: string,
  stdoutChunks?: string[],
): CliContext & { recorded: RecordedExec[] } {
  const recorded: RecordedExec[] = [];
  const resolvedHome = homeDir ?? '/tmp/home';
  const captured = stdoutChunks ?? [];
  const ctx = createCliContext({
    env: {},
    osHomeDir: resolvedHome,
    stdout: {
      write: (chunk: string) => {
        captured.push(chunk);
        return true;
      },
    },
    stderr: {
      write: (chunk: string) => {
        captured.push(chunk);
        return true;
      },
    },
    isTty: false,
    fetch: vi.fn() as typeof fetch,
    exec: async (req) => {
      let exitCode = onExec ? await onExec(req) : 0;
      if (req.command === 'git' && req.args[0] === 'init') {
        const repoDir = req.cwd;
        await mkdir(path.join(repoDir, '.git'), { recursive: true });
        await writeFile(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', {
          mode: 0o600,
        });
        exitCode = 0;
      }
      if (req.command === 'git' && req.args.includes('commit') && onExec === undefined) {
        exitCode = 0;
      }
      if (req.command === 'git' && req.args[0] === 'rev-parse') {
        const committed = recorded.some(
          (r) => r.command === 'git' && r.args.includes('commit') && r.exitCode === 0,
        );
        exitCode = committed ? 0 : 1;
      }
      recorded.push({ ...req, exitCode });
      return ok({ exitCode, stdout: '', stderr: '' });
    },
    now: { now: () => new Date('2026-01-01T00:00:00.000Z') },
  });
  const withHome = Object.assign(ctx, {
    homeDir: homeDir ?? '/tmp/home',
    recorded,
    config: () =>
      Promise.resolve(
        ok({
          version: 1 as const,
          server: { host: '127.0.0.1' as const, port: 4317 },
          database: { host: '127.0.0.1', port: 5432, name: 'ambrosio', user: 'ambrosio_owner' },
          workspace: 'lab',
          codeRoot: '/repo',
          packs: { paths: [] },
          runner: { kind: 'cursor-cli' as const },
          logging: { level: 'info' as const },
        }),
      ),
  });
  return withHome;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('knowledge init', () => {
  it('creates ambrosio-knowledge-<workspace> when --workspace overrides the config default', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-k-ws-'));
    const ctx = fakeContext(undefined, home);
    const exit = await runCli(
      ['knowledge', 'init', '--workspace', 'team-a'],
      [knowledgeInitCommand],
      ctx,
    );
    expect(exit).toBe(0);
    const repo = knowledgeRepoPath(home, 'team-a');
    await access(repo);
    await rm(home, { recursive: true, force: true });
  });

  it('rejects unsafe workspace slugs without running git', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-k-slug-'));
    const stderr: string[] = [];
    const ctx = fakeContext(undefined, home, stderr);
    const evil = await runCli(
      ['knowledge', 'init', '--workspace', '../evil', '--json'],
      [knowledgeInitCommand],
      ctx,
    );
    expect(evil).not.toBe(0);
    const body = JSON.parse(stderr.join('')) as { code: string };
    expect(body.code).toBe('validation_failed');
    const slash = await runCli(
      ['knowledge', 'init', '--workspace', 'a/b', '--json'],
      [knowledgeInitCommand],
      ctx,
    );
    expect(slash).not.toBe(0);
    expect(ctx.recorded.filter((c) => c.command === 'git').length).toBe(0);
    let brainMirrorExists = true;
    try {
      await access(path.join(home, 'brain-mirror'));
    } catch {
      brainMirrorExists = false;
    }
    expect(brainMirrorExists).toBe(false);
    await rm(home, { recursive: true, force: true });
  });

  it('applies the shared workspace slug rule and refuses slugs the registry would not accept', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-k-shared-rule-'));
    const stderr: string[] = [];
    const ctx = fakeContext(undefined, home, stderr);
    for (const slug of ['Team', 'team.a', 'team_a', 'a']) {
      stderr.length = 0;
      const exit = await runCli(
        ['knowledge', 'init', '--workspace', slug, '--json'],
        [knowledgeInitCommand],
        ctx,
      );
      expect(exit).not.toBe(0);
      expect((JSON.parse(stderr.join('')) as { code: string }).code).toBe('validation_failed');
    }
    expect(ctx.recorded.filter((c) => c.command === 'git').length).toBe(0);
    await rm(home, { recursive: true, force: true });
  });

  it('creates ambrosio-knowledge-<workspace> under brain-mirror with git init, README and an initial commit using argument arrays', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-k-init-'));
    const ctx = fakeContext(undefined, home);
    const exit = await runCli(['knowledge', 'init'], [knowledgeInitCommand], ctx);
    expect(exit).toBe(0);
    const repo = knowledgeRepoPath(home, 'lab');
    await access(repo);
    await access(path.join(repo, 'README.md'));
    const readme = await readFile(path.join(repo, 'README.md'), 'utf8');
    expect(readme).toContain('private');
    expect(readme).toContain('confidential');
    expect(readme).toContain('source of truth');
    const gitignore = await readFile(path.join(repo, '.gitignore'), 'utf8');
    expect(gitignore).toContain('.DS_Store');
    expect(gitignore).not.toMatch(/^\*\n/m);
    const gitCalls = ctx.recorded.filter((c) => c.command === 'git');
    for (const call of gitCalls) {
      expect(call.args).not.toContain('remote');
      expect(call.args).not.toContain('push');
      expect(call.args).not.toContain('clone');
      expect(call.args).not.toContain('fetch');
    }
    const stagingSuffix = '.ambrosio-init-lab.work';
    const initCall = gitCalls.find((call) => call.args[0] === 'init');
    expect(initCall?.args).toEqual(['init']);
    expect(initCall?.cwd.endsWith(stagingSuffix)).toBe(true);
    const addCall = gitCalls.find((call) => call.args[0] === 'add');
    expect(addCall?.args).toEqual(['add', 'README.md', '.gitignore']);
    expect(addCall?.cwd.endsWith(stagingSuffix)).toBe(true);
    for (const call of gitCalls) {
      expect(call.cwd).toContain('brain-mirror');
    }
    await rm(home, { recursive: true, force: true });
  });

  it('reports already initialised for an empty git repository without changes', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-k-empty-git-'));
    const repo = knowledgeRepoPath(home, 'lab');
    await mkdir(repo, { recursive: true, mode: 0o700 });
    await mkdir(path.join(repo, '.git'), { recursive: true });
    const stdout: string[] = [];
    const ctx = fakeContext(undefined, home, stdout);
    const exit = await runCli(['knowledge', 'init'], [knowledgeInitCommand], ctx);
    expect(exit).toBe(0);
    expect(stdout.join('')).toContain('already initialised');
    expect(ctx.recorded.some((c) => c.command === 'git' && c.args[0] === 'init')).toBe(false);
    expect(ctx.recorded.some((c) => c.command === 'git' && c.args.includes('commit'))).toBe(false);
    await rm(home, { recursive: true, force: true });
  });

  it('leaves no repository at the target when commit fails, then succeeds on retry with one commit', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-k-commit-fail-'));
    let commitAttempts = 0;
    const ctx = fakeContext((req) => {
      if (req.command === 'git' && req.args.includes('commit')) {
        commitAttempts += 1;
        return commitAttempts === 1 ? 1 : 0;
      }
      return 0;
    }, home);
    const failExit = await runCli(['knowledge', 'init', '--json'], [knowledgeInitCommand], ctx);
    expect(failExit).not.toBe(0);
    const repo = knowledgeRepoPath(home, 'lab');
    await expect(access(repo)).rejects.toThrow();
    const retryExit = await runCli(['knowledge', 'init'], [knowledgeInitCommand], ctx);
    expect(retryExit).toBe(0);
    await access(repo);
    const commits = ctx.recorded.filter(
      (c) => c.command === 'git' && c.args.includes('commit') && c.exitCode === 0,
    );
    expect(commits.length).toBe(1);
    await rm(home, { recursive: true, force: true });
  });

  it('reports already initialised on a second run and makes no second commit', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-k-twice-'));
    const lines: string[] = [];
    const ctx = fakeContext(undefined, home, lines);
    await runCli(['knowledge', 'init'], [knowledgeInitCommand], ctx);
    const repo = knowledgeRepoPath(home, 'lab');
    const readmePath = path.join(repo, 'README.md');
    const readmeBefore = await readFile(readmePath, 'utf8');
    const readmeStat = await stat(readmePath);
    const commitsBefore = ctx.recorded.filter(
      (c) => c.command === 'git' && c.args.includes('commit'),
    ).length;
    lines.length = 0;
    const exit = await runCli(['knowledge', 'init'], [knowledgeInitCommand], ctx);
    expect(exit).toBe(0);
    expect(lines.join('')).toContain('already initialised');
    const readmeAfter = await readFile(readmePath, 'utf8');
    const readmeStatAfter = await stat(readmePath);
    expect(readmeAfter).toBe(readmeBefore);
    expect(readmeStatAfter.mtimeMs).toBe(readmeStat.mtimeMs);
    const commitsAfter = ctx.recorded.filter(
      (c) => c.command === 'git' && c.args.includes('commit'),
    ).length;
    expect(commitsAfter).toBe(commitsBefore);
    await rm(home, { recursive: true, force: true });
  });

  it('fails with conflict when the target directory exists and is not empty', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-k-conflict-'));
    const repo = knowledgeRepoPath(home, 'lab');
    await mkdir(repo, { recursive: true });
    await writeFile(path.join(repo, 'notes.txt'), 'keep', { mode: 0o600 });
    const errChunks: string[] = [];
    const ctx = fakeContext(undefined, home, errChunks);
    const exit = await runCli(['knowledge', 'init', '--json'], [knowledgeInitCommand], ctx);
    expect(exit).not.toBe(0);
    const body = JSON.parse(errChunks.join('')) as { code: string };
    expect(body.code).toBe('conflict');
    expect(ctx.recorded.filter((c) => c.command === 'git').length).toBe(0);
    await rm(home, { recursive: true, force: true });
  });

  it('returns external_failed when brain-mirror parent path is a regular file', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-k-parent-file-'));
    await writeFile(path.join(home, 'brain-mirror'), 'blocked', { mode: 0o600 });
    const errChunks: string[] = [];
    const ctx = fakeContext(undefined, home, errChunks);
    const exit = await runCli(['knowledge', 'init', '--json'], [knowledgeInitCommand], ctx);
    expect(exit).not.toBe(0);
    const body = JSON.parse(errChunks.join('')) as { code: string };
    expect(body.code).toBe('external_failed');
    await rm(home, { recursive: true, force: true });
  });

  it('fails with conflict when the target path is a regular file', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'amb-k-file-'));
    const repo = knowledgeRepoPath(home, 'lab');
    await mkdir(path.dirname(repo), { recursive: true, mode: 0o700 });
    await writeFile(repo, 'not a directory', { mode: 0o600 });
    const errChunks: string[] = [];
    const ctx = fakeContext(undefined, home, errChunks);
    const exit = await runCli(['knowledge', 'init', '--json'], [knowledgeInitCommand], ctx);
    expect(exit).not.toBe(0);
    const body = JSON.parse(errChunks.join('')) as { code: string };
    expect(body.code).toBe('conflict');
    await rm(home, { recursive: true, force: true });
  });
});

describe('knowledgeInitCommand registration', () => {
  it('registers knowledge init on the program', () => {
    const ctx = fakeContext();
    const program = buildProgram([knowledgeInitCommand], ctx);
    const knowledge = program.commands.find((c) => c.name() === 'knowledge');
    expect(knowledge).toBeDefined();
    const init = knowledge?.commands.find((c) => c.name() === 'init');
    expect(init).toBeDefined();
  });
});
