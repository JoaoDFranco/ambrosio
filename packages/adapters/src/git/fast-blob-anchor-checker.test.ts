// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';

import { runProcess } from '../system/process.js';

import { GitFastBlobAnchorChecker } from './fast-blob-anchor-checker.js';
import { commitAll, git, makeRepo, removeDir, writeRepoFile } from './testing/temp-repo.js';

const cleanup: string[] = [];

afterEach(async () => {
  for (const dir of cleanup.splice(0)) {
    await removeDir(dir);
  }
});

async function blobAt(dir: string, commit: string, file: string): Promise<string> {
  return git(dir, ['rev-parse', `${commit}:${file}`]);
}

describe('GitFastBlobAnchorChecker', () => {
  it('checks twenty anchors with one process and detects changed and missing paths', async () => {
    const files: Record<string, string> = {};
    for (let index = 0; index < 20; index += 1) {
      files[`src/file-${index}.ts`] = `content ${index}\n`;
    }
    const { dir, head } = await makeRepo(files);
    cleanup.push(dir);
    const anchors = await Promise.all(
      Object.keys(files).map(async (file, index) => ({
        unitId: `unit-${index}`,
        path: file,
        blobSha: await blobAt(dir, head, file),
      })),
    );
    const drifted = anchors.map((anchor, index) =>
      index === 3
        ? { ...anchor, blobSha: 'f'.repeat(40) }
        : index === 7
          ? { ...anchor, path: 'src/removed.ts' }
          : anchor,
    );
    const run = vi.fn(runProcess);
    const checker = new GitFastBlobAnchorChecker({ repoPathFor: () => dir, run });
    const started = performance.now();
    const result = await checker.check({
      repo: 'example-org/example-repo',
      baseCommit: head,
      anchors: drifted,
    });
    const elapsed = performance.now() - started;
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[0].args).toContain('--batch-check');
    expect(elapsed).toBeLessThan(50);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect([...result.value].sort()).toEqual(['unit-3', 'unit-7']);
    }
  });

  it('reports per-anchor results in input order', async () => {
    const { dir, head } = await makeRepo({ 'a.ts': 'a\n', 'b.ts': 'b\n' });
    cleanup.push(dir);
    const checker = new GitFastBlobAnchorChecker({ repoPathFor: () => dir });
    const detailed = await checker.checkDetailed({
      repo: 'example-org/example-repo',
      baseCommit: head,
      anchors: [
        { unitId: 'u1', path: 'a.ts', blobSha: await blobAt(dir, head, 'a.ts') },
        { unitId: 'u2', path: 'b.ts', blobSha: '0'.repeat(40) },
      ],
    });
    expect(detailed).toEqual({
      ok: true,
      value: [
        { unitId: 'u1', path: 'a.ts', changed: false },
        { unitId: 'u2', path: 'b.ts', changed: true },
      ],
    });
  });

  it('judges anchors at the base commit, not the working tree', async () => {
    const { dir, head } = await makeRepo({ 'a.ts': 'a\n' });
    cleanup.push(dir);
    const blobSha = await blobAt(dir, head, 'a.ts');
    await writeRepoFile(dir, 'a.ts', 'edited\n');
    await commitAll(dir, 'edit');
    const checker = new GitFastBlobAnchorChecker({ repoPathFor: () => dir });
    const result = await checker.check({
      repo: 'example-org/example-repo',
      baseCommit: head,
      anchors: [{ unitId: 'u1', path: 'a.ts', blobSha }],
    });
    expect(result).toEqual({ ok: true, value: new Set() });
  });

  it('does not spawn a process when there are no anchors', async () => {
    const run = vi.fn(runProcess);
    const checker = new GitFastBlobAnchorChecker({ repoPathFor: () => '/tmp', run });
    const result = await checker.check({
      repo: 'example-org/example-repo',
      baseCommit: 'a'.repeat(40),
      anchors: [],
    });
    expect(result).toEqual({ ok: true, value: new Set() });
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses a malformed base commit or a path containing a newline before spawning', async () => {
    const run = vi.fn(runProcess);
    const checker = new GitFastBlobAnchorChecker({ repoPathFor: () => '/tmp', run });
    const anchor = { unitId: 'u1', path: 'a.ts', blobSha: 'a'.repeat(40) };
    expect((await checker.check({ repo: 'r/r', baseCommit: 'HEAD', anchors: [anchor] })).ok).toBe(
      false,
    );
    expect(
      (
        await checker.check({
          repo: 'r/r',
          baseCommit: 'a'.repeat(40),
          anchors: [{ ...anchor, path: 'a\nb' }],
        })
      ).ok,
    ).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('reports not_found for a repository without a local clone', async () => {
    const checker = new GitFastBlobAnchorChecker({ repoPathFor: () => null });
    const result = await checker.check({
      repo: 'example-org/unknown',
      baseCommit: 'a'.repeat(40),
      anchors: [{ unitId: 'u1', path: 'a.ts', blobSha: 'a'.repeat(40) }],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('not_found');
    }
  });
});
