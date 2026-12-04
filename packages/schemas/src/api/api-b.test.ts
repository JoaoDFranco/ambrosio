// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { PageQuerySchema, PAGE_LIMIT_DEFAULT } from '../common';
import { Proposal } from '../messages/proposal';
import {
  BLUEPRINTS_ROUTES,
  CreateKnowledgeReferenceRequest,
  ImportAgentRequest,
} from './blueprints';
import {
  ClaimCheckListResponse,
  CreateSourceRequest,
  DecideProposalRequest,
  KNOWLEDGE_ROUTES,
  ListUnitsQuery,
  ProposalResponse,
} from './knowledge';
import {
  checkPublishTicketDraftRequest,
  PublishTicketDraftRequest,
  TICKETS_ROUTES,
  TicketOperationStatus,
  UpdateTicketDescriptionRequest,
} from './tickets';

const sha256 = `sha256:${'a'.repeat(64)}`;
const draftA = '018f1234-5678-7890-abcd-ef1234567890';
const draftB = '018f1234-5678-7890-abcd-ef1234567891';

const EXPECTED_ROUTE_KEYS: readonly string[] = [
  'GET /flavours',
  'POST /ticket-drafts',
  'GET /ticket-drafts',
  'GET /ticket-drafts/{id}',
  'POST /ticket-drafts/{id}/interview',
  'POST /ticket-drafts/{id}/validate',
  'GET /ticket-drafts/{id}/preview',
  'POST /ticket-drafts/{id}/publish',
  'POST /ticket-drafts/{id}/description-update',
  'GET /tickets/boards',
  'GET /tickets/boards/{id}/iterations',
  'GET /ticket-links/{key}/drift',
  'GET /blueprints',
  'GET /blueprints/{key}/effective',
  'POST /blueprints/{key}/compile',
  'POST /blueprints/{key}/evals/run',
  'GET /agents',
  'GET /agents/{key}',
  'POST /agents/import',
  'POST /agents/{key}/export',
  'POST /agents/{key}/trust',
  'POST /agents/{key}/pin',
  'POST /agents/{key}/propose',
  'GET /catalogues',
  'POST /catalogues',
  'POST /catalogues/{id}/sync',
  'GET /agents/{key}/bag',
  'POST /agents/{key}/bag/references',
  'POST /references/{id}/decision',
  'GET /references/{id}/history',
  'POST /sources',
  'GET /units',
  'GET /units/{key}',
  'GET /units/{key}/history',
  'GET /topics/{key}',
  'GET /proposals',
  'POST /proposals/{id}/decision',
  'POST /ingest',
  'GET /ingest/{id}/proposals',
  'GET /book/shelves',
  'GET /book/pages/{unitId}',
  'PUT /book/books/{key}/outline',
  'POST /explainers',
  'GET /explainers/{id}',
  'GET /explainers/{id}/export.html',
  'POST /explainers/{id}/promote',
  'GET /claims',
  'POST /sweeps',
  'GET /maintenance/reports',
];

function routeKey(method: string, path: string): string {
  return `${method} ${path}`;
}

function collectRoutes(tables: readonly (readonly { method: string; path: string }[])[]): string[] {
  return tables.flatMap((table) => table.map((entry) => routeKey(entry.method, entry.path)));
}

describe('tickets, blueprints and knowledge API route tables', () => {
  it('covers exactly the 49 canonical tickets, blueprints and knowledge routes', () => {
    const fromTables = collectRoutes([TICKETS_ROUTES, BLUEPRINTS_ROUTES, KNOWLEDGE_ROUTES]);
    expect(fromTables).toHaveLength(49);
    expect(TICKETS_ROUTES).toHaveLength(12);
    expect(BLUEPRINTS_ROUTES).toHaveLength(18);
    expect(KNOWLEDGE_ROUTES).toHaveLength(19);
    expect(new Set(fromTables).size).toBe(49);
    expect([...fromTables].sort()).toEqual([...EXPECTED_ROUTE_KEYS].sort());
  });

  it('binds approval actions on gated ticket and agent writes', () => {
    const publish = TICKETS_ROUTES.find((r) => r.path === '/ticket-drafts/{id}/publish');
    const description = TICKETS_ROUTES.find(
      (r) => r.path === '/ticket-drafts/{id}/description-update',
    );
    const trust = BLUEPRINTS_ROUTES.find((r) => r.path === '/agents/{key}/trust');
    const propose = BLUEPRINTS_ROUTES.find((r) => r.path === '/agents/{key}/propose');
    expect(publish?.approvalActions).toEqual(['ticket.issue.create', 'ticket.issue.update']);
    expect(description?.approvalAction).toBe('ticket.issue.update');
    expect(trust?.approvalAction).toBe('agent.trust');
    expect(propose?.approvalAction).toBe('catalogue.propose');
  });

  it('accepts PublishTicketDraftRequest without approvalId for handler-level approval_required', () => {
    expect(
      Value.Check(PublishTicketDraftRequest, {
        payloadHash: sha256,
        placement: { kind: 'backlog', boardId: '1' },
      }),
    ).toBe(true);
  });

  it('rejects publish placement without an explicit sprint, backlog or kanban choice', () => {
    expect(
      Value.Check(PublishTicketDraftRequest, {
        payloadHash: sha256,
        childDraftIds: [draftA],
        placement: { boardId: '1' },
      }),
    ).toBe(false);
  });

  it('rejects git agent import without a pinned commit and accepts a 40-hex commit', () => {
    expect(
      Value.Check(ImportAgentRequest, {
        source: { kind: 'git', url: 'https://example.com/repo.git' },
      }),
    ).toBe(false);
    expect(
      Value.Check(ImportAgentRequest, {
        source: {
          kind: 'git',
          url: 'https://example.com/repo.git',
          commit: 'b'.repeat(40),
        },
      }),
    ).toBe(true);
    expect(
      Value.Check(ImportAgentRequest, {
        source: {
          kind: 'git',
          url: 'https://example.com/repo.git',
          commit: 'c'.repeat(64),
        },
      }),
    ).toBe(false);
  });

  it('rejects restricted sources and invalid list limits while defaulting page size to 50', () => {
    expect(
      Value.Check(CreateSourceRequest, {
        uri: 'https://example.com/doc',
        title: 'Doc',
        classification: 'internal',
      }),
    ).toBe(true);
    expect(
      Value.Check(CreateSourceRequest, {
        uri: 'https://example.com/secret',
        title: 'Secret',
        classification: 'restricted',
      }),
    ).toBe(false);
    expect(Value.Check(ListUnitsQuery, { limit: 201 })).toBe(false);
    expect(Value.Check(PageQuerySchema, { limit: 50 })).toBe(true);
    expect(PAGE_LIMIT_DEFAULT).toBe(50);
  });

  it('accepts every proposal decision variant and rejects actor or decidedBy fields', () => {
    expect(Value.Check(DecideProposalRequest, { decision: 'accept' })).toBe(true);
    expect(Value.Check(DecideProposalRequest, { decision: 'reject', reason: 'no' })).toBe(true);
    expect(
      Value.Check(DecideProposalRequest, {
        decision: 'edit',
        statement: 's',
        body: 'b',
      }),
    ).toBe(true);
    expect(
      Value.Check(DecideProposalRequest, {
        decision: 'merge',
        intoUnitKey: 'core/example',
      }),
    ).toBe(true);
    expect(Value.Check(DecideProposalRequest, { decision: 'accept', decidedBy: 'bot' })).toBe(
      false,
    );
    expect(Value.Check(DecideProposalRequest, { decision: 'edit', body: 'only body' })).toBe(false);
    expect(Value.Check(DecideProposalRequest, { decision: 'merge' })).toBe(false);
  });

  it('rejects per-ticket placement that omits a child draft id', () => {
    const body = {
      payloadHash: sha256,
      childDraftIds: [draftA, draftB],
      placement: {
        mode: 'per-ticket' as const,
        choices: {
          [draftA]: { kind: 'backlog' as const, boardId: '1' },
        },
      },
    };
    expect(Value.Check(PublishTicketDraftRequest, body)).toBe(true);
    expect(checkPublishTicketDraftRequest(body, draftA, [draftA, draftB])).toBe(false);
    expect(checkPublishTicketDraftRequest(body, draftB, [draftA])).toBe(false);
  });

  it('binds one payload hash across the publish tree and enforces hash format', () => {
    expect(
      Value.Check(PublishTicketDraftRequest, {
        payloadHash: 'not-a-hash',
        childDraftIds: [draftA],
        placement: { kind: 'sprint', boardId: '1', sprintId: '2' },
      }),
    ).toBe(false);
    expect(
      Value.Check(PublishTicketDraftRequest, {
        payloadHash: sha256,
        childDraftIds: [draftA, draftB],
        placement: {
          mode: 'all',
          choice: { kind: 'kanban', boardId: '1', confirmNoSprint: true },
        },
      }),
    ).toBe(true);
  });

  it('limits operation status values and retains in-flight recovery metadata', () => {
    expect(
      Value.Check(TicketOperationStatus, {
        status: 'in-flight',
      }),
    ).toBe(false);
    expect(Value.Check(TicketOperationStatus, { status: 'unknown' })).toBe(true);
    expect(
      Value.Check(TicketOperationStatus, {
        status: 'in_flight',
        needsRecoveryConfirmation: true,
        recoveryCandidate: {
          issueKey: 'PROJ-1',
          operationId: draftA,
        },
      }),
    ).toBe(true);
  });

  it('accepts optional approvalId on description update requests', () => {
    expect(Value.Check(UpdateTicketDescriptionRequest, {})).toBe(true);
    expect(Value.Check(UpdateTicketDescriptionRequest, { approvalId: draftA })).toBe(true);
  });

  it('rejects doc_correction proposals missing contradictedQuote', () => {
    expect(
      Value.Check(Proposal, {
        kind: 'doc_correction',
        sourceUri: 'https://example.com/doc',
        evidenceSha: 'c'.repeat(40),
        suggestedText: 'fix',
        target: 'unit',
        rationale: 'because',
        evidence: [{ kind: 'doc', refs: ['x'] }],
        status: 'open',
      }),
    ).toBe(false);
  });

  it('rejects doc_correction proposals missing evidenceSha', () => {
    expect(
      Value.Check(Proposal, {
        kind: 'doc_correction',
        sourceUri: 'https://example.com/doc',
        contradictedQuote: 'wrong',
        suggestedText: 'fix',
        target: 'unit',
        rationale: 'because',
        evidence: [{ kind: 'doc', refs: ['x'] }],
        status: 'open',
      }),
    ).toBe(false);
  });

  it('accepts doc_correction proposals with a git evidence SHA', () => {
    expect(
      Value.Check(ProposalResponse, {
        id: draftA,
        proposal: {
          kind: 'doc_correction',
          sourceUri: 'https://example.com/doc',
          contradictedQuote: 'wrong',
          evidenceSha: 'd'.repeat(40),
          suggestedText: 'fix',
          target: 'unit',
          rationale: 'because',
          evidence: [{ kind: 'doc', refs: ['x'] }],
          status: 'open',
        },
      }),
    ).toBe(true);
    expect(
      Value.Check(ProposalResponse, {
        id: draftA,
        proposal: {
          kind: 'doc_correction',
          sourceUri: 'https://example.com/doc',
          contradictedQuote: 'wrong',
          evidenceSha: sha256,
          suggestedText: 'fix',
          target: 'unit',
          rationale: 'because',
          evidence: [{ kind: 'doc', refs: ['x'] }],
          status: 'open',
        },
      }),
    ).toBe(false);
  });

  it('rejects reference author fields and verified claims without a recorded SHA', () => {
    expect(
      Value.Check(CreateKnowledgeReferenceRequest, {
        kind: 'note',
        body: 'text',
        pointers: [],
        appliesWhen: {},
        layer: 'team',
        source: { kind: 'manual' },
        author: 'person',
      }),
    ).toBe(false);
    expect(
      Value.Check(ClaimCheckListResponse, {
        items: [
          {
            id: draftA,
            claim: 'always true',
            verdict: 'verified',
            checkedAt: '2026-03-28T12:00:00Z',
          },
        ],
        nextCursor: null,
      }),
    ).toBe(false);
    expect(
      Value.Check(ClaimCheckListResponse, {
        items: [
          {
            id: draftA,
            claim: 'always true',
            verdict: 'verified',
            sha: 'e'.repeat(40),
            checkedAt: '2026-03-28T12:00:00Z',
          },
        ],
        nextCursor: null,
      }),
    ).toBe(true);
  });
});
