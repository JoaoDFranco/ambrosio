// SPDX-License-Identifier: Apache-2.0
/**
 * Initialise the private local git mirror for accepted knowledge under the Ambrosio home.
 */

import {
  access,
  chmod,
  mkdir,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import process from 'node:process';
import path from 'node:path';

import type { Command } from 'commander';
import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

import type { CliContext, CommandModule } from '../context.js';
import { CliExecutionError } from '../program.js';

import { throwOnErr } from './infra-shared.js';

export const KNOWLEDGE_MIRROR_README = `# Ambrosio knowledge mirror

This repository is private and confidential. The PostgreSQL database is the source of truth;
this git mirror is a one-way export for history and backup. Nothing here syncs back into the database.
`;

export const KNOWLEDGE_MIRROR_GITIGNORE = `.DS_Store
*.tmp
*.swp
.idea/
.vscode/
`;

// Default chosen: one git mirror per workspace under brain-mirror keeps paths predictable beside the home layout.
/** Returns the on-disk path for a workspace brain-mirror git repository. */
export function knowledgeRepoPath(home: string, workspaceSlug: string): string {
  return path.join(home, 'brain-mirror', `ambrosio-knowledge-${workspaceSlug}`);
}

async function directoryIsGitRepo(dir: string): Promise<boolean> {
  try {
    await access(path.join(dir, '.git'));
    return true;
  } catch {
    return false;
  }
}

async function directoryIsEmpty(dir: string): Promise<Result<boolean, AppError>> {
  let st;
  try {
    st = await stat(dir);
  } catch (cause) {
    if (
      typeof cause === 'object' &&
      cause !== null &&
      'code' in cause &&
      (cause as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      return ok(true);
    }
    return err(
      appError('external_failed', cause instanceof Error ? cause.message : 'Failed to read target'),
    );
  }
  if (!st.isDirectory()) {
    return err(appError('conflict', 'Target path exists and is not a directory'));
  }
  try {
    const entries = await readdir(dir);
    return ok(entries.length === 0);
  } catch (cause) {
    return err(
      appError(
        'external_failed',
        cause instanceof Error ? cause.message : 'Failed to read directory',
      ),
    );
  }
}

function gitEnv(ctx: CliContext): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const pathEnv = ctx.env['PATH'];
  if (pathEnv !== undefined) {
    env.PATH = pathEnv;
  }
  const home = ctx.env['HOME'];
  if (home !== undefined) {
    env.HOME = home;
  }
  return env;
}

async function execOk(ctx: CliContext, req: Parameters<CliContext['exec']>[0]): Promise<void> {
  const result = await ctx.exec(req);
  if (!result.ok) {
    throw new CliExecutionError(result.error);
  }
  if (result.value.exitCode !== 0) {
    throw new CliExecutionError(
      appError('external_failed', 'External command failed', { stderr: result.value.stderr }),
    );
  }
}

async function writeAtomicUtf8(filePath: string, content: string): Promise<void> {
  const tempPath = `${filePath}.tmp`;
  await writeFile(tempPath, content, { encoding: 'utf8', mode: 0o600 });
  await rename(tempPath, filePath);
}

async function writeScaffoldFiles(repoDir: string): Promise<void> {
  await writeAtomicUtf8(path.join(repoDir, 'README.md'), KNOWLEDGE_MIRROR_README);
  await writeAtomicUtf8(path.join(repoDir, '.gitignore'), KNOWLEDGE_MIRROR_GITIGNORE);
}

async function commitScaffold(ctx: CliContext, repoDir: string): Promise<void> {
  await execOk(ctx, {
    command: 'git',
    args: ['add', 'README.md', '.gitignore'],
    cwd: repoDir,
    env: gitEnv(ctx),
    timeoutMs: 30_000,
    maxBufferBytes: 64 * 1024,
  });
  await execOk(ctx, {
    command: 'git',
    args: [
      '-c',
      'user.name=Ambrosio',
      '-c',
      'user.email=ambrosio@localhost',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.hooksPath=/dev/null',
      'commit',
      '--no-verify',
      '-m',
      'Initial knowledge mirror scaffold',
    ],
    cwd: repoDir,
    env: gitEnv(ctx),
    timeoutMs: 30_000,
    maxBufferBytes: 64 * 1024,
  });
}

async function scaffoldKnowledgeRepo(
  ctx: CliContext,
  repoDir: string,
  input?: { readonly skipInit?: boolean },
): Promise<void> {
  if (!(input?.skipInit === true)) {
    await execOk(ctx, {
      command: 'git',
      args: ['init'],
      cwd: repoDir,
      env: gitEnv(ctx),
      timeoutMs: 30_000,
      maxBufferBytes: 64 * 1024,
    });
  }
  await writeScaffoldFiles(repoDir);
  await commitScaffold(ctx, repoDir);
}

async function runKnowledgeInit(ctx: CliContext): Promise<void> {
  const slug = throwOnErr(await ctx.workspace());
  const repoDir = knowledgeRepoPath(ctx.homeDir, slug);

  if (await directoryIsGitRepo(repoDir)) {
    ctx.output.success(
      { status: 'already initialised', path: repoDir },
      () => 'already initialised',
    );
    return;
  }

  const parent = path.dirname(repoDir);
  try {
    await mkdir(parent, { recursive: true, mode: 0o700 });
  } catch (cause) {
    throw new CliExecutionError(
      appError(
        'external_failed',
        cause instanceof Error ? cause.message : 'Failed to create brain-mirror directory',
        { path: parent },
        cause,
      ),
    );
  }
  let parentStat: Awaited<ReturnType<typeof stat>>;
  try {
    parentStat = await stat(parent);
  } catch (cause) {
    throw new CliExecutionError(
      appError(
        'external_failed',
        cause instanceof Error ? cause.message : 'Failed to read brain-mirror directory',
        { path: parent },
      ),
    );
  }
  if (!parentStat.isDirectory()) {
    throw new CliExecutionError(
      appError('forbidden', 'Brain-mirror path is not a directory', { path: parent }),
    );
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (uid !== undefined && parentStat.uid !== uid) {
    throw new CliExecutionError(
      appError('forbidden', 'Brain-mirror directory is not owned by the current user', {
        path: parent,
      }),
    );
  }
  if ((parentStat.mode & 0o777) !== 0o700) {
    try {
      await chmod(parent, 0o700);
      parentStat = await stat(parent);
    } catch (cause) {
      throw new CliExecutionError(
        appError(
          'forbidden',
          cause instanceof Error
            ? cause.message
            : 'Brain-mirror directory permissions are too open',
          { path: parent },
        ),
      );
    }
    if ((parentStat.mode & 0o777) !== 0o700) {
      throw new CliExecutionError(
        appError('forbidden', 'Brain-mirror directory permissions are too open', { path: parent }),
      );
    }
  }

  try {
    await access(repoDir);
    const empty = throwOnErr(await directoryIsEmpty(repoDir));
    if (!empty) {
      throw new CliExecutionError(
        appError('conflict', 'Target directory exists and is not a git repository'),
      );
    }
    try {
      await rmdir(repoDir);
    } catch (removeCause) {
      const code =
        typeof removeCause === 'object' && removeCause !== null && 'code' in removeCause
          ? (removeCause as NodeJS.ErrnoException).code
          : undefined;
      if (code === 'ENOTEMPTY') {
        throw new CliExecutionError(
          appError('conflict', 'Target directory exists and is not a git repository'),
        );
      }
      throw removeCause;
    }
  } catch (cause) {
    if (
      !(typeof cause === 'object' && cause !== null && 'code' in cause) ||
      (cause as NodeJS.ErrnoException).code !== 'ENOENT'
    ) {
      if (cause instanceof CliExecutionError) {
        throw cause;
      }
      throw new CliExecutionError(
        appError(
          'external_failed',
          cause instanceof Error ? cause.message : 'Failed to prepare knowledge mirror path',
        ),
      );
    }
  }

  const stagingDir = path.join(parent, `.ambrosio-init-${slug}.work`);
  try {
    await rm(stagingDir, { recursive: true, force: true });
    await mkdir(stagingDir, { recursive: true, mode: 0o700 });
  } catch (cause) {
    throw new CliExecutionError(
      appError(
        'external_failed',
        cause instanceof Error
          ? cause.message
          : 'Failed to prepare knowledge mirror staging directory',
        { path: stagingDir },
        cause,
      ),
    );
  }
  try {
    await scaffoldKnowledgeRepo(ctx, stagingDir);
    await rename(stagingDir, repoDir);
  } catch (cause) {
    await rm(stagingDir, { recursive: true, force: true });
    if (cause instanceof CliExecutionError) {
      throw cause;
    }
    throw new CliExecutionError(
      appError(
        'external_failed',
        cause instanceof Error ? cause.message : 'Failed to initialise knowledge mirror',
      ),
    );
  }
  ctx.output.success({ path: repoDir, workspace: slug }, () => `initialised ${repoDir}`);
}

export const knowledgeInitCommand: CommandModule = {
  name: 'knowledge',
  register(program: Command, ctx: CliContext): void {
    const knowledge = program.command('knowledge').description('Knowledge repository tools');
    knowledge
      .command('init')
      .description('Create the local brain mirror git repository')
      .action(async () => {
        await runKnowledgeInit(ctx);
      });
  },
};
