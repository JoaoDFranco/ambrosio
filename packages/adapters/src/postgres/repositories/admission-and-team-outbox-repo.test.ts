// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';

import type { Tx } from '@ambrosio/app-kit';
import type { TeamOutboxProposal } from '@ambrosio/app-federation';
import type { AdmissionAuditRow } from '@ambrosio/app-knowledge';
import { promotionPayloadHash } from '@ambrosio/domain-federation';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { txOf } from '../unit-of-work.js';
import {
  PgAdmissionAuditRepository,
  PgTeamOutboxPort,
  PgTeamOutboxRepository,
} from './admission-and-team-outbox-repo.js';
import { databaseTestsConfigured, rolledBackAs, setLocalRole } from './repository-db-test.js';

const NO_TX = { __brand: 'Tx' } as unknown as Tx;
const NOW = '2026-06-01T10:00:00.000Z';
const HASH = `sha256:${'a'.repeat(64)}`;

function auditRow(overrides: Partial<AdmissionAuditRow> = {}): AdmissionAuditRow {
  return {
    id: randomUUID(),
    workspaceId: randomUUID(),
    candidateSha256: HASH,
    contentCategory: 'service_invariant',
    stage0Verdict: 'pass',
    scorePersonal: 0.8,
    scoresTeam: { 'team:payments': 0.9, 'team:search': 0.5 },
    createdAt: NOW,
    ...overrides,
  };
}

function proposal(overrides: Partial<TeamOutboxProposal> = {}): TeamOutboxProposal {
  const payload = { statement: 'Refunds need review', body: 'Above the limit.', tags: ['billing'] };
  return {
    id: randomUUID(),
    sourceBrainId: 'personal',
    targetBrainId: 'team:payments',
    unitKey: 'billing/refunds',
    baseRev: 2,
    payload,
    payloadHash: promotionPayloadHash(payload),
    status: 'staged',
    approvalId: randomUUID(),
    stagedAt: NOW,
    stagedBy: 'owner',
    ...overrides,
  };
}

describe('PgTeamOutboxPort argument checks', () => {
  const outbox = new PgTeamOutboxPort();

  it('refuses a personal target before touching the database', async () => {
    const result = await outbox.stage(
      NO_TX,
      proposal({ targetBrainId: 'personal', sourceBrainId: 'team:search' }),
    );
    expect(!result.ok && result.error.details?.['reason']).toBe('envelope_scope_violation');
  });

  it('refuses a malformed target and a self-promotion before touching the database', async () => {
    const malformed = await outbox.stage(NO_TX, proposal({ targetBrainId: 'team:Bad Name' }));
    const same = await outbox.stage(NO_TX, proposal({ sourceBrainId: 'team:payments' }));
    expect(!malformed.ok && malformed.error.code).toBe('forbidden');
    expect(!same.ok && same.error.code).toBe('forbidden');
  });

  it('refuses a payload whose hash does not match its content', async () => {
    const result = await outbox.stage(NO_TX, proposal({ payloadHash: HASH }));
    expect(!result.ok && result.error.details?.['reason']).toBe('payload_hash_mismatch');
  });
});

describe.skipIf(!databaseTestsConfigured())('PgAdmissionAuditRepository', () => {
  const audit = new PgAdmissionAuditRepository();

  it('stores hashes, categories and scores and derives the admitted horizons', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const row = auditRow();
      const inserted = await audit.insert(tx, row);
      await setLocalRole(tx, 'review');
      const stored = await sql<{
        candidate_sha256: string;
        admitted_personal: boolean;
        admitted_teams: string[];
        score_personal: string;
      }>`
        SELECT candidate_sha256, admitted_personal, admitted_teams, score_personal::text
        FROM work.admission_audit WHERE id = ${row.id}::uuid
      `.execute(txOf(tx));
      return { inserted, stored: stored.rows[0] };
    });
    expect(outcome.inserted.ok).toBe(true);
    expect(outcome.stored).toEqual({
      candidate_sha256: 'a'.repeat(64),
      admitted_personal: true,
      admitted_teams: ['team:payments'],
      score_personal: '0.8000',
    });
  });

  it('records a firewall rejection with no admission', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const row = auditRow({
        stage0Verdict: 'rejected_firewall',
        stage0Category: 'secret',
        scorePersonal: 0,
        scoresTeam: {},
      });
      const inserted = await audit.insert(tx, row);
      const stored = await sql<{ admitted_personal: boolean; admitted_teams: string[] }>`
        SELECT admitted_personal, admitted_teams FROM work.admission_audit WHERE id = ${row.id}::uuid
      `.execute(txOf(tx));
      return { inserted, stored: stored.rows[0] };
    });
    expect(outcome.inserted.ok).toBe(true);
    expect(outcome.stored).toEqual({ admitted_personal: false, admitted_teams: [] });
  });

  it('has only constrained text columns and refuses an unknown category', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const columns = await sql<{ column_name: string }>`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'work' AND table_name = 'admission_audit' AND data_type = 'text'
        ORDER BY column_name
      `.execute(txOf(tx));
      await sql`SAVEPOINT bad`.execute(txOf(tx));
      const bad = await audit.insert(tx, auditRow({ contentCategory: 'free_text_note' }));
      return { textColumns: columns.rows.map((row) => row.column_name), bad };
    });
    expect(outcome.textColumns).toEqual([
      'candidate_sha256',
      'content_category',
      'stage0_category',
      'stage0_verdict',
    ]);
    expect(!outcome.bad.ok && outcome.bad.error.code).toBe('validation_failed');
  });

  it('refuses a malformed candidate hash', async () => {
    const result = await audit.insert(NO_TX, auditRow({ candidateSha256: 'abc' }));
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });
});

describe.skipIf(!databaseTestsConfigured())('PgTeamOutboxPort', () => {
  const outbox = new PgTeamOutboxPort();

  it('stages a proposal once and leaves one row when the same payload is staged again', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const first = proposal();
      const staged = await outbox.stage(tx, first);
      const retried = await outbox.stage(tx, { ...first, id: randomUUID() });
      const rows = await sql<{ n: string; status: string }>`
        SELECT count(*)::text AS n, min(status) AS status FROM work.team_outbox_proposal
        WHERE target_brain = 'team:payments' AND payload_hash = ${first.payloadHash}
      `.execute(txOf(tx));
      const other = await outbox.stage(tx, proposal({ targetBrainId: 'company:acme' }));
      return { staged, retried, other, rows: rows.rows[0] };
    });
    expect(outcome.staged.ok && outcome.retried.ok && outcome.other.ok).toBe(true);
    expect(outcome.rows).toEqual({ n: '1', status: 'staged' });
  });

  it('keeps the source, base revision and actor with the staged payload', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const row = proposal();
      await outbox.stage(tx, row);
      const stored = await sql<{ payload: unknown }>`
        SELECT payload FROM work.team_outbox_proposal WHERE id = ${row.id}::uuid
      `.execute(txOf(tx));
      return stored.rows[0]?.payload;
    });
    expect(outcome).toEqual({
      sourceBrainId: 'personal',
      baseRev: 2,
      stagedBy: 'owner',
      payload: { statement: 'Refunds need review', body: 'Above the limit.', tags: ['billing'] },
    });
  });
});

describe.skipIf(!databaseTestsConfigured())('PgTeamOutboxRepository', () => {
  const outbox = new PgTeamOutboxRepository();

  it('stages a minimised candidate once per target and payload hash', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const row = {
        id: randomUUID(),
        workspaceId: randomUUID(),
        candidateSha256: HASH,
        targetBrainId: 'team:payments' as const,
        statement: 'Refunds need review',
        payloadHash: `sha256:${'b'.repeat(64)}`,
        status: 'staged' as const,
        stagedAt: NOW,
      };
      const first = await outbox.insert(tx, row);
      const again = await outbox.insert(tx, { ...row, id: randomUUID() });
      const personal = await outbox.insert(tx, {
        ...row,
        id: randomUUID(),
        targetBrainId: 'personal',
      });
      const count = await sql<{ n: string }>`
        SELECT count(*)::text AS n FROM work.team_outbox_proposal WHERE payload_hash = ${row.payloadHash}
      `.execute(txOf(tx));
      return { first, again, personal, count: count.rows[0]?.n };
    });
    expect(outcome.first.ok && outcome.again.ok).toBe(true);
    expect(!outcome.personal.ok && outcome.personal.error.code).toBe('forbidden');
    expect(outcome.count).toBe('1');
  });
});
