// SPDX-License-Identifier: Apache-2.0
/** Resolves the Ambrosio repository root from configured paths and workspace markers. */

import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

import type { CliContext } from '../context.js';

import type { ComposeContext } from './infra-types.js';

// Default chosen: directory name for the core Ambrosio checkout under the configured code root.
export const DEFAULT_CORE_REPO_DIR = 'ambrosio' as const;

// Default chosen: repository compose manifest at the workspace root.
export const DEFAULT_COMPOSE_FILE = 'docker-compose.yml' as const;

const WORKSPACE_MARKER = 'pnpm-workspace.yaml' as const;

async function pathIsFile(filePath: string): Promise<boolean> {
  try {
    const st = await stat(filePath);
    return st.isFile();
  } catch {
    return false;
  }
}

async function directoryContainsFile(dir: string, fileName: string): Promise<boolean> {
  return pathIsFile(path.join(dir, fileName));
}

async function isAmbrosioWorkspaceRoot(dir: string): Promise<boolean> {
  try {
    const raw = await readFile(path.join(dir, 'package.json'), 'utf8');
    const parsed = JSON.parse(raw) as { readonly name?: string };
    return parsed.name === 'ambrosio';
  } catch {
    return false;
  }
}

/**
 * Walks up from `startDir` until `markerFile` exists in a directory or the filesystem root is reached.
 */
export async function walkUpToMarker(
  startDir: string,
  markerFile: string,
): Promise<string | undefined> {
  let current = path.resolve(startDir);
  for (;;) {
    if (await directoryContainsFile(current, markerFile)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

export type ResolveAmbrosioRepoRootInput = {
  readonly codeRoot: string;
  readonly moduleUrl: string;
  readonly composeFileName: string;
};

/**
 * Resolves the Ambrosio repository root for Compose and server commands.
 */
export async function resolveAmbrosioRepoRoot(
  input: ResolveAmbrosioRepoRootInput,
): Promise<string | undefined> {
  const coreUnderCode = path.join(input.codeRoot, DEFAULT_CORE_REPO_DIR);
  if (await directoryContainsFile(coreUnderCode, input.composeFileName)) {
    return coreUnderCode;
  }

  const moduleDir = path.dirname(fileURLToPath(input.moduleUrl));
  const workspaceFromModule = await walkUpToMarker(moduleDir, WORKSPACE_MARKER);
  if (
    workspaceFromModule !== undefined &&
    (await isAmbrosioWorkspaceRoot(workspaceFromModule)) &&
    (await directoryContainsFile(workspaceFromModule, input.composeFileName))
  ) {
    return workspaceFromModule;
  }

  return undefined;
}

function expandHomeSegment(input: string, osHomeDir: string): string {
  if (input === '~') {
    return osHomeDir;
  }
  if (input.startsWith('~/')) {
    return path.join(osHomeDir, input.slice(2));
  }
  return input;
}

/** Resolves the Compose file path and repository root for local infrastructure commands. */
export async function resolveComposeContext(
  ctx: CliContext,
): Promise<Result<ComposeContext, AppError>> {
  const override = ctx.env['AMBROSIO_COMPOSE_FILE'];
  if (typeof override === 'string' && override.trim().length > 0) {
    const composeFile = path.resolve(override.trim());
    try {
      const st = await stat(composeFile);
      if (!st.isFile()) {
        return err(
          appError('precondition_failed', 'Compose file is not a regular file', {
            path: composeFile,
          }),
        );
      }
    } catch {
      return err(appError('precondition_failed', 'Compose file not found', { path: composeFile }));
    }
    const cfgResult = await ctx.config();
    const repoRoot =
      cfgResult.ok === true
        ? await resolveAmbrosioRepoRoot({
            codeRoot: path.resolve(
              expandHomeSegment(cfgResult.value.codeRoot, ctx.env['HOME'] ?? os.homedir()),
            ),
            moduleUrl: import.meta.url,
            composeFileName: DEFAULT_COMPOSE_FILE,
          })
        : undefined;
    return ok({
      composeFile,
      composeDir: path.dirname(composeFile),
      ...(repoRoot !== undefined ? { repoRoot } : {}),
    });
  }

  const cfgResult = await ctx.config();
  if (!cfgResult.ok) {
    return cfgResult;
  }
  const osHome = ctx.env['HOME'] ?? os.homedir();
  const codeRoot = path.resolve(expandHomeSegment(cfgResult.value.codeRoot, osHome));
  const repoRoot = await resolveAmbrosioRepoRoot({
    codeRoot,
    moduleUrl: import.meta.url,
    composeFileName: DEFAULT_COMPOSE_FILE,
  });
  if (repoRoot === undefined) {
    return err(
      appError('precondition_failed', 'Compose file not found', {
        path: path.join(codeRoot, DEFAULT_COMPOSE_FILE),
      }),
    );
  }
  const composeFile = path.join(repoRoot, DEFAULT_COMPOSE_FILE);
  try {
    const st = await stat(composeFile);
    if (!st.isFile()) {
      return err(
        appError('precondition_failed', 'Compose file is not a regular file', {
          path: composeFile,
        }),
      );
    }
  } catch {
    return err(appError('precondition_failed', 'Compose file not found', { path: composeFile }));
  }
  return ok({
    composeFile,
    composeDir: repoRoot,
    repoRoot,
  });
}
