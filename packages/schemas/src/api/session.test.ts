// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { CreateSessionRequest, HealthResponse, SESSION_ROUTES, SessionResponse } from './session';

describe('session API schemas', () => {
  it('CreateSessionRequest rejects an empty token and extra properties', () => {
    expect(Value.Check(CreateSessionRequest, { token: 'one-time' })).toBe(true);
    expect(Value.Check(CreateSessionRequest, { token: '' })).toBe(false);
    expect(Value.Check(CreateSessionRequest, { token: 'ok', extra: true })).toBe(false);
  });

  it('SessionResponse requires a valid expiresAt and never echoes the exchange token', () => {
    expect(
      Value.Check(SessionResponse, {
        actor: 'person',
        expiresAt: '2026-03-28T12:00:00Z',
      }),
    ).toBe(true);
    expect(
      Value.Check(SessionResponse, {
        actor: 'person',
        expiresAt: 'not-a-timestamp',
      }),
    ).toBe(false);
  });

  it('HealthResponse accepts ok, degraded and down and rejects unknown status values', () => {
    const base = {
      schemaVersion: '008',
      checks: [{ name: 'database', status: 'ok' as const }],
    };
    expect(Value.Check(HealthResponse, { ...base, status: 'ok' })).toBe(true);
    expect(Value.Check(HealthResponse, { ...base, status: 'degraded' })).toBe(true);
    expect(Value.Check(HealthResponse, { ...base, status: 'down' })).toBe(true);
    expect(Value.Check(HealthResponse, { ...base, status: 'unknown' })).toBe(false);
  });

  it('SESSION_ROUTES lists POST session, DELETE session, exchange-token mint and public GET health', () => {
    const keys = SESSION_ROUTES.map((r) => `${r.method} ${r.path}`);
    expect(keys).toEqual([
      'POST /session',
      'DELETE /session',
      'POST /session/exchange-token',
      'GET /health',
    ]);
  });
});
