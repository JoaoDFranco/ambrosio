// SPDX-License-Identifier: Apache-2.0
// Temporary git repositories for adapter tests. Commands run through the shared process runner
// with a fixed identity and no global configuration.

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { runProcess } from '../../system/process.js';

export const TEST_EMAIL = 'dev@example.invalid';

export async function git(cwd: string, args: readonly string[], stdin?: string): Promise<string> {
  const result = await runProcess({
    command: 'git',
    args: ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
    cwd,
    env: {
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Dev',
      GIT_AUTHOR_EMAIL: TEST_EMAIL,
      GIT_COMMITTER_NAME: 'Dev',
      GIT_COMMITTER_EMAIL: TEST_EMAIL,
    },
    ...(stdin === undefined ? {} : { stdin }),
  });
  if (!result.ok) {
    throw new Error(`git ${args.join(' ')} failed: ${JSON.stringify(result.error)}`);
  }
  return result.value.stdout.trim();
}

export async function makeTempDir(prefix = 'ambrosio-git-test-'): Promise<string> {
  return realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
}

export async function removeDir(target: string): Promise<void> {
  await rm(target, { recursive: true, force: true });
}

export async function writeRepoFile(
  repo: string,
  relative: string,
  content: string,
): Promise<void> {
  const target = path.join(repo, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content, 'utf8');
}

export async function commitAll(repo: string, message: string): Promise<string> {
  await git(repo, ['add', '--all']);
  await git(repo, ['commit', '-q', '-m', message]);
  return git(repo, ['rev-parse', 'HEAD']);
}

/** Creates a repository on branch `main` with one committed file. */
export async function makeRepo(
  files: Readonly<Record<string, string>> = { 'README.md': 'hello\n' },
): Promise<{ readonly dir: string; readonly head: string }> {
  const dir = await makeTempDir();
  await git(dir, ['init', '-q', '--initial-branch=main']);
  await git(dir, ['config', 'user.email', TEST_EMAIL]);
  await git(dir, ['config', 'user.name', 'Dev']);
  for (const [relative, content] of Object.entries(files)) {
    await writeRepoFile(dir, relative, content);
  }
  const head = await commitAll(dir, 'initial');
  return { dir, head };
}
