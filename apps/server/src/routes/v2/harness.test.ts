// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { appError, err, ok } from '@ambrosio/kernel';
import {
  CSRF_HEADER_NAME,
  HARNESS_KINDS,
  HARNESS_ROUTES,
  SELF_IMPROVEMENT_ROUTES,
  type HarnessDiscoveryResponse,
  type RoutingPreviewResponse,
  type SelfImprovementMatrix,
} from '@ambrosio/schemas';

import { sessionCookieName } from '../../http/security.js';
import { assertTableCoverage } from '../route-kit.js';
import { authHeaders, buildModuleHarness, type FakeApprovals } from '../route-test-support.js';
import { registerHarnessRoutes, type HarnessRouteDeps } from './harness.js';

const PORT = 8822;
const ISO = '2026-03-28T12:00:00.000Z';
const HASH = `sha256:${'c'.repeat(64)}`;
const PROPOSAL_ID = '018f1234-5678-7890-abcd-ef1234567d01';
const OUTSIDE_PROPOSAL_ID = '018f1234-5678-7890-abcd-ef1234567d02';
const READINESS_FIELDS = [
  'kind',
  'binaryFound',
  'version',
  'versionCompatible',
  'authReady',
  'checkedAt',
];
const PREFIXES = ['/api/v2/ws/ws-oss'] as const;

const FAMILY_A = { familyId: 'family-a', kind: 'frontier_cloud' } as const;
const FAMILY_B = { familyId: 'family-b', kind: 'frontier_cloud' } as const;
const LOCAL_A = { familyId: 'local-a', kind: 'open_weight' } as const;
const LOCAL_B = { familyId: 'local-b', kind: 'open_weight' } as const;

type Fixture = {
  matrix: SelfImprovementMatrix;
  preview: RoutingPreviewResponse;
  patterns: { patternKey: string; steps: string[]; support: number; distinctDays: number }[];
  exports: { proposalId: string; names: string[] }[];
  probes: number;
};

function discovery(): HarnessDiscoveryResponse {
  return {
    items: HARNESS_KINDS.map((kind) => ({
      kind,
      binaryFound: kind !== 'opencode',
      ...(kind === 'opencode' ? {} : { version: '1.2.3' }),
      versionCompatible: kind !== 'opencode',
      authReady: kind === 'cursor',
      checkedAt: ISO,
    })),
  };
}

function buildDeps(fixture: Fixture, approvals: FakeApprovals): HarnessRouteDeps {
  const leaky = (): HarnessDiscoveryResponse => {
    const leaked = discovery().items.map((item) => ({
      ...item,
      token: 'secret-token-value',
      credentialPath: '/home/user/.config/secret',
    }));
    return { items: leaked };
  };
  return {
    harnesses: {
      discover: () => Promise.resolve(ok(leaky())),
      probe: () => {
        fixture.probes += 1;
        return Promise.resolve(ok(leaky()));
      },
      importArtifacts: (_ctx, input) =>
        Promise.resolve(
          ok({
            artifacts: [
              {
                kind: 'rule' as const,
                name: 'style-guide',
                sourceHarness: input.body.from,
                sourcePath: input.body.path,
                frontmatter: {},
                body: 'Prefer small functions.',
                appliesTo: [],
                contentSha256: HASH,
              },
            ],
            bundleSha256: HASH,
          }),
        ),
    },
    routing: {
      policy: () =>
        Promise.resolve(
          ok({
            airgapped: false,
            sidecar: false,
            rules: [
              {
                capability: 'code_review',
                assignment: {
                  role: 'opus_max' as const,
                  reasoningTier: 'high' as const,
                  family: FAMILY_A,
                },
              },
            ],
          }),
        ),
      preview: () => Promise.resolve(ok(fixture.preview)),
    },
    selfImprovement: {
      matrix: () => Promise.resolve(ok(fixture.matrix)),
      updateMatrix: (_ctx, input) => {
        fixture.matrix = input.body;
        return Promise.resolve(ok(fixture.matrix));
      },
      patterns: () => Promise.resolve(ok({ items: fixture.patterns })),
      shellExport: (_ctx, input) => {
        if (input.body.approvalId === undefined || !approvals.tokens.has(input.body.approvalId)) {
          return Promise.resolve(err(appError('approval_required', 'approval is required')));
        }
        if (input.body.proposalId === OUTSIDE_PROPOSAL_ID) {
          return Promise.resolve(
            err(appError('forbidden', 'the export target is outside the export directory')),
          );
        }
        fixture.exports.push({
          proposalId: input.body.proposalId,
          names: input.body.entries.map((entry) => entry.name),
        });
        return Promise.resolve(
          ok({
            relativePath: 'exports/shell-aliases.sh',
            sourceSnippet: 'source "$HOME/.ambrosio/exports/shell-aliases.sh"',
          }),
        );
      },
      breakers: () =>
        Promise.resolve(
          ok({
            items: [
              {
                automationId: 'nightly-mining',
                failures: 2,
                windowDays: 7,
                suspended: true,
                reason: 'failed 2 times within 7 days',
              },
            ],
          }),
        ),
    },
  };
}

async function build() {
  const fixture: Fixture = {
    matrix: {
      suggestSkills: true,
      suggestSensors: true,
      suggestShellAliases: false,
      suggestHooks: false,
      autoRunTier3Harbor: false,
    },
    preview: {
      capability: 'code_review',
      localOnly: false,
      author: { role: 'opus_max', reasoningTier: 'high', family: FAMILY_A },
      critic: { role: 'carbon_max', reasoningTier: 'high', family: FAMILY_B },
      banners: [],
    },
    patterns: [],
    exports: [],
    probes: 0,
  };
  const harness = await buildModuleHarness(PORT, (scope, approvals) => {
    registerHarnessRoutes(scope, buildDeps(fixture, approvals));
  });
  return { ...harness, fixture };
}

describe('harness, routing and self-improvement routes', () => {
  it('registers every harness and self-improvement table route on both mounts', async () => {
    const { app } = await build();
    for (const prefix of ['/api/v2/ws/:wsSlug']) {
      assertTableCoverage(app, HARNESS_ROUTES, prefix);
      assertTableCoverage(app, SELF_IMPROVEMENT_ROUTES, prefix);
    }
    await app.close();
  });

  it('reports every harness with readiness booleans and never a credential', async () => {
    const { app } = await build();
    for (const prefix of PREFIXES) {
      const response = await app.inject({
        method: 'GET',
        url: `${prefix}/harnesses`,
        headers: authHeaders(PORT),
      });
      expect(response.statusCode).toBe(200);
      const items = response.json<HarnessDiscoveryResponse>().items;
      expect(items.map((item) => item.kind)).toEqual([
        'cursor',
        'claude-code',
        'codex',
        'gemini',
        'opencode',
      ]);
      for (const item of items) {
        expect(typeof item.binaryFound).toBe('boolean');
        expect(typeof item.authReady).toBe('boolean');
        expect(Object.keys(item).every((key) => READINESS_FIELDS.includes(key))).toBe(true);
      }
      expect(response.body).not.toContain('secret-token-value');
      expect(response.body).not.toContain('credentialPath');
    }
    await app.close();
  });

  it('re-runs discovery on probe', async () => {
    const { app, fixture } = await build();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/harnesses/probe',
      headers: authHeaders(PORT),
    });
    expect(response.statusCode).toBe(200);
    expect(fixture.probes).toBe(1);
    expect(response.body).not.toContain('secret-token-value');
    await app.close();
  });

  it('previews imported artifacts and rejects a path that leaves the repository', async () => {
    const { app } = await build();
    const preview = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/harnesses/import',
      headers: authHeaders(PORT),
      payload: { from: 'cursor', path: '.cursor/rules/style-guide.mdc' },
    });
    expect(preview.statusCode).toBe(200);
    expect(
      preview.json<{ artifacts: { sourceHarness: string }[] }>().artifacts[0]?.sourceHarness,
    ).toBe('cursor');
    for (const path of ['../elsewhere', '/etc/passwd']) {
      const refused = await app.inject({
        method: 'POST',
        url: '/api/v2/ws/ws-oss/harnesses/import',
        headers: authHeaders(PORT),
        payload: { from: 'cursor', path },
      });
      expect(refused.statusCode).toBe(400);
    }
    const unknown = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/harnesses/import',
      headers: authHeaders(PORT),
      payload: { from: 'notepad', path: 'a.md' },
    });
    expect(unknown.statusCode).toBe(400);
    await app.close();
  });

  it('serves the routing policy and a preview whose critic family differs from the author', async () => {
    const { app } = await build();
    const policy = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/routing/policy',
      headers: authHeaders(PORT),
    });
    expect(policy.statusCode).toBe(200);
    const preview = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/routing/preview',
      headers: authHeaders(PORT),
      payload: { capability: 'code_review' },
    });
    expect(preview.statusCode).toBe(200);
    const body = preview.json<RoutingPreviewResponse>();
    expect(body.critic?.family.familyId).not.toBe(body.author.family.familyId);
    await app.close();
  });

  it('refuses a preview whose critic shares the author family or leaves local-only routing', async () => {
    const { app, fixture } = await build();
    fixture.preview = {
      ...fixture.preview,
      critic: { role: 'carbon_max', reasoningTier: 'high', family: FAMILY_A },
    };
    const sameFamily = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/routing/preview',
      headers: authHeaders(PORT),
      payload: { capability: 'code_review' },
    });
    expect(sameFamily.statusCode).toBe(500);
    expect(sameFamily.json<{ code: string }>().code).toBe('invariant_violated');

    fixture.preview = { ...fixture.preview, localOnly: true, critic: null };
    const hostedWhileLocal = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/routing/preview',
      headers: authHeaders(PORT),
      payload: { capability: 'code_review' },
    });
    expect(hostedWhileLocal.statusCode).toBe(500);

    fixture.preview = {
      ...fixture.preview,
      localOnly: true,
      author: { role: 'local_l2', reasoningTier: 'medium', family: LOCAL_A },
      critic: { role: 'local_l1', reasoningTier: 'medium', family: LOCAL_B },
    };
    const local = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/routing/preview',
      headers: authHeaders(PORT),
      payload: { capability: 'code_review' },
    });
    expect(local.statusCode).toBe(200);
    expect(local.json<RoutingPreviewResponse>().localOnly).toBe(true);
    await app.close();
  });

  it('reads and replaces the five-checkbox matrix and rejects other shapes', async () => {
    const { app, fixture } = await build();
    const next = {
      suggestSkills: false,
      suggestSensors: true,
      suggestShellAliases: true,
      suggestHooks: true,
      autoRunTier3Harbor: true,
    };
    const put = await app.inject({
      method: 'PUT',
      url: '/api/v2/ws/ws-oss/self-improvement/matrix',
      headers: authHeaders(PORT),
      payload: next,
    });
    expect(put.statusCode).toBe(200);
    expect(fixture.matrix).toEqual(next);
    const get = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/self-improvement/matrix',
      headers: authHeaders(PORT),
    });
    expect(get.json()).toEqual(next);
    for (const payload of [
      { ...next, extra: true },
      { suggestSkills: true },
      { ...next, suggestHooks: 'yes' },
    ]) {
      const invalid = await app.inject({
        method: 'PUT',
        url: '/api/v2/ws/ws-oss/self-improvement/matrix',
        headers: authHeaders(PORT),
        payload,
      });
      expect(invalid.statusCode).toBe(400);
    }
    await app.close();
  });

  it('refuses a matrix update from a cookie session without the CSRF header', async () => {
    const { app, fixture, sessionManager } = await build();
    const exchanged = sessionManager.exchange(sessionManager.issueExchangeToken('ws-oss'));
    expect(exchanged.ok).toBe(true);
    const sessionId = exchanged.ok ? exchanged.value.sessionId : '';
    const cookie = `${sessionCookieName('ws-oss')}=${sessionId}`;
    const payload = { ...fixture.matrix, suggestHooks: true };

    const blocked = await app.inject({
      method: 'PUT',
      url: '/api/v2/ws/ws-oss/self-improvement/matrix',
      headers: { host: `127.0.0.1:${PORT}`, cookie },
      payload,
    });
    expect(blocked.statusCode).toBe(403);
    expect(fixture.matrix.suggestHooks).toBe(false);

    const allowed = await app.inject({
      method: 'PUT',
      url: '/api/v2/ws/ws-oss/self-improvement/matrix',
      headers: { host: `127.0.0.1:${PORT}`, cookie, [CSRF_HEADER_NAME]: 'csrf-token' },
      payload,
    });
    expect(allowed.statusCode).toBe(200);
    expect(fixture.matrix.suggestHooks).toBe(true);
    await app.close();
  });

  it('lists only patterns mined from at least four sessions on two days', async () => {
    const { app, fixture } = await build();
    fixture.patterns = [
      {
        patternKey: 'git-status>git-diff',
        steps: ['git status', 'git diff'],
        support: 5,
        distinctDays: 3,
      },
      { patternKey: 'too-few-sessions', steps: ['ls'], support: 3, distinctDays: 3 },
      { patternKey: 'one-day', steps: ['pwd'], support: 9, distinctDays: 1 },
    ];
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/self-improvement/patterns',
      headers: authHeaders(PORT),
    });
    expect(response.statusCode).toBe(200);
    const items = response.json<{ items: { patternKey: string }[] }>().items;
    expect(items.map((item) => item.patternKey)).toEqual(['git-status>git-diff']);
    await app.close();
  });

  it('refuses a shell export without an approval and exports the staged snippet with one', async () => {
    const { app, approvals, fixture } = await build();
    const payload = {
      proposalId: PROPOSAL_ID,
      entries: [{ name: 'gs', body: 'git status --short' }],
    };
    const refused = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/self-improvement/shell-export',
      headers: authHeaders(PORT),
      payload,
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json<{ code: string }>().code).toBe('approval_required');
    const unknownApproval = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/self-improvement/shell-export',
      headers: authHeaders(PORT),
      payload: { ...payload, approvalId: '00000000-0000-4000-8000-0000000000ff' },
    });
    expect(unknownApproval.statusCode).toBe(409);
    expect(fixture.exports).toHaveLength(0);

    const issued = await approvals.issue({}, { action: 'shell.export', payload: {} });
    if (!issued.ok) {
      throw new Error('approval was not issued');
    }
    for (const prefix of PREFIXES) {
      const exported = await app.inject({
        method: 'POST',
        url: `${prefix}/self-improvement/shell-export`,
        headers: authHeaders(PORT),
        payload: { ...payload, approvalId: issued.value.id },
      });
      expect(exported.statusCode).toBe(200);
      expect(exported.json<{ sourceSnippet: string }>().sourceSnippet).toContain('source ');
    }
    expect(fixture.exports.at(-1)).toEqual({ proposalId: PROPOSAL_ID, names: ['gs'] });

    const badName = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/self-improvement/shell-export',
      headers: authHeaders(PORT),
      payload: {
        proposalId: PROPOSAL_ID,
        entries: [{ name: '../escape', body: 'true' }],
        approvalId: issued.value.id,
      },
    });
    expect(badName.statusCode).toBe(400);
    await app.close();
  });

  it('returns a service refusal of an export target outside the export directory unchanged', async () => {
    const { app, approvals } = await build();
    const issued = await approvals.issue({}, { action: 'shell.export', payload: {} });
    if (!issued.ok) {
      throw new Error('approval was not issued');
    }
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/self-improvement/shell-export',
      headers: authHeaders(PORT),
      payload: {
        proposalId: OUTSIDE_PROPOSAL_ID,
        entries: [{ name: 'gs', body: 'git status' }],
        approvalId: issued.value.id,
      },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json<{ code: string; detail?: string }>().code).toBe('forbidden');
    await app.close();
  });

  it('reports automation breakers with suspension state', async () => {
    const { app } = await build();
    const response = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/self-improvement/breakers',
      headers: authHeaders(PORT),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ items: { suspended: boolean }[] }>().items[0]?.suspended).toBe(true);
    await app.close();
  });
});
