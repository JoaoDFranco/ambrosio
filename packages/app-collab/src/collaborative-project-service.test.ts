// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { canonicalJson } from '@ambrosio/kernel';
import { LEASE_TTL_MS, evaluateAcl, type AclRule, type LedgerEntry } from '@ambrosio/domain-collab';

import { CollaborativeProjectService } from './collaborative-project-service';
import type { CollabScope, ProjectMember } from './ports/collab';
import {
  HashBoundApprovalGate,
  InMemoryCollabRepository,
  StaticMultiplayerFlag,
  TEST_CTX,
  createTestDeps,
} from './testing';

const PROJECT = 'prj_1';

function member(memberId: string, userId: string, role: ProjectMember['role']): ProjectMember {
  return { memberId, userId, role, addedAt: '2026-01-01T00:00:00.000Z' };
}

function setup(
  toggles: Parameters<typeof createTestDeps>[0] = { 'collab.multiplayerEnabled': 'on' },
) {
  const harness = createTestDeps(toggles);
  const collab = new InMemoryCollabRepository();
  const flag = new StaticMultiplayerFlag(true);
  const approvals = new HashBoundApprovalGate(harness.clock);
  const service = new CollaborativeProjectService(harness.deps, { collab, flag, approvals });
  for (const m of [
    member('m-owner', 'u-owner', 'owner'),
    member('m-maint', 'u-maint', 'maintainer'),
    member('m-contrib', 'u-contrib', 'contributor'),
    member('m-reviewer', 'u-reviewer', 'reviewer'),
  ]) {
    collab.members.set(m.memberId, m);
  }
  const as = (memberId: string): CollabScope => ({ projectId: PROJECT, memberId });
  return { ...harness, collab, flag, approvals, service, as };
}

const denyDocs: AclRule = {
  principal: 'role:reviewer',
  effect: 'deny',
  resourceKind: 'path',
  pattern: 'docs/security/**',
  permissions: ['read'],
};
const allowWrite: AclRule = {
  principal: 'user:u-reviewer',
  effect: 'allow',
  resourceKind: 'path',
  pattern: 'docs/**',
  permissions: ['write'],
};

describe('CollaborativeProjectService toggle guard', () => {
  it('refuses every operation while multiplayer is off', async () => {
    const env = setup({});
    const result = await env.service.addMember(TEST_CTX, env.as('m-owner'), {
      userId: 'u-new',
      role: 'reader',
    });
    expect(!result.ok && result.error.code).toBe('toggle_off');
    const access = await env.service.canAccess(
      TEST_CTX,
      env.as('m-owner'),
      { kind: 'path', value: 'a' },
      'read',
    );
    expect(!access.ok && access.error.code).toBe('toggle_off');
  });

  it('refuses when the project itself has multiplayer disabled', async () => {
    const env = setup();
    env.flag.enabled = false;
    const result = await env.service.acquireLease(TEST_CTX, env.as('m-contrib'), {
      repoSlug: 'core',
      fileGlobs: ['src/**'],
      astSymbols: [],
      dbTables: [],
    });
    expect(!result.ok && result.error.code).toBe('toggle_off');
  });
});

describe('CollaborativeProjectService members', () => {
  it('lets a maintainer add a member and writes a ledger entry', async () => {
    const env = setup();
    const added = await env.service.addMember(TEST_CTX, env.as('m-maint'), {
      userId: 'u-new',
      role: 'reader',
    });
    expect(added.ok && added.value.role).toBe('reader');
    expect(env.collab.ledger).toHaveLength(1);
    expect(env.collab.ledger[0]?.kind).toBe('member_change');
    expect(env.collab.ledger[0]?.humanSponsorId).toBe('u-maint');
  });

  it('refuses a contributor, a duplicate user and a maintainer granting owner', async () => {
    const env = setup();
    const byContributor = await env.service.addMember(TEST_CTX, env.as('m-contrib'), {
      userId: 'u-new',
      role: 'reader',
    });
    expect(!byContributor.ok && byContributor.error.code).toBe('forbidden');
    const duplicate = await env.service.addMember(TEST_CTX, env.as('m-owner'), {
      userId: 'u-contrib',
      role: 'reader',
    });
    expect(!duplicate.ok && duplicate.error.code).toBe('conflict');
    const escalate = await env.service.addMember(TEST_CTX, env.as('m-maint'), {
      userId: 'u-new',
      role: 'owner',
    });
    expect(!escalate.ok && escalate.error.code).toBe('forbidden');
  });

  it('changes a role, records the change and keeps the last owner', async () => {
    const env = setup();
    const changed = await env.service.changeRole(
      TEST_CTX,
      env.as('m-maint'),
      'm-contrib',
      'reviewer',
    );
    expect(changed.ok && changed.value.role).toBe('reviewer');
    expect(env.collab.members.get('m-contrib')?.role).toBe('reviewer');
    const demote = await env.service.changeRole(TEST_CTX, env.as('m-owner'), 'm-owner', 'reader');
    expect(!demote.ok && demote.error.code).toBe('precondition_failed');
  });

  it('binds the acting member on every repository call', async () => {
    const env = setup();
    await env.service.addMember(TEST_CTX, env.as('m-owner'), { userId: 'u-new', role: 'reader' });
    expect(env.collab.scopes.length).toBeGreaterThan(0);
    expect(env.collab.scopes.every((scope) => scope.memberId === 'm-owner')).toBe(true);
  });
});

describe('CollaborativeProjectService updateAcl', () => {
  it('requires an approval and leaves the rules unchanged without one', async () => {
    const env = setup();
    const result = await env.service.updateAcl(TEST_CTX, env.as('m-owner'), [denyDocs], undefined);
    expect(!result.ok && result.error.code).toBe('approval_required');
    expect(env.collab.rules).toEqual([]);
    expect(env.collab.ledger).toHaveLength(0);
  });

  it('applies sorted rules with a matching approval and appends an acl_update entry', async () => {
    const env = setup();
    const sorted = [allowWrite, denyDocs].sort((a, b) =>
      canonicalJson(a) < canonicalJson(b) ? -1 : 1,
    );
    const approvalId = env.approvals.issue({ projectId: PROJECT, rules: sorted });
    const result = await env.service.updateAcl(
      TEST_CTX,
      env.as('m-owner'),
      [allowWrite, denyDocs],
      approvalId,
    );
    expect(result.ok).toBe(true);
    expect(env.collab.rules).toEqual(sorted);
    expect(env.collab.ledger.map((entry) => entry.kind)).toEqual(['acl_update']);
  });

  it('rejects an approval bound to a different payload and changes nothing', async () => {
    const env = setup();
    const approvalId = env.approvals.issue({ projectId: PROJECT, rules: [allowWrite] });
    const result = await env.service.updateAcl(TEST_CTX, env.as('m-owner'), [denyDocs], approvalId);
    expect(!result.ok && result.error.code).toBe('approval_invalid');
    expect(env.collab.rules).toEqual([]);
  });

  it('rejects a replayed approval and keeps the first result', async () => {
    const env = setup();
    const approvalId = env.approvals.issue({ projectId: PROJECT, rules: [denyDocs] });
    await env.service.updateAcl(TEST_CTX, env.as('m-owner'), [denyDocs], approvalId);
    const replay = await env.service.updateAcl(TEST_CTX, env.as('m-owner'), [denyDocs], approvalId);
    expect(!replay.ok && replay.error.code).toBe('approval_used');
    expect(env.collab.rules).toEqual([denyDocs]);
    expect(env.collab.ledger).toHaveLength(1);
  });

  it('refuses a maintainer', async () => {
    const env = setup();
    const approvalId = env.approvals.issue({ projectId: PROJECT, rules: [denyDocs] });
    const result = await env.service.updateAcl(TEST_CTX, env.as('m-maint'), [denyDocs], approvalId);
    expect(!result.ok && result.error.code).toBe('forbidden');
  });
});

describe('CollaborativeProjectService access', () => {
  it('lets an explicit deny beat the role grant', async () => {
    const env = setup();
    env.collab.rules = [denyDocs];
    const denied = await env.service.canAccess(
      TEST_CTX,
      env.as('m-reviewer'),
      { kind: 'path', value: 'docs/security/keys.md' },
      'read',
    );
    const allowed = await env.service.canAccess(
      TEST_CTX,
      env.as('m-reviewer'),
      { kind: 'path', value: 'docs/readme.md' },
      'read',
    );
    expect(denied.ok && denied.value).toBe('deny');
    expect(allowed.ok && allowed.value).toBe('allow');
  });

  it('denies a caller who is not a member', async () => {
    const env = setup();
    const result = await env.service.canAccess(
      TEST_CTX,
      env.as('m-stranger'),
      { kind: 'path', value: 'a' },
      'read',
    );
    expect(result.ok && result.value).toBe('deny');
  });
});

describe('CollaborativeProjectService brought agents', () => {
  it('ignores a mention sent by an agent', async () => {
    const env = setup();
    const result = await env.service.invokeBroughtAgent(TEST_CTX, env.as('m-owner'), {
      senderKind: 'agent',
      mentions: ['helper'],
    });
    expect(!result.ok && result.error.code).toBe('forbidden');
  });

  it('returns a one-turn spec whose ACL never exceeds the room ACL', async () => {
    const env = setup();
    env.collab.roomAgentRole = 'reader';
    env.collab.rules = [
      {
        principal: 'user:owner@sponsor',
        effect: 'allow',
        resourceKind: 'path',
        pattern: '**',
        permissions: ['write'],
      },
    ];
    const result = await env.service.invokeBroughtAgent(TEST_CTX, env.as('m-owner'), {
      senderKind: 'human',
      mentions: ['helper', 'helper'],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.maxTurns).toBe(1);
      expect(result.value.targets).toEqual(['helper']);
      expect(result.value.acl.role).toBe('reader');
      expect(
        evaluateAcl(result.value.acl, { kind: 'path', value: 'secret.ts' }, 'write'),
      ).toBe('deny');
      expect(result.value.context).toEqual({
        includePrivateSessions: false,
        includeUnsharedPersonalUnits: false,
      });
    }
  });
});

describe('CollaborativeProjectService leases', () => {
  const target = (over: Partial<{ astSymbols: string[]; fileGlobs: string[] }> = {}) => ({
    repoSlug: 'core',
    fileGlobs: over.fileGlobs ?? [],
    astSymbols: over.astSymbols ?? [],
    dbTables: [],
  });

  it('grants a lease for thirty minutes', async () => {
    const env = setup();
    const lease = await env.service.acquireLease(
      TEST_CTX,
      env.as('m-contrib'),
      target({ astSymbols: ['Parser.parse'] }),
    );
    expect(lease.ok).toBe(true);
    if (lease.ok) {
      expect(Date.parse(lease.value.expiresAt) - Date.parse(lease.value.acquiredAt)).toBe(
        LEASE_TTL_MS,
      );
    }
  });

  it('reports a conflict naming both coordinators on an overlapping AST symbol', async () => {
    const env = setup();
    await env.service.acquireLease(TEST_CTX, env.as('m-contrib'), target({ astSymbols: ['S'] }));
    const second = await env.service.acquireLease(
      TEST_CTX,
      env.as('m-maint'),
      target({ astSymbols: ['S'] }),
    );
    expect(!second.ok && second.error.code).toBe('conflict');
    expect(!second.ok && second.error.details?.['coordinators']).toEqual(['m-maint', 'm-contrib']);
    expect(env.collab.leases).toHaveLength(1);
  });

  it('ignores an expired lease', async () => {
    const env = setup();
    await env.service.acquireLease(TEST_CTX, env.as('m-contrib'), target({ astSymbols: ['S'] }));
    env.clock.advanceMinutes(31);
    const second = await env.service.acquireLease(
      TEST_CTX,
      env.as('m-maint'),
      target({ astSymbols: ['S'] }),
    );
    expect(second.ok).toBe(true);
  });

  it('refuses a reviewer, who cannot write', async () => {
    const env = setup();
    const result = await env.service.acquireLease(TEST_CTX, env.as('m-reviewer'), target());
    expect(!result.ok && result.error.code).toBe('forbidden');
  });

  it('forbids a non-holder from releasing another members lease', async () => {
    const env = setup();
    const acquired = await env.service.acquireLease(TEST_CTX, env.as('m-contrib'), target());
    expect(acquired.ok).toBe(true);
    if (!acquired.ok) return;
    const denied = await env.service.releaseLease(
      TEST_CTX,
      env.as('m-reviewer'),
      acquired.value.id,
    );
    expect(!denied.ok && denied.error.code).toBe('forbidden');
    expect(env.collab.leases).toHaveLength(1);
  });

  it('lets a manager release another members lease', async () => {
    const env = setup();
    const acquired = await env.service.acquireLease(TEST_CTX, env.as('m-contrib'), target());
    expect(acquired.ok).toBe(true);
    if (!acquired.ok) return;
    const released = await env.service.releaseLease(
      TEST_CTX,
      env.as('m-maint'),
      acquired.value.id,
    );
    expect(released.ok && released.value).toBe(true);
    expect(env.collab.leases).toHaveLength(0);
  });

  it('releases a held lease', async () => {
    const env = setup();
    const lease = await env.service.acquireLease(TEST_CTX, env.as('m-contrib'), target());
    const released = await env.service.releaseLease(
      TEST_CTX,
      env.as('m-contrib'),
      lease.ok ? lease.value.id : '',
    );
    expect(released.ok && released.value).toBe(true);
    expect(env.collab.leases).toHaveLength(0);
  });
});

describe('CollaborativeProjectService ledger', () => {
  async function withEntries(count: number) {
    const env = setup();
    for (let i = 0; i < count; i += 1) {
      await env.service.addMember(TEST_CTX, env.as('m-owner'), {
        userId: `u-extra-${i}`,
        role: 'reader',
      });
    }
    return env;
  }

  it('verifies a chain longer than one page', async () => {
    const env = await withEntries(120);
    const verified = await env.service.verifyLedger(TEST_CTX, env.as('m-owner'));
    expect(verified.ok && verified.value).toBe(120);
  });

  it('fails at the first entry whose content was tampered with', async () => {
    const env = await withEntries(5);
    env.collab.ledger[2] = {
      ...(env.collab.ledger[2] as LedgerEntry),
      payload: { change: 'edited' },
    };
    const result = await env.service.verifyLedger(TEST_CTX, env.as('m-owner'));
    expect(!result.ok && result.error.code).toBe('invariant_violated');
    expect(!result.ok && result.error.details).toEqual({ seq: 3 });
  });

  it('detects a deleted entry at a page boundary', async () => {
    const env = await withEntries(150);
    env.collab.ledger.splice(100, 1);
    const result = await env.service.verifyLedger(TEST_CTX, env.as('m-owner'));
    expect(!result.ok && result.error.code).toBe('invariant_violated');
  });
});
