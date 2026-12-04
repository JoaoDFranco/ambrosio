// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { HOT_HEADER_TOKEN_BUDGET, type ShadowUnit } from '@ambrosio/domain-federation';
import { appError, err, ok } from '@ambrosio/kernel';

import { RepoShadowService } from './repo-shadow-service';
import {
  InMemoryShadowUnits,
  RecordingShadowWriter,
  ScriptedWorktreeProbe,
  StaticTrackedPolicy,
  TEST_CTX,
  createTestDeps,
} from './testing';

function unit(index: number, overrides: Partial<ShadowUnit> = {}): ShadowUnit {
  return {
    brainId: index % 2 === 0 ? 'personal' : 'team:alpha',
    unitKey: `unit-${String(index).padStart(3, '0')}`,
    rev: 1,
    tier: 'T1',
    flavour: 'service',
    title: `Service rule ${index}`,
    statement: `Rule ${index} says components must keep writes idempotent and retries bounded by policy.`,
    valueScore: 1 - index / 1000,
    classification: 'internal',
    anchoredRepo: 'core',
    anchoredPaths: [`src/area${index}/`],
    ...overrides,
  };
}

function setup(units: readonly ShadowUnit[]) {
  const harness = createTestDeps();
  const writer = new RecordingShadowWriter();
  const tracked = new StaticTrackedPolicy();
  const worktrees = new ScriptedWorktreeProbe();
  const service = new RepoShadowService(harness.deps, {
    units: new InMemoryShadowUnits(units),
    writer,
    tracked,
    worktrees,
  });
  return { ...harness, writer, tracked, worktrees, service };
}

const REPO = { wsSlug: 'main', repoSlug: 'core' };

describe('RepoShadowService compile', () => {
  it('truncates the hot header deterministically past 50 units and points at the overflow list', async () => {
    const units = Array.from({ length: 60 }, (_, index) => unit(index));
    const first = await setup(units).service.compile(TEST_CTX, REPO);
    const second = await setup([...units].reverse()).service.compile(TEST_CTX, REPO);
    expect(first.ok && second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(first.value.hotHeaderTokens).toBeLessThanOrEqual(HOT_HEADER_TOKEN_BUDGET);
      expect(first.value.overflowUnitKeys.length).toBeGreaterThan(0);
      expect(first.value.files.get('ROUTING.md')).toContain('More units: SOURCES.md');
      expect(first.value.files.get('SOURCES.md')).toContain(first.value.overflowUnitKeys[0] ?? '');
      expect([...first.value.files.entries()]).toEqual([...second.value.files.entries()]);
    }
  });

  it('writes only through the shadow writer for the requested workspace and repository', async () => {
    const { service, writer } = setup([unit(1)]);
    const result = await service.compile(TEST_CTX, REPO);
    expect(result.ok && result.value.relativeDir).toBe('workspaces/main/repos/core/context');
    expect(writer.writes).toHaveLength(1);
    expect(writer.writes[0]?.wsSlug).toBe('main');
    expect(writer.writes[0]?.repoSlug).toBe('core');
    expect([...(writer.writes[0]?.files.keys() ?? [])]).toContain('AGENTS.md');
  });

  it('leaves restricted and third-tier units out of every file', async () => {
    const { service, writer } = setup([
      unit(1),
      unit(2, { classification: 'restricted', title: 'Hidden title' }),
      unit(3, { tier: 'T3', title: 'Scratch title' }),
    ]);
    await service.compile(TEST_CTX, REPO);
    const text = [...(writer.writes[0]?.files.values() ?? [])].join('\n');
    expect(text).not.toContain('Hidden title');
    expect(text).not.toContain('Scratch title');
  });

  it('rejects an invalid repository slug without writing', async () => {
    const { service, writer } = setup([unit(1)]);
    const result = await service.compile(TEST_CTX, { wsSlug: 'main', repoSlug: '../escape' });
    expect(!result.ok && result.error.code).toBe('validation_failed');
    expect(writer.writes).toHaveLength(0);
  });
});

describe('RepoShadowService composeForLaunch', () => {
  it('puts the tracked repository policy before the personal shadow and writes nothing', async () => {
    const { service, tracked, writer } = setup([unit(1)]);
    tracked.policy = { fileName: 'AGENTS.md', text: 'Use tabs.' };
    const result = await service.composeForLaunch(TEST_CTX, {
      ...REPO,
      worktreePath: '/work/core',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const trackedAt = result.value.indexOf('[TRACKED REPO POLICY]');
      const personalAt = result.value.indexOf('[PERSONAL REPO SHADOW]');
      expect(trackedAt).toBe(0);
      expect(personalAt).toBeGreaterThan(trackedAt);
      expect(result.value).toContain('Use tabs.');
    }
    expect(writer.writes).toHaveLength(0);
  });

  it('returns only the personal block when the repository has no tracked policy', async () => {
    const { service } = setup([unit(1)]);
    const result = await service.composeForLaunch(TEST_CTX, {
      ...REPO,
      worktreePath: '/work/core',
    });
    expect(result.ok && result.value.startsWith('[PERSONAL REPO SHADOW]')).toBe(true);
  });
});

describe('RepoShadowService verifyClean', () => {
  it('passes a worktree with no shadow or bundle entries', async () => {
    const { service, worktrees } = setup([]);
    worktrees.result = ok([' M src/app.ts', '?? notes.txt']);
    expect((await service.verifyClean('/work/core', 'after')).ok).toBe(true);
  });

  it('reports an invariant violation for a porcelain entry that names a shadow, workspace state or bundle file', async () => {
    for (const line of [
      '?? .ambrosio/state.json',
      '!! .ambrosio-cache/x',
      '?? workspaces/main/repos/core/context/AGENTS.md',
      '?? units/decision/unit-1.md',
    ]) {
      const { service, worktrees } = setup([]);
      worktrees.result = ok([line]);
      const result = await service.verifyClean('/work/core', 'after');
      expect(!result.ok && result.error.code).toBe('invariant_violated');
    }
  });

  it('fails closed when the probe errors or returns unparsable output', async () => {
    const { service, worktrees } = setup([]);
    worktrees.result = err(appError('external_failed', 'git missing'));
    const probe = await service.verifyClean('/work/core', 'before');
    expect(!probe.ok && probe.error.code).toBe('unavailable');
    worktrees.result = ok(['garbage']);
    const parse = await service.verifyClean('/work/core', 'before');
    expect(!parse.ok && parse.error.code).toBe('unavailable');
  });
});

describe('RepoShadowService recompileForUnits', () => {
  it('recompiles only repositories that anchor a changed first or second tier unit', async () => {
    const { service, writer } = setup([
      unit(1),
      unit(2, { anchoredRepo: 'other' }),
      unit(3, { tier: 'T3', anchoredRepo: 'third' }),
    ]);
    const result = await service.recompileForUnits(TEST_CTX, ['unit-001', 'unit-003']);
    expect(result.ok && result.value.map((repo) => repo.repoSlug)).toEqual(['core']);
    expect(writer.writes.map((write) => write.repoSlug)).toEqual(['core']);
  });

  it('does nothing for an empty change set', async () => {
    const { service, writer } = setup([unit(1)]);
    const result = await service.recompileForUnits(TEST_CTX, []);
    expect(result.ok && result.value).toEqual([]);
    expect(writer.writes).toHaveLength(0);
  });
});
