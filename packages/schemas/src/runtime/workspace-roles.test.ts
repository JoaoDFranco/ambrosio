// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { WORKSPACE_LOGIN_ROLES, workspaceRolePlan } from './workspace-roles';

/** The dotted lower-case rule the keychain adapter enforces for a secret name. */
const SECRET_NAME_PATTERN = /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)+$/;

describe('workspace login roles', () => {
  it('lists the nine runtime roles of the role matrix in a fixed order', () => {
    expect([...WORKSPACE_LOGIN_ROLES]).toEqual([
      'ingest',
      'dream',
      'review',
      'meta',
      'read',
      'eval',
      'privacy',
      'app',
      'sql_ro',
    ]);
  });
});

describe('workspaceRolePlan', () => {
  it('returns one entry per runtime role with its login name, inherited role and credential name', () => {
    const plan = workspaceRolePlan('lab');
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    expect(plan.value.map((entry) => entry.role)).toEqual([...WORKSPACE_LOGIN_ROLES]);
    expect(plan.value.find((entry) => entry.role === 'ingest')).toEqual({
      role: 'ingest',
      loginName: 'ws_lab_ingest',
      inherits: 'ambrosio_ingest',
      credentialName: 'db.role.ingest',
    });
    expect(plan.value.find((entry) => entry.role === 'sql_ro')).toEqual({
      role: 'sql_ro',
      loginName: 'ws_lab_sql_ro',
      inherits: 'ambrosio_sql_ro',
      credentialName: 'db.role.sqlro',
    });
  });

  it('turns dashes in the slug into underscores so every login name is a plain SQL identifier', () => {
    const plan = workspaceRolePlan('team-a-1');
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    for (const entry of plan.value) {
      expect(entry.loginName).toMatch(/^ws_team_a_1_[a-z_]+$/);
    }
  });

  it('gives every role a credential name the keychain accepts and no two roles share one', () => {
    const plan = workspaceRolePlan('lab');
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    const names = plan.value.map((entry) => entry.credentialName);
    expect(names).toHaveLength(9);
    expect(new Set(names).size).toBe(9);
    for (const name of names) {
      expect(name).toMatch(SECRET_NAME_PATTERN);
    }
  });

  it('keeps every login name within the 63 byte identifier limit for the longest slug', () => {
    const plan = workspaceRolePlan(`a${'b'.repeat(30)}`);
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    for (const entry of plan.value) {
      expect(entry.loginName.length).toBeLessThanOrEqual(63);
    }
  });

  it('keeps two different slugs from sharing a login name', () => {
    const first = workspaceRolePlan('team-a');
    const second = workspaceRolePlan('team-b');
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      return;
    }
    const firstNames = new Set(first.value.map((entry) => entry.loginName));
    for (const entry of second.value) {
      expect(firstNames.has(entry.loginName)).toBe(false);
    }
  });

  it.each([['a'], ['-lab'], ['Lab'], ['lab_one'], ['../lab'], ['lab/one'], ['a'.repeat(32)], ['']])(
    'refuses the slug %j with validation_failed',
    (slug) => {
      const plan = workspaceRolePlan(slug);
      expect(plan.ok).toBe(false);
      if (!plan.ok) {
        expect(plan.error.code).toBe('validation_failed');
      }
    },
  );
});
