// SPDX-License-Identifier: Apache-2.0
import type { WorkspaceRegistry, WorkspaceRegistryEntry } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import {
  DB_GROUP_ROLES,
  assertSameWorkspace,
  detectRepoCollision,
  shellExportPath,
  sqlSafeSlug,
  validateWorkspaceSlug,
  workspaceDatabaseName,
  workspaceKeychainService,
  workspaceLoginRole,
  workspaceRootPath,
} from './workspace-isolation';

function entry(slug: string, repoRealpaths: readonly string[]): WorkspaceRegistryEntry {
  return {
    slug,
    displayName: slug,
    root: `/home/owner/.ambrosio/workspaces/${slug}`,
    databaseName: workspaceDatabaseName(slug),
    keychainPrefix: `com.ambrosio.ws.${slug}`,
    repoRealpaths: [...repoRealpaths],
    state: 'active',
    createdAt: '2026-01-15T09:30:00Z',
  };
}

function registryOf(entries: readonly WorkspaceRegistryEntry[]): WorkspaceRegistry {
  return { version: 1, defaultSlug: null, workspaces: [...entries] };
}

describe('validateWorkspaceSlug', () => {
  it('accepts the shortest and the longest valid slugs', () => {
    expect(validateWorkspaceSlug('a1')).toEqual({ ok: true, value: 'a1' });
    expect(validateWorkspaceSlug('a'.repeat(31)).ok).toBe(true);
    expect(validateWorkspaceSlug('acme-core').ok).toBe(true);
  });

  it('rejects a one-character slug, a dash-led slug and a 32-character slug', () => {
    for (const raw of ['a', '-a', 'a'.repeat(32), '', 'Acme', 'acme_core', 'acme/core']) {
      const result = validateWorkspaceSlug(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('validation_failed');
      }
    }
  });
});

describe('workspace names derived from a slug', () => {
  it('maps dashes to underscores in the SQL-safe slug and the database name', () => {
    expect(sqlSafeSlug('acme-core')).toBe('acme_core');
    expect(workspaceDatabaseName('acme-core')).toBe('ambrosio_ws_acme_core');
    expect(workspaceDatabaseName('solo')).toBe('ambrosio_ws_solo');
  });

  it('keeps two different slugs on two different database names', () => {
    const slugs = ['a-b', 'a1', 'ab', 'a-b-c', 'a-bc', 'ab-c'];
    const names = new Set(slugs.map((slug) => workspaceDatabaseName(slug)));
    expect(names.size).toBe(slugs.length);
  });

  it('builds a login role for each of the nine group roles', () => {
    expect(DB_GROUP_ROLES).toEqual([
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
    expect(workspaceLoginRole('acme-core', 'sql_ro')).toBe('ws_acme_core_sql_ro');
    expect(workspaceLoginRole('acme-core', 'ingest')).toBe('ws_acme_core_ingest');
    const roles = new Set(DB_GROUP_ROLES.map((role) => workspaceLoginRole('acme-core', role)));
    expect(roles.size).toBe(DB_GROUP_ROLES.length);
  });

  it('keeps every derived identifier within the 63-byte SQL identifier limit for the longest slug', () => {
    const longest = `a${'-b'.repeat(15)}`;
    expect(longest).toHaveLength(31);
    expect(workspaceDatabaseName(longest).length).toBeLessThanOrEqual(63);
    for (const role of DB_GROUP_ROLES) {
      expect(workspaceLoginRole(longest, role).length).toBeLessThanOrEqual(63);
    }
  });

  it('refuses to derive a name from a slug that was never validated', () => {
    expect(() => workspaceDatabaseName('x"; drop database')).toThrow();
    expect(() => workspaceLoginRole('Bad Slug', 'app')).toThrow();
    expect(() => workspaceRootPath('/home/owner/.ambrosio', '../etc')).toThrow();
  });
});

describe('workspace directories', () => {
  it('places the root and the shell export under the home directory', () => {
    expect(workspaceRootPath('/home/owner/.ambrosio', 'acme-core')).toBe(
      '/home/owner/.ambrosio/workspaces/acme-core',
    );
    expect(workspaceRootPath('/home/owner/.ambrosio/', 'acme-core')).toBe(
      '/home/owner/.ambrosio/workspaces/acme-core',
    );
    expect(shellExportPath('/home/owner/.ambrosio', 'acme-core')).toBe(
      '/home/owner/.ambrosio/exports/shell/acme-core.zsh',
    );
  });

  it('keeps the roots of two workspaces disjoint', () => {
    const one = workspaceRootPath('/h', 'ab');
    const two = workspaceRootPath('/h', 'ab-c');
    expect(two.startsWith(`${one}/`)).toBe(false);
    expect(one.startsWith(`${two}/`)).toBe(false);
  });
});

describe('workspaceKeychainService', () => {
  it('prefixes the credential key with the workspace slug', () => {
    expect(workspaceKeychainService('acme-core', 'slack.token')).toEqual({
      ok: true,
      value: 'com.ambrosio.ws.acme-core.slack.token',
    });
  });

  it('rejects credential keys that are not dotted lower-case segments', () => {
    for (const key of [
      '',
      'token',
      'Slack.Token',
      'slack..token',
      'slack.token ',
      '../slack.token',
    ]) {
      const result = workspaceKeychainService('acme-core', key);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('validation_failed');
      }
    }
  });

  it('never gives two workspaces the same service for the same credential', () => {
    const one = workspaceKeychainService('one', 'github.token');
    const two = workspaceKeychainService('two', 'github.token');
    expect(one.ok && two.ok && one.value !== two.value).toBe(true);
  });
});

describe('detectRepoCollision', () => {
  const registry = registryOf([
    entry('alpha', ['/home/owner/code/service', '/home/owner/code/web']),
    entry('beta', ['/home/owner/code/other']),
  ]);

  it('returns conflict naming the owner when another workspace already lists the realpath', () => {
    const result = detectRepoCollision(registry, 'beta', '/home/owner/code/service');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('conflict');
      expect(result.error.details).toMatchObject({ owner: 'alpha' });
    }
  });

  it('treats a trailing slash as the same checkout', () => {
    const result = detectRepoCollision(registry, 'beta', '/home/owner/code/web/');
    expect(result.ok).toBe(false);
  });

  it('allows a workspace to list its own checkout again and accepts an unknown checkout', () => {
    expect(detectRepoCollision(registry, 'alpha', '/home/owner/code/service').ok).toBe(true);
    expect(detectRepoCollision(registry, 'beta', '/home/owner/code/new').ok).toBe(true);
  });

  it('does not treat a path prefix as the same checkout', () => {
    expect(detectRepoCollision(registry, 'beta', '/home/owner/code/serv').ok).toBe(true);
    expect(detectRepoCollision(registry, 'beta', '/home/owner/code/service-extra').ok).toBe(true);
  });

  it('rejects an empty path', () => {
    const result = detectRepoCollision(registry, 'beta', '');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
  });
});

describe('assertSameWorkspace', () => {
  it('accepts a request whose route workspace matches the token workspace', () => {
    expect(assertSameWorkspace('acme-core', 'acme-core').ok).toBe(true);
  });

  it('returns workspace_mismatch for a token issued for another workspace', () => {
    const result = assertSameWorkspace('acme-core', 'other');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('workspace_mismatch');
    }
  });
});
