// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { WorkspaceInitService } from './workspace-init-service';
import {
  RecordingRootWriter,
  StaticRootIndexSource,
  StubRepoScanner,
  TEST_CTX,
  createTestDeps,
} from './testing';

function setup() {
  const { deps } = createTestDeps();
  const scanner = new StubRepoScanner();
  const source = new StaticRootIndexSource();
  const writer = new RecordingRootWriter();
  const service = new WorkspaceInitService(deps, { scanner, rootIndex: source, writer });
  return { service, scanner, source, writer };
}

const repo = (
  slug: string,
  over: Partial<{ registeredIn: string | null; languages: string[] }> = {},
) => ({
  realpath: `/work/${slug}`,
  slug,
  remotes: [`git@example.com:team/${slug}.git`],
  languages: over.languages ?? ['typescript'],
  gitEmail: 'dev@example.com',
  registeredIn: over.registeredIn ?? null,
});

describe('WorkspaceInitService', () => {
  it('proposes registry entries, containers and proposed preferences without writing', async () => {
    const env = setup();
    env.scanner.scanValue = {
      repos: [repo('web', { languages: ['typescript', 'css'] }), repo('api')],
      brainDumpTopics: ['health'],
    };
    const result = await env.service.initWorkspace(TEST_CTX, {
      slug: 'main',
      repoDir: '/work',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.registryEntries.map((entry) => entry.slug)).toEqual(['api', 'web']);
      expect(result.value.paraContainers.map((c) => c.title)).toEqual(['api', 'web', 'health']);
      expect(result.value.preferences.length).toBeGreaterThan(0);
      expect(result.value.preferences.every((p) => p.status === 'proposed')).toBe(true);
    }
    expect(env.writer.writes).toHaveLength(0);
  });

  it('rejects an invalid workspace slug before scanning', async () => {
    const env = setup();
    const result = await env.service.initWorkspace(TEST_CTX, { slug: 'A', repoDir: '/work' });
    expect(!result.ok && result.error.code).toBe('validation_failed');
    expect(env.scanner.calls).toBe(0);
  });

  it('reports a workspace collision when another workspace owns the realpath', async () => {
    const env = setup();
    env.scanner.scanValue = {
      repos: [repo('web', { registeredIn: 'other' })],
      brainDumpTopics: [],
    };
    const result = await env.service.scan(TEST_CTX, { repoDir: '/work' });
    expect(!result.ok && result.error.code).toBe('conflict');
    expect(!result.ok && result.error.details?.['detail']).toBe('workspace_collision');
  });

  it('writes the root index within the token cap and truncates deterministically', async () => {
    const env = setup();
    env.source.entriesValue = Array.from({ length: 200 }, (_, i) => ({
      title: `Entry ${i}`,
      path: `notes/entry-${String(i).padStart(3, '0')}.md`,
      summary: 'A fairly long summary line that consumes plenty of the token budget for the index',
      priority: i % 5,
    }));
    const first = await env.service.compileRootIndex(TEST_CTX);
    const second = await env.service.compileRootIndex(TEST_CTX);
    expect(first.ok && first.value.tokens).toBeLessThanOrEqual(800);
    expect(first.ok && first.value.markdown).toContain('## More');
    expect(env.writer.writes).toHaveLength(2);
    expect(env.writer.writes[0]).toBe(env.writer.writes[1]);
    expect(first.ok && second.ok && first.value.markdown === second.value.markdown).toBe(true);
  });
});
