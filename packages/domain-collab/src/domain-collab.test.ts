// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  LEASE_TTL_MS,
  LEDGER_GENESIS_HASH,
  appendLedgerEntry,
  findLeaseConflicts,
  newLease,
  verifyAuditLedgerChain,
  type IntentLease,
  type LedgerEntry,
} from './intent-leases-and-hash-ledger';
import {
  broughtAgentInvocation,
  evaluateAccess,
  evaluateAcl,
  globMatch,
  intersectAcl,
  type AclRule,
} from './rbac-and-deny-first-acl';

describe('globMatch', () => {
  it('treats ** as any depth and * as one segment', () => {
    expect(globMatch('docs/**', 'docs/a/b.md')).toBe(true);
    expect(globMatch('docs/*', 'docs/a/b.md')).toBe(false);
    expect(globMatch('docs/*', 'docs/a.md')).toBe(true);
    expect(globMatch('src/**/x.ts', 'src/x.ts')).toBe(true);
    expect(globMatch('a.b', 'aXb')).toBe(false);
  });
});

const denySecurity: AclRule = {
  principal: 'role:reviewer',
  effect: 'deny',
  resourceKind: 'path',
  pattern: 'docs/security/**',
  permissions: ['read'],
};

describe('evaluateAccess', () => {
  const reviewer = { userId: 'u1', role: 'reviewer' as const };

  it('lets an explicit deny beat the role grant', () => {
    const resource = { kind: 'path' as const, value: 'docs/security/keys.md' };
    expect(evaluateAccess(reviewer, [denySecurity], resource, 'read')).toBe('deny');
    expect(evaluateAccess(reviewer, [], resource, 'read')).toBe('allow');
  });

  it('denies when the member has no role', () => {
    const resource = { kind: 'path' as const, value: 'a' };
    expect(evaluateAccess({ userId: 'u', role: null }, [], resource, 'read')).toBe('deny');
  });

  it('denies a permission the role lacks unless an allow rule matches', () => {
    const resource = { kind: 'path' as const, value: 'docs/a.md' };
    expect(evaluateAccess(reviewer, [], resource, 'write')).toBe('deny');
    const allow: AclRule = {
      principal: 'user:u1',
      effect: 'allow',
      resourceKind: 'path',
      pattern: 'docs/**',
      permissions: ['write'],
    };
    expect(evaluateAccess(reviewer, [allow], resource, 'write')).toBe('allow');
  });
});

describe('intersectAcl', () => {
  it('never allows more than the room ACL', () => {
    const resource = { kind: 'path' as const, value: 'docs/security/keys.md' };
    const member = { userId: 'u1', role: 'owner' as const, rules: [] };
    const room = { userId: 'u1', role: 'reviewer' as const, rules: [denySecurity] };
    const merged = intersectAcl(member, room);
    expect(merged.role).toBe('reviewer');
    expect(evaluateAcl(merged, resource, 'read')).toBe('deny');
    expect(evaluateAcl(merged, { kind: 'path', value: 'docs/a.md' }, 'write')).toBe('deny');
    expect(evaluateAcl(merged, { kind: 'path', value: 'docs/a.md' }, 'read')).toBe('allow');
  });
});

describe('broughtAgentInvocation', () => {
  it('limits a human mention to one turn', () => {
    const result = broughtAgentInvocation({ senderKind: 'human', mentions: ['a', 'a', 'b'] });
    expect(result.ok && result.value).toEqual({ maxTurns: 1, targets: ['a', 'b'] });
  });

  it('forbids an agent sender', () => {
    const result = broughtAgentInvocation({ senderKind: 'agent', mentions: ['a'] });
    expect(!result.ok && result.error.code).toBe('forbidden');
  });
});

describe('intent leases', () => {
  const now = new Date('2026-01-01T10:00:00.000Z');
  const lease = (
    id: string,
    memberId: string,
    over: Partial<Pick<IntentLease, 'fileGlobs' | 'astSymbols' | 'dbTables' | 'repoSlug'>> = {},
    at: Date = now,
  ): IntentLease =>
    newLease(
      {
        id,
        projectId: 'p',
        memberId,
        repoSlug: over.repoSlug ?? 'core',
        fileGlobs: over.fileGlobs ?? [],
        astSymbols: over.astSymbols ?? [],
        dbTables: over.dbTables ?? [],
      },
      at,
    );

  it('expires thirty minutes after acquisition', () => {
    const made = lease('l', 'm');
    expect(Date.parse(made.expiresAt) - Date.parse(made.acquiredAt)).toBe(LEASE_TTL_MS);
  });

  it('reports a conflict on a shared AST symbol', () => {
    const held = lease('l1', 'm1', { astSymbols: ['Parser.parse'] });
    const candidate = lease('l2', 'm2', { astSymbols: ['Parser.parse'] });
    expect(findLeaseConflicts([held], candidate, now)).toEqual([held]);
  });

  it('reports conflicts for nested globs and shared tables, not for other repos', () => {
    const held = lease('l1', 'm1', { fileGlobs: ['src/**'], dbTables: ['t'] });
    expect(
      findLeaseConflicts([held], lease('c', 'm2', { fileGlobs: ['src/a/b.ts'] }), now),
    ).toEqual([held]);
    expect(findLeaseConflicts([held], lease('c', 'm2', { fileGlobs: ['src/a/**'] }), now)).toEqual([
      held,
    ]);
    expect(findLeaseConflicts([held], lease('c', 'm2', { dbTables: ['t'] }), now)).toEqual([held]);
    expect(findLeaseConflicts([held], lease('c', 'm2', { fileGlobs: ['lib/x.ts'] }), now)).toEqual(
      [],
    );
    expect(
      findLeaseConflicts(
        [held],
        lease('c', 'm2', { fileGlobs: ['src/a.ts'], repoSlug: 'other' }),
        now,
      ),
    ).toEqual([]);
  });

  it('ignores expired leases and the candidate member own leases', () => {
    const old = lease(
      'l1',
      'm1',
      { astSymbols: ['s'] },
      new Date(now.getTime() - 2 * LEASE_TTL_MS),
    );
    const own = lease('l3', 'm2', { astSymbols: ['s'] });
    const candidate = lease('l2', 'm2', { astSymbols: ['s'] });
    expect(findLeaseConflicts([old, own], candidate, now)).toEqual([]);
  });
});

describe('audit ledger', () => {
  function chain(count: number): LedgerEntry[] {
    const entries: LedgerEntry[] = [];
    let head: LedgerEntry | null = null;
    for (let i = 0; i < count; i += 1) {
      head = appendLedgerEntry(head, {
        projectId: 'p',
        kind: 'shared_edit',
        humanSponsorId: 'u1',
        agentPackageKey: null,
        payload: { n: i },
        at: '2026-01-01T00:00:00.000Z',
      });
      entries.push(head);
    }
    return entries;
  }

  it('starts from the genesis hash and verifies fifty entries', () => {
    const entries = chain(50);
    expect(entries[0]?.prevEntryHash).toBe(LEDGER_GENESIS_HASH);
    expect(entries[0]?.entryHash).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyAuditLedgerChain(entries).ok).toBe(true);
  });

  it('fails at the edited entry', () => {
    const entries = chain(50);
    entries[16] = { ...(entries[16] as LedgerEntry), payload: { n: 'edited' } };
    const result = verifyAuditLedgerChain(entries);
    expect(!result.ok && result.error.code).toBe('invariant_violated');
    expect(!result.ok && result.error.details).toEqual({ seq: 17 });
  });

  it('fails at the gap after a deleted entry', () => {
    const entries = chain(50);
    entries.splice(16, 1);
    const result = verifyAuditLedgerChain(entries);
    expect(!result.ok && result.error.details).toEqual({ seq: 18 });
  });

  it('verifies entries that carry extra keys beyond the ledger fields', () => {
    const entries = chain(3).map((entry) => ({ ...entry, extra: 'ignored' }));
    expect(verifyAuditLedgerChain(entries).ok).toBe(true);
  });

  it('verifies a segment from a given previous hash', () => {
    const entries = chain(5);
    const tail = entries.slice(2);
    expect(verifyAuditLedgerChain(tail, entries[1]?.entryHash).ok).toBe(true);
  });
});
