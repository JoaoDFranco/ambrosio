// SPDX-License-Identifier: Apache-2.0
// In-memory fakes for the collaborative project ports.

import type { ApprovalConsumeRequest, ApprovalGate, ApprovalReceipt, Tx } from '@ambrosio/app-kit';
import {
  appError,
  err,
  hashPayload,
  ok,
  toIso,
  type Clock,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import type { AclRule, CollabRole, IntentLease, LedgerEntry } from '@ambrosio/domain-collab';

import type {
  CollabRepository,
  CollabScope,
  ProjectMember,
  ProjectMultiplayerFlag,
} from '../ports/collab';

/** Repository that records the scope of every call so tests can check member binding. */
export class InMemoryCollabRepository implements CollabRepository {
  readonly members = new Map<string, ProjectMember>();
  rules: readonly AclRule[] = [];
  leases: IntentLease[] = [];
  ledger: LedgerEntry[] = [];
  readonly scopes: CollabScope[] = [];
  roomAgentRole: CollabRole = 'reader';

  private bind(scope: CollabScope): void {
    this.scopes.push(scope);
  }

  listMembers(_tx: Tx, scope: CollabScope): Promise<Result<readonly ProjectMember[]>> {
    this.bind(scope);
    return Promise.resolve(ok([...this.members.values()]));
  }

  upsertMember(_tx: Tx, scope: CollabScope, member: ProjectMember): Promise<Result<void>> {
    this.bind(scope);
    this.members.set(member.memberId, member);
    return Promise.resolve(ok(undefined));
  }

  listAclRules(_tx: Tx, scope: CollabScope): Promise<Result<readonly AclRule[]>> {
    this.bind(scope);
    return Promise.resolve(ok(this.rules));
  }

  replaceAclRules(_tx: Tx, scope: CollabScope, rules: readonly AclRule[]): Promise<Result<void>> {
    this.bind(scope);
    this.rules = rules;
    return Promise.resolve(ok(undefined));
  }

  lockActiveLeases(
    _tx: Tx,
    scope: CollabScope,
    now: Iso8601,
  ): Promise<Result<readonly IntentLease[]>> {
    this.bind(scope);
    return Promise.resolve(ok(this.leases.filter((lease) => lease.expiresAt > now)));
  }

  insertLease(_tx: Tx, scope: CollabScope, lease: IntentLease): Promise<Result<void>> {
    this.bind(scope);
    this.leases.push(lease);
    return Promise.resolve(ok(undefined));
  }

  releaseLease(_tx: Tx, scope: CollabScope, leaseId: string): Promise<Result<boolean>> {
    this.bind(scope);
    const before = this.leases.length;
    this.leases = this.leases.filter((lease) => lease.id !== leaseId);
    return Promise.resolve(ok(this.leases.length < before));
  }

  lockLedgerHead(_tx: Tx, scope: CollabScope): Promise<Result<LedgerEntry | null>> {
    this.bind(scope);
    return Promise.resolve(ok(this.ledger[this.ledger.length - 1] ?? null));
  }

  appendLedger(_tx: Tx, scope: CollabScope, entry: LedgerEntry): Promise<Result<void>> {
    this.bind(scope);
    this.ledger.push(entry);
    return Promise.resolve(ok(undefined));
  }

  listLedger(
    _tx: Tx,
    scope: CollabScope,
    afterSeq: number,
    limit: number,
  ): Promise<Result<readonly LedgerEntry[]>> {
    this.bind(scope);
    return Promise.resolve(ok(this.ledger.filter((entry) => entry.seq > afterSeq).slice(0, limit)));
  }

  getRoomAgentRole(_tx: Tx, scope: CollabScope): Promise<Result<CollabRole>> {
    this.bind(scope);
    return Promise.resolve(ok(this.roomAgentRole));
  }
}

export class StaticMultiplayerFlag implements ProjectMultiplayerFlag {
  enabled: boolean;

  constructor(enabled = true) {
    this.enabled = enabled;
  }

  isEnabled(): Promise<Result<boolean>> {
    return Promise.resolve(ok(this.enabled));
  }
}

/** Approval gate that checks the payload hash and single use, like the production gate. */
export class HashBoundApprovalGate implements ApprovalGate {
  private readonly issued = new Map<string, string>();
  private readonly used = new Set<string>();
  private counter = 0;
  private readonly clock: Clock;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  issue(payload: unknown): string {
    this.counter += 1;
    const id = `approval-${this.counter}`;
    this.issued.set(id, hashPayload(payload));
    return id;
  }

  consume(_tx: Tx, request: ApprovalConsumeRequest): Promise<Result<ApprovalReceipt>> {
    if (request.approvalId === undefined) {
      return Promise.resolve(err(appError('approval_required', 'approval id is required')));
    }
    const expected = this.issued.get(request.approvalId);
    if (expected === undefined) {
      return Promise.resolve(err(appError('approval_invalid', 'unknown approval id')));
    }
    if (this.used.has(request.approvalId)) {
      return Promise.resolve(err(appError('approval_used', 'approval was already consumed')));
    }
    const payloadHash = hashPayload(request.payload);
    if (payloadHash !== expected) {
      return Promise.resolve(
        err(appError('approval_invalid', 'approval is bound to a different payload')),
      );
    }
    this.used.add(request.approvalId);
    return Promise.resolve(
      ok({
        approvalId: request.approvalId,
        payloadHash,
        consumedAt: toIso(this.clock.now()),
      }),
    );
  }
}
