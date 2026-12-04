// SPDX-License-Identifier: Apache-2.0
// Seeds the two demo workspaces of the open-source walkthrough. Each gets a small synthetic git
// repository created under its own root through the container's git adapter, and the brain content
// the walkthrough reads, written through the workspace services. Running it again changes
// nothing: existing workspaces, repositories and content are detected and left as they are.

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { appError, err, isErr, ok, type Result } from '@ambrosio/kernel';

import type { WorkspaceSupervisor } from '@ambrosio/app-platform';

import type { Container } from '../container.js';

import {
  OSS_FEATURE_SLUG,
  OSS_STUDY_SLUG,
  seedDemoContent,
  type DemoArtefactOutcome,
  type DemoContentServices,
} from './oss-demo-content.js';

export { OSS_FEATURE_SLUG, OSS_STUDY_SLUG };
export type { DemoArtefactKind, DemoArtefactOutcome } from './oss-demo-content.js';

const AUTHOR_NAME = 'Demo Author';
const AUTHOR_EMAIL = 'demo.author@example.com';

type DemoWorkspace = {
  readonly slug: string;
  readonly displayName: string;
  readonly repoDirName: string;
  readonly files: Readonly<Record<string, string>>;
  readonly commitMessage: string;
};

const DEMO_WORKSPACES: readonly DemoWorkspace[] = [
  {
    slug: OSS_FEATURE_SLUG,
    displayName: 'OSS demo: feature delivery',
    repoDirName: 'orders-service',
    commitMessage: 'Add the order total calculation',
    files: {
      'README.md': '# Orders service\n\nA small service that totals the lines of an order.\n',
      'src/total.ts':
        'export function orderTotal(lines: readonly { price: number; quantity: number }[]): number {\n' +
        '  return lines.reduce((sum, line) => sum + line.price * line.quantity, 0);\n' +
        '}\n',
      'docs/decisions.md': '# Decisions\n\nPrices are integers in the smallest currency unit.\n',
    },
  },
  {
    slug: OSS_STUDY_SLUG,
    displayName: 'OSS demo: study workspace',
    repoDirName: 'study-notes',
    commitMessage: 'Add notes on idempotent retries',
    files: {
      'README.md': '# Study notes\n\nReading notes kept next to small worked examples.\n',
      'notes/idempotency.md':
        '# Idempotent retries\n\nA retried request carries the key of the first attempt.\n',
      'examples/retry.ts':
        'export function nextKey(previous: string | null, fresh: string): string {\n' +
        '  return previous ?? fresh;\n' +
        '}\n',
    },
  },
];

/** The part of the container the seed touches. */
export type SeedTarget = {
  readonly supervisor: Pick<WorkspaceSupervisor, 'get' | 'init' | 'registerRepo'>;
  readonly slots: Pick<Container['slots'], 'git' | 'files'>;
  forWorkspace(slug: string): Promise<Result<{ readonly services: DemoContentServices }>>;
};

export type SeedFiles = {
  makeDirectory(dir: string): Promise<void>;
  writeText(file: string, text: string): Promise<void>;
};

export const NODE_SEED_FILES: SeedFiles = {
  makeDirectory: async (dir) => {
    await mkdir(dir, { recursive: true });
  },
  writeText: (file, text) => writeFile(file, text, 'utf8'),
};

export type SeededWorkspace = {
  readonly slug: string;
  readonly created: boolean;
  readonly repo: string;
  readonly head: string;
};

export type SeedResult = {
  readonly workspaces: readonly SeededWorkspace[];
  /** What happened to each brain content item, in a fixed order per workspace. */
  readonly content: readonly DemoArtefactOutcome[];
};

/**
 * Writes the brain content of one workspace. A workspace that cannot be opened is reported once
 * per item, so a broken service shows up in the result instead of stopping the walkthrough.
 */
async function seedContent(
  container: SeedTarget,
  slug: string,
): Promise<readonly DemoArtefactOutcome[]> {
  const opened = await container.forWorkspace(slug);
  if (opened.ok) {
    return seedDemoContent(slug, opened.value.services);
  }
  return [
    {
      workspace: slug,
      kind: 'workspace-services',
      key: slug,
      status: 'failed',
      code: opened.error.code,
      message: opened.error.message,
    },
  ];
}

/** One summary line, then one line for each item that failed or could not be written. */
export function describeSeededContent(content: readonly DemoArtefactOutcome[]): readonly string[] {
  const count = (status: DemoArtefactOutcome['status']): number =>
    content.filter((item) => item.status === status).length;
  const lines = [
    `Demo content: ${count('created')} created, ${count('present')} present, ${count('unavailable')} unavailable, ${count('failed')} failed`,
  ];
  for (const item of content) {
    if (item.status === 'failed') {
      lines.push(`Demo content ${item.workspace}/${item.kind} ${item.key} failed: ${item.code}: ${item.message}`);
    }
  }
  return lines;
}

async function createRepository(
  container: SeedTarget,
  files: SeedFiles,
  demo: DemoWorkspace,
  root: string,
): Promise<Result<{ dir: string; head: string; created: boolean }>> {
  const dir = path.join(root, 'repos', demo.repoDirName);
  const git = container.slots.git;
  const existing = await git.exec(dir, ['rev-parse', 'HEAD']).catch(() => null);
  if (existing !== null && existing.ok && existing.value.exitCode === 0) {
    return ok({ dir, head: existing.value.stdout.trim(), created: false });
  }
  await files.makeDirectory(dir);
  for (const [relative, text] of Object.entries(demo.files)) {
    const target = path.join(dir, relative);
    await files.makeDirectory(path.dirname(target));
    await files.writeText(target, text);
  }
  const identity = {
    GIT_AUTHOR_NAME: AUTHOR_NAME,
    GIT_AUTHOR_EMAIL: AUTHOR_EMAIL,
    GIT_COMMITTER_NAME: AUTHOR_NAME,
    GIT_COMMITTER_EMAIL: AUTHOR_EMAIL,
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
  };
  const steps: ReadonlyArray<readonly string[]> = [
    ['init', '--initial-branch=main'],
    ['add', '--all'],
    ['commit', '--message', demo.commitMessage],
  ];
  for (const args of steps) {
    const ran = await git.exec(dir, args, { env: identity });
    if (isErr(ran)) {
      return ran;
    }
    if (ran.value.exitCode !== 0) {
      return err(appError('external_failed', 'The synthetic repository could not be created'));
    }
  }
  const head = await git.exec(dir, ['rev-parse', 'HEAD']);
  if (isErr(head)) {
    return head;
  }
  return ok({ dir, head: head.value.stdout.trim(), created: true });
}

export async function seedOssDemo(
  container: SeedTarget,
  files: SeedFiles = NODE_SEED_FILES,
): Promise<Result<SeedResult>> {
  const seeded: SeededWorkspace[] = [];
  const content: DemoArtefactOutcome[] = [];
  for (const demo of DEMO_WORKSPACES) {
    const known = await container.supervisor.get(demo.slug);
    let created = false;
    if (!known.ok) {
      if (known.error.code !== 'not_found') {
        return known;
      }
      const initialised = await container.supervisor.init({
        slug: demo.slug,
        displayName: demo.displayName,
        gitEmail: AUTHOR_EMAIL,
      });
      if (isErr(initialised)) {
        return initialised;
      }
      created = true;
    }
    const record = await container.supervisor.get(demo.slug);
    if (isErr(record)) {
      return record;
    }
    const repo = await createRepository(container, files, demo, record.value.root);
    if (isErr(repo)) {
      return repo;
    }
    const canonical = await container.slots.files.realpath(repo.value.dir);
    if (isErr(canonical)) {
      return canonical;
    }
    const registered = await container.supervisor.registerRepo({
      slug: record.value.slug,
      realpath: canonical.value,
    });
    if (isErr(registered)) {
      return registered;
    }
    seeded.push({
      slug: demo.slug,
      created: created || repo.value.created,
      repo: canonical.value,
      head: repo.value.head,
    });
    content.push(...(await seedContent(container, demo.slug)));
  }
  return ok({ workspaces: seeded, content });
}
