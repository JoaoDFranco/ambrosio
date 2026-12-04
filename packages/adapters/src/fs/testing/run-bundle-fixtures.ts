// SPDX-License-Identifier: Apache-2.0
// Fixtures for run bundle, cage and shim tests: a temporary Ambrosio home and compiled bundles.

import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { CompiledRunBundle, RunBundleFile } from '@ambrosio/app-work';
import { PAYLOAD_HASH_PREFIX, canonicalJson, sha256Hex } from '@ambrosio/kernel';
import { buildContentHash } from '@ambrosio/renderers';
import { withMandatoryDenials, type ToolPolicy } from '@ambrosio/schemas';

export type TestHome = {
  readonly home: string;
  readonly workspaceRoot: string;
  runDir(runId: string): string;
  cleanup(): Promise<void>;
};

/** A temporary home with `workspaces/acme/runs` ready; paths are resolved real paths. */
export async function makeTestHome(): Promise<TestHome> {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ambrosio-home-')));
  const workspaceRoot = path.join(home, 'workspaces', 'acme');
  await mkdir(path.join(workspaceRoot, 'runs'), { recursive: true });
  return {
    home,
    workspaceRoot,
    runDir: (runId: string): string => path.join(workspaceRoot, 'runs', runId),
    cleanup: async (): Promise<void> => {
      const { chmod, readdir, lstat } = await import('node:fs/promises');
      const unseal = async (target: string): Promise<void> => {
        const stat = await lstat(target).catch(() => null);
        if (stat === null || stat.isSymbolicLink()) {
          return;
        }
        if (stat.isDirectory()) {
          await chmod(target, 0o700);
          for (const entry of await readdir(target)) {
            await unseal(path.join(target, entry));
          }
        }
      };
      await unseal(home);
      await rm(home, { recursive: true, force: true });
    },
  };
}

export function bundleFile(filePath: string, content: string): RunBundleFile {
  return { path: filePath, content, sha256: `${PAYLOAD_HASH_PREFIX}${sha256Hex(content)}` };
}

export function makeBundle(files: Readonly<Record<string, string>>): CompiledRunBundle {
  const list = Object.entries(files).map(([filePath, content]) => bundleFile(filePath, content));
  return {
    contentHash: buildContentHash(list),
    files: list,
  };
}

export type PolicyOptions = {
  readonly network?: boolean;
  readonly allow?: readonly string[];
};

/** A policy as the compiler emits it: mandatory denials and forbidden flags already merged. */
export function makePolicy(
  stepId: string,
  writeRoots: readonly string[],
  options: PolicyOptions = {},
): ToolPolicy {
  return withMandatoryDenials({
    version: 1,
    runId: 'run-1',
    stepId,
    shell: {
      allow: [
        ...(options.allow ?? [
          'git commit',
          'git',
          'rm',
          'curl',
          'wget',
          'gh',
          'psql',
          'ssh',
          'rg',
        ]),
      ],
      deny: [],
    },
    mcp: { allow: [] },
    network: options.network ?? false,
    writeRoots: [...writeRoots],
    forbiddenFlags: [],
  });
}

export function policyFile(policy: ToolPolicy): string {
  return `${canonicalJson(policy)}\n`;
}

export type StepBundleInput = {
  readonly stepId: string;
  readonly policy: ToolPolicy;
  readonly firstStep: boolean;
  readonly extra?: Readonly<Record<string, string>>;
};

/** The files of one step as the run service writes them. */
export function makeStepBundle(input: StepBundleInput): CompiledRunBundle {
  const files: Record<string, string> = {
    [`.ambrosio/context/${input.stepId}/prompt.md`]: `# ${input.stepId}\n`,
    [`.ambrosio/context/${input.stepId}/manifest.json`]: '{}\n',
    [`.ambrosio/steps/${input.stepId}/tool-policy.json`]: policyFile(input.policy),
    ...(input.extra ?? {}),
  };
  if (input.firstStep) {
    files['.ambrosio/run-marker.json'] = '{"version":1}\n';
    files['.cursor/hooks.json'] = '{"version":1,"hooks":{}}\n';
  }
  return makeBundle(files);
}
