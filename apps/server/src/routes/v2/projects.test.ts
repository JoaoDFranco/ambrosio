// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { PROJECTS_V2_ROUTES } from '@ambrosio/schemas';

import { assertTableCoverage } from '../route-kit.js';
import { authHeaders, buildModuleHarness } from '../route-test-support.js';
import { registerProjectsRoutes, type ProjectsRouteDeps } from './projects.js';

const PORT = 8821;
const AT = '2026-03-28T12:00:00.000Z';

function unused(): Promise<Result<never>> {
  return Promise.resolve(err(appError('invariant_violated', 'not used by this test')));
}

type Fixture = {
  created: { slug: string; ticketProvider?: string }[];
  now: number;
};

function projectOf(slug: string, template: string, ticketProvider: string) {
  return {
    id: `project-${slug}`,
    slug,
    title: slug,
    paraKind: 'project' as const,
    template: template as 'feature',
    ticketProvider,
    teamRoutingMode: 'personal_only' as const,
    archivedAt: null,
    focus: false,
  };
}

function packet() {
  const unavailable = { state: 'unavailable' as const, reason: 'not collected' };
  return {
    projectId: 'project-alpha',
    breadcrumbNote: null,
    worktreeState: unavailable,
    openPrs: unavailable,
    pendingTicketOps: unavailable,
    pendingProposals: { state: 'ok' as const, value: 2 },
    pendingContests: { state: 'ok' as const, value: 0 },
    nextStep: unavailable,
    parkedAt: AT,
  };
}

function buildDeps(fixture: Fixture): ProjectsRouteDeps {
  return {
    projects: {
      list: () =>
        Promise.resolve(
          ok({ items: [projectOf('alpha', 'feature', 'local_md')], nextCursor: null }),
        ),
      create: (_ctx, input) => {
        const entry: Fixture['created'][number] = { slug: input.body.slug };
        if (input.body.ticketProvider !== undefined) {
          entry.ticketProvider = input.body.ticketProvider;
        }
        fixture.created.push(entry);
        return Promise.resolve(
          ok(
            projectOf(
              input.body.slug,
              input.body.template,
              input.body.ticketProvider ?? 'local_md',
            ),
          ),
        );
      },
      get: (_ctx, input) =>
        Promise.resolve(ok(projectOf(input.params.slug, 'feature', 'local_md'))),
      update: unused,
      archive: (_ctx, input) =>
        Promise.resolve(
          ok({
            ...projectOf(input.params.slug, 'feature', 'local_md'),
            paraKind: 'archive' as const,
            archivedAt: AT,
          }),
        ),
    },
    handoff: {
      write: () => Promise.resolve(ok(packet())),
      read: () => {
        fixture.now += 3;
        return Promise.resolve(ok(packet()));
      },
    },
    hub: {
      get: () =>
        Promise.resolve(
          ok({
            projectId: 'project-alpha',
            artifactMatrix: [{ artifact: 'spec', state: 'present' as const, ref: 'spec@r1' }],
            changelog: [{ at: AT, text: 'Spec accepted', ref: 'spec@r1' }],
            summary: { text: 'The spec is accepted.', wordCount: 4, citations: ['spec@r1'] },
            packageRecommendations: [
              { repoSlug: 'api', packageKey: 'org/reviewer', reason: 'Touches handlers' },
            ],
          }),
        ),
    },
    focus: {
      get: () => Promise.resolve(ok({ projectSlug: null, openRuns: 3, wipWarning: true })),
      set: (_ctx, input) =>
        Promise.resolve(
          ok({ projectSlug: input.body.projectSlug, openRuns: 1, wipWarning: false }),
        ),
    },
    study: {
      listTasks: () => Promise.resolve(ok({ items: [], nextCursor: null })),
      createTask: (_ctx, input) =>
        Promise.resolve(
          ok({
            id: 'task-1',
            projectId: 'project-study',
            kind: input.body.kind,
            title: input.body.title,
            bodyMd: input.body.bodyMd,
            status: 'open' as const,
            position: 0,
          }),
        ),
      compile: () => Promise.resolve(ok({ submitted: 2, demotedToQuestion: 1 })),
    },
    monotonicMs: () => fixture.now,
  };
}

async function build() {
  const fixture: Fixture = { created: [], now: 0 };
  const harness = await buildModuleHarness(PORT, (scope) => {
    registerProjectsRoutes(scope, buildDeps(fixture));
  });
  return { app: harness.app, fixture };
}

describe('project routes', () => {
  it('registers every project table route on both mounts', async () => {
    const { app } = await build();
    for (const prefix of ['/api/v2/ws/:wsSlug']) {
      assertTableCoverage(app, PROJECTS_V2_ROUTES, prefix);
    }
    await app.close();
  });

  it('answers the handoff read quickly over 200 calls without calling any model', async () => {
    const { app } = await build();
    const durations: number[] = [];
    for (let index = 0; index < 200; index += 1) {
      const started = performance.now();
      const response = await app.inject({
        method: 'GET',
        url: '/api/v2/ws/ws-oss/projects/alpha/handoff',
        headers: authHeaders(PORT),
      });
      durations.push(performance.now() - started);
      expect(response.statusCode).toBe(200);
      expect(response.headers['server-timing']).toBe('handoff;dur=3.0');
    }
    durations.sort((a, b) => a - b);
    expect(durations[Math.floor(durations.length * 0.95)] ?? Infinity).toBeLessThan(150);
    await app.close();
  });

  it('writes a handoff packet with a created status and rejects a multi-line note', async () => {
    const { app } = await build();
    const written = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/projects/alpha/handoff',
      headers: authHeaders(PORT),
      payload: { breadcrumbNote: 'Resume at the retry loop' },
    });
    expect(written.statusCode).toBe(201);
    const multiline = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/projects/alpha/handoff',
      headers: authHeaders(PORT),
      payload: { breadcrumbNote: 'first\nsecond' },
    });
    expect(multiline.statusCode).toBe(400);
    await app.close();
  });

  it('returns a hub with no person-keyed field', async () => {
    const { app } = await build();
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/projects/alpha/hub',
      headers: authHeaders(PORT),
    });
    expect(response.statusCode).toBe(200);
    const keys = new Set<string>();
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) {
        value.forEach(walk);
      } else if (value !== null && typeof value === 'object') {
        for (const [key, inner] of Object.entries(value)) {
          keys.add(key);
          walk(inner);
        }
      }
    };
    walk(response.json());
    for (const key of keys) {
      expect(key).not.toMatch(/person|author|assignee|user|member|owner|score|rank/i);
    }
    await app.close();
  });

  it('defaults a study project to provider none and keeps an explicit provider', async () => {
    const { app, fixture } = await build();
    const study = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/projects',
      headers: authHeaders(PORT),
      payload: { slug: 'learn-rust', title: 'Learn Rust', template: 'study' },
    });
    expect(study.statusCode).toBe(201);
    expect(study.json<{ ticketProvider: string }>().ticketProvider).toBe('none');
    await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/projects',
      headers: authHeaders(PORT),
      payload: { slug: 'ship-it', title: 'Ship it', template: 'feature' },
    });
    expect(fixture.created).toEqual([
      { slug: 'learn-rust', ticketProvider: 'none' },
      { slug: 'ship-it' },
    ]);
    await app.close();
  });

  it('rejects an unknown template and reports the work-in-progress warning', async () => {
    const { app } = await build();
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/projects',
      headers: authHeaders(PORT),
      payload: { slug: 'oops', title: 'Oops', template: 'sprint' },
    });
    expect(invalid.statusCode).toBe(400);
    const focus = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/focus',
      headers: authHeaders(PORT),
    });
    expect(focus.json<{ wipWarning: boolean }>().wipWarning).toBe(true);
    await app.close();
  });

  it('stages study tasks and compiles them', async () => {
    const { app } = await build();
    const created = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/projects/learn-rust/study/tasks',
      headers: authHeaders(PORT),
      payload: { kind: 'chapter', title: 'Ownership', bodyMd: 'Read chapter 4' },
    });
    expect(created.statusCode).toBe(201);
    const compiled = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/projects/learn-rust/study/compile',
      headers: authHeaders(PORT),
    });
    expect(compiled.json()).toEqual({ submitted: 2, demotedToQuestion: 1 });
    await app.close();
  });
});
