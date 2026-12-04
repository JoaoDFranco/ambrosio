// SPDX-License-Identifier: Apache-2.0
import path from 'node:path';

import { buildLibraryHarness, type LibraryHarness } from '@ambrosio/app-knowledge/testing';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildContainer, type Container } from '../container.js';
import {
  FAKE_HEAD,
  createFakeGit,
  createServerFakes,
  createTempHome,
  loadTestConfig,
  type FakeGit,
  type ServerFakes,
  type TempHome,
} from '../test-support/server-fakes.js';

import { createDevAdapters } from './dev-container.js';
import type { DemoContentServices } from './oss-demo-content.js';
import {
  OSS_FEATURE_SLUG,
  OSS_STUDY_SLUG,
  describeSeededContent,
  seedOssDemo,
  type SeedFiles,
  type SeedTarget,
} from './oss-demo-seed.js';

const SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

class MemorySeedFiles implements SeedFiles {
  readonly directories = new Set<string>();
  readonly files = new Map<string, string>();

  makeDirectory(dir: string): Promise<void> {
    this.directories.add(dir);
    return Promise.resolve();
  }

  writeText(file: string, text: string): Promise<void> {
    this.files.set(file, text);
    return Promise.resolve();
  }
}

/** Each workspace gets its own in-memory library, so the books are the real library service's. */
class LibraryTarget implements SeedTarget {
  readonly supervisor: SeedTarget['supervisor'];
  readonly slots: SeedTarget['slots'];
  readonly libraries = new Map<string, LibraryHarness>();
  readonly opened: string[] = [];

  constructor(container: Container) {
    this.supervisor = container.supervisor;
    this.slots = container.slots;
  }

  forWorkspace(slug: string): Promise<Result<{ readonly services: DemoContentServices }>> {
    this.opened.push(slug);
    let harness = this.libraries.get(slug);
    if (harness === undefined) {
      harness = buildLibraryHarness();
      this.libraries.set(slug, harness);
    }
    return Promise.resolve(
      ok({ services: { ctx: harness.ctx(), knowledge: { library: harness.library } } }),
    );
  }

  upserts(): number {
    return [...this.libraries.values()].reduce((sum, harness) => sum + harness.books.upserts, 0);
  }
}

describe('seedOssDemo', () => {
  let temp: TempHome;
  let fakes: ServerFakes;
  let git: FakeGit;
  let container: Container;
  let target: LibraryTarget;
  let seedFiles: MemorySeedFiles;

  beforeEach(async () => {
    temp = await createTempHome();
    fakes = createServerFakes();
    git = createFakeGit();
    seedFiles = new MemorySeedFiles();
    const config = await loadTestConfig(temp.home);
    const dev = createDevAdapters(
      config,
      { AMBROSIO_DEV: '1' },
      { ...fakes.overrides, git: git.git },
    );
    const built = await buildContainer(config, dev.overrides);
    if (!built.ok) {
      throw new Error(`the container did not build: ${built.error.message}`);
    }
    container = built.value;
    target = new LibraryTarget(container);
  });

  afterEach(async () => {
    await container.close();
    await temp.remove();
  });

  it('registers both demo workspaces with one synthetic repository each', async () => {
    const seeded = await seedOssDemo(target, seedFiles);

    expect(seeded.ok).toBe(true);
    if (!seeded.ok) {
      return;
    }
    expect(seeded.value.workspaces.map((workspace) => workspace.slug)).toEqual([
      OSS_FEATURE_SLUG,
      OSS_STUDY_SLUG,
    ]);
    for (const workspace of seeded.value.workspaces) {
      expect(workspace.created).toBe(true);
      expect(workspace.head).toBe(FAKE_HEAD);
      expect(workspace.repo.startsWith(path.join(temp.home, 'workspaces', workspace.slug))).toBe(
        true,
      );
    }
    const listed = await container.supervisor.list();
    expect(listed.ok && listed.value.map((entry) => entry.slug).sort()).toEqual([
      OSS_FEATURE_SLUG,
      OSS_STUDY_SLUG,
    ]);
    const feature = await container.supervisor.get(OSS_FEATURE_SLUG);
    expect(feature.ok && feature.value.repoRealpaths).toHaveLength(1);
  });

  it('creates the repositories through the injected git adapter and writes only under the workspace root', async () => {
    await seedOssDemo(target, seedFiles);

    expect(git.calls.filter((call) => call.startsWith('init '))).toHaveLength(2);
    expect(git.calls.filter((call) => call.startsWith('commit '))).toHaveLength(2);
    const roots = [OSS_FEATURE_SLUG, OSS_STUDY_SLUG].map((slug) =>
      path.join(temp.home, 'workspaces', slug),
    );
    for (const file of seedFiles.files.keys()) {
      expect(roots.some((root) => file.startsWith(root))).toBe(true);
    }
    expect(seedFiles.files.size).toBeGreaterThanOrEqual(6);
  });

  it('inserts nothing the second time', async () => {
    await seedOssDemo(target, seedFiles);
    const callsAfterFirst = git.calls.length;
    const filesAfterFirst = seedFiles.files.size;
    const registryAfterFirst = [...fakes.files.contents.values()].join('');
    const booksAfterFirst = target.upserts();

    const second = await seedOssDemo(target, seedFiles);

    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.value.workspaces.every((workspace) => !workspace.created)).toBe(true);
    }
    expect(git.calls.slice(callsAfterFirst).every((call) => call.startsWith('rev-parse '))).toBe(
      true,
    );
    expect(seedFiles.files.size).toBe(filesAfterFirst);
    expect([...fakes.files.contents.values()].join('')).toBe(registryAfterFirst);
    expect(booksAfterFirst).toBe(2);
    expect(target.upserts()).toBe(booksAfterFirst);
  });

  it('uses hyphenated slugs for both workspaces and for every book', async () => {
    const seeded = await seedOssDemo(target, seedFiles);

    expect([OSS_FEATURE_SLUG, OSS_STUDY_SLUG]).toEqual(['ws-oss-feature', 'ws-oss-study']);
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) {
      return;
    }
    for (const workspace of seeded.value.workspaces) {
      expect(workspace.slug).toMatch(SLUG_PATTERN);
      expect(workspace.slug).not.toContain('_');
    }
    const bookKeys = seeded.value.content
      .filter((item) => item.kind === 'study-book' || item.kind === 'transfer-book')
      .map((item) => item.key);
    expect(bookKeys).toEqual(['orders-service-handover', 'idempotent-retries-primer']);
    for (const key of bookKeys) {
      expect(key).toMatch(SLUG_PATTERN);
    }
  });

  it('writes the transfer book and the study book through the library, each in its own workspace', async () => {
    const seeded = await seedOssDemo(target, seedFiles);

    expect(seeded.ok).toBe(true);
    expect(target.opened).toEqual([OSS_FEATURE_SLUG, OSS_STUDY_SLUG]);
    const feature = target.libraries.get(OSS_FEATURE_SLUG);
    const study = target.libraries.get(OSS_STUDY_SLUG);
    if (feature === undefined || study === undefined) {
      throw new Error('both workspaces should have been opened');
    }
    const handover = await feature.library.get(feature.ctx(), 'orders-service-handover');
    const primer = await study.library.get(study.ctx(), 'idempotent-retries-primer');
    expect(handover.ok && [handover.value.slug, handover.value.bookKind]).toEqual([
      'orders-service-handover',
      'transfer',
    ]);
    expect(primer.ok && [primer.value.slug, primer.value.bookKind]).toEqual([
      'idempotent-retries-primer',
      'study',
    ]);
    const crossed = await feature.library.get(feature.ctx(), 'idempotent-retries-primer');
    expect(crossed.ok).toBe(false);
  });

  it('reports each book as created the first time and present the second time', async () => {
    const first = await seedOssDemo(target, seedFiles);
    const second = await seedOssDemo(target, seedFiles);

    const statuses = (result: typeof first): readonly string[] =>
      result.ok
        ? result.value.content
            .filter((item) => item.kind === 'study-book' || item.kind === 'transfer-book')
            .map((item) => item.status)
        : [];
    expect(statuses(first)).toEqual(['created', 'created']);
    expect(statuses(second)).toEqual(['present', 'present']);
  });

  it('names every item whose service the container does not compose and why', async () => {
    const seeded = await seedOssDemo(target, seedFiles);

    expect(seeded.ok).toBe(true);
    if (!seeded.ok) {
      return;
    }
    const unavailable = seeded.value.content.flatMap((item) =>
      item.status === 'unavailable' ? [{ workspace: item.workspace, kind: item.kind, reason: item.reason }] : [],
    );
    expect(unavailable.map((item) => `${item.workspace}/${item.kind}`)).toEqual([
      'ws-oss-feature/staged-changeset',
      'ws-oss-feature/contest',
      'ws-oss-feature/collab-room',
      'ws-oss-study/signal-card',
    ]);
    for (const item of unavailable) {
      expect(item.reason.length).toBeGreaterThan(0);
    }
  });

  it('reports a refusing library as failed and still seeds the other workspace', async () => {
    const refusing = new LibraryTarget(container);
    const open = refusing.forWorkspace.bind(refusing);
    refusing.forWorkspace = async (slug) => {
      const opened = await open(slug);
      if (!opened.ok || slug !== OSS_FEATURE_SLUG) {
        return opened;
      }
      return ok({
        services: {
          ctx: opened.value.services.ctx,
          knowledge: {
            library: {
              get: () => Promise.resolve(err(appError('unavailable', 'library is down'))),
              save: () => Promise.resolve(err(appError('unavailable', 'library is down'))),
            },
          },
        },
      });
    };

    const seeded = await seedOssDemo(refusing, seedFiles);

    expect(seeded.ok).toBe(true);
    if (!seeded.ok) {
      return;
    }
    const book = (slug: string): string | undefined =>
      seeded.value.content.find((item) => item.workspace === slug && item.kind.endsWith('-book'))
        ?.status;
    expect(book(OSS_FEATURE_SLUG)).toBe('failed');
    expect(book(OSS_STUDY_SLUG)).toBe('created');
  });

  it('reports a workspace whose services cannot be opened without stopping the seed', async () => {
    const closed = new LibraryTarget(container);
    closed.forWorkspace = () =>
      Promise.resolve(err(appError('unavailable', 'the workspace could not be opened')));

    const seeded = await seedOssDemo(closed, seedFiles);

    expect(seeded.ok).toBe(true);
    if (!seeded.ok) {
      return;
    }
    expect(seeded.value.workspaces).toHaveLength(2);
    expect(seeded.value.content.map((item) => `${item.kind}:${item.status}`)).toEqual([
      'workspace-services:failed',
      'workspace-services:failed',
    ]);
  });

  it('summarises the content on one line and lists each failure on its own line', async () => {
    const seeded = await seedOssDemo(target, seedFiles);
    if (!seeded.ok) {
      throw new Error('the seed should succeed');
    }

    expect(describeSeededContent(seeded.value.content)).toEqual([
      'Demo content: 2 created, 0 present, 4 unavailable, 0 failed',
    ]);
    const lines = describeSeededContent([
      {
        workspace: OSS_STUDY_SLUG,
        kind: 'study-book',
        key: 'idempotent-retries-primer',
        status: 'failed',
        code: 'unavailable',
        message: 'library is down',
      },
    ]);
    expect(lines).toEqual([
      'Demo content: 0 created, 0 present, 0 unavailable, 1 failed',
      'Demo content ws-oss-study/study-book idempotent-retries-primer failed: unavailable: library is down',
    ]);
  });

  it('uses synthetic identifiers only', async () => {
    await seedOssDemo(target, seedFiles);

    const text = [...seedFiles.files.values()].join('\n');
    expect(text).not.toMatch(/@(?!example\.(com|org))[a-z0-9-]+\.[a-z]+/i);
    expect(JSON.stringify([...git.calls])).not.toMatch(/github\.com|gitlab\.com/);
  });
});
