// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { toFastifyPath } from '../workspace-prefix';
import { DueCardFrontSchema, LEARNING_V2_ROUTES } from './learning-v2';
import {
  ActivatePackageRequest,
  PACKAGES_V2_ROUTES,
  PackageBagDecisionRequest,
  ScanPackageResponse,
} from './packages-v2';
import { SearchTicketsQuery, TICKETS_V2_ROUTES, TicketOperationRequest } from './tickets-v2';

function uniqueRoutes(table: readonly { method: string; path: string }[]): boolean {
  const keys = table.map((entry) => `${entry.method} ${toFastifyPath(entry.path)}`);
  return new Set(keys).size === keys.length;
}

describe('v2 route tables', () => {
  it('declare each method and path once', () => {
    expect(uniqueRoutes(TICKETS_V2_ROUTES)).toBe(true);
    expect(uniqueRoutes(PACKAGES_V2_ROUTES)).toBe(true);
    expect(uniqueRoutes(LEARNING_V2_ROUTES)).toBe(true);
  });

  it('require at least one canonical ticket query field and reject unknown ones', () => {
    expect(Value.Check(SearchTicketsQuery, {})).toBe(false);
    expect(Value.Check(SearchTicketsQuery, { container: 'DEMO' })).toBe(true);
    expect(Value.Check(SearchTicketsQuery, { container: 'DEMO', query: 'x' })).toBe(false);
  });

  it('accept only the four ticket operations', () => {
    const comment = { op: 'comment', payload: { key: 'DEMO-1', bodyMd: 'Thanks' } };
    expect(Value.Check(TicketOperationRequest, comment)).toBe(true);
    expect(Value.Check(TicketOperationRequest, { ...comment, op: 'delete' })).toBe(false);
    expect(Value.Check(TicketOperationRequest, { op: 'comment', payload: { key: 'DEMO-1' } })).toBe(
      false,
    );
  });

  it('keep the answer out of a due card front', () => {
    const front = {
      id: '018f1234-5678-7890-abcd-ef1234567831',
      unitRef: 'retry-policy@r2',
      scope: null,
      front: 'The budget is ____ attempts.',
      dueAt: '2026-03-28T12:00:00.000Z',
    };
    expect(Value.Check(DueCardFrontSchema, front)).toBe(true);
    expect(Value.Check(DueCardFrontSchema, { ...front, back: 'three' })).toBe(false);
    expect(Value.Check(DueCardFrontSchema, { ...front, unitRef: 'retry-policy' })).toBe(false);
  });

  it('binds package bag decisions to reference revision, payload hash and approval', () => {
    const payloadHash = `sha256:${'d'.repeat(64)}`;
    const accept = {
      referenceId: '018f1234-5678-7890-abcd-ef1234567811',
      baseReferenceRev: 3,
      payloadHash,
      approvalId: '77777777-7777-4777-8777-777777777777',
      decision: 'accept',
    };
    expect(Value.Check(PackageBagDecisionRequest, accept)).toBe(true);
    expect(Value.Check(PackageBagDecisionRequest, { ...accept, decision: 'reject', reason: 'no' })).toBe(
      true,
    );
    expect(Value.Check(PackageBagDecisionRequest, { ...accept, approvalId: undefined })).toBe(false);
    expect(Value.Check(PackageBagDecisionRequest, { referenceId: accept.referenceId, decision: 'accept' })).toBe(
      false,
    );
  });

  it('require a version to activate a package and carry no package contents in a scan result', () => {
    expect(Value.Check(ActivatePackageRequest, {})).toBe(false);
    expect(Value.Check(ActivatePackageRequest, { version: '1.0.0' })).toBe(true);
    const scan = {
      status: 'blocked',
      failedTier: 1,
      sarifSummary: { critical: 1, high: 0, medium: 0, low: 0 },
      tokenCount: null,
      duplicateSimilarity: null,
      lift: null,
    };
    expect(Value.Check(ScanPackageResponse, scan)).toBe(true);
    expect(Value.Check(ScanPackageResponse, { ...scan, sidecar: 'secret' })).toBe(false);
  });
});
