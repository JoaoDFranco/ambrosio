// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { ProjectTemplate } from '@ambrosio/domain-projects';

import { ProjectLifecycleService, type ProjectLifecyclePorts } from './project-lifecycle-service';
import {
  InMemoryChangelogRepository,
  InMemoryHandoffPacketRepository,
  InMemoryProjectRepository,
  InMemoryRepoRegistry,
  RecordingAttentionSink,
  ScriptedHandoffSources,
  StaticRunCounter,
  TEST_CTX,
  createTestDeps,
} from './testing';

function setup(toggles: Parameters<typeof createTestDeps>[0] = {}) {
  const harness = createTestDeps(toggles, { 'tickets.provider': 'github' });
  const projects = new InMemoryProjectRepository();
  const packets = new InMemoryHandoffPacketRepository();
  const changelog = new InMemoryChangelogRepository();
  const sources = new ScriptedHandoffSources();
  const runs = new StaticRunCounter();
  const attention = new RecordingAttentionSink();
  const ports: ProjectLifecyclePorts = {
    projects,
    repos: new InMemoryRepoRegistry(['core']),
    packets,
    changelog,
    sources,
    runs,
    attention,
  };
  const service = new ProjectLifecycleService(harness.deps, ports);
  return { ...harness, projects, packets, changelog, sources, runs, attention, service };
}

describe('ProjectLifecycleService create', () => {
  it('applies the preset of each of the five templates', async () => {
    const { service } = setup();
    const expected: Record<ProjectTemplate, { paraKind: string; provider: string }> = {
      feature: { paraKind: 'project', provider: 'github' },
      study: { paraKind: 'project', provider: 'none' },
      investigation: { paraKind: 'project', provider: 'none' },
      personal: { paraKind: 'area', provider: 'none' },
      ops: { paraKind: 'area', provider: 'local_md' },
    };
    for (const [template, want] of Object.entries(expected) as [
      ProjectTemplate,
      { paraKind: string; provider: string },
    ][]) {
      const created = await service.create(TEST_CTX, {
        slug: `p-${template}`,
        title: template,
        template,
      });
      expect(created.ok && created.value.paraKind).toBe(want.paraKind);
      expect(created.ok && created.value.ticketProvider).toBe(want.provider);
    }
  });

  it('tags feature projects and records a creation event in the same transaction', async () => {
    const { service, projects, events, uow } = setup();
    const created = await service.create(TEST_CTX, {
      slug: 'checkout',
      title: 'Checkout',
      template: 'feature',
    });
    expect(created.ok).toBe(true);
    const id = created.ok ? created.value.id : '';
    expect(projects.settings.get(id)?.featureTag).toBe('feature:checkout');
    expect(events.events).toHaveLength(1);
    expect(events.events[0]?.type).toBe('project.created');
    expect(uow.commits).toBe(1);
  });

  it('rejects a duplicate slug with conflict and leaves one project', async () => {
    const { service, projects } = setup();
    const input = { slug: 'dup', title: 'Dup', template: 'personal' as const };
    await service.create(TEST_CTX, input);
    const second = await service.create(TEST_CTX, input);
    expect(!second.ok && second.error.code).toBe('conflict');
    expect(projects.projects.size).toBe(1);
  });

  it('rejects a study project that asks for an external tracker', async () => {
    const { service } = setup();
    const result = await service.create(TEST_CTX, {
      slug: 'learn',
      title: 'Learn',
      template: 'study',
      ticketProvider: 'external_tracker',
    });
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('rejects an invalid slug', async () => {
    const { service } = setup();
    const result = await service.create(TEST_CTX, {
      slug: 'Bad Slug',
      title: 'x',
      template: 'ops',
    });
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });
});

describe('ProjectLifecycleService configure', () => {
  it('updates settings and rejects a study provider other than none or local_md', async () => {
    const { service, projects } = setup();
    const created = await service.create(TEST_CTX, {
      slug: 'learn',
      title: 'L',
      template: 'study',
    });
    expect(created.ok).toBe(true);
    const rejected = await service.configure(TEST_CTX, 'learn', { ticketProvider: 'external_tracker' });
    expect(!rejected.ok && rejected.error.code).toBe('validation_failed');
    const accepted = await service.configure(TEST_CTX, 'learn', {
      ticketProvider: 'local_md',
      stages: ['a', 'b'],
      integrations: { slack: true },
    });
    expect(accepted.ok && accepted.value.ticketProvider).toBe('local_md');
    const id = created.ok ? created.value.id : '';
    expect(projects.settings.get(id)?.stages).toEqual(['a', 'b']);
    expect(projects.settings.get(id)?.integrations).toEqual({ slack: true });
  });

  it('returns not_found for an unknown project', async () => {
    const { service } = setup();
    const result = await service.configure(TEST_CTX, 'missing', { title: 'x' });
    expect(!result.ok && result.error.code).toBe('not_found');
  });
});

describe('ProjectLifecycleService attachRepo and archive', () => {
  it('attaches a registered repo idempotently and refuses an unknown one', async () => {
    const { service, projects } = setup();
    const created = await service.create(TEST_CTX, {
      slug: 'alpha',
      title: 'A',
      template: 'feature',
    });
    const id = created.ok ? created.value.id : '';
    expect((await service.attachRepo(TEST_CTX, 'alpha', 'core')).ok).toBe(true);
    expect((await service.attachRepo(TEST_CTX, 'alpha', 'core')).ok).toBe(true);
    expect(projects.repoLinks.get(id)?.size).toBe(1);
    const unknown = await service.attachRepo(TEST_CTX, 'alpha', 'nope');
    expect(!unknown.ok && unknown.error.code).toBe('not_found');
  });

  it('archives a project, removes it from the active list and keeps its settings', async () => {
    const { service, projects, clock } = setup();
    const created = await service.create(TEST_CTX, {
      slug: 'alpha',
      title: 'A',
      template: 'feature',
    });
    const id = created.ok ? created.value.id : '';
    const archived = await service.archive(TEST_CTX, 'alpha');
    expect(archived.ok && archived.value.paraKind).toBe('archive');
    expect(archived.ok && archived.value.archivedAt).toBe(clock.now().toISOString());
    const active = await projects.listActive();
    expect(active.ok && active.value).toHaveLength(0);
    expect(projects.settings.has(id)).toBe(true);
  });
});

describe('ProjectLifecycleService park and resume', () => {
  async function parked() {
    const env = setup();
    await env.service.create(TEST_CTX, { slug: 'alpha', title: 'A', template: 'feature' });
    env.sources.nextStepValue = { text: 'Write the migration', ref: 'ticket:K-1' };
    env.sources.reviewValue = { proposals: 2, contests: 1 };
    return env;
  }

  it('saves a packet and resumes it as the three sections without calling any source', async () => {
    const env = await parked();
    const saved = await env.service.park(TEST_CTX, 'alpha', 'halfway through tests');
    expect(saved.ok).toBe(true);
    const callsAfterPark = env.sources.calls;
    expect(callsAfterPark).toBe(5);
    env.clock.advanceMinutes(30);
    await env.changelog.append({ __brand: 'Tx' }, saved.ok ? saved.value.projectId : '', {
      kind: 'pr_merged',
      ref: 'core#4',
      summary: 'Merged the cart change',
      recordedAt: env.clock.now().toISOString(),
    });
    const resumed = await env.service.resume(TEST_CTX, 'alpha');
    expect(resumed.ok).toBe(true);
    if (resumed.ok) {
      expect(resumed.value.whereYouLeftOff).toContain('halfway through tests');
      expect(resumed.value.whereYouLeftOff).toContain('Proposals waiting: 2');
      expect(resumed.value.whatChanged).toEqual(['pr_merged: Merged the cart change (core#4)']);
      expect(resumed.value.nextStep).toBe('Write the migration (ticket:K-1)');
    }
    expect(env.sources.calls).toBe(callsAfterPark);
    expect(env.events.events.map((event) => event.type)).toContain('project.handoff_saved');
  });

  it('records an unavailable section when a source fails instead of failing the park', async () => {
    const env = await parked();
    env.sources.failing.add('openPrs');
    const saved = await env.service.park(TEST_CTX, 'alpha');
    expect(saved.ok && saved.value.openPrs.state).toBe('unavailable');
    expect(saved.ok && saved.value.worktreeState.state).toBe('ok');
    const resumed = await env.service.resume(TEST_CTX, 'alpha');
    expect(resumed.ok && resumed.value.whereYouLeftOff).toContain(
      'Open pull requests: unavailable',
    );
  });

  it('rejects a breadcrumb with a newline and saves nothing', async () => {
    const env = await parked();
    const result = await env.service.park(TEST_CTX, 'alpha', 'line one\nline two');
    expect(!result.ok && result.error.code).toBe('validation_failed');
    expect(env.packets.packets.size).toBe(0);
  });

  it('returns not_found when resuming a project that was never parked', async () => {
    const env = await parked();
    const result = await env.service.resume(TEST_CTX, 'alpha');
    expect(!result.ok && result.error.code).toBe('not_found');
  });
});

describe('ProjectLifecycleService attention', () => {
  const notice = (kind: string, projectId: string) => ({
    kind,
    projectId,
    ref: 'r',
    at: '2026-01-15T12:00:00.000Z',
  });

  it('drops a mechanical notice without calling the sink', async () => {
    const env = setup();
    const outcome = await env.service.notify(TEST_CTX, notice('ci_green', 'p1'));
    expect(outcome.ok && outcome.value).toEqual({
      delivered: false,
      reason: 'intervention_policy',
    });
    expect(env.attention.submitted).toHaveLength(0);
  });

  it('delivers an interrupting notice immediately', async () => {
    const env = setup();
    const outcome = await env.service.notify(TEST_CTX, notice('semantic_contest', 'p1'));
    expect(outcome.ok && outcome.value).toEqual({ delivered: true });
    expect(env.attention.submitted).toEqual([
      { ...notice('semantic_contest', 'p1'), deferred: false },
    ]);
  });

  it('defers another project notice while a project has focus, but not approvals', async () => {
    const env = setup();
    const a = await env.service.create(TEST_CTX, {
      slug: 'alpha',
      title: 'A',
      template: 'feature',
    });
    const b = await env.service.create(TEST_CTX, { slug: 'beta', title: 'B', template: 'feature' });
    await env.service.focus(TEST_CTX, 'alpha', true);
    await env.service.focus(TEST_CTX, 'beta', true);
    const bId = b.ok ? b.value.id : '';
    const aId = a.ok ? a.value.id : '';
    const deferred = await env.service.notify(TEST_CTX, notice('semantic_contest', aId));
    expect(deferred.ok && deferred.value).toEqual({ delivered: false, reason: 'focus_mode' });
    expect(env.attention.submitted[0]?.deferred).toBe(true);
    const approval = await env.service.notify(TEST_CTX, notice('approval_token', aId));
    expect(approval.ok && approval.value).toEqual({ delivered: true });
    const own = await env.service.notify(TEST_CTX, notice('semantic_contest', bId));
    expect(own.ok && own.value).toEqual({ delivered: true });
  });

  it('does not defer when the focus shield toggle is off', async () => {
    const env = setup({ 'attention.focusShield': 'off' });
    const a = await env.service.create(TEST_CTX, {
      slug: 'alpha',
      title: 'A',
      template: 'feature',
    });
    await env.service.create(TEST_CTX, { slug: 'beta', title: 'B', template: 'feature' });
    await env.service.focus(TEST_CTX, 'beta', true);
    const outcome = await env.service.notify(
      TEST_CTX,
      notice('semantic_contest', a.ok ? a.value.id : ''),
    );
    expect(outcome.ok && outcome.value).toEqual({ delivered: true });
  });

  it('warns about work in progress only above two active feature runs', async () => {
    const env = setup();
    env.runs.count = 2;
    const two = await env.service.wipStatus(TEST_CTX);
    expect(two.ok && two.value).toEqual({ activeFeatureRuns: 2, warning: false });
    env.runs.count = 3;
    const three = await env.service.wipStatus(TEST_CTX);
    expect(three.ok && three.value).toEqual({ activeFeatureRuns: 3, warning: true });
  });

  it('keeps one focused project at a time', async () => {
    const env = setup();
    await env.service.create(TEST_CTX, { slug: 'alpha', title: 'A', template: 'feature' });
    await env.service.create(TEST_CTX, { slug: 'beta', title: 'B', template: 'feature' });
    await env.service.focus(TEST_CTX, 'alpha', true);
    await env.service.focus(TEST_CTX, 'beta', true);
    const focused = [...env.projects.projects.values()].filter((project) => project.focus);
    expect(focused.map((project) => project.slug)).toEqual(['beta']);
  });
});
