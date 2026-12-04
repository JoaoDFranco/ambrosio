// SPDX-License-Identifier: Apache-2.0
// Collaborative projects: roles, deny-first ACLs, brought agents, intent leases and the audit ledger.

import type { AppDeps, ApprovalGate, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  appError,
  canonicalJson,
  err,
  formatPrefixedId,
  ok,
  toIso,
  type AppError,
  type Result,
} from '@ambrosio/kernel';
import {
  BROUGHT_AGENT_MAX_TURNS,
  ROLE_PERMISSIONS,
  appendLedgerEntry,
  broughtAgentInvocation,
  evaluateAccess,
  findLeaseConflicts,
  intersectAcl,
  newLease,
  verifyAuditLedgerChain,
  LEDGER_GENESIS_HASH,
  type Acl,
  type AclPermission,
  type AclResource,
  type AclRule,
  type CollabRole,
  type IntentLease,
  type LedgerEntry,
  type LedgerEntryDraft,
} from '@ambrosio/domain-collab';
import { requiredBinding } from '@ambrosio/schemas';

import type {
  CollabRepository,
  CollabScope,
  ProjectMember,
  ProjectMultiplayerFlag,
} from './ports/collab';
import { runResult } from './tx-result';

export type CollaborativeProjectPorts = {
  readonly collab: CollabRepository;
  readonly flag: ProjectMultiplayerFlag;
  readonly approvals: ApprovalGate;
};

export type NewMember = { readonly userId: string; readonly role: CollabRole };

export type BroughtAgentRequest = {
  readonly senderKind: 'human' | 'agent';
  readonly mentions: readonly string[];
};

export type BroughtAgentInvocation = {
  readonly maxTurns: 1;
  readonly targets: readonly string[];
  readonly sponsorMemberId: string;
  readonly acl: Acl;
  readonly context: {
    readonly includePrivateSessions: false;
    readonly includeUnsharedPersonalUnits: false;
  };
};

export type LeaseTarget = {
  readonly repoSlug: string;
  readonly fileGlobs: readonly string[];
  readonly astSymbols: readonly string[];
  readonly dbTables: readonly string[];
};

const LEDGER_PAGE_SIZE = 100;
const ROOM_AGENT_USER_PREFIX = 'room:';

function isMemberManager(role: CollabRole): boolean {
  return ROLE_PERMISSIONS[role].includes('admin') || role === 'maintainer';
}

function sortRules(rules: readonly AclRule[]): AclRule[] {
  return [...rules].sort((a, b) => {
    const left = canonicalJson(a);
    const right = canonicalJson(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

export class CollaborativeProjectService {
  private readonly deps: AppDeps;
  private readonly ports: CollaborativeProjectPorts;

  constructor(deps: AppDeps, ports: CollaborativeProjectPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async addMember(
    _ctx: UseCaseContext,
    scope: CollabScope,
    input: NewMember,
  ): Promise<Result<ProjectMember, AppError>> {
    return runResult(this.deps.uow, async (tx) => {
      const actor = await this.requireManager(tx, scope);
      if (!actor.ok) return actor;
      if (input.role === 'owner' && actor.value.member.role !== 'owner') {
        return err(appError('forbidden', 'only an owner can add an owner'));
      }
      if (actor.value.members.some((member) => member.userId === input.userId)) {
        return err(appError('conflict', 'user is already a member', { userId: input.userId }));
      }
      const member: ProjectMember = {
        memberId: this.deps.ids.next(),
        userId: input.userId,
        role: input.role,
        addedAt: toIso(this.deps.clock.now()),
      };
      const saved = await this.ports.collab.upsertMember(tx, scope, member);
      if (!saved.ok) return saved;
      const logged = await this.appendLedger(tx, scope, {
        projectId: scope.projectId,
        kind: 'member_change',
        humanSponsorId: actor.value.member.userId,
        agentPackageKey: null,
        payload: { change: 'added', memberId: member.memberId, role: member.role },
        at: toIso(this.deps.clock.now()),
      });
      if (!logged.ok) return logged;
      return ok(member);
    });
  }

  async changeRole(
    _ctx: UseCaseContext,
    scope: CollabScope,
    targetMemberId: string,
    role: CollabRole,
  ): Promise<Result<ProjectMember, AppError>> {
    return runResult(this.deps.uow, async (tx) => {
      const actor = await this.requireManager(tx, scope);
      if (!actor.ok) return actor;
      const target = actor.value.members.find((member) => member.memberId === targetMemberId);
      if (target === undefined) {
        return err(appError('not_found', 'member not found', { memberId: targetMemberId }));
      }
      const touchesOwner = target.role === 'owner' || role === 'owner';
      if (touchesOwner && actor.value.member.role !== 'owner') {
        return err(appError('forbidden', 'only an owner can change owner roles'));
      }
      const owners = actor.value.members.filter((member) => member.role === 'owner');
      if (target.role === 'owner' && role !== 'owner' && owners.length === 1) {
        return err(appError('precondition_failed', 'a project needs at least one owner'));
      }
      const next: ProjectMember = { ...target, role };
      const saved = await this.ports.collab.upsertMember(tx, scope, next);
      if (!saved.ok) return saved;
      const logged = await this.appendLedger(tx, scope, {
        projectId: scope.projectId,
        kind: 'member_change',
        humanSponsorId: actor.value.member.userId,
        agentPackageKey: null,
        payload: { change: 'role', memberId: next.memberId, from: target.role, to: role },
        at: toIso(this.deps.clock.now()),
      });
      if (!logged.ok) return logged;
      return ok(next);
    });
  }

  async updateAcl(
    _ctx: UseCaseContext,
    scope: CollabScope,
    rules: readonly AclRule[],
    approvalId: string | undefined,
  ): Promise<Result<readonly AclRule[], AppError>> {
    const sorted = sortRules(rules);
    return runResult(this.deps.uow, async (tx) => {
      const guard = await this.guard(tx, scope);
      if (!guard.ok) return guard;
      const actor = await this.requireMember(tx, scope);
      if (!actor.ok) return actor;
      if (!ROLE_PERMISSIONS[actor.value.member.role].includes('admin')) {
        return err(appError('forbidden', 'only an owner can change the access rules'));
      }
      const binding = requiredBinding('collab.acl.update') === 'destination';
      const consumed = await this.ports.approvals.consume(tx, {
        approvalId,
        action: 'collab.acl.update',
        payload: { projectId: scope.projectId, rules: sorted },
        ...(binding ? { binding: { destination: scope.projectId } } : {}),
      });
      if (!consumed.ok) return consumed;
      const replaced = await this.ports.collab.replaceAclRules(tx, scope, sorted);
      if (!replaced.ok) return replaced;
      const logged = await this.appendLedger(tx, scope, {
        projectId: scope.projectId,
        kind: 'acl_update',
        humanSponsorId: actor.value.member.userId,
        agentPackageKey: null,
        payload: { approvalId: consumed.value.approvalId, ruleCount: sorted.length },
        at: toIso(this.deps.clock.now()),
      });
      if (!logged.ok) return logged;
      return ok(sorted);
    });
  }

  async canAccess(
    _ctx: UseCaseContext,
    scope: CollabScope,
    resource: AclResource,
    permission: AclPermission,
  ): Promise<Result<'allow' | 'deny', AppError>> {
    return this.deps.uow.read(async (tx) => {
      const guard = await this.guard(tx, scope);
      if (!guard.ok) return guard;
      const members = await this.ports.collab.listMembers(tx, scope);
      if (!members.ok) return members;
      const rules = await this.ports.collab.listAclRules(tx, scope);
      if (!rules.ok) return rules;
      const member = members.value.find((candidate) => candidate.memberId === scope.memberId);
      if (member === undefined) {
        return ok('deny');
      }
      return ok(
        evaluateAccess(
          { userId: member.userId, role: member.role },
          rules.value,
          resource,
          permission,
        ),
      );
    });
  }

  async invokeBroughtAgent(
    _ctx: UseCaseContext,
    scope: CollabScope,
    request: BroughtAgentRequest,
  ): Promise<Result<BroughtAgentInvocation, AppError>> {
    const invocation = broughtAgentInvocation({
      senderKind: request.senderKind,
      mentions: request.mentions,
    });
    if (!invocation.ok) return invocation;
    return this.deps.uow.read(async (tx) => {
      const guard = await this.guard(tx, scope);
      if (!guard.ok) return guard;
      const actor = await this.requireMember(tx, scope);
      if (!actor.ok) return actor;
      const rules = await this.ports.collab.listAclRules(tx, scope);
      if (!rules.ok) return rules;
      const roomRole = await this.ports.collab.getRoomAgentRole(tx, scope);
      if (!roomRole.ok) return roomRole;
      const { member } = actor.value;
      const sponsorAcl: Acl = { userId: member.userId, role: member.role, rules: rules.value };
      const roomAcl: Acl = {
        userId: `${ROOM_AGENT_USER_PREFIX}${scope.projectId}`,
        role: roomRole.value,
        rules: rules.value.filter((rule) => rule.principal.startsWith('role:')),
      };
      const effective = intersectAcl(sponsorAcl, roomAcl);
      return ok({
        maxTurns: BROUGHT_AGENT_MAX_TURNS,
        targets: invocation.value.targets,
        sponsorMemberId: member.memberId,
        acl: effective,
        context: { includePrivateSessions: false, includeUnsharedPersonalUnits: false },
      });
    });
  }

  async acquireLease(
    _ctx: UseCaseContext,
    scope: CollabScope,
    target: LeaseTarget,
  ): Promise<Result<IntentLease, AppError>> {
    return runResult(this.deps.uow, async (tx) => {
      const guard = await this.guard(tx, scope);
      if (!guard.ok) return guard;
      const actor = await this.requireMember(tx, scope);
      if (!actor.ok) return actor;
      if (!ROLE_PERMISSIONS[actor.value.member.role].includes('write')) {
        return err(appError('forbidden', 'this role cannot hold an edit lease'));
      }
      const now = this.deps.clock.now();
      const active = await this.ports.collab.lockActiveLeases(tx, scope, toIso(now));
      if (!active.ok) return active;
      const candidate = newLease(
        {
          id: formatPrefixedId('lease', this.deps.ids.next()),
          projectId: scope.projectId,
          memberId: scope.memberId,
          repoSlug: target.repoSlug,
          fileGlobs: target.fileGlobs,
          astSymbols: target.astSymbols,
          dbTables: target.dbTables,
        },
        now,
      );
      const conflicts = findLeaseConflicts(active.value, candidate, now);
      if (conflicts.length > 0) {
        return err(
          appError('conflict', 'another member holds an overlapping lease', {
            coordinators: [...new Set([scope.memberId, ...conflicts.map((c) => c.memberId)])],
            conflictingLeaseIds: conflicts.map((lease) => lease.id),
          }),
        );
      }
      const inserted = await this.ports.collab.insertLease(tx, scope, candidate);
      if (!inserted.ok) return inserted;
      return ok(candidate);
    });
  }

  async releaseLease(
    _ctx: UseCaseContext,
    scope: CollabScope,
    leaseId: string,
  ): Promise<Result<boolean, AppError>> {
    return runResult(this.deps.uow, async (tx) => {
      const guard = await this.guard(tx, scope);
      if (!guard.ok) return guard;
      const actor = await this.requireMember(tx, scope);
      if (!actor.ok) return actor;
      const now = toIso(this.deps.clock.now());
      const active = await this.ports.collab.lockActiveLeases(tx, scope, now);
      if (!active.ok) return active;
      const lease = active.value.find((candidate) => candidate.id === leaseId);
      if (lease === undefined) {
        return err(appError('not_found', 'lease not found', { leaseId }));
      }
      const holderOrManager =
        lease.memberId === scope.memberId || isMemberManager(actor.value.member.role);
      if (!holderOrManager) {
        return err(appError('forbidden', 'only the lease holder or a manager can release it'));
      }
      return this.ports.collab.releaseLease(tx, scope, leaseId);
    });
  }

  async verifyLedger(_ctx: UseCaseContext, scope: CollabScope): Promise<Result<number, AppError>> {
    return this.deps.uow.read(async (tx) => {
      const guard = await this.guard(tx, scope);
      if (!guard.ok) return guard;
      let afterSeq = 0;
      let prev = LEDGER_GENESIS_HASH;
      let verified = 0;
      for (;;) {
        const page = await this.ports.collab.listLedger(tx, scope, afterSeq, LEDGER_PAGE_SIZE);
        if (!page.ok) return page;
        const first = page.value[0];
        if (first === undefined) return ok(verified);
        if (first.seq !== afterSeq + 1) {
          return err(
            appError('invariant_violated', 'ledger chain broken: sequence gap', { seq: first.seq }),
          );
        }
        const checked = verifyAuditLedgerChain(page.value, prev);
        if (!checked.ok) return checked;
        const last = page.value[page.value.length - 1] as LedgerEntry;
        afterSeq = last.seq;
        prev = last.entryHash;
        verified += page.value.length;
      }
    });
  }

  private async appendLedger(
    tx: Tx,
    scope: CollabScope,
    draft: LedgerEntryDraft,
  ): Promise<Result<LedgerEntry, AppError>> {
    const head = await this.ports.collab.lockLedgerHead(tx, scope);
    if (!head.ok) return head;
    const entry = appendLedgerEntry(head.value, draft);
    const appended = await this.ports.collab.appendLedger(tx, scope, entry);
    if (!appended.ok) return appended;
    return ok(entry);
  }

  private async guard(tx: Tx, scope: CollabScope): Promise<Result<void, AppError>> {
    if (!this.deps.toggles.isOn('collab.multiplayerEnabled')) {
      return err(appError('toggle_off', 'multiplayer projects are switched off'));
    }
    const enabled = await this.ports.flag.isEnabled(tx, scope.projectId);
    if (!enabled.ok) return enabled;
    if (!enabled.value) {
      return err(
        appError('toggle_off', 'multiplayer is not enabled for this project', {
          projectId: scope.projectId,
        }),
      );
    }
    return ok(undefined);
  }

  private async requireMember(
    tx: Tx,
    scope: CollabScope,
  ): Promise<
    Result<{ readonly member: ProjectMember; readonly members: readonly ProjectMember[] }, AppError>
  > {
    const members = await this.ports.collab.listMembers(tx, scope);
    if (!members.ok) return members;
    const member = members.value.find((candidate) => candidate.memberId === scope.memberId);
    if (member === undefined) {
      return err(appError('forbidden', 'caller is not a member of this project'));
    }
    return ok({ member, members: members.value });
  }

  private async requireManager(
    tx: Tx,
    scope: CollabScope,
  ): Promise<
    Result<{ readonly member: ProjectMember; readonly members: readonly ProjectMember[] }, AppError>
  > {
    const guard = await this.guard(tx, scope);
    if (!guard.ok) return guard;
    const actor = await this.requireMember(tx, scope);
    if (!actor.ok) return actor;
    if (!isMemberManager(actor.value.member.role)) {
      return err(appError('forbidden', 'only an owner or maintainer can manage members'));
    }
    return actor;
  }
}
