// SPDX-License-Identifier: Apache-2.0
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { RepoSchemaExtractor } from './repo-schema-extractor.js';

let root = '';

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'schema-extractor-'));
  await mkdir(path.join(root, 'db', 'migrations'), { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const DDL = `
-- accounts of the product
CREATE TABLE public.accounts (
  id uuid PRIMARY KEY,
  email varchar(120) NOT NULL,
  note text NULL,
  balance numeric(10,2)
);
INSERT INTO public.accounts (id, email) VALUES ('11111111-1111-1111-1111-111111111111', 'secret-row@example.com');
COPY public.accounts (id) FROM stdin;
11111111-1111-1111-1111-111111111111
\\.
`;

describe('RepoSchemaExtractor', () => {
  it('turns DDL into columns and never exposes row values from INSERT statements', async () => {
    await writeFile(path.join(root, 'db', 'migrations', '001.sql'), DDL);
    const result = await new RepoSchemaExtractor().extract({
      repoRoot: root,
      watchGlobs: ['db/migrations/*.sql'],
      dialect: 'postgresql',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.assets).toHaveLength(1);
    const asset = result.value.assets[0];
    expect(asset?.schema).toBe('public');
    expect(asset?.table).toBe('accounts');
    expect(asset?.sourcePath).toBe('db/migrations/001.sql');
    expect(asset?.blobSha).toMatch(/^[0-9a-f]{40}$/);
    expect(asset?.columns).toEqual([
      { name: 'id', type: 'uuid', nullable: false },
      { name: 'email', type: 'varchar(120)', nullable: false },
      { name: 'note', type: 'text', nullable: true },
      { name: 'balance', type: 'numeric(10,2)', nullable: true },
    ]);
    expect(JSON.stringify(result.value)).not.toContain('secret-row');
  });

  it('reads only files that match the watch globs', async () => {
    await writeFile(path.join(root, 'db', 'migrations', '001.sql'), 'CREATE TABLE a (id int);');
    await writeFile(path.join(root, 'other.sql'), 'CREATE TABLE b (id int);');
    const result = await new RepoSchemaExtractor().extract({
      repoRoot: root,
      watchGlobs: ['db/**/*.sql'],
      dialect: 'ansi',
    });
    expect(result.ok && result.value.assets.map((asset) => asset.table)).toEqual(['a']);
  });

  it('refuses a watch glob that leaves the repository root', async () => {
    const result = await new RepoSchemaExtractor().extract({
      repoRoot: root,
      watchGlobs: ['../outside/*.sql'],
      dialect: 'postgresql',
    });
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('does not follow a symbolic link that points outside the repository', async () => {
    const outside = await mkdtemp(path.join(os.tmpdir(), 'schema-outside-'));
    try {
      await writeFile(path.join(outside, 'leak.sql'), 'CREATE TABLE leaked (id int);');
      await symlink(path.join(outside, 'leak.sql'), path.join(root, 'db', 'leak.sql'));
      const result = await new RepoSchemaExtractor().extract({
        repoRoot: root,
        watchGlobs: ['db/*.sql'],
        dialect: 'postgresql',
      });
      expect(result.ok && result.value.assets).toEqual([]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('records an unparseable table definition as skipped instead of failing', async () => {
    await writeFile(
      path.join(root, 'db', 'migrations', '002.sql'),
      'CREATE TABLE broken (id int,, ;\nCREATE TABLE ok_table (id int);',
    );
    const result = await new RepoSchemaExtractor().extract({
      repoRoot: root,
      watchGlobs: ['db/migrations/*.sql'],
      dialect: 'postgresql',
    });
    expect(result.ok && result.value.skipped).toHaveLength(1);
    expect(result.ok && result.value.assets.map((asset) => asset.table)).toEqual(['ok_table']);
  });
});
