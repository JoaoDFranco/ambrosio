// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import {
  BLUEPRINTS_ROUTES,
  PACKAGES_V2_ROUTES,
  type AgentPackageManifest,
  type KnowledgeReference,
} from '@ambrosio/schemas';

import { registerBlueprintsRoutes, type BlueprintsRouteDeps } from './blueprints.js';
import { assertTableCoverage } from './route-kit.js';
import { authHeaders, buildModuleHarness, type FakeApprovals } from './route-test-support.js';

const PORT = 8803;
const REFERENCE_ID = '018f1234-5678-7890-abcd-ef1234567811';
const CATALOGUE_ID = '018f1234-5678-7890-abcd-ef1234567812';

const MANIFEST: AgentPackageManifest = {
  apiVersion: 'ambrosio/v1',
  kind: 'AgentPackage',
  metadata: {
    key: 'reviewer-example',
    version: '0.4.0',
    description: 'Example reviewer package.',
    license: 'Apache-2.0',
    source: {
      kind: 'git',
      url: 'https://example.com/repo.git',
      commit: 'a'.repeat(40),
    },
    contentHash: `sha256:${'1'.repeat(64)}`,
  },
  spec: {
    blueprint: 'blueprint.yaml',
    card: {
      whenToUse: ['metrics'],
      notFor: ['docs'],
      inputs: ['review-bundle'],
      outputs: ['findings.json'],
      typicalCost: { minutes: 6, cursorUsage: 'low' },
    },
    permissions: { shell: ['rg'], mcp: [], network: false, scripts: [] },
    knowledgeBag: { required: false, layers: ['public'], tokenBudget: 1500 },
    compat: { ambrosio: '>=1.1.0' },
  },
};

function referenceWith(
  status: KnowledgeReference['status'],
  origin: KnowledgeReference['origin'],
): KnowledgeReference {
  return {
    key: 'implementer-backend/ref/example@r1',
    agents: ['implementer-backend'],
    layer: 'team',
    kind: 'exemplar',
    body: 'Follow the exemplar pattern for flag-gated changes.',
    pointers: [],
    appliesWhen: {},
    origin,
    source: { kind: 'manual' },
    status,
    weight: 0.5,
    usage: { injected: 0, cited: 0 },
  };
}

type Fixture = {
  teamCatalogueOn: boolean;
  importOn: boolean;
  verified: Set<string>;
  reference: KnowledgeReference;
  exportModes: string[];
};

function unused(): Promise<Result<never>> {
  return Promise.resolve(err(appError('invariant_violated', 'not used by this test')));
}

function buildDeps(fixture: Fixture, approvals: FakeApprovals): BlueprintsRouteDeps {
  return {
    blueprints: {
      list: () => Promise.resolve(ok({ items: [], nextCursor: null })),
      effective: unused,
      compile: (_ctx, input) =>
        Promise.resolve(
          ok({
            files: [],
            contentHash: `sha256:${(input.query.target === 'run-bundle' ? 'c' : 'd').repeat(64)}`,
          }),
        ),
      runEvals: unused,
    },
    agents: {
      list: () => Promise.resolve(ok({ items: [], nextCursor: null })),
      get: unused,
      importAgent: () => {
        if (!fixture.importOn) {
          return Promise.resolve(err(appError('toggle_off', 'agents.import is off')));
        }
        return Promise.resolve(
          ok({
            status: 'trial' as const,
            manifest: MANIFEST,
            permissionDiff: { requested: [], granted: [], denied: [] },
            scripts: [],
            scriptsTrusted: false as const,
          }),
        );
      },
      exportAgent: (_ctx, input) => {
        fixture.exportModes.push(input.body.mode);
        return Promise.resolve(
          ok({ path: '/tmp/agent.zip', contentHash: `sha256:${'e'.repeat(64)}` }),
        );
      },
      trust: unused,
      pin: unused,
      propose: (_ctx, input) => {
        if (!fixture.teamCatalogueOn) {
          return Promise.resolve(err(appError('toggle_off', 'agents.catalogue.team is off')));
        }
        const approvalId = input.body.approvalId;
        if (approvalId === undefined || !approvals.tokens.has(approvalId)) {
          return Promise.resolve(err(appError('approval_required', 'approval is required')));
        }
        return Promise.resolve(
          ok({
            id: CATALOGUE_ID,
            agentKey: input.params.key,
            status: 'proposed',
            createdAt: '2026-03-28T12:00:00.000Z',
          }),
        );
      },
      listCatalogues: () => Promise.resolve(ok({ items: [], nextCursor: null })),
      createCatalogue: unused,
      syncCatalogue: unused,
    },
    bags: {
      list: () => Promise.resolve(ok({ items: [fixture.reference], nextCursor: null })),
      create: () => {
        fixture.reference = referenceWith('candidate', 'machine');
        return Promise.resolve(ok(fixture.reference));
      },
      decide: (ctx, input) => {
        if (ctx.actor !== 'human') {
          return Promise.resolve(err(appError('forbidden', 'only a human decides')));
        }
        fixture.reference = {
          ...fixture.reference,
          status: input.body.decision === 'accept' ? 'active' : 'retired',
        };
        return Promise.resolve(ok(fixture.reference));
      },
      history: unused,
    },
    packages: {
      list: (_ctx, input) =>
        Promise.resolve(
          ok({
            items: [
              {
                key: 'review/security',
                version: '1.0.0',
                description: 'Security reviewer',
                category: 'Reviewer' as const,
                featureTags: [],
                repoTags: [],
                quarantineStatus: input.query.status ?? ('quarantined' as const),
                activated: false,
                securityBadge: 'pending' as const,
                liftBadge: 'unevaluated' as const,
              },
            ],
            nextCursor: null,
          }),
        ),
      importPackage: () =>
        Promise.resolve(
          ok({ status: 'quarantined' as const, staged: ['review/security'], rejected: [] }),
        ),
      scan: () =>
        Promise.resolve(
          ok({
            status: 'verified' as const,
            failedTier: null,
            sarifSummary: { critical: 0, high: 0, medium: 1, low: 2 },
            tokenCount: 420,
            duplicateSimilarity: 0.31,
            lift: 0.12,
          }),
        ),
      activate: (_ctx, input) => {
        if (!fixture.verified.has(input.params.key)) {
          return Promise.resolve(
            err(appError('precondition_failed', 'only a verified package can be activated')),
          );
        }
        return Promise.resolve(
          ok({
            key: input.params.key,
            version: input.body.version,
            activated: true as const,
            contentHash: `sha256:${'f'.repeat(64)}`,
          }),
        );
      },
      exportByTag: (_ctx, tag) =>
        Promise.resolve(ok({ filename: `${tag}.ambpack`, content: new Uint8Array([1, 2, 3]) })),
      putFlavour: (_ctx, input) =>
        Promise.resolve(
          ok({
            key: input.body.key,
            basePackage: input.body.basePackage,
            mutatesPackage: false as const,
          }),
        ),
      decideBag: (_ctx, input) => {
        const { approvalId, baseReferenceRev } = input.body;
        if (!approvals.tokens.has(approvalId)) {
          return Promise.resolve(err(appError('approval_required', 'approval is required')));
        }
        if (baseReferenceRev !== 3) {
          return Promise.resolve(
            err(appError('conflict', 'reference revision no longer matches the approval')),
          );
        }
        return Promise.resolve(ok(fixture.reference));
      },
    },
  };
}

async function build(): Promise<{
  app: Awaited<ReturnType<typeof buildModuleHarness>>['app'];
  approvals: FakeApprovals;
  fixture: Fixture;
}> {
  const fixture: Fixture = {
    teamCatalogueOn: true,
    importOn: true,
    verified: new Set(),
    reference: referenceWith('active', 'human'),
    exportModes: [],
  };
  const harness = await buildModuleHarness(PORT, (scope, approvals) => {
    registerBlueprintsRoutes(scope, buildDeps(fixture, approvals));
  });
  return { app: harness.app, approvals: harness.approvals, fixture };
}

describe('blueprint and package routes', () => {
  it('registers the blueprint table and the package table on both mounts', async () => {
    const { app } = await build();
    for (const prefix of ['/api/v2/ws/:wsSlug']) {
      assertTableCoverage(app, BLUEPRINTS_ROUTES, prefix);
      assertTableCoverage(app, PACKAGES_V2_ROUTES, prefix);
    }
    expect(BLUEPRINTS_ROUTES).toHaveLength(18);
    expect(PACKAGES_V2_ROUTES).toHaveLength(7);
    await app.close();
  });

  it('compiles a blueprint for the requested target and returns its pinned hash', async () => {
    const { app } = await build();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/blueprints/implementer-backend/compile?target=run-bundle',
      headers: authHeaders(PORT),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ contentHash: string }>().contentHash).toBe(`sha256:${'c'.repeat(64)}`);
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/blueprints/implementer-backend/compile?target=unknown',
      headers: authHeaders(PORT),
    });
    expect(invalid.statusCode).toBe(400);
    await app.close();
  });

  it('imports an agent as trial with scripts disabled and answers toggle_off when imports are off', async () => {
    const { app, fixture } = await build();
    const payload = { source: { kind: 'folder', path: '/tmp/agent' } };
    const imported = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/agents/import',
      headers: authHeaders(PORT),
      payload,
    });
    expect(imported.statusCode).toBe(201);
    expect(imported.json<{ status: string; scriptsTrusted: boolean }>()).toMatchObject({
      status: 'trial',
      scriptsTrusted: false,
    });
    fixture.importOn = false;
    const refused = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/agents/import',
      headers: authHeaders(PORT),
      payload,
    });
    expect(refused.statusCode).toBe(403);
    expect(refused.json<{ code: string }>().code).toBe('toggle_off');
    await app.close();
  });

  it('refuses to propose an agent without an approval and when the team catalogue is off', async () => {
    const { app, approvals, fixture } = await build();
    const url = '/api/v2/ws/ws-oss/agents/implementer-backend/propose';
    const missing = await app.inject({
      method: 'POST',
      url,
      headers: authHeaders(PORT),
      payload: { rationale: 'Useful to the team' },
    });
    expect(missing.statusCode).toBe(409);
    expect(missing.json<{ code: string }>().code).toBe('approval_required');

    const issued = await approvals.issue({}, { action: 'catalogue.propose', payload: {} });
    if (!issued.ok) {
      throw new Error('approval was not issued');
    }
    const allowed = await app.inject({
      method: 'POST',
      url,
      headers: authHeaders(PORT),
      payload: { rationale: 'Useful to the team', approvalId: issued.value.id },
    });
    expect(allowed.statusCode).toBe(201);

    fixture.teamCatalogueOn = false;
    const off = await app.inject({
      method: 'POST',
      url,
      headers: authHeaders(PORT),
      payload: { rationale: 'Useful to the team', approvalId: issued.value.id },
    });
    expect(off.statusCode).toBe(403);
    expect(off.json<{ code: string }>().code).toBe('toggle_off');
    await app.close();
  });

  it('accepts only the three export modes', async () => {
    const { app, fixture } = await build();
    const url = '/api/v2/ws/ws-oss/agents/implementer-backend/export';
    for (const mode of ['skill', 'skill+team', 'skill+public']) {
      const response = await app.inject({
        method: 'POST',
        url,
        headers: authHeaders(PORT),
        payload: { mode },
      });
      expect(response.statusCode).toBe(200);
    }
    const raw = await app.inject({
      method: 'POST',
      url,
      headers: authHeaders(PORT),
      payload: { mode: 'raw' },
    });
    expect(raw.statusCode).toBe(400);
    expect(fixture.exportModes).toEqual(['skill', 'skill+team', 'skill+public']);
    await app.close();
  });

  it('keeps a new bag reference a candidate until a human decision activates it', async () => {
    const { app } = await build();
    const created = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/agents/implementer-backend/bag/references',
      headers: authHeaders(PORT),
      payload: {
        layer: 'team',
        kind: 'exemplar',
        body: 'Prefer small functions.',
        pointers: [],
        appliesWhen: {},
        source: { kind: 'manual' },
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json<{ status: string }>().status).toBe('candidate');

    const listed = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/agents/implementer-backend/bag',
      headers: authHeaders(PORT),
    });
    expect(listed.json<{ items: { status: string }[] }>().items[0]?.status).toBe('candidate');

    const decided = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/references/${REFERENCE_ID}/decision`,
      headers: authHeaders(PORT),
      payload: { decision: 'accept' },
    });
    expect(decided.statusCode).toBe(200);
    expect(decided.json<{ status: string }>().status).toBe('active');
    await app.close();
  });

  it('lists packages with the requested filters', async () => {
    const { app } = await build();
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/packages?category=Reviewer&tag=feature:security&status=verified',
      headers: authHeaders(PORT),
    });
    expect(response.statusCode).toBe(200);
    expect(
      response.json<{ items: { quarantineStatus: string }[] }>().items[0]?.quarantineStatus,
    ).toBe('verified');
    const invalid = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/packages?status=trusted',
      headers: authHeaders(PORT),
    });
    expect(invalid.statusCode).toBe(400);
    await app.close();
  });

  it('lands an imported package quarantined and reports the scan summary without contents', async () => {
    const { app } = await build();
    const imported = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/packages/import',
      headers: authHeaders(PORT),
      payload: { source: { kind: 'path', ref: '/tmp/pack' } },
    });
    expect(imported.statusCode).toBe(201);
    expect(imported.json<{ status: string }>().status).toBe('quarantined');

    const scanned = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/packages/review%2Fsecurity/scan',
      headers: authHeaders(PORT),
      payload: {},
    });
    expect(scanned.statusCode).toBe(200);
    expect(Object.keys(scanned.json<Record<string, unknown>>()).sort()).toEqual([
      'duplicateSimilarity',
      'failedTier',
      'lift',
      'sarifSummary',
      'status',
      'tokenCount',
    ]);
    await app.close();
  });

  it('refuses to activate a package that is not verified and activates a verified one', async () => {
    const { app, approvals, fixture } = await build();
    const issued = await approvals.issue({}, { action: 'package.activate', payload: {} });
    if (!issued.ok) {
      throw new Error('approval was not issued');
    }
    const payload = { version: '1.0.0', approvalId: issued.value.id };
    const key = 'security-reviewer';
    const notVerified = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/packages/${key}/activate`,
      headers: authHeaders(PORT),
      payload,
    });
    expect(notVerified.statusCode).toBe(412);

    fixture.verified.add(key);
    const activated = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/packages/${key}/activate`,
      headers: authHeaders(PORT),
      payload,
    });
    expect(activated.statusCode).toBe(200);
    expect(activated.json<{ activated: boolean }>().activated).toBe(true);
    await app.close();
  });

  it('exports packages by tag as an attachment download', async () => {
    const { app } = await build();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/packages/export',
      headers: authHeaders(PORT),
      payload: { tag: 'feature:security' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('application/octet-stream');
    expect(response.headers['content-disposition']).toBe(
      'attachment; filename="feature:security.ambpack"',
    );
    expect([...response.rawPayload]).toEqual([1, 2, 3]);
    await app.close();
  });

  it('stores a flavour overlay without mutating the package', async () => {
    const { app } = await build();
    const response = await app.inject({
      method: 'PUT',
      url: '/api/v2/ws/ws-oss/packages/security-reviewer/flavour',
      headers: authHeaders(PORT),
      payload: {
        apiVersion: 'ambrosio/v2',
        kind: 'PackageFlavour',
        key: 'security-reviewer-direct',
        basePackage: { key: 'security-reviewer', versionRange: '^1.0.0' },
        tone: 'direct',
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ mutatesPackage: boolean }>().mutatesPackage).toBe(false);
    await app.close();
  });

  it('refuses a package bag decision without approval and when the revision is stale', async () => {
    const { app, approvals } = await build();
    const base = {
      referenceId: REFERENCE_ID,
      baseReferenceRev: 3,
      payloadHash: `sha256:${'b'.repeat(64)}`,
      decision: 'accept' as const,
    };
    const missing = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/packages/security-reviewer/bag-decisions',
      headers: authHeaders(PORT),
      payload: { ...base, approvalId: '77777777-7777-4777-8777-777777777777' },
    });
    expect(missing.statusCode).toBe(409);
    expect(missing.json<{ code: string }>().code).toBe('approval_required');

    const issued = await approvals.issue(
      {},
      { action: 'knowledge.accept', payload: { referenceId: REFERENCE_ID, baseRev: 3 } },
    );
    const approvalId = issued.ok ? issued.value.id : '';
    const stale = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/packages/security-reviewer/bag-decisions',
      headers: authHeaders(PORT),
      payload: { ...base, approvalId, baseReferenceRev: 2 },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json<{ code: string }>().code).toBe('conflict');

    const decided = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/packages/security-reviewer/bag-decisions',
      headers: authHeaders(PORT),
      payload: { ...base, approvalId },
    });
    expect(decided.statusCode).toBe(200);
    await app.close();
  });
});
