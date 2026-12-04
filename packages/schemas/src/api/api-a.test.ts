// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { PageQuerySchema } from '../common';
import { ImportPackRequest, PACKS_ROUTES, TrustPackRequest } from './packs';
import {
  ApplyEcosystemRequest,
  ApproveOutboxMessageRequest,
  ExecuteSqlRequest,
  PLATFORM_ROUTES,
  RestoreEcosystemRequest,
  SendOutboxMessageRequest,
} from './platform';
import { SESSION_ROUTES, SessionResponse } from './session';

const EXPECTED_ROUTE_KEYS: readonly string[] = [
  'POST /session',
  'DELETE /session',
  'POST /session/exchange-token',
  'GET /health',
  'GET /events',
  'GET /audit',
  'POST /approvals',
  'GET /approvals/{id}',
  'GET /toggles',
  'GET /settings',
  'PUT /settings',
  'GET /workspaces',
  'GET /models',
  'POST /models/bakeoffs',
  'POST /outbox',
  'GET /outbox',
  'POST /outbox/{id}/approve',
  'POST /outbox/{id}/send',
  'POST /sql/questions',
  'GET /sql/{id}',
  'POST /sql/{id}/execute',
  'POST /ecosystem/scans',
  'GET /ecosystem/scans/{id}',
  'POST /ecosystem/decisions',
  'POST /ecosystem/apply',
  'POST /ecosystem/restore',
  'POST /exports',
  'GET /exports',
  'POST /imports',
  'POST /backups',
  'GET /backups',
  'POST /chats',
  'GET /chats/{id}',
  'POST /chats/{id}/turns',
  'POST /mcp-calls',
  'GET /packs',
  'POST /packs/import',
  'POST /packs/{id}/trust',
  'GET /packs/lint',
  'GET /policies/bundles/{key}',
];

function routeKey(method: string, path: string): string {
  return `${method} ${path}`;
}

function collectRoutes(tables: readonly (readonly { method: string; path: string }[])[]): string[] {
  return tables.flatMap((table) => table.map((entry) => routeKey(entry.method, entry.path)));
}

describe('session, platform and packs API route tables', () => {
  it('covers exactly the 40 canonical session, platform and packs routes with matching module counts', () => {
    const fromTables = collectRoutes([SESSION_ROUTES, PLATFORM_ROUTES, PACKS_ROUTES]);
    expect(fromTables).toHaveLength(40);
    expect(SESSION_ROUTES).toHaveLength(4);
    expect(PLATFORM_ROUTES).toHaveLength(31);
    expect(PACKS_ROUTES).toHaveLength(5);
    expect(new Set(fromTables).size).toBe(40);
    expect([...fromTables].sort()).toEqual([...EXPECTED_ROUTE_KEYS].sort());
    for (const key of fromTables) {
      expect(/^(GET|POST|PUT|DELETE) \//.test(key)).toBe(true);
    }
  });

  it('marks SSE routes on events and chat turns', () => {
    const events = PLATFORM_ROUTES.find((r) => r.path === '/events');
    const turns = PLATFORM_ROUTES.find((r) => r.path === '/chats/{id}/turns');
    expect(events?.sse).toBe(true);
    expect(turns?.sse).toBe(true);
  });

  it('binds a params schema to every path template parameter', () => {
    const all = [...SESSION_ROUTES, ...PLATFORM_ROUTES, ...PACKS_ROUTES];
    for (const route of all) {
      const paramsInPath = [...route.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
      if (paramsInPath.length === 0) {
        expect('params' in route).toBe(false);
        continue;
      }
      expect('params' in route && route.params).toBeDefined();
    }
  });

  it('maps approval-gated writes to their ApprovalAction values', () => {
    const approve = PLATFORM_ROUTES.find((r) => r.path === '/outbox/{id}/approve');
    const execute = PLATFORM_ROUTES.find((r) => r.path === '/sql/{id}/execute');
    const apply = PLATFORM_ROUTES.find((r) => r.path === '/ecosystem/apply');
    const restore = PLATFORM_ROUTES.find((r) => r.path === '/ecosystem/restore');
    const send = PLATFORM_ROUTES.find((r) => r.path === '/outbox/{id}/send');
    expect(approve?.approvalAction).toBe('slack.post');
    expect(execute?.approvalAction).toBe('sql.execute');
    expect(apply?.approvalAction).toBe('ecosystem.apply');
    expect(
      restore && 'approvalAction' in restore ? restore.approvalAction : undefined,
    ).toBeUndefined();
    expect(send && 'approvalAction' in send ? send.approvalAction : undefined).toBeUndefined();
  });

  it('requires approvalId on approve, execute and apply but rejects it on send and restore', () => {
    const approvalId = '018f1234-5678-7890-abcd-ef1234567890';
    expect(Value.Check(ApproveOutboxMessageRequest, { approvalId })).toBe(true);
    expect(Value.Check(ApproveOutboxMessageRequest, {})).toBe(false);
    expect(Value.Check(ExecuteSqlRequest, { approvalId })).toBe(true);
    expect(Value.Check(ExecuteSqlRequest, {})).toBe(false);
    expect(Value.Check(ApplyEcosystemRequest, { approvalId })).toBe(true);
    expect(Value.Check(RestoreEcosystemRequest, { date: '2026-03-01' })).toBe(true);
    expect(Value.Check(RestoreEcosystemRequest, { date: '2026-03-01', approvalId })).toBe(false);
    expect(Value.Check(SendOutboxMessageRequest, {})).toBe(true);
    expect(Value.Check(SendOutboxMessageRequest, { approvalId })).toBe(false);
  });

  it('rejects git import without commit and requires sha256 on trust', () => {
    expect(
      Value.Check(ImportPackRequest, {
        source: { kind: 'git', ref: 'https://github.com/example/repo.git' },
      }),
    ).toBe(false);
    expect(
      Value.Check(ImportPackRequest, {
        source: {
          kind: 'git',
          ref: 'https://github.com/example/repo.git',
          commit: 'a'.repeat(40),
        },
      }),
    ).toBe(true);
    expect(Value.Check(TrustPackRequest, { version: '1.0.0', contentHash: 'not-a-hash' })).toBe(
      false,
    );
    expect(
      Value.Check(TrustPackRequest, {
        version: '1.0.0',
        contentHash: `sha256:${'c'.repeat(64)}`,
      }),
    ).toBe(true);
  });

  it('rejects a token on SessionResponse and invalid PageQuery limits', () => {
    expect(
      Value.Check(SessionResponse, {
        actor: 'person',
        expiresAt: '2026-03-28T12:00:00Z',
        token: 'secret',
      }),
    ).toBe(false);
    expect(Value.Check(PageQuerySchema, { limit: 0 })).toBe(false);
    expect(Value.Check(PageQuerySchema, { limit: 201 })).toBe(false);
    expect(Value.Check(PageQuerySchema, { limit: 50 })).toBe(true);
  });
});
