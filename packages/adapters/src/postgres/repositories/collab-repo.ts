// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL repository for collaborative projects: members, access rules, intent leases and the
 * hash-chained audit ledger.
 *
 * The collaboration tables are protected by forced row-level security. The policies read the acting
 * user from the transaction-local setting `ambrosio.collab_user`, so every method first binds
 * `scope.memberId` to that setting; a call without a member never runs a statement, and a session
 * with no binding sees no row. The member id of the port is the user id of the member: the tables
 * hold no separate member identifier.
 *
 * Appenders and lease takers are serialised per project with a transaction-level advisory lock
 * instead of row locks: the application role may not lock ledger rows (it holds no update right
 * there), and a row lock taken under the update policy would silently skip the leases a
 * contributor may not change, hiding a conflict.
 *
 * The ceiling role of brought agents in a room is the role of the member row `room:<project uuid>`
 * and is the lowest role when the project has no such row; that row is never listed as a member
 * and only an owner can write it. A project's identifier is a bare uuid or `prj_<uuid>`; a lease identifier is a bare uuid or
 * `lease_<uuid>` and is returned in the prefixed form. Ledger entries keep their own sequence,
 * project identifier and timestamp text in `entry_json`, because the hash covers those exact
 * values while the table keeps a global sequence of its own.
 */

import type { Tx } from '@ambrosio/app-kit';
import type { CollabRepository, CollabScope, ProjectMember } from '@ambrosio/app-collab';
import {
  ACL_PERMISSIONS,
  COLLAB_ROLES,
  LEDGER_ENTRY_KINDS,
  LEDGER_GENESIS_HASH,
  RESOURCE_KINDS,
  computeEntryHash,
  type AclPermission,
  type AclRule,
  type CollabRole,
  type IntentLease,
  type LedgerEntry,
  type LedgerEntryKind,
  type ResourceKind,
} from '@ambrosio/domain-collab';
import { appError, canonicalJson, err, ok, type Iso8601, type Result } from '@ambrosio/kernel';
import { AclRuleSchema, LedgerEntrySchema } from '@ambrosio/schemas';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { decodeStored, errOf, isoOf, jsonbOf } from './repository-support.js';

const COLLAB_USER_SETTING = 'ambrosio.collab_user';
const UUID_TEXT = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const PROJECT_ID_PATTERN = new RegExp(`^(?:prj_)?(${UUID_TEXT})$`, 'i');
const LEASE_ID_PATTERN = new RegExp(`^(?:lease_)?(${UUID_TEXT})$`, 'i');
const LEASE_PREFIX = 'lease_';
const ROOM_MEMBER_PREFIX = 'room:';
const LOWEST_ROLE: CollabRole = 'reader';
const MAX_LEDGER_PAGE = 500;

/** The part of a ledger entry the table cannot hold in its own columns. */
const StoredEntryBodySchema = Type.Object({
  seq: Type.Integer({ minimum: 1 }),
  projectId: Type.String({ minLength: 1 }),
  at: Type.String({ minLength: 1 }),
  payload: Type.Unknown(),
});

type BoundScope = { readonly projectId: string; readonly userId: string };

function projectUuidOf(projectId: string): Result<string> {
  const match = PROJECT_ID_PATTERN.exec(projectId);
  return match?.[1] === undefined
    ? err(appError('validation_failed', 'projectId must be a uuid or a prj_ prefixed uuid'))
    : ok(match[1].toLowerCase());
}

function leaseUuidOf(leaseId: string): Result<string> {
  const match = LEASE_ID_PATTERN.exec(leaseId);
  return match?.[1] === undefined
    ? err(appError('validation_failed', 'a lease id must be a uuid or a lease_ prefixed uuid'))
    : ok(match[1].toLowerCase());
}

function isCollabRole(value: string): value is CollabRole {
  return (COLLAB_ROLES as readonly string[]).includes(value);
}

function isAclPermission(value: string): value is AclPermission {
  return (ACL_PERMISSIONS as readonly string[]).includes(value);
}

function isResourceKind(value: string): value is ResourceKind {
  return (RESOURCE_KINDS as readonly string[]).includes(value);
}

function isLedgerKind(value: string): value is LedgerEntryKind {
  return (LEDGER_ENTRY_KINDS as readonly string[]).includes(value);
}

function validInstant(value: string): boolean {
  return !Number.isNaN(Date.parse(value));
}

/**
 * Binds the acting member to the transaction so the row-level security policies see the same
 * user for every following statement; the binding lasts until the transaction ends. A scope
 * without a member or with a malformed project is refused before any statement runs.
 */
export async function bindCollabScope(tx: Tx, scope: CollabScope): Promise<Result<BoundScope>> {
  const project = projectUuidOf(scope.projectId);
  if (!project.ok) {
    return project;
  }
  if (scope.memberId.trim().length === 0) {
    return err(appError('validation_failed', 'a collaboration call needs the acting member'));
  }
  if (scope.memberId.startsWith(ROOM_MEMBER_PREFIX)) {
    return err(appError('validation_failed', 'a room member cannot act as a collaboration member'));
  }
  try {
    await sql`SELECT set_config(${COLLAB_USER_SETTING}, ${scope.memberId}, true)`.execute(txOf(tx));
    return ok({ projectId: project.value, userId: scope.memberId });
  } catch (error) {
    return errOf(error);
  }
}

type MemberRow = { user_id: string; role: string; added_at: Date | string };

function memberFromRow(row: MemberRow): Result<ProjectMember> {
  if (!isCollabRole(row.role)) {
    return err(appError('schema_mismatch', 'stored member role is not a collaboration role'));
  }
  return ok({
    memberId: row.user_id,
    userId: row.user_id,
    role: row.role,
    addedAt: isoOf(row.added_at),
  });
}

type RuleRow = {
  principal: string;
  effect: string;
  resource_kind: string;
  resource: string;
  permissions: string[];
};

function principalOf(text: string): AclRule['principal'] | null {
  if (text.startsWith('user:') && text.length > 'user:'.length) {
    return `user:${text.slice('user:'.length)}`;
  }
  const role = text.startsWith('role:') ? text.slice('role:'.length) : '';
  return isCollabRole(role) ? `role:${role}` : null;
}

function ruleFromRow(row: RuleRow): Result<AclRule> {
  const principal = principalOf(row.principal);
  const permissions = row.permissions.filter(isAclPermission);
  if (
    principal === null ||
    (row.effect !== 'allow' && row.effect !== 'deny') ||
    !isResourceKind(row.resource_kind) ||
    permissions.length !== row.permissions.length ||
    permissions.length === 0
  ) {
    return err(appError('schema_mismatch', 'stored access rule does not match its schema'));
  }
  return ok({
    principal,
    effect: row.effect,
    resourceKind: row.resource_kind,
    pattern: row.resource,
    permissions,
  });
}

type LeaseRow = {
  id: string;
  user_id: string;
  repo_slug: string;
  file_globs: string[];
  ast_symbols: string[];
  db_tables: string[];
  acquired_at: Date | string;
  expires_at: Date | string;
};

type LedgerRow = {
  project_id: string;
  kind: string;
  human_sponsor_id: string;
  agent_package_key: string | null;
  entry_json: unknown;
  prev_entry_hash: string;
  entry_hash: string;
};

const LEDGER_COLUMNS = sql`
  project_id, kind, human_sponsor_id, agent_package_key, entry_json, prev_entry_hash, entry_hash
`;

function entryFromRow(row: LedgerRow): Result<LedgerEntry> {
  const body = decodeStored(StoredEntryBodySchema, row.entry_json, 'ledger entry body');
  if (!body.ok) {
    return body;
  }
  if (!isLedgerKind(row.kind)) {
    return err(appError('schema_mismatch', 'stored ledger entry kind is not known'));
  }
  const entry: LedgerEntry = {
    seq: body.value.seq,
    projectId: body.value.projectId,
    kind: row.kind,
    humanSponsorId: row.human_sponsor_id,
    agentPackageKey: row.agent_package_key,
    payload: body.value.payload,
    at: body.value.at,
    prevEntryHash: row.prev_entry_hash,
    entryHash: row.entry_hash,
  };
  return decodeStored(LedgerEntrySchema, entry, 'ledger entry');
}

function sortedRules(rules: readonly AclRule[]): AclRule[] {
  return [...rules].sort((left, right) => {
    const a = canonicalJson(left);
    const b = canonicalJson(right);
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/** Collaboration store access that runs under row-level security as the acting member. */
export class PgCollabRepository implements CollabRepository {
  async listMembers(tx: Tx, scope: CollabScope): Promise<Result<readonly ProjectMember[]>> {
    const bound = await bindCollabScope(tx, scope);
    if (!bound.ok) {
      return bound;
    }
    try {
      const rows = await sql<MemberRow>`
        SELECT user_id, role, added_at
        FROM collab.project_member
        WHERE project_id = ${bound.value.projectId}::uuid
          AND left(user_id, ${ROOM_MEMBER_PREFIX.length}::int) <> ${ROOM_MEMBER_PREFIX}
        ORDER BY added_at, user_id
      `.execute(txOf(tx));
      const members: ProjectMember[] = [];
      for (const row of rows.rows) {
        const member = memberFromRow(row);
        if (!member.ok) {
          return member;
        }
        members.push(member.value);
      }
      return ok(members);
    } catch (error) {
      return errOf(error);
    }
  }

  async upsertMember(tx: Tx, scope: CollabScope, member: ProjectMember): Promise<Result<void>> {
    const bound = await bindCollabScope(tx, scope);
    if (!bound.ok) {
      return bound;
    }
    if (member.userId.trim().length === 0 || !isCollabRole(member.role)) {
      return err(
        appError('validation_failed', 'a member needs a user id and a collaboration role'),
      );
    }
    if (
      member.userId.startsWith(ROOM_MEMBER_PREFIX) &&
      member.userId !== `${ROOM_MEMBER_PREFIX}${bound.value.projectId}`
    ) {
      return err(
        appError('validation_failed', 'a room member row must name the scope project of the call'),
      );
    }
    if (!validInstant(member.addedAt)) {
      return err(appError('validation_failed', 'addedAt must be a valid timestamp'));
    }
    try {
      const db = txOf(tx);
      const updated = await sql`
        UPDATE collab.project_member
        SET role = ${member.role}
        WHERE project_id = ${bound.value.projectId}::uuid AND user_id = ${member.userId}
      `.execute(db);
      if (Number(updated.numAffectedRows ?? 0) === 0) {
        await sql`
          INSERT INTO collab.project_member (project_id, user_id, role, added_at)
          VALUES (
            ${bound.value.projectId}::uuid, ${member.userId}, ${member.role},
            ${member.addedAt}::timestamptz
          )
        `.execute(db);
      }
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async listAclRules(tx: Tx, scope: CollabScope): Promise<Result<readonly AclRule[]>> {
    const bound = await bindCollabScope(tx, scope);
    if (!bound.ok) {
      return bound;
    }
    try {
      const rows = await sql<RuleRow>`
        SELECT principal, effect, resource_kind, resource, permissions
        FROM collab.acl_rule
        WHERE project_id = ${bound.value.projectId}::uuid
      `.execute(txOf(tx));
      const rules: AclRule[] = [];
      for (const row of rows.rows) {
        const rule = ruleFromRow(row);
        if (!rule.ok) {
          return rule;
        }
        rules.push(rule.value);
      }
      return ok(sortedRules(rules));
    } catch (error) {
      return errOf(error);
    }
  }

  async replaceAclRules(
    tx: Tx,
    scope: CollabScope,
    rules: readonly AclRule[],
  ): Promise<Result<void>> {
    const bound = await bindCollabScope(tx, scope);
    if (!bound.ok) {
      return bound;
    }
    for (const rule of rules) {
      if (!Value.Check(AclRuleSchema, rule)) {
        return err(appError('validation_failed', 'an access rule does not match its schema'));
      }
    }
    try {
      const db = txOf(tx);
      const role = await sql<{ role: string | null }>`
        SELECT collab.member_role(${bound.value.projectId}::uuid) AS role
      `.execute(db);
      if (role.rows[0]?.role !== 'owner') {
        return err(appError('forbidden', 'only an owner can replace the access rules'));
      }
      await sql`
        DELETE FROM collab.acl_rule WHERE project_id = ${bound.value.projectId}::uuid
      `.execute(db);
      for (const rule of rules) {
        await sql`
          INSERT INTO collab.acl_rule (
            project_id, principal, effect, resource_kind, resource, permissions
          ) VALUES (
            ${bound.value.projectId}::uuid, ${rule.principal}, ${rule.effect}, ${rule.resourceKind},
            ${rule.pattern}, ${[...rule.permissions]}::text[]
          )
        `.execute(db);
      }
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async lockActiveLeases(
    tx: Tx,
    scope: CollabScope,
    now: Iso8601,
  ): Promise<Result<readonly IntentLease[]>> {
    const bound = await bindCollabScope(tx, scope);
    if (!bound.ok) {
      return bound;
    }
    if (!validInstant(now)) {
      return err(appError('validation_failed', 'now must be a valid timestamp'));
    }
    try {
      const db = txOf(tx);
      await sql`
        SELECT pg_advisory_xact_lock(
          hashtextextended('collab.intent_lease:' || ${bound.value.projectId}, 0)
        )
      `.execute(db);
      const rows = await sql<LeaseRow>`
        SELECT id, user_id, repo_slug, file_globs, ast_symbols, db_tables, acquired_at, expires_at
        FROM collab.intent_lease
        WHERE project_id = ${bound.value.projectId}::uuid
          AND expires_at > ${now}::timestamptz
        ORDER BY acquired_at, id
      `.execute(db);
      return ok(
        rows.rows.map((row): IntentLease => ({
          id: `${LEASE_PREFIX}${row.id}`,
          projectId: scope.projectId,
          memberId: row.user_id,
          repoSlug: row.repo_slug,
          fileGlobs: row.file_globs,
          astSymbols: row.ast_symbols,
          dbTables: row.db_tables,
          acquiredAt: isoOf(row.acquired_at),
          expiresAt: isoOf(row.expires_at),
        })),
      );
    } catch (error) {
      return errOf(error);
    }
  }

  async insertLease(tx: Tx, scope: CollabScope, lease: IntentLease): Promise<Result<void>> {
    const bound = await bindCollabScope(tx, scope);
    if (!bound.ok) {
      return bound;
    }
    const leaseId = leaseUuidOf(lease.id);
    if (!leaseId.ok) {
      return leaseId;
    }
    const leaseProject = projectUuidOf(lease.projectId);
    if (!leaseProject.ok || leaseProject.value !== bound.value.projectId) {
      return err(appError('validation_failed', 'a lease must belong to the scope project'));
    }
    if (
      lease.memberId.trim().length === 0 ||
      lease.repoSlug.trim().length === 0 ||
      !validInstant(lease.acquiredAt) ||
      !validInstant(lease.expiresAt) ||
      Date.parse(lease.expiresAt) <= Date.parse(lease.acquiredAt)
    ) {
      return err(
        appError('validation_failed', 'a lease needs a holder, a repository and a window'),
      );
    }
    try {
      await sql`
        SELECT pg_advisory_xact_lock(
          hashtextextended('collab.intent_lease:' || ${bound.value.projectId}, 0)
        )
      `.execute(txOf(tx));
      await sql`
        INSERT INTO collab.intent_lease (
          id, project_id, user_id, repo_slug, file_globs, ast_symbols, db_tables,
          acquired_at, expires_at
        ) VALUES (
          ${leaseId.value}::uuid, ${bound.value.projectId}::uuid, ${lease.memberId}, ${lease.repoSlug},
          ${[...lease.fileGlobs]}::text[], ${[...lease.astSymbols]}::text[],
          ${[...lease.dbTables]}::text[], ${lease.acquiredAt}::timestamptz,
          ${lease.expiresAt}::timestamptz
        )
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async releaseLease(tx: Tx, scope: CollabScope, leaseId: string): Promise<Result<boolean>> {
    const bound = await bindCollabScope(tx, scope);
    if (!bound.ok) {
      return bound;
    }
    const id = leaseUuidOf(leaseId);
    if (!id.ok) {
      return id;
    }
    try {
      const deleted = await sql`
        DELETE FROM collab.intent_lease
        WHERE project_id = ${bound.value.projectId}::uuid AND id = ${id.value}::uuid
      `.execute(txOf(tx));
      return ok(Number(deleted.numAffectedRows ?? 0) > 0);
    } catch (error) {
      return errOf(error);
    }
  }

  async lockLedgerHead(tx: Tx, scope: CollabScope): Promise<Result<LedgerEntry | null>> {
    const bound = await bindCollabScope(tx, scope);
    if (!bound.ok) {
      return bound;
    }
    try {
      return await this.lockedHead(tx, bound.value.projectId);
    } catch (error) {
      return errOf(error);
    }
  }

  async appendLedger(tx: Tx, scope: CollabScope, entry: LedgerEntry): Promise<Result<void>> {
    const bound = await bindCollabScope(tx, scope);
    if (!bound.ok) {
      return bound;
    }
    const checked = this.checkEntry(entry, bound.value.projectId);
    if (!checked.ok) {
      return checked;
    }
    try {
      const head = await this.lockedHead(tx, bound.value.projectId);
      if (!head.ok) {
        return head;
      }
      const expectedSeq = head.value === null ? 1 : head.value.seq + 1;
      const expectedPrev = head.value === null ? LEDGER_GENESIS_HASH : head.value.entryHash;
      if (entry.seq !== expectedSeq || entry.prevEntryHash !== expectedPrev) {
        return err(appError('conflict', 'the ledger head moved before this entry was appended'));
      }
      const body = jsonbOf<unknown>({
        seq: entry.seq,
        projectId: entry.projectId,
        at: entry.at,
        payload: entry.payload,
      });
      if (!body.ok) {
        return body;
      }
      await sql`
        INSERT INTO collab.audit_ledger (
          project_id, kind, human_sponsor_id, agent_package_key, entry_json, recorded_at,
          prev_entry_hash, entry_hash
        ) VALUES (
          ${bound.value.projectId}::uuid, ${entry.kind}, ${entry.humanSponsorId},
          ${entry.agentPackageKey}, ${body.value}, ${entry.at}::timestamptz,
          ${entry.prevEntryHash}, ${entry.entryHash}
        )
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async listLedger(
    tx: Tx,
    scope: CollabScope,
    afterSeq: number,
    limit: number,
  ): Promise<Result<readonly LedgerEntry[]>> {
    const bound = await bindCollabScope(tx, scope);
    if (!bound.ok) {
      return bound;
    }
    if (!Number.isInteger(afterSeq) || afterSeq < 0) {
      return err(appError('validation_failed', 'afterSeq must be a whole number of at least zero'));
    }
    if (!Number.isInteger(limit) || limit < 1) {
      return err(appError('validation_failed', 'limit must be a positive whole number'));
    }
    try {
      const rows = await sql<LedgerRow>`
        SELECT ${LEDGER_COLUMNS}
        FROM collab.audit_ledger
        WHERE project_id = ${bound.value.projectId}::uuid
          AND (entry_json ->> 'seq')::bigint > ${afterSeq}::bigint
        ORDER BY seq
        LIMIT ${Math.min(limit, MAX_LEDGER_PAGE)}::int
      `.execute(txOf(tx));
      const entries: LedgerEntry[] = [];
      for (const row of rows.rows) {
        const entry = entryFromRow(row);
        if (!entry.ok) {
          return entry;
        }
        entries.push(entry.value);
      }
      return ok(entries);
    } catch (error) {
      return errOf(error);
    }
  }

  async getRoomAgentRole(tx: Tx, scope: CollabScope): Promise<Result<CollabRole>> {
    const bound = await bindCollabScope(tx, scope);
    if (!bound.ok) {
      return bound;
    }
    try {
      const rows = await sql<{ role: string }>`
        SELECT role
        FROM collab.project_member
        WHERE project_id = ${bound.value.projectId}::uuid
          AND user_id = ${`${ROOM_MEMBER_PREFIX}${bound.value.projectId}`}
      `.execute(txOf(tx));
      const stored = rows.rows[0]?.role;
      if (stored === undefined) {
        return ok(LOWEST_ROLE);
      }
      return isCollabRole(stored)
        ? ok(stored)
        : err(appError('schema_mismatch', 'stored room role is not a collaboration role'));
    } catch (error) {
      return errOf(error);
    }
  }

  private checkEntry(entry: LedgerEntry, projectUuid: string): Result<void> {
    if (!Value.Check(LedgerEntrySchema, entry)) {
      return err(appError('validation_failed', 'a ledger entry does not match its schema'));
    }
    const entryProject = projectUuidOf(entry.projectId);
    if (!entryProject.ok || entryProject.value !== projectUuid) {
      return err(appError('validation_failed', 'a ledger entry must belong to the scope project'));
    }
    if (!validInstant(entry.at)) {
      return err(appError('validation_failed', 'a ledger entry needs a valid timestamp'));
    }
    if (computeEntryHash(entry.prevEntryHash, entry) !== entry.entryHash) {
      return err(appError('validation_failed', 'a ledger entry hash does not match its content'));
    }
    return ok(undefined);
  }

  private async lockedHead(tx: Tx, projectUuid: string): Promise<Result<LedgerEntry | null>> {
    const db = txOf(tx);
    await sql`
      SELECT pg_advisory_xact_lock(hashtextextended('collab.audit_ledger:' || ${projectUuid}, 0))
    `.execute(db);
    const rows = await sql<LedgerRow>`
      SELECT ${LEDGER_COLUMNS}
      FROM collab.audit_ledger
      WHERE project_id = ${projectUuid}::uuid
      ORDER BY seq DESC
      LIMIT 1
    `.execute(db);
    const row = rows.rows[0];
    if (row === undefined) {
      return ok(null);
    }
    return entryFromRow(row);
  }
}
