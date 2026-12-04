// SPDX-License-Identifier: Apache-2.0
// Consumer-owned ports for collaborative projects.

import type { Tx } from '@ambrosio/app-kit';
import type { Iso8601, Result } from '@ambrosio/kernel';
import type { AclRule, CollabRole, IntentLease, LedgerEntry } from '@ambrosio/domain-collab';

export type CollabScope = { readonly projectId: string; readonly memberId: string };

export type ProjectMember = {
  readonly memberId: string;
  readonly userId: string;
  readonly role: CollabRole;
  readonly addedAt: Iso8601;
};

/**
 * Every method binds scope.memberId so the adapter runs its row-level-security session binding
 * before the statement. No method aggregates, counts or ranks by sponsor or user.
 */
export interface CollabRepository {
  listMembers(tx: Tx, scope: CollabScope): Promise<Result<readonly ProjectMember[]>>;
  upsertMember(tx: Tx, scope: CollabScope, member: ProjectMember): Promise<Result<void>>;
  listAclRules(tx: Tx, scope: CollabScope): Promise<Result<readonly AclRule[]>>;
  replaceAclRules(tx: Tx, scope: CollabScope, rules: readonly AclRule[]): Promise<Result<void>>;
  /** Unexpired leases, row-locked for the rest of the transaction. */
  lockActiveLeases(
    tx: Tx,
    scope: CollabScope,
    now: Iso8601,
  ): Promise<Result<readonly IntentLease[]>>;
  insertLease(tx: Tx, scope: CollabScope, lease: IntentLease): Promise<Result<void>>;
  releaseLease(tx: Tx, scope: CollabScope, leaseId: string): Promise<Result<boolean>>;
  /** Highest-sequence entry, row-locked so appenders serialise per project. */
  lockLedgerHead(tx: Tx, scope: CollabScope): Promise<Result<LedgerEntry | null>>;
  appendLedger(tx: Tx, scope: CollabScope, entry: LedgerEntry): Promise<Result<void>>;
  listLedger(
    tx: Tx,
    scope: CollabScope,
    afterSeq: number,
    limit: number,
  ): Promise<Result<readonly LedgerEntry[]>>;
  /** Ceiling role brought agents may assume in this room; stored per project, never caller-supplied. */
  getRoomAgentRole(tx: Tx, scope: CollabScope): Promise<Result<CollabRole>>;
}

/** Per-project switch for the multiplayer room. */
export interface ProjectMultiplayerFlag {
  isEnabled(tx: Tx, projectId: string): Promise<Result<boolean>>;
}
