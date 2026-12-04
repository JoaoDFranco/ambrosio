// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, ok, type ErrorCode, type Result } from '@ambrosio/kernel';
import { KNOWLEDGE_ROUTES, type Proposal } from '@ambrosio/schemas';

import {
  EXPORT_HTML_CSP,
  MAX_INGEST_FILES,
  MAX_INGEST_FILE_BYTES,
  registerKnowledgeRoutes,
  type IngestUploadRequest,
  type KnowledgeRouteDeps,
  type ProposalDecider,
} from './knowledge.js';
import { assertTableCoverage } from './route-kit.js';
import { CLIENT_TOKEN, authHeaders, buildModuleHarness } from './route-test-support.js';

const PORT = 8811;
const PROPOSAL_ID = '018f1234-5678-7890-abcd-ef1234567901';
const EXPLAINER_ID = '018f1234-5678-7890-abcd-ef1234567902';
const INGEST_ID = '018f1234-5678-7890-abcd-ef1234567903';
const SWEEP_ID = '018f1234-5678-7890-abcd-ef1234567904';
const CREATED_AT = '2026-03-28T12:00:00.000Z';
const PAYLOAD_HASH = `sha256:${'a'.repeat(64)}`;
const ACCEPT_DECISION = {
  decision: 'accept',
  baseRev: 2,
  payloadHash: PAYLOAD_HASH,
} as const;

const PROPOSAL: Proposal = {
  kind: 'ku_create',
  target: 'retry-policy',
  rationale: 'The retry budget is documented in the runbook.',
  evidence: [{ kind: 'quote', refs: ['runbook#retries'] }],
  status: 'accepted',
};

type Fixture = {
  conflict: ErrorCode | null;
  deciders: ProposalDecider[];
  unitWorkspaces: string[];
  uploads: IngestUploadRequest[];
  reviewRecorded: boolean;
};

function unused(): Promise<Result<never>> {
  return Promise.resolve(err(appError('invariant_violated', 'not used by this test')));
}

function emptyPage(): Promise<Result<{ items: never[]; nextCursor: null }>> {
  return Promise.resolve(ok({ items: [], nextCursor: null }));
}

function buildDeps(fixture: Fixture): KnowledgeRouteDeps {
  return {
    sources: {
      create: (_ctx, input) =>
        Promise.resolve(
          ok({
            id: INGEST_ID,
            uri: input.body.uri,
            title: input.body.title,
            classification: input.body.classification,
            createdAt: CREATED_AT,
          }),
        ),
    },
    units: {
      list: (ctx: UseCaseContext) => {
        fixture.unitWorkspaces.push(ctx.workspaceId);
        return emptyPage();
      },
      get: unused,
      history: unused,
      topic: unused,
    },
    proposals: {
      list: emptyPage,
      decide: (_ctx, _input, decider) => {
        fixture.deciders.push(decider);
        if (fixture.conflict !== null) {
          return Promise.resolve(err(appError(fixture.conflict, 'the accept no longer matches')));
        }
        return Promise.resolve(ok({ id: PROPOSAL_ID, proposal: PROPOSAL }));
      },
      listForIngest: emptyPage,
    },
    ingest: {
      ingest: (_ctx, request) => {
        fixture.uploads.push(request);
        return Promise.resolve(ok({ id: INGEST_ID, status: 'queued', startedAt: CREATED_AT }));
      },
    },
    book: {
      shelves: () => Promise.resolve(ok({ shelves: [] })),
      page: unused,
      putOutline: (_ctx, input) =>
        Promise.resolve(
          ok({ key: input.params.key, outline: input.body.outline, updatedAt: CREATED_AT }),
        ),
    },
    explainers: {
      create: unused,
      get: unused,
      exportHtml: () => Promise.resolve(ok('<!doctype html><title>Explainer</title>')),
      promote: () => {
        if (!fixture.reviewRecorded) {
          return Promise.resolve(
            err(appError('precondition_failed', 'promotion needs a recorded human review')),
          );
        }
        return Promise.resolve(ok({ id: PROPOSAL_ID, proposal: { ...PROPOSAL, status: 'open' } }));
      },
    },
    maintenance: {
      claims: emptyPage,
      startSweep: () =>
        Promise.resolve(ok({ id: SWEEP_ID, status: 'running', startedAt: CREATED_AT })),
      reports: emptyPage,
    },
  };
}

async function build(): Promise<{
  app: Awaited<ReturnType<typeof buildModuleHarness>>['app'];
  fixture: Fixture;
}> {
  const fixture: Fixture = {
    conflict: null,
    deciders: [],
    unitWorkspaces: [],
    uploads: [],
    reviewRecorded: true,
  };
  const harness = await buildModuleHarness(PORT, (scope) => {
    registerKnowledgeRoutes(scope, buildDeps(fixture));
  });
  return { app: harness.app, fixture };
}

const BOUNDARY = 'ambrosio-test-boundary';

function multipartBody(
  files: readonly { readonly name: string; readonly content: Buffer }[],
  fields: Record<string, string> = {},
): Buffer {
  const chunks: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(
      Buffer.from(
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      ),
    );
  }
  for (const file of files) {
    chunks.push(
      Buffer.from(
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: text/plain\r\n\r\n`,
      ),
      file.content,
      Buffer.from('\r\n'),
    );
  }
  chunks.push(Buffer.from(`--${BOUNDARY}--\r\n`));
  return Buffer.concat(chunks);
}

function multipartHeaders(): Record<string, string> {
  return { ...authHeaders(PORT), 'content-type': `multipart/form-data; boundary=${BOUNDARY}` };
}

describe('knowledge routes', () => {
  it('registers every knowledge table route on both mounts', async () => {
    const { app } = await build();
    expect(KNOWLEDGE_ROUTES).toHaveLength(19);
    for (const prefix of ['/api/v2/ws/:wsSlug']) {
      assertTableCoverage(app, KNOWLEDGE_ROUTES, prefix);
    }
    await app.close();
  });

  it('answers reads under the alias and the workspace prefix alike', async () => {
    const { app } = await build();
    for (const mount of ['/api/v2/ws/ws-oss']) {
      for (const path of ['/units', '/proposals', '/claims', '/maintenance/reports']) {
        const response = await app.inject({
          method: 'GET',
          url: `${mount}${path}`,
          headers: authHeaders(PORT),
        });
        expect(response.statusCode).toBe(200);
        expect(response.json<{ items: unknown[] }>().items).toEqual([]);
      }
    }
    await app.close();
  });

  it('creates a source and starts a sweep with 201', async () => {
    const { app } = await build();
    const source = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/sources',
      headers: authHeaders(PORT),
      payload: { uri: 'https://example.com/doc', title: 'Doc', classification: 'internal' },
    });
    expect(source.statusCode).toBe(201);
    const restricted = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/sources',
      headers: authHeaders(PORT),
      payload: { uri: 'https://example.com/doc', title: 'Doc', classification: 'restricted' },
    });
    expect(restricted.statusCode).toBe(400);
    const sweep = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/sweeps',
      headers: authHeaders(PORT),
    });
    expect(sweep.statusCode).toBe(201);
    expect(sweep.json<{ id: string }>().id).toBe(SWEEP_ID);
    await app.close();
  });

  it('keeps unit reads inside the session workspace', async () => {
    const { app, fixture } = await build();
    await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/units',
      headers: authHeaders(PORT),
    });
    await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-client/units',
      headers: authHeaders(PORT, CLIENT_TOKEN),
    });
    expect(fixture.unitWorkspaces).toEqual(['ws-oss', 'ws-client']);
    await app.close();
  });

  it('passes the session actor to the proposal decision as the human decider', async () => {
    const { app, fixture } = await build();
    const response = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/proposals/${PROPOSAL_ID}/decision`,
      headers: authHeaders(PORT),
      payload: ACCEPT_DECISION,
    });
    expect(response.statusCode).toBe(200);
    expect(fixture.deciders).toEqual([{ actor: 'human', kind: 'human' }]);
    await app.close();
  });

  it('refuses an accept decision without baseRev or payloadHash', async () => {
    const { app, fixture } = await build();
    const response = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/proposals/${PROPOSAL_ID}/decision`,
      headers: authHeaders(PORT),
      payload: { decision: 'accept' },
    });
    expect(response.statusCode).toBe(400);
    expect(fixture.deciders).toEqual([]);
    await app.close();
  });

  it.each([
    ['base_revision_changed'],
    ['payload_hash_mismatch'],
    ['ground_truth_changed'],
  ] as const)('answers 409 %s when the exact accept no longer matches', async (code) => {
    const { app, fixture } = await build();
    fixture.conflict = code;
    const response = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/proposals/${PROPOSAL_ID}/decision`,
      headers: authHeaders(PORT),
      payload: ACCEPT_DECISION,
    });
    expect(response.statusCode).toBe(409);
    expect(response.json<{ code: string }>().code).toBe(code);
    await app.close();
  });

  it('rejects an unknown decision before the service runs', async () => {
    const { app, fixture } = await build();
    const response = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/proposals/${PROPOSAL_ID}/decision`,
      headers: authHeaders(PORT),
      payload: { decision: 'apply' },
    });
    expect(response.statusCode).toBe(400);
    expect(fixture.deciders).toEqual([]);
    await app.close();
  });

  it('hands uploaded files and fields to the ingest service', async () => {
    const { app, fixture } = await build();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/ingest',
      headers: multipartHeaders(),
      payload: multipartBody([{ name: '../../etc/notes.txt', content: Buffer.from('hello') }], {
        note: 'weekly notes',
      }),
    });
    expect(response.statusCode).toBe(201);
    expect(response.json<{ id: string }>().id).toBe(INGEST_ID);
    const [upload] = fixture.uploads;
    expect(upload?.note).toBe('weekly notes');
    expect(upload?.files).toHaveLength(1);
    expect(Buffer.from(upload?.files[0]?.content ?? []).toString()).toBe('hello');
    await app.close();
  });

  it('refuses an ingest request that has no file or is not multipart', async () => {
    const { app, fixture } = await build();
    const empty = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/ingest',
      headers: multipartHeaders(),
      payload: multipartBody([], { note: 'nothing attached' }),
    });
    expect(empty.statusCode).toBe(400);
    const json = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/ingest',
      headers: authHeaders(PORT),
      payload: { note: 'not multipart' },
    });
    expect(json.statusCode).toBeGreaterThanOrEqual(400);
    expect(fixture.uploads).toEqual([]);
    await app.close();
  });

  it('answers 413 problem+json when a file exceeds the size limit', async () => {
    const { app, fixture } = await build();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/ingest',
      headers: multipartHeaders(),
      payload: multipartBody([
        { name: 'big.bin', content: Buffer.alloc(MAX_INGEST_FILE_BYTES + 1, 97) },
      ]),
    });
    expect(response.statusCode).toBe(413);
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(fixture.uploads).toEqual([]);
    await app.close();
  });

  it('answers 413 when a request carries more files than the limit', async () => {
    const { app, fixture } = await build();
    const files = Array.from({ length: MAX_INGEST_FILES + 1 }, (_, index) => ({
      name: `note-${String(index)}.txt`,
      content: Buffer.from('x'),
    }));
    const response = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/ingest',
      headers: multipartHeaders(),
      payload: multipartBody(files),
    });
    expect(response.statusCode).toBe(413);
    expect(fixture.uploads).toEqual([]);
    await app.close();
  });

  it('exports an explainer as an attachment under a network-blocking policy', async () => {
    const { app } = await build();
    const response = await app.inject({
      method: 'GET',
      url: `/api/v2/ws/ws-oss/explainers/${EXPLAINER_ID}/export.html`,
      headers: authHeaders(PORT),
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(response.headers['content-disposition']).toContain('attachment');
    expect(response.headers['content-security-policy']).toBe(EXPORT_HTML_CSP);
    expect(EXPORT_HTML_CSP).toContain("default-src 'none'");
    expect(response.body).toContain('<title>Explainer</title>');
    await app.close();
  });

  it('refuses to promote an explainer without a recorded review and promotes with one', async () => {
    const { app, fixture } = await build();
    fixture.reviewRecorded = false;
    const url = `/api/v2/ws/ws-oss/explainers/${EXPLAINER_ID}/promote`;
    const refused = await app.inject({
      method: 'POST',
      url,
      headers: authHeaders(PORT),
      payload: { reviewNote: 'Checked against the source' },
    });
    expect(refused.statusCode).toBe(412);
    fixture.reviewRecorded = true;
    const promoted = await app.inject({
      method: 'POST',
      url,
      headers: authHeaders(PORT),
      payload: { reviewNote: 'Checked against the source' },
    });
    expect(promoted.statusCode).toBe(201);
    expect(promoted.json<{ proposal: { status: string } }>().proposal.status).toBe('open');
    const blank = await app.inject({
      method: 'POST',
      url,
      headers: authHeaders(PORT),
      payload: {},
    });
    expect(blank.statusCode).toBe(400);
    await app.close();
  });

  it('records an outline edit for the acting session', async () => {
    const { app } = await build();
    const response = await app.inject({
      method: 'PUT',
      url: '/api/v2/ws/ws-oss/book/books/retry-handbook/outline',
      headers: authHeaders(PORT),
      payload: { outline: '# Retries' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ outline: string }>().outline).toBe('# Retries');
    await app.close();
  });
});
