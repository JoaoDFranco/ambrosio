// SPDX-License-Identifier: Apache-2.0
import { describe, expect, expectTypeOf, it } from 'vitest';

import { FeatureHubService } from './feature-hub-service';
import type { AffinityOutcomeInput } from './ports/hub';
import {
  InMemoryAffinityRepository,
  InMemoryChangelogRepository,
  InMemoryHandoffPacketRepository,
  InMemoryProjectRepository,
  InMemorySummaryStore,
  seedProject,
  ScriptedSummaryDrafter,
  StaticHubSources,
  TEST_CTX,
  createTestDeps,
} from './testing';

async function setup() {
  const harness = createTestDeps();
  const projects = new InMemoryProjectRepository();
  const sources = new StaticHubSources();
  const changelog = new InMemoryChangelogRepository();
  const summaries = new InMemorySummaryStore();
  const drafter = new ScriptedSummaryDrafter();
  const affinity = new InMemoryAffinityRepository();
  const packets = new InMemoryHandoffPacketRepository();
  const project = await seedProject(projects, 'checkout');
  const service = new FeatureHubService(harness.deps, {
    projects,
    sources,
    changelog,
    summaries,
    drafter,
    affinity,
    packets,
  });
  return {
    ...harness,
    projects,
    sources,
    changelog,
    summaries,
    drafter,
    affinity,
    packets,
    project,
    service,
  };
}

describe('FeatureHubService snapshot', () => {
  it('assembles the sorted matrix, filters packages by feature tag and includes the handoff banner', async () => {
    const env = await setup();
    env.sources.tickets = [
      { key: 'K-2', title: 'b', status: 'open' },
      { key: 'K-1', title: 'a', status: 'done' },
    ];
    env.sources.packages = [
      { key: 'pkg-b', tags: ['feature:checkout'] },
      { key: 'pkg-x', tags: ['feature:other'] },
    ];
    await env.packets.upsert(
      { __brand: 'Tx' },
      {
        projectId: env.project.id,
        breadcrumbNote: 'pick up here',
        worktreeState: { state: 'ok', value: [] },
        openPrs: { state: 'ok', value: [] },
        pendingTicketOps: { state: 'unavailable', reason: 'down' },
        pendingProposals: { state: 'ok', value: 0 },
        pendingContests: { state: 'ok', value: 0 },
        nextStep: { state: 'ok', value: null },
        parkedAt: '2026-01-15T11:00:00.000Z',
      },
    );
    const view = await env.service.snapshot(TEST_CTX, 'checkout');
    expect(view.ok && view.value.snapshot.tickets.map((t) => t.key)).toEqual(['K-1', 'K-2']);
    expect(view.ok && view.value.snapshot.packages).toEqual(['pkg-b']);
    expect(view.ok && view.value.handoff?.breadcrumbNote).toBe('pick up here');
  });

  it('returns not_found for an unknown project', async () => {
    const env = await setup();
    const view = await env.service.snapshot(TEST_CTX, 'missing');
    expect(!view.ok && view.error.code).toBe('not_found');
  });
});

describe('FeatureHubService changelog', () => {
  it('appends validated entries and rejects an unknown kind', async () => {
    const env = await setup();
    const good = await env.service.recordChange(TEST_CTX, {
      slug: 'checkout',
      kind: 'pr_merged',
      ref: 'core#9',
      summary: 'Merged',
    });
    expect(good.ok).toBe(true);
    expect(env.changelog.entries).toHaveLength(1);
    const bad = await env.service.recordChange(TEST_CTX, {
      slug: 'checkout',
      kind: 'whatever',
      ref: 'x',
      summary: 'x',
    });
    expect(!bad.ok && bad.error.code).toBe('validation_failed');
    expect(env.changelog.entries).toHaveLength(1);
  });
});

describe('FeatureHubService summary', () => {
  it('stores a short summary whose sentences all cite the snapshot', async () => {
    const env = await setup();
    env.sources.tickets = [{ key: 'K-1', title: 'a', status: 'open' }];
    env.drafter.text = 'K-1 is open and in progress.';
    const result = await env.service.refreshSummary(TEST_CTX, 'checkout');
    expect(result.ok && result.value.wordCount).toBe(6);
    expect(env.summaries.summaries.get(env.project.id)?.text).toBe('K-1 is open and in progress.');
  });

  it('rejects a summary over 180 words and keeps the previous one', async () => {
    const env = await setup();
    env.sources.tickets = [{ key: 'K-1', title: 'a', status: 'open' }];
    env.summaries.summaries.set(env.project.id, { text: 'K-1 old.', wordCount: 2 });
    env.drafter.text = `K-1 ${'word '.repeat(180)}end.`;
    const result = await env.service.refreshSummary(TEST_CTX, 'checkout');
    expect(!result.ok && result.error.code).toBe('validation_failed');
    expect(env.summaries.summaries.get(env.project.id)?.text).toBe('K-1 old.');
  });

  it('rejects a summary with an uncited sentence and persists nothing', async () => {
    const env = await setup();
    env.sources.tickets = [{ key: 'K-1', title: 'a', status: 'open' }];
    env.drafter.text = 'K-1 is open. Everything else is fine.';
    const result = await env.service.refreshSummary(TEST_CTX, 'checkout');
    expect(!result.ok && result.error.code).toBe('validation_failed');
    expect(env.summaries.summaries.size).toBe(0);
  });
});

describe('FeatureHubService affinity', () => {
  it('ranks deterministically and breaks ties on package key', async () => {
    const env = await setup();
    const outcome = { cleanMerge: true, verdictAccepted: true } as const;
    for (const packageKey of ['beta', 'alpha']) {
      await env.service.recordAffinityOutcome(TEST_CTX, {
        repoSlug: 'core',
        packageKey,
        ...outcome,
      });
    }
    await env.service.recordAffinityOutcome(TEST_CTX, {
      repoSlug: 'core',
      packageKey: 'gamma',
      cleanMerge: false,
      verdictAccepted: false,
    });
    const roles = new Map([
      ['alpha', 'implementer'],
      ['beta', 'implementer'],
      ['gamma', 'implementer'],
    ]);
    const ranked = await env.service.recommend(TEST_CTX, ['core'], 'implementer', roles);
    expect(ranked.ok && ranked.value.map((row) => row.packageKey)).toEqual([
      'alpha',
      'beta',
      'gamma',
    ]);
  });

  it('carries no person field in the outcome input', () => {
    expectTypeOf<keyof AffinityOutcomeInput>().toEqualTypeOf<
      'repoSlug' | 'packageKey' | 'cleanMerge' | 'verdictAccepted'
    >();
  });

  it('rejects an empty package key', async () => {
    const env = await setup();
    const result = await env.service.recordAffinityOutcome(TEST_CTX, {
      repoSlug: 'core',
      packageKey: ' ',
      cleanMerge: true,
      verdictAccepted: true,
    });
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });
});
