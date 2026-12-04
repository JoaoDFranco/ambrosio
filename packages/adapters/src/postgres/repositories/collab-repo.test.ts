// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';

import type { Tx } from '@ambrosio/app-kit';
import type { CollabScope, ProjectMember } from '@ambrosio/app-collab';
import {
  appendLedgerEntry,
  evaluateAccess,
  findLeaseConflicts,
  verifyAuditLedgerChain,
  type AclPermission,
  type AclRule,
  type CollabRole,
  type IntentLease,
  type LedgerEntry,
  type LedgerEntryDraft,
} from '@ambrosio/domain-collab';
import type { Result } from '@ambrosio/kernel';
import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';

import { createDatabase } from '../db.js';
import { PgUnitOfWork, txOf } from '../unit-of-work.js';
import { PgCollabRepository, bindCollabScope } from './collab-repo.js';
import { createGate, settlesWithin } from './knowledge-db-test.js';
import {
  databaseTestsConfigured,
  ownerTestDatabaseUrl,
  rolledBackAs,
} from './repository-db-test.js';

const configured = databaseTestsConfigured();
const NOW = '2026-03-01T12:00:00.000Z';
const LATER = '2026-03-01T12:30:00.000Z';
const OWNER = 'user-owner';
const MAINTAINER = 'user-maintainer';
const CONTRIBUTOR = 'user-contributor';
const REVIEWER = 'user-reviewer';
const READER = 'user-reader';
const STRANGER = 'user-stranger';
const SHARED_PROJECT_ID = '00000000-0000-4000-8000-0000000c0a01';

const repository = new PgCollabRepository();

function scopeOf(projectId: string, memberId: string): CollabScope {
  return { projectId, memberId };
}

function memberOf(userId: string, role: CollabRole, minute = 0): ProjectMember {
  const addedAt = new Date(Date.UTC(2026, 2, 1, 0, minute)).toISOString();
  return { memberId: userId, userId, role, addedAt };
}

/** Runs a call that is expected to be refused by the database, keeping the transaction usable. */
async function attempt<T>(tx: Tx, call: () => Promise<Result<T>>): Promise<Result<T>> {
  await sql`SAVEPOINT attempt`.execute(txOf(tx));
  const result = await call();
  await sql`ROLLBACK TO SAVEPOINT attempt`.execute(txOf(tx));
  return result;
}

function must<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`expected success, got ${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

function failureOf<T>(result: Result<T>): string {
  return result.ok ? 'ok' : result.error.code;
}

async function createCommittedProject(label: string): Promise<string> {
  const connectionString = ownerTestDatabaseUrl();
  if (connectionString === undefined) {
    throw new Error('owner database url is not configured');
  }
  const id = randomUUID();
  const handle = createDatabase({ connectionString });
  try {
    await handle.db
      .insertInto('brain.project')
      .values({
        id,
        slug: `collab-${label}-${id.slice(0, 8)}`,
        title: 'Collaboration test project',
        para_kind: 'project',
        template: 'feature',
      })
      .execute();
  } finally {
    await handle.close();
  }
  return id;
}

async function seedTeam(tx: Tx, projectId: string): Promise<void> {
  const owner = scopeOf(projectId, OWNER);
  must(await repository.upsertMember(tx, owner, memberOf(OWNER, 'owner', 0)));
  must(await repository.upsertMember(tx, owner, memberOf(MAINTAINER, 'maintainer', 1)));
  must(await repository.upsertMember(tx, owner, memberOf(CONTRIBUTOR, 'contributor', 2)));
  must(await repository.upsertMember(tx, owner, memberOf(REVIEWER, 'reviewer', 3)));
  must(await repository.upsertMember(tx, owner, memberOf(READER, 'reader', 4)));
}

function ruleOf(
  principal: AclRule['principal'],
  effect: AclRule['effect'],
  pattern: string,
  permissions: readonly AclPermission[] = ['read'],
): AclRule {
  return { principal, effect, resourceKind: 'path', pattern, permissions };
}

function leaseOf(
  projectId: string,
  memberId: string,
  overrides: Partial<IntentLease> = {},
): IntentLease {
  return {
    id: `lease_${randomUUID()}`,
    projectId,
    memberId,
    repoSlug: 'acme/service',
    fileGlobs: ['src/**'],
    astSymbols: [],
    dbTables: [],
    acquiredAt: NOW,
    expiresAt: LATER,
    ...overrides,
  };
}

function draftOf(projectId: string, label: string, sponsor = OWNER): LedgerEntryDraft {
  return {
    projectId,
    kind: 'shared_edit',
    humanSponsorId: sponsor,
    agentPackageKey: null,
    payload: { label },
    at: NOW,
  };
}

async function appendNext(
  tx: Tx,
  scope: CollabScope,
  draft: LedgerEntryDraft,
): Promise<LedgerEntry> {
  const head = must(await repository.lockLedgerHead(tx, scope));
  const entry = appendLedgerEntry(head, draft);
  must(await repository.appendLedger(tx, scope, entry));
  return entry;
}

/** Seeds the five-member team on the shared project inside a transaction that is rolled back. */
async function rolledBackAsLedger<T>(fn: (tx: Tx, projectId: string) => Promise<T>): Promise<T> {
  return rolledBackAs('app', async (tx) => {
    await seedTeam(tx, SHARED_PROJECT_ID);
    return fn(tx, SHARED_PROJECT_ID);
  });
}

describe.skipIf(!configured)('PgCollabRepository', () => {
  beforeAll(async () => {
    const connectionString = ownerTestDatabaseUrl();
    if (connectionString === undefined) {
      throw new Error('owner database url is not configured');
    }
    const handle = createDatabase({ connectionString });
    try {
      await handle.db
        .insertInto('brain.project')
        .values({
          id: SHARED_PROJECT_ID,
          slug: 'collab-repository-test',
          title: 'Collaboration repository test',
          para_kind: 'project',
          template: 'feature',
        })
        .onConflict((conflict) => conflict.doNothing())
        .execute();
    } finally {
      await handle.close();
    }
  });

  describe('row-level security session', () => {
    it('runs as a role that neither bypasses row-level security nor is a superuser', async () => {
      const flags = await rolledBackAs('app', async (tx) => {
        const result = await sql<{ bypass: boolean; superuser: boolean }>`
          SELECT r.rolbypassrls AS bypass, r.rolsuper AS superuser
          FROM pg_catalog.pg_roles r
          WHERE r.rolname = current_user
        `.execute(txOf(tx));
        return result.rows[0];
      });

      expect(flags).toEqual({ bypass: false, superuser: false });
    });

    it('forces row-level security on every collaboration table', async () => {
      const forced = await rolledBackAs('app', async (tx) => {
        const result = await sql<{ relname: string; forced: boolean; enabled: boolean }>`
          SELECT c.relname::text AS relname, c.relforcerowsecurity AS forced, c.relrowsecurity AS enabled
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'collab' AND c.relkind = 'r'
          ORDER BY c.relname
        `.execute(txOf(tx));
        return result.rows;
      });

      expect(forced).toEqual([
        { relname: 'acl_rule', forced: true, enabled: true },
        { relname: 'audit_ledger', forced: true, enabled: true },
        { relname: 'intent_lease', forced: true, enabled: true },
        { relname: 'project_member', forced: true, enabled: true },
      ]);
    });

    it('binds the acting member for the rest of the transaction', async () => {
      const bound = await rolledBackAs('app', async (tx) => {
        const first = await bindCollabScope(tx, scopeOf(SHARED_PROJECT_ID, OWNER));
        const during = await sql<{ user: string | null }>`
          SELECT current_setting('ambrosio.collab_user', true) AS user
        `.execute(txOf(tx));
        const second = await bindCollabScope(tx, scopeOf(SHARED_PROJECT_ID, REVIEWER));
        const after = await sql<{ user: string | null }>`
          SELECT current_setting('ambrosio.collab_user', true) AS user
        `.execute(txOf(tx));
        return { first, second, during: during.rows[0]?.user, after: after.rows[0]?.user };
      });

      expect(bound.first.ok && bound.first.value.userId).toBe(OWNER);
      expect(bound.during).toBe(OWNER);
      expect(bound.second.ok).toBe(true);
      expect(bound.after).toBe(REVIEWER);
    });

    it('does not carry the binding into the next transaction', async () => {
      await rolledBackAs('app', async (tx) => {
        await bindCollabScope(tx, scopeOf(SHARED_PROJECT_ID, OWNER));
      });

      const later = await rolledBackAs('app', async (tx) => {
        const result = await sql<{ user: string | null }>`
          SELECT nullif(current_setting('ambrosio.collab_user', true), '') AS user
        `.execute(txOf(tx));
        return result.rows[0]?.user;
      });

      expect(later).toBeNull();
    });

    it('refuses a call without an acting member before any statement runs', async () => {
      const outcome = await rolledBackAs('app', async (tx) => {
        const listed = await repository.listMembers(tx, scopeOf(SHARED_PROJECT_ID, '   '));
        const rules = await repository.listAclRules(tx, scopeOf(SHARED_PROJECT_ID, ''));
        const setting = await sql<{ user: string | null }>`
          SELECT nullif(current_setting('ambrosio.collab_user', true), '') AS user
        `.execute(txOf(tx));
        return { listed, rules, setting: setting.rows[0]?.user };
      });

      expect(failureOf(outcome.listed)).toBe('validation_failed');
      expect(failureOf(outcome.rules)).toBe('validation_failed');
      expect(outcome.setting).toBeNull();
    });

    it('refuses an acting member that names a room row', async () => {
      const outcome = await rolledBackAs('app', (tx) =>
        repository.listMembers(tx, scopeOf(SHARED_PROJECT_ID, `room:${SHARED_PROJECT_ID}`)),
      );

      expect(failureOf(outcome)).toBe('validation_failed');
    });

    it('refuses a room member row that names another project', async () => {
      const outcome = await rolledBackAs('app', async (tx) => {
        await seedTeam(tx, SHARED_PROJECT_ID);
        return repository.upsertMember(
          tx,
          scopeOf(SHARED_PROJECT_ID, OWNER),
          memberOf('room:00000000-0000-4000-8000-000000000999', 'reader'),
        );
      });

      expect(failureOf(outcome)).toBe('validation_failed');
    });

    it('refuses a project id that is neither a uuid nor a prefixed uuid', async () => {
      const outcome = await rolledBackAs('app', (tx) =>
        repository.listMembers(tx, scopeOf('prj_1', OWNER)),
      );

      expect(failureOf(outcome)).toBe('validation_failed');
    });

    it('returns no row of any collaboration table while no member is bound', async () => {
      const counts = await rolledBackAs('app', async (tx) => {
        await seedTeam(tx, SHARED_PROJECT_ID);
        const owner = scopeOf(SHARED_PROJECT_ID, OWNER);
        must(
          await repository.replaceAclRules(tx, owner, [ruleOf('role:reader', 'allow', 'docs/**')]),
        );
        must(await repository.insertLease(tx, owner, leaseOf(SHARED_PROJECT_ID, OWNER)));
        await appendNext(tx, owner, draftOf(SHARED_PROJECT_ID, 'seeded'));
        const bound = await sql<{
          members: string;
          rules: string;
          leases: string;
          entries: string;
        }>`
          SELECT
            (SELECT count(*) FROM collab.project_member WHERE project_id = ${SHARED_PROJECT_ID}::uuid)::text AS members,
            (SELECT count(*) FROM collab.acl_rule WHERE project_id = ${SHARED_PROJECT_ID}::uuid)::text AS rules,
            (SELECT count(*) FROM collab.intent_lease WHERE project_id = ${SHARED_PROJECT_ID}::uuid)::text AS leases,
            (SELECT count(*) FROM collab.audit_ledger WHERE project_id = ${SHARED_PROJECT_ID}::uuid)::text AS entries
        `.execute(txOf(tx));
        await sql`SELECT set_config('ambrosio.collab_user', '', true)`.execute(txOf(tx));
        const unbound = await sql<{
          members: string;
          rules: string;
          leases: string;
          entries: string;
        }>`
          SELECT
            (SELECT count(*) FROM collab.project_member WHERE project_id = ${SHARED_PROJECT_ID}::uuid)::text AS members,
            (SELECT count(*) FROM collab.acl_rule WHERE project_id = ${SHARED_PROJECT_ID}::uuid)::text AS rules,
            (SELECT count(*) FROM collab.intent_lease WHERE project_id = ${SHARED_PROJECT_ID}::uuid)::text AS leases,
            (SELECT count(*) FROM collab.audit_ledger WHERE project_id = ${SHARED_PROJECT_ID}::uuid)::text AS entries
        `.execute(txOf(tx));
        return { bound: bound.rows[0], unbound: unbound.rows[0] };
      });

      expect(counts.bound).toEqual({ members: '5', rules: '1', leases: '1', entries: '1' });
      expect(counts.unbound).toEqual({ members: '0', rules: '0', leases: '0', entries: '0' });
    });

    it('returns nothing to a user who is not a member of the project', async () => {
      const outcome = await rolledBackAs('app', async (tx) => {
        await seedTeam(tx, SHARED_PROJECT_ID);
        const owner = scopeOf(SHARED_PROJECT_ID, OWNER);
        must(
          await repository.replaceAclRules(tx, owner, [ruleOf('role:reader', 'allow', 'docs/**')]),
        );
        must(await repository.insertLease(tx, owner, leaseOf(SHARED_PROJECT_ID, OWNER)));
        await appendNext(tx, owner, draftOf(SHARED_PROJECT_ID, 'seeded'));
        const stranger = scopeOf(SHARED_PROJECT_ID, STRANGER);
        return {
          members: must(await repository.listMembers(tx, stranger)),
          rules: must(await repository.listAclRules(tx, stranger)),
          leases: must(await repository.lockActiveLeases(tx, stranger, NOW)),
          ledger: must(await repository.listLedger(tx, stranger, 0, 10)),
          head: must(await repository.lockLedgerHead(tx, stranger)),
        };
      });

      expect(outcome).toEqual({ members: [], rules: [], leases: [], ledger: [], head: null });
    });

    it('treats a bare uuid and a prefixed uuid as the same project', async () => {
      const outcome = await rolledBackAs('app', async (tx) => {
        await seedTeam(tx, SHARED_PROJECT_ID);
        const bare = must(await repository.listMembers(tx, scopeOf(SHARED_PROJECT_ID, OWNER)));
        const prefixed = must(
          await repository.listMembers(tx, scopeOf(`prj_${SHARED_PROJECT_ID}`, OWNER)),
        );
        return { bare, prefixed };
      });

      expect(outcome.bare.length).toBe(5);
      expect(outcome.prefixed).toEqual(outcome.bare);
    });
  });

  describe('members', () => {
    it('lets the first member join only as an owner who is the acting user', async () => {
      const outcome = await rolledBackAs('app', async (tx) => {
        const reader = await attempt(tx, () =>
          repository.upsertMember(
            tx,
            scopeOf(SHARED_PROJECT_ID, READER),
            memberOf(READER, 'reader'),
          ),
        );
        const forOther = await attempt(tx, () =>
          repository.upsertMember(
            tx,
            scopeOf(SHARED_PROJECT_ID, STRANGER),
            memberOf(OWNER, 'owner'),
          ),
        );
        const self = await repository.upsertMember(
          tx,
          scopeOf(SHARED_PROJECT_ID, OWNER),
          memberOf(OWNER, 'owner'),
        );
        return { reader, forOther, self };
      });

      expect(failureOf(outcome.reader)).not.toBe('ok');
      expect(failureOf(outcome.forOther)).not.toBe('ok');
      expect(outcome.self.ok).toBe(true);
    });

    it('refuses a second self-declared owner once the project has members', async () => {
      const outcome = await rolledBackAs('app', async (tx) => {
        await seedTeam(tx, SHARED_PROJECT_ID);
        return repository.upsertMember(
          tx,
          scopeOf(SHARED_PROJECT_ID, STRANGER),
          memberOf(STRANGER, 'owner'),
        );
      });

      expect(failureOf(outcome)).toBe('forbidden');
    });

    it('lets only an owner add or change members', async () => {
      const outcome = await rolledBackAs('app', async (tx) => {
        await seedTeam(tx, SHARED_PROJECT_ID);
        const byMaintainer = await attempt(tx, () =>
          repository.upsertMember(
            tx,
            scopeOf(SHARED_PROJECT_ID, MAINTAINER),
            memberOf(STRANGER, 'reader'),
          ),
        );
        const promote = await attempt(tx, () =>
          repository.upsertMember(
            tx,
            scopeOf(SHARED_PROJECT_ID, CONTRIBUTOR),
            memberOf(CONTRIBUTOR, 'owner'),
          ),
        );
        const roles = must(await repository.listMembers(tx, scopeOf(SHARED_PROJECT_ID, OWNER)));
        return { byMaintainer, promote, roles: roles.map((m) => [m.userId, m.role]) };
      });

      expect(failureOf(outcome.byMaintainer)).toBe('forbidden');
      expect(failureOf(outcome.promote)).toBe('forbidden');
      expect(outcome.roles).toContainEqual([CONTRIBUTOR, 'contributor']);
    });

    it('changes the role of an existing member without changing when they were added', async () => {
      const outcome = await rolledBackAs('app', async (tx) => {
        await seedTeam(tx, SHARED_PROJECT_ID);
        const owner = scopeOf(SHARED_PROJECT_ID, OWNER);
        const before = must(await repository.listMembers(tx, owner)).find(
          (member) => member.userId === READER,
        );
        must(
          await repository.upsertMember(tx, owner, {
            ...memberOf(READER, 'maintainer'),
            addedAt: '2030-01-01T00:00:00.000Z',
          }),
        );
        const after = must(await repository.listMembers(tx, owner)).find(
          (member) => member.userId === READER,
        );
        return { before, after };
      });

      expect(outcome.before?.role).toBe('reader');
      expect(outcome.after?.role).toBe('maintainer');
      expect(outcome.after?.addedAt).toBe(outcome.before?.addedAt);
    });

    it('lists members in the order they were added and shows each of them to every member', async () => {
      const outcome = await rolledBackAs('app', async (tx) => {
        await seedTeam(tx, SHARED_PROJECT_ID);
        const asReader = must(await repository.listMembers(tx, scopeOf(SHARED_PROJECT_ID, READER)));
        return asReader.map((member) => member.userId);
      });

      expect(outcome).toEqual([OWNER, MAINTAINER, CONTRIBUTOR, REVIEWER, READER]);
    });

    it('refuses a member with a blank user id or an unknown role', async () => {
      const outcome = await rolledBackAs('app', async (tx) => {
        const owner = scopeOf(SHARED_PROJECT_ID, OWNER);
        const blank = await repository.upsertMember(tx, owner, memberOf('  ', 'owner'));
        const unknown = await repository.upsertMember(tx, owner, {
          ...memberOf(OWNER, 'owner'),
          role: 'admin' as CollabRole,
        });
        const later = await repository.upsertMember(tx, owner, {
          ...memberOf(OWNER, 'owner'),
          addedAt: 'not a time',
        });
        return { blank, unknown, later };
      });

      expect(failureOf(outcome.blank)).toBe('validation_failed');
      expect(failureOf(outcome.unknown)).toBe('validation_failed');
      expect(failureOf(outcome.later)).toBe('validation_failed');
    });
  });

  describe('room agent role', () => {
    it('is the lowest role until an owner sets one and never lists the room as a member', async () => {
      const outcome = await rolledBackAs('app', async (tx) => {
        await seedTeam(tx, SHARED_PROJECT_ID);
        const owner = scopeOf(SHARED_PROJECT_ID, OWNER);
        const before = must(await repository.getRoomAgentRole(tx, owner));
        must(
          await repository.upsertMember(
            tx,
            owner,
            memberOf(`room:${SHARED_PROJECT_ID}`, 'contributor'),
          ),
        );
        const after = must(await repository.getRoomAgentRole(tx, owner));
        const asReviewer = must(
          await repository.getRoomAgentRole(tx, scopeOf(SHARED_PROJECT_ID, REVIEWER)),
        );
        const members = must(await repository.listMembers(tx, owner));
        return { before, after, asReviewer, listed: members.map((member) => member.userId) };
      });

      expect(outcome.before).toBe('reader');
      expect(outcome.after).toBe('contributor');
      expect(outcome.asReviewer).toBe('contributor');
      expect(outcome.listed).toEqual([OWNER, MAINTAINER, CONTRIBUTOR, REVIEWER, READER]);
    });

    it('cannot be raised by a maintainer', async () => {
      const outcome = await rolledBackAs('app', async (tx) => {
        await seedTeam(tx, SHARED_PROJECT_ID);
        const raised = await attempt(tx, () =>
          repository.upsertMember(
            tx,
            scopeOf(SHARED_PROJECT_ID, MAINTAINER),
            memberOf(`room:${SHARED_PROJECT_ID}`, 'owner'),
          ),
        );
        const role = must(
          await repository.getRoomAgentRole(tx, scopeOf(SHARED_PROJECT_ID, MAINTAINER)),
        );
        return { raised, role };
      });

      expect(failureOf(outcome.raised)).toBe('forbidden');
      expect(outcome.role).toBe('reader');
    });

    it('is the lowest role for a caller who is not a member', async () => {
      const role = await rolledBackAs('app', async (tx) => {
        await seedTeam(tx, SHARED_PROJECT_ID);
        const owner = scopeOf(SHARED_PROJECT_ID, OWNER);
        must(
          await repository.upsertMember(
            tx,
            owner,
            memberOf(`room:${SHARED_PROJECT_ID}`, 'maintainer'),
          ),
        );
        return must(await repository.getRoomAgentRole(tx, scopeOf(SHARED_PROJECT_ID, STRANGER)));
      });

      expect(role).toBe('reader');
    });
  });

  describe('access rules', () => {
    const rules: readonly AclRule[] = [
      ruleOf('role:reviewer', 'allow', 'docs/**'),
      ruleOf('role:reviewer', 'deny', 'docs/security/**'),
      ruleOf('role:owner', 'allow', '**', ['read', 'write', 'admin']),
      ruleOf(`user:${CONTRIBUTOR}`, 'allow', 'src/**', ['read', 'write']),
    ];

    it('replaces the whole rule set and lists it in a canonical order', async () => {
      const outcome = await rolledBackAs('app', async (tx) => {
        await seedTeam(tx, SHARED_PROJECT_ID);
        const owner = scopeOf(SHARED_PROJECT_ID, OWNER);
        must(await repository.replaceAclRules(tx, owner, rules));
        const first = must(await repository.listAclRules(tx, owner));
        must(await repository.replaceAclRules(tx, owner, [rules[0] as AclRule]));
        const second = must(await repository.listAclRules(tx, owner));
        return { first, second };
      });

      expect(outcome.first).toHaveLength(4);
      expect(outcome.first).toEqual(expect.arrayContaining([...rules]));
      expect(outcome.second).toEqual([rules[0]]);
    });

    it('shows the rules to every member and to no one else', async () => {
      const outcome = await rolledBackAs('app', async (tx) => {
        await seedTeam(tx, SHARED_PROJECT_ID);
        must(await repository.replaceAclRules(tx, scopeOf(SHARED_PROJECT_ID, OWNER), rules));
        return {
          reviewer: must(await repository.listAclRules(tx, scopeOf(SHARED_PROJECT_ID, REVIEWER))),
          stranger: must(await repository.listAclRules(tx, scopeOf(SHARED_PROJECT_ID, STRANGER))),
        };
      });

      expect(outcome.reviewer).toHaveLength(4);
      expect(outcome.stranger).toEqual([]);
    });

    it('refuses a replacement from anyone but an owner, even an empty one', async () => {
      const outcome = await rolledBackAs('app', async (tx) => {
        await seedTeam(tx, SHARED_PROJECT_ID);
        const owner = scopeOf(SHARED_PROJECT_ID, OWNER);
        must(await repository.replaceAclRules(tx, owner, rules));
        const byMaintainer = await repository.replaceAclRules(
          tx,
          scopeOf(SHARED_PROJECT_ID, MAINTAINER),
          [],
        );
        const byStranger = await repository.replaceAclRules(
          tx,
          scopeOf(SHARED_PROJECT_ID, STRANGER),
          rules,
        );
        return { byMaintainer, byStranger, kept: must(await repository.listAclRules(tx, owner)) };
      });

      expect(failureOf(outcome.byMaintainer)).toBe('forbidden');
      expect(failureOf(outcome.byStranger)).toBe('forbidden');
      expect(outcome.kept).toHaveLength(4);
    });

    it('keeps the earlier rules when a replacement holds an invalid rule', async () => {
      const outcome = await rolledBackAs('app', async (tx) => {
        await seedTeam(tx, SHARED_PROJECT_ID);
        const owner = scopeOf(SHARED_PROJECT_ID, OWNER);
        must(await repository.replaceAclRules(tx, owner, rules));
        const bad = await repository.replaceAclRules(tx, owner, [
          ruleOf('role:reviewer', 'allow', 'docs/**'),
          { ...ruleOf('role:reviewer', 'deny', 'x'), permissions: [] },
        ]);
        return { bad, kept: must(await repository.listAclRules(tx, owner)) };
      });

      expect(failureOf(outcome.bad)).toBe('validation_failed');
      expect(outcome.kept).toHaveLength(4);
    });

    it('reports a stored rule that does not match its schema', async () => {
      const outcome = await rolledBackAs('app', async (tx) => {
        await seedTeam(tx, SHARED_PROJECT_ID);
        const owner = scopeOf(SHARED_PROJECT_ID, OWNER);
        await sql`
          INSERT INTO collab.acl_rule (project_id, principal, effect, resource_kind, resource, permissions)
          VALUES (${SHARED_PROJECT_ID}::uuid, 'role:reader', 'allow', 'unlisted_kind', 'x', ARRAY['read'])
        `.execute(txOf(tx));
        return repository.listAclRules(tx, owner);
      });

      expect(failureOf(outcome)).toBe('schema_mismatch');
    });

    it('denies a reviewer the path that the rules deny them and returns no row for it', async () => {
      const outcome = await rolledBackAs('app', async (tx) => {
        await seedTeam(tx, SHARED_PROJECT_ID);
        const owner = scopeOf(SHARED_PROJECT_ID, OWNER);
        must(await repository.replaceAclRules(tx, owner, rules));
        const reviewer = scopeOf(SHARED_PROJECT_ID, REVIEWER);
        await bindCollabScope(tx, reviewer);
        const rawRows = async (path: string): Promise<number> => {
          const result = await sql<{ allowed: boolean }>`
            SELECT true AS allowed
            WHERE collab.acl_allows(${SHARED_PROJECT_ID}::uuid, 'path', ${path}, 'read')
          `.execute(txOf(tx));
          return result.rows.length;
        };
        const listed = must(await repository.listAclRules(tx, reviewer));
        return {
          denied: await rawRows('docs/security/keys.md'),
          allowed: await rawRows('docs/readme.md'),
          unlisted: await rawRows('src/main.ts'),
          domainDenied: evaluateAccess(
            { userId: REVIEWER, role: 'reviewer' },
            listed,
            { kind: 'path', value: 'docs/security/keys.md' },
            'read',
          ),
          domainAllowed: evaluateAccess(
            { userId: REVIEWER, role: 'reviewer' },
            listed,
            { kind: 'path', value: 'docs/readme.md' },
            'read',
          ),
        };
      });

      expect(outcome.denied).toBe(0);
      expect(outcome.allowed).toBe(1);
      expect(outcome.unlisted).toBe(0);
      expect(outcome.domainDenied).toBe('deny');
      expect(outcome.domainAllowed).toBe('allow');
    });

    it('lets a user rule override nothing a role rule denies', async () => {
      const outcome = await rolledBackAs('app', async (tx) => {
        await seedTeam(tx, SHARED_PROJECT_ID);
        const owner = scopeOf(SHARED_PROJECT_ID, OWNER);
        must(
          await repository.replaceAclRules(tx, owner, [
            ruleOf('role:reviewer', 'deny', 'docs/security/**'),
            ruleOf(`user:${REVIEWER}`, 'allow', 'docs/**'),
          ]),
        );
        await bindCollabScope(tx, scopeOf(SHARED_PROJECT_ID, REVIEWER));
        const result = await sql<{ allowed: boolean }>`
          SELECT collab.acl_allows(${SHARED_PROJECT_ID}::uuid, 'path', 'docs/security/keys.md', 'read') AS allowed
        `.execute(txOf(tx));
        return result.rows[0]?.allowed;
      });

      expect(outcome).toBe(false);
    });
  });

  describe('intent leases', () => {
    it('stores a lease and lists it with its prefixed id to every member', async () => {
      const outcome = await rolledBackAs('app', async (tx) => {
        await seedTeam(tx, SHARED_PROJECT_ID);
        const lease = leaseOf(SHARED_PROJECT_ID, MAINTAINER, {
          fileGlobs: ['src/a/**', 'docs/*.md'],
          astSymbols: ['Service.run'],
          dbTables: ['brain.knowledge_unit'],
        });
        must(await repository.insertLease(tx, scopeOf(SHARED_PROJECT_ID, MAINTAINER), lease));
        const asContributor = must(
          await repository.lockActiveLeases(tx, scopeOf(SHARED_PROJECT_ID, CONTRIBUTOR), NOW),
        );
        return { lease, asContributor };
      });

      expect(outcome.asContributor).toEqual([outcome.lease]);
    });

    it('ignores a lease whose time has run out', async () => {
      const outcome = await rolledBackAs('app', async (tx) => {
        await seedTeam(tx, SHARED_PROJECT_ID);
        const maintainer = scopeOf(SHARED_PROJECT_ID, MAINTAINER);
        const expired = leaseOf(SHARED_PROJECT_ID, MAINTAINER, {
          acquiredAt: '2026-03-01T10:00:00.000Z',
          expiresAt: '2026-03-01T10:30:00.000Z',
        });
        const live = leaseOf(SHARED_PROJECT_ID, MAINTAINER);
        must(await repository.insertLease(tx, maintainer, expired));
        must(await repository.insertLease(tx, maintainer, live));
        const active = must(await repository.lockActiveLeases(tx, maintainer, NOW));
        const atExpiry = must(
          await repository.lockActiveLeases(tx, maintainer, '2026-03-01T10:30:00.000Z'),
        );
        return {
          active: active.map((lease) => lease.id),
          live: live.id,
          atExpiry: atExpiry.length,
        };
      });

      expect(outcome.active).toEqual([outcome.live]);
      expect(outcome.atExpiry).toBe(1);
    });

    it('lets only an owner or a maintainer hold a lease', async () => {
      const outcome = await rolledBackAs('app', async (tx) => {
        await seedTeam(tx, SHARED_PROJECT_ID);
        const byContributor = await attempt(tx, () =>
          repository.insertLease(
            tx,
            scopeOf(SHARED_PROJECT_ID, CONTRIBUTOR),
            leaseOf(SHARED_PROJECT_ID, CONTRIBUTOR),
          ),
        );
        const byStranger = await attempt(tx, () =>
          repository.insertLease(
            tx,
            scopeOf(SHARED_PROJECT_ID, STRANGER),
            leaseOf(SHARED_PROJECT_ID, STRANGER),
          ),
        );
        const byOwner = await repository.insertLease(
          tx,
          scopeOf(SHARED_PROJECT_ID, OWNER),
          leaseOf(SHARED_PROJECT_ID, OWNER),
        );
        return { byContributor, byStranger, byOwner };
      });

      expect(failureOf(outcome.byContributor)).toBe('forbidden');
      expect(failureOf(outcome.byStranger)).toBe('forbidden');
      expect(outcome.byOwner.ok).toBe(true);
    });

    it('refuses a lease of another project, a bad id or an empty window', async () => {
      const outcome = await rolledBackAs('app', async (tx) => {
        await seedTeam(tx, SHARED_PROJECT_ID);
        const owner = scopeOf(SHARED_PROJECT_ID, OWNER);
        return {
          foreign: await repository.insertLease(tx, owner, leaseOf(randomUUID(), OWNER)),
          badId: await repository.insertLease(
            tx,
            owner,
            leaseOf(SHARED_PROJECT_ID, OWNER, { id: 'lease_1' }),
          ),
          emptyWindow: await repository.insertLease(
            tx,
            owner,
            leaseOf(SHARED_PROJECT_ID, OWNER, { expiresAt: NOW }),
          ),
          noHolder: await repository.insertLease(
            tx,
            owner,
            leaseOf(SHARED_PROJECT_ID, OWNER, { memberId: ' ' }),
          ),
        };
      });

      expect(failureOf(outcome.foreign)).toBe('validation_failed');
      expect(failureOf(outcome.badId)).toBe('validation_failed');
      expect(failureOf(outcome.emptyWindow)).toBe('validation_failed');
      expect(failureOf(outcome.noHolder)).toBe('validation_failed');
    });

    it('releases a lease and reports whether a row changed', async () => {
      const outcome = await rolledBackAs('app', async (tx) => {
        await seedTeam(tx, SHARED_PROJECT_ID);
        const maintainer = scopeOf(SHARED_PROJECT_ID, MAINTAINER);
        const lease = leaseOf(SHARED_PROJECT_ID, MAINTAINER);
        must(await repository.insertLease(tx, maintainer, lease));
        const byContributor = must(
          await repository.releaseLease(tx, scopeOf(SHARED_PROJECT_ID, CONTRIBUTOR), lease.id),
        );
        const released = must(await repository.releaseLease(tx, maintainer, lease.id));
        const again = must(await repository.releaseLease(tx, maintainer, lease.id));
        const bad = await repository.releaseLease(tx, maintainer, 'nonsense');
        return { byContributor, released, again, bad };
      });

      expect(outcome.byContributor).toBe(false);
      expect(outcome.released).toBe(true);
      expect(outcome.again).toBe(false);
      expect(failureOf(outcome.bad)).toBe('validation_failed');
    });

    it('serialises two transactions that take leases on the same project', async () => {
      const projectId = await createCommittedProject('lease');
      const connectionString = process.env['AMBROSIO_TEST_DATABASE_URL'];
      if (connectionString === undefined) {
        throw new Error('database test urls are not configured');
      }
      const handle = createDatabase({ connectionString });
      const uow = new PgUnitOfWork(handle.db);
      try {
        await uow.run(async (tx) => {
          const owner = scopeOf(projectId, OWNER);
          must(await repository.upsertMember(tx, owner, memberOf(OWNER, 'owner')));
          must(await repository.upsertMember(tx, owner, memberOf(MAINTAINER, 'maintainer')));
        });
        const locked = createGate();
        const release = createGate();
        const mine = leaseOf(projectId, OWNER, { fileGlobs: ['src/**'] });
        const first = uow.run(async (tx) => {
          const active = must(
            await repository.lockActiveLeases(tx, scopeOf(projectId, OWNER), NOW),
          );
          locked.open();
          await release.passed;
          must(await repository.insertLease(tx, scopeOf(projectId, OWNER), mine));
          return active;
        });
        await locked.passed;
        const second = uow.run(async (tx) => {
          const active = must(
            await repository.lockActiveLeases(tx, scopeOf(projectId, MAINTAINER), NOW),
          );
          return findLeaseConflicts(
            active,
            leaseOf(projectId, MAINTAINER, { fileGlobs: ['src/deep/**'] }),
            new Date(NOW),
          );
        });

        expect(await settlesWithin(second, 300)).toBe(false);
        release.open();
        const [seenByFirst, conflicts] = await Promise.all([first, second]);

        expect(seenByFirst).toEqual([]);
        expect(conflicts.map((lease) => lease.id)).toEqual([mine.id]);
      } finally {
        await handle.close();
      }
    });
  });

  describe('audit ledger', () => {
    it('starts empty and chains each entry to the one before it', async () => {
      const outcome = await rolledBackAsLedger(async (tx, projectId) => {
        const owner = scopeOf(projectId, OWNER);
        const empty = must(await repository.lockLedgerHead(tx, owner));
        const first = await appendNext(tx, owner, draftOf(projectId, 'one'));
        const second = await appendNext(tx, owner, draftOf(projectId, 'two', MAINTAINER));
        const head = must(await repository.lockLedgerHead(tx, owner));
        const listed = must(await repository.listLedger(tx, owner, 0, 10));
        return { empty, first, second, head, listed };
      });

      expect(outcome.empty).toBeNull();
      expect(outcome.head).toEqual(outcome.second);
      expect(outcome.listed).toEqual([outcome.first, outcome.second]);
      expect(outcome.second.prevEntryHash).toBe(outcome.first.entryHash);
      expect(verifyAuditLedgerChain(outcome.listed).ok).toBe(true);
    });

    it('returns each entry exactly as it was appended, whatever the form of the project id', async () => {
      const outcome = await rolledBackAsLedger(async (tx, projectId) => {
        const owner = scopeOf(projectId, OWNER);
        const entry = await appendNext(tx, owner, {
          projectId: `prj_${projectId}`,
          kind: 'agent_run',
          humanSponsorId: OWNER,
          agentPackageKey: 'acme/reviewer',
          payload: { nested: { list: [1, 'two', null], flag: true }, empty: {} },
          at: '2026-03-01T12:00:00Z',
        });
        const listed = must(await repository.listLedger(tx, owner, 0, 10));
        return { entry, listed };
      });

      expect(outcome.listed).toEqual([outcome.entry]);
      expect(verifyAuditLedgerChain(outcome.listed).ok).toBe(true);
    });

    it('pages by the sequence of the project and keeps the order', async () => {
      const outcome = await rolledBackAsLedger(async (tx, projectId) => {
        const owner = scopeOf(projectId, OWNER);
        for (const label of ['a', 'b', 'c', 'd']) {
          await appendNext(tx, owner, draftOf(projectId, label));
        }
        const firstPage = must(await repository.listLedger(tx, owner, 0, 2));
        const secondPage = must(await repository.listLedger(tx, owner, 2, 2));
        const beyond = must(await repository.listLedger(tx, owner, 4, 2));
        const badAfter = await repository.listLedger(tx, owner, -1, 2);
        const badLimit = await repository.listLedger(tx, owner, 0, 0);
        return {
          first: firstPage.map((entry) => entry.seq),
          second: secondPage.map((entry) => entry.seq),
          beyond,
          badAfter,
          badLimit,
          chained: verifyAuditLedgerChain([...firstPage, ...secondPage]).ok,
        };
      });

      expect(outcome.first).toEqual([1, 2]);
      expect(outcome.second).toEqual([3, 4]);
      expect(outcome.beyond).toEqual([]);
      expect(failureOf(outcome.badAfter)).toBe('validation_failed');
      expect(failureOf(outcome.badLimit)).toBe('validation_failed');
      expect(outcome.chained).toBe(true);
    });

    it('refuses an entry built on a head that has since moved', async () => {
      const outcome = await rolledBackAsLedger(async (tx, projectId) => {
        const owner = scopeOf(projectId, OWNER);
        const stale = appendLedgerEntry(null, draftOf(projectId, 'stale'));
        await appendNext(tx, owner, draftOf(projectId, 'winner'));
        const forked = await repository.appendLedger(tx, owner, stale);
        const skipped = await repository.appendLedger(
          tx,
          owner,
          appendLedgerEntry(
            { ...stale, seq: 5, entryHash: 'a'.repeat(64) },
            draftOf(projectId, 'skipped'),
          ),
        );
        return { forked, skipped, kept: must(await repository.listLedger(tx, owner, 0, 10)) };
      });

      expect(failureOf(outcome.forked)).toBe('conflict');
      expect(failureOf(outcome.skipped)).toBe('conflict');
      expect(outcome.kept).toHaveLength(1);
    });

    it('refuses an entry whose hash does not cover its content', async () => {
      const outcome = await rolledBackAsLedger(async (tx, projectId) => {
        const owner = scopeOf(projectId, OWNER);
        const entry = appendLedgerEntry(null, draftOf(projectId, 'honest'));
        const forged = await repository.appendLedger(tx, owner, {
          ...entry,
          payload: { label: 'changed after hashing' },
        });
        const foreign = await repository.appendLedger(
          tx,
          owner,
          appendLedgerEntry(null, draftOf(randomUUID(), 'elsewhere')),
        );
        const badTime = await repository.appendLedger(
          tx,
          owner,
          appendLedgerEntry(null, { ...draftOf(projectId, 'late'), at: 'whenever' }),
        );
        return {
          forged,
          foreign,
          badTime,
          kept: must(await repository.listLedger(tx, owner, 0, 10)),
        };
      });

      expect(failureOf(outcome.forged)).toBe('validation_failed');
      expect(failureOf(outcome.foreign)).toBe('validation_failed');
      expect(failureOf(outcome.badTime)).toBe('validation_failed');
      expect(outcome.kept).toEqual([]);
    });

    it('lets any member append and no one outside the project', async () => {
      const outcome = await rolledBackAsLedger(async (tx, projectId) => {
        const byReader = await appendNext(
          tx,
          scopeOf(projectId, READER),
          draftOf(projectId, 'read', READER),
        );
        const stranger = scopeOf(projectId, STRANGER);
        const strangerHead = must(await repository.lockLedgerHead(tx, stranger));
        const byStranger = await repository.appendLedger(
          tx,
          stranger,
          appendLedgerEntry(strangerHead, draftOf(projectId, 'outside', STRANGER)),
        );
        return { byReader, byStranger };
      });

      expect(outcome.byReader.humanSponsorId).toBe(READER);
      expect(failureOf(outcome.byStranger)).toBe('forbidden');
    });

    it('cannot be updated or deleted by the application role', async () => {
      const outcome = await rolledBackAsLedger(async (tx, projectId) => {
        await appendNext(tx, scopeOf(projectId, OWNER), draftOf(projectId, 'fixed'));
        const attempts: unknown[] = [];
        for (const statement of [
          sql`UPDATE collab.audit_ledger SET kind = 'agent_run'`,
          sql`DELETE FROM collab.audit_ledger`,
        ]) {
          await sql`SAVEPOINT tamper`.execute(txOf(tx));
          try {
            await statement.execute(txOf(tx));
            attempts.push(undefined);
          } catch (error) {
            attempts.push(error);
          }
          await sql`ROLLBACK TO SAVEPOINT tamper`.execute(txOf(tx));
        }
        return attempts;
      });

      expect(outcome).toHaveLength(2);
      for (const attempt of outcome) {
        expect((attempt as { code?: string } | undefined)?.code).toBe('42501');
      }
    });

    it('breaks the verify walk when a historical row is changed on the owner connection', async () => {
      const projectId = await createCommittedProject('tamper');
      const outcome = await rolledBackAs('owner', async (tx) => {
        const owner = scopeOf(projectId, OWNER);
        must(await repository.upsertMember(tx, owner, memberOf(OWNER, 'owner')));
        await appendNext(tx, owner, draftOf(projectId, 'one'));
        await appendNext(tx, owner, draftOf(projectId, 'two'));
        await appendNext(tx, owner, draftOf(projectId, 'three'));
        const intact = verifyAuditLedgerChain(must(await repository.listLedger(tx, owner, 0, 10)));
        await sql`ALTER TABLE collab.audit_ledger NO FORCE ROW LEVEL SECURITY`.execute(txOf(tx));
        await sql`
          UPDATE collab.audit_ledger
          SET human_sponsor_id = 'someone-else'
          WHERE project_id = ${projectId}::uuid AND (entry_json ->> 'seq')::int = 2
        `.execute(txOf(tx));
        const tampered = verifyAuditLedgerChain(
          must(await repository.listLedger(tx, owner, 0, 10)),
        );
        return { intact, tampered };
      });

      expect(outcome.intact.ok).toBe(true);
      expect(outcome.tampered.ok).toBe(false);
      if (!outcome.tampered.ok) {
        expect(outcome.tampered.error.message).toContain('entry hash mismatch');
        expect(outcome.tampered.error.details).toEqual({ seq: 2 });
      }
    });

    it('serialises concurrent appenders on an empty ledger into one chain', async () => {
      const projectId = await createCommittedProject('chain');
      const connectionString = process.env['AMBROSIO_TEST_DATABASE_URL'];
      if (connectionString === undefined) {
        throw new Error('database test urls are not configured');
      }
      const handle = createDatabase({ connectionString });
      const uow = new PgUnitOfWork(handle.db);
      try {
        await uow.run(async (tx) => {
          const owner = scopeOf(projectId, OWNER);
          must(await repository.upsertMember(tx, owner, memberOf(OWNER, 'owner')));
          must(await repository.upsertMember(tx, owner, memberOf(MAINTAINER, 'maintainer')));
        });
        const locked = createGate();
        const release = createGate();
        const first = uow.run(async (tx) => {
          const owner = scopeOf(projectId, OWNER);
          const head = must(await repository.lockLedgerHead(tx, owner));
          locked.open();
          await release.passed;
          const entry = appendLedgerEntry(head, draftOf(projectId, 'first'));
          must(await repository.appendLedger(tx, owner, entry));
          return head;
        });
        await locked.passed;
        const second = uow.run(async (tx) => {
          const maintainer = scopeOf(projectId, MAINTAINER);
          const head = must(await repository.lockLedgerHead(tx, maintainer));
          const entry = appendLedgerEntry(head, draftOf(projectId, 'second', MAINTAINER));
          must(await repository.appendLedger(tx, maintainer, entry));
          return head;
        });

        expect(await settlesWithin(second, 300)).toBe(false);
        release.open();
        const [firstSaw, secondSaw] = await Promise.all([first, second]);
        const entries = await uow.run(async (tx) =>
          must(await repository.listLedger(tx, scopeOf(projectId, OWNER), 0, 10)),
        );

        expect(firstSaw).toBeNull();
        expect(secondSaw?.seq).toBe(1);
        expect(entries.map((entry) => entry.seq)).toEqual([1, 2]);
        expect(entries.map((entry) => entry.humanSponsorId)).toEqual([OWNER, MAINTAINER]);
        expect(verifyAuditLedgerChain(entries).ok).toBe(true);
      } finally {
        await handle.close();
      }
    });
  });
});
