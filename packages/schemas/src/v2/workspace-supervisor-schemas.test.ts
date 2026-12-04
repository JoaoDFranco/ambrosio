// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import {
  WORKSPACE_SLUG_PATTERN,
  WorkspaceRegistryEntrySchema,
  WorkspaceRegistrySchema,
  WorkspaceSlugSchema,
} from './workspace-supervisor-schemas';

const ENTRY = {
  slug: 'acme-core',
  displayName: 'Acme core',
  root: '/home/owner/.ambrosio/workspaces/acme-core',
  databaseName: 'ambrosio_ws_acme_core',
  keychainPrefix: 'com.ambrosio.ws.acme-core',
  repoRealpaths: ['/home/owner/code/service'],
  state: 'active',
  createdAt: '2026-01-15T09:30:00Z',
} as const;

describe('workspace slug', () => {
  it('accepts lower-case slugs of 2 to 31 characters', () => {
    for (const slug of ['a1', 'acme', 'acme-core', '9lives', 'a'.repeat(31)]) {
      expect(Value.Check(WorkspaceSlugSchema, slug)).toBe(true);
    }
  });

  it('rejects empty, short, long, dash-led, upper-case and underscore slugs', () => {
    for (const slug of ['', 'a', '-a', 'a'.repeat(32), 'Acme', 'acme_core', 'acme core', 'ac/me']) {
      expect(Value.Check(WorkspaceSlugSchema, slug)).toBe(false);
    }
  });

  it('exposes the pattern the schema uses', () => {
    expect(new RegExp(WORKSPACE_SLUG_PATTERN).test('acme')).toBe(true);
    expect(WorkspaceSlugSchema.pattern).toBe(WORKSPACE_SLUG_PATTERN);
  });
});

describe('workspace registry', () => {
  it('accepts an entry with and without a git identity', () => {
    expect(Value.Check(WorkspaceRegistryEntrySchema, ENTRY)).toBe(true);
    expect(
      Value.Check(WorkspaceRegistryEntrySchema, {
        ...ENTRY,
        gitIdentity: { email: 'dev@example.com', sshKeyPath: '/home/owner/.ssh/acme' },
      }),
    ).toBe(true);
  });

  it('rejects unknown entry fields, an unknown state and an invalid timestamp', () => {
    expect(Value.Check(WorkspaceRegistryEntrySchema, { ...ENTRY, token: 'secret' })).toBe(false);
    expect(Value.Check(WorkspaceRegistryEntrySchema, { ...ENTRY, state: 'deleted' })).toBe(false);
    expect(Value.Check(WorkspaceRegistryEntrySchema, { ...ENTRY, createdAt: 'yesterday' })).toBe(
      false,
    );
  });

  it('accepts an empty registry and a registry that names its default workspace', () => {
    expect(
      Value.Check(WorkspaceRegistrySchema, { version: 1, defaultSlug: null, workspaces: [] }),
    ).toBe(true);
    expect(
      Value.Check(WorkspaceRegistrySchema, {
        version: 1,
        defaultSlug: 'acme-core',
        workspaces: [ENTRY],
      }),
    ).toBe(true);
  });

  it('rejects another version, an invalid default slug and extra fields', () => {
    expect(
      Value.Check(WorkspaceRegistrySchema, { version: 2, defaultSlug: null, workspaces: [] }),
    ).toBe(false);
    expect(
      Value.Check(WorkspaceRegistrySchema, { version: 1, defaultSlug: 'Bad Slug', workspaces: [] }),
    ).toBe(false);
    expect(
      Value.Check(WorkspaceRegistrySchema, {
        version: 1,
        defaultSlug: null,
        workspaces: [],
        revision: 3,
      }),
    ).toBe(false);
  });
});
