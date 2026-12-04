// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { Sha256RefSchema } from '../common';
import {
  ApprovePlanRequest,
  ConfirmIntakeRequest,
  ImportWorkItemsRequest,
  SendIntakeQuestionRequest,
  WORK_ROUTES,
} from './work';
import {
  CreatePrDependencyRequest,
  PostExternalReviewRequest,
  PostReviewReplyRequest,
  REVIEWS_ROUTES,
} from './reviews';
import { LEARNING_ROUTES, ReviewLearningCardRequest } from './learning';

const sha256 = `sha256:${'a'.repeat(64)}`;

const EXPECTED_ROUTE_KEYS: readonly string[] = [
  'POST /work-items',
  'GET /work-items',
  'GET /work-items/{id}',
  'POST /work-items/import',
  'POST /work-items/{id}/intake',
  'GET /intake/{id}',
  'GET /intake/{id}/events',
  'POST /intake/{id}/answers',
  'POST /intake/{id}/questions/{questionId}/send',
  'POST /intake/{id}/sources',
  'POST /intake/{id}/depth',
  'POST /intake/{id}/confirm',
  'GET /intake-tools',
  'POST /intake-tools/discover',
  'POST /intake-tools/{id}/decision',
  'POST /work-items/{id}/plans',
  'GET /plans/{id}',
  'PATCH /plans/{id}',
  'POST /plans/{id}/approve',
  'POST /work-items/{id}/agent-requests',
  'POST /runs',
  'GET /runs',
  'GET /runs/{id}',
  'GET /runs/{id}/events',
  'POST /runs/{id}/gates/{gateId}/decision',
  'POST /runs/{id}/notes',
  'POST /runs/{id}/cancel',
  'GET /prs',
  'GET /prs/{id}',
  'GET /pr-graph',
  'POST /pr-dependencies',
  'DELETE /pr-dependencies/{id}',
  'POST /prs/{id}/reviews',
  'GET /reviews/{id}',
  'GET /reviews/{id}/findings',
  'POST /findings/{id}/verdict',
  'POST /reviews/{id}/instructions',
  'POST /reviews/{id}/post',
  'POST /external-reviews',
  'GET /external-reviews',
  'GET /external-reviews/{id}',
  'POST /external-reviews/{id}/triage',
  'POST /external-reviews/{id}/notes',
  'POST /external-reviews/{id}/drafts',
  'POST /external-reviews/{id}/post',
  'GET /external-reviews/{id}/follow-ups',
  'POST /external-reviews/{id}/replies/{draftId}/post',
  'GET /retrospectives',
  'POST /retrospectives/{id}/decision',
  'GET /study-items',
  'GET /learning-topics',
  'GET /digests',
  'GET /learning-cards/due',
  'POST /learning-cards/{id}/review',
  'GET /dream-runs',
  'POST /dream-runs',
  'GET /metrics',
];

function routeKey(method: string, path: string): string {
  return `${method} ${path}`;
}

function collectRoutes(tables: readonly (readonly { method: string; path: string }[])[]): string[] {
  return tables.flatMap((table) => table.map((entry) => routeKey(entry.method, entry.path)));
}

describe('work, reviews and learning API route tables', () => {
  it('covers exactly the 57 canonical work, reviews and learning routes', () => {
    const fromTables = collectRoutes([WORK_ROUTES, REVIEWS_ROUTES, LEARNING_ROUTES]);
    expect(fromTables).toHaveLength(57);
    expect(WORK_ROUTES).toHaveLength(27);
    expect(REVIEWS_ROUTES).toHaveLength(20);
    expect(LEARNING_ROUTES).toHaveLength(10);
    expect(new Set(fromTables).size).toBe(57);
    expect([...fromTables].sort()).toEqual([...EXPECTED_ROUTE_KEYS].sort());
  });

  it('rejects an event field on colleague review post bodies', () => {
    const headSha = 'b'.repeat(40);
    expect(
      Value.Check(PostExternalReviewRequest, {
        headSha,
        payloadHash: sha256,
      }),
    ).toBe(true);
    expect(
      Value.Check(PostExternalReviewRequest, {
        headSha,
        payloadHash: sha256,
        event: 'APPROVE',
      }),
    ).toBe(false);
    expect(
      Value.Check(PostReviewReplyRequest, {
        headSha,
        payloadHash: sha256,
        event: 'APPROVE',
      }),
    ).toBe(false);
  });

  it('accepts each import shape and rejects empty key lists', () => {
    expect(Value.Check(ImportWorkItemsRequest, { keys: ['DEMO-1'] })).toBe(true);
    expect(Value.Check(ImportWorkItemsRequest, { urls: ['https://tracker.example/x'] })).toBe(true);
    expect(Value.Check(ImportWorkItemsRequest, { query: { container: 'DEMO' } })).toBe(true);
    expect(Value.Check(ImportWorkItemsRequest, { parent: 'DEMO-100' })).toBe(true);
    expect(Value.Check(ImportWorkItemsRequest, { keys: [] })).toBe(false);
  });

  it('requires sha256 hashes on confirm and plan approve requests', () => {
    expect(
      Value.Check(ConfirmIntakeRequest, {
        specHash: sha256,
        dossierHash: sha256,
      }),
    ).toBe(true);
    expect(
      Value.Check(ConfirmIntakeRequest, {
        specHash: 'not-a-hash',
        dossierHash: sha256,
      }),
    ).toBe(false);
    expect(Value.Check(ApprovePlanRequest, { planHash: sha256 })).toBe(true);
    expect(Value.Check(ApprovePlanRequest, { planHash: 'bad' })).toBe(false);
    expect(Value.Check(Sha256RefSchema, sha256)).toBe(true);
  });

  it('rejects pr dependency requests without toPr or gate and invalid learning ratings', () => {
    expect(
      Value.Check(CreatePrDependencyRequest, {
        kind: 'stacked_on',
      }),
    ).toBe(false);
    expect(
      Value.Check(CreatePrDependencyRequest, {
        kind: 'merge_after',
        fromPr: 'acme/monolith#2',
        toPr: 'acme/monolith#1',
      }),
    ).toBe(true);
    expect(Value.Check(ReviewLearningCardRequest, { rating: 'perfect' })).toBe(false);
  });

  it('allows omitted approvalId on send-intake-question and binds ticket.comment.create', () => {
    const sendRoute = WORK_ROUTES.find(
      (route) => route.path === '/intake/{id}/questions/{questionId}/send',
    );
    expect(sendRoute?.approvalAction).toBe('ticket.comment.create');
    expect(Value.Check(SendIntakeQuestionRequest, {})).toBe(true);
    expect(Value.Check(SendIntakeQuestionRequest, { approvalId: undefined })).toBe(true);
  });
});
