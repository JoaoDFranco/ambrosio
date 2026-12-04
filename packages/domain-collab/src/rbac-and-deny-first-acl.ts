// SPDX-License-Identifier: Apache-2.0
// Collaborative roles and deny-first access evaluation, with brought-agent limits.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import {
  ACL_PERMISSIONS,
  COLLAB_ROLES,
  RESOURCE_KINDS,
  type AclPermission,
  type CollabRole,
  type ResourceKind,
} from '@ambrosio/schemas';

export { ACL_PERMISSIONS, COLLAB_ROLES, RESOURCE_KINDS };
export type { AclPermission, CollabRole, ResourceKind };

export const ROLE_PERMISSIONS: Readonly<Record<CollabRole, readonly AclPermission[]>> = {
  owner: ['read', 'write', 'invoke_agent', 'admin'],
  maintainer: ['read', 'write', 'invoke_agent'],
  contributor: ['read', 'write', 'invoke_agent'],
  reviewer: ['read', 'invoke_agent'],
  reader: ['read'],
};

export type AclRule = {
  readonly principal: `role:${CollabRole}` | `user:${string}`;
  readonly effect: 'allow' | 'deny';
  readonly resourceKind: ResourceKind;
  readonly pattern: string;
  readonly permissions: readonly AclPermission[];
};

function escapeLiteral(char: string): string {
  return /[\\^$.*+?()[\]{}|]/.test(char) ? `\\${char}` : char;
}

function patternToRegex(pattern: string): RegExp {
  let source = '';
  let index = 0;
  while (index < pattern.length) {
    const char = pattern.charAt(index);
    if (char === '*' && pattern.charAt(index + 1) === '*') {
      if (pattern.charAt(index + 2) === '/') {
        source += '(?:.*/)?';
        index += 3;
      } else {
        source += '.*';
        index += 2;
      }
    } else if (char === '*') {
      source += '[^/]*';
      index += 1;
    } else {
      source += escapeLiteral(char);
      index += 1;
    }
  }
  return new RegExp(`^${source}$`, 's');
}

/** Glob match where `**` spans any depth and `*` stays within one path segment. */
export function globMatch(pattern: string, value: string): boolean {
  return patternToRegex(pattern).test(value);
}

export type AclMember = { readonly userId: string; readonly role: CollabRole | null };
export type AclResource = { readonly kind: ResourceKind; readonly value: string };

function ruleMatches(
  rule: AclRule,
  member: AclMember,
  resource: AclResource,
  permission: AclPermission,
): boolean {
  const principalMatches =
    rule.principal === `user:${member.userId}` ||
    (member.role !== null && rule.principal === `role:${member.role}`);
  return (
    principalMatches &&
    rule.resourceKind === resource.kind &&
    rule.permissions.includes(permission) &&
    globMatch(rule.pattern, resource.value)
  );
}

/** Deny-first evaluation: no role denies, any matching deny wins, otherwise a grant is needed. */
export function evaluateAccess(
  member: AclMember,
  rules: readonly AclRule[],
  resource: AclResource,
  permission: AclPermission,
): 'allow' | 'deny' {
  if (member.role === null) return 'deny';
  const matching = rules.filter((rule) => ruleMatches(rule, member, resource, permission));
  if (matching.some((rule) => rule.effect === 'deny')) return 'deny';
  if (ROLE_PERMISSIONS[member.role].includes(permission)) return 'allow';
  return matching.some((rule) => rule.effect === 'allow') ? 'allow' : 'deny';
}

export type Acl = {
  readonly rules: readonly AclRule[];
  readonly role: CollabRole | null;
  readonly userId: string;
  /** Present on an intersection: every layer must allow as well. */
  readonly layers?: readonly Acl[];
};

function roleRank(role: CollabRole | null): number {
  return role === null ? COLLAB_ROLES.length : COLLAB_ROLES.indexOf(role);
}

/** Evaluates an ACL, including every layer of an intersection. */
export function evaluateAcl(
  acl: Acl,
  resource: AclResource,
  permission: AclPermission,
): 'allow' | 'deny' {
  if (
    evaluateAccess({ userId: acl.userId, role: acl.role }, acl.rules, resource, permission) ===
    'deny'
  ) {
    return 'deny';
  }
  for (const layer of acl.layers ?? []) {
    if (evaluateAcl(layer, resource, permission) === 'deny') return 'deny';
  }
  return 'allow';
}

/** Combines a member ACL with a room ACL so access never exceeds either. */
export function intersectAcl(memberAcl: Acl, roomAcl: Acl): Acl {
  const lower = roleRank(memberAcl.role) >= roleRank(roomAcl.role) ? memberAcl.role : roomAcl.role;
  return {
    userId: memberAcl.userId,
    role: lower,
    rules: [...memberAcl.rules, ...roomAcl.rules].filter((rule) => rule.effect === 'deny'),
    layers: [memberAcl, roomAcl],
  };
}

export const BROUGHT_AGENT_MAX_TURNS = 1;

export type BroughtAgentMessage = {
  readonly senderKind: 'human' | 'agent';
  readonly mentions: readonly string[];
};

/** A mention by a person invokes brought agents for one turn; agents never invoke agents. */
export function broughtAgentInvocation(
  message: BroughtAgentMessage,
): Result<{ readonly maxTurns: 1; readonly targets: readonly string[] }, AppError> {
  if (message.senderKind === 'agent') {
    return err(appError('forbidden', 'agents cannot invoke other agents'));
  }
  return ok({ maxTurns: BROUGHT_AGENT_MAX_TURNS, targets: [...new Set(message.mentions)] });
}
