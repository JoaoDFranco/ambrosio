// SPDX-License-Identifier: Apache-2.0
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ok } from '@ambrosio/kernel';

import { FsPackSource, hashBytes, parseSafeYaml, type FsLoadedPack } from './pack-loader.js';

let root = '';

const MANIFEST = `apiVersion: ambrosio/v1
kind: Pack
metadata:
  id: fixture
  version: 1.0.0
  visibility: public
spec:
  requires:
    ambrosio: '>=1.0.0'
  dependsOn: []
  layer: core
  locked: []
  contents:
    - policies
    - hooks
`;

async function write(relative: string, text: string): Promise<void> {
  const target = path.join(root, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, text);
}

async function seedPack(manifest = MANIFEST): Promise<void> {
  await write('pack.yaml', manifest);
  await write('policies/budgets.yaml', 'maxTokens: 100\n');
  await write('hooks/pre.sh', '#!/bin/sh\necho hello\n');
  await write('hooks/side-effect.mjs', "throw new Error('must never run');\n");
}

function source(extra: Partial<ConstructorParameters<typeof FsPackSource>[0]> = {}): FsPackSource {
  return new FsPackSource({
    directories: [{ dir: root, layer: 'core', source: 'fixture', trusted: true }],
    ...extra,
  });
}

async function loadOne(): Promise<FsLoadedPack> {
  const loaded = await source().loadWorkspacePacks();
  if (!loaded.ok) {
    throw new Error(JSON.stringify(loaded.error));
  }
  return loaded.value[0] as FsLoadedPack;
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'amb-pack-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('FsPackSource', () => {
  it('loads a fixture pack with per-file hashes and a stable content hash', async () => {
    await seedPack();
    const first = await loadOne();
    const second = await loadOne();
    expect(first.fileHashes.map((entry) => entry.path)).toEqual([
      'hooks/pre.sh',
      'hooks/side-effect.mjs',
      'policies/budgets.yaml',
    ]);
    expect(first.fileHashes[2]?.sha256).toBe(hashBytes('maxTokens: 100\n'));
    expect(first.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(first.contentHash).toBe(second.contentHash);
    expect(first.files.find((file) => file.path === 'policies/budgets.yaml')?.data).toEqual({
      maxTokens: 100,
    });
    await write('policies/budgets.yaml', 'maxTokens: 101\n');
    expect((await loadOne()).contentHash).not.toBe(first.contentHash);
  });

  it('lists hook scripts with their hash and never imports or runs them', async () => {
    await seedPack();
    const loaded = await loadOne();
    const script = loaded.files.find((file) => file.path === 'hooks/side-effect.mjs');
    expect(script?.data).toEqual({
      script: true,
      sha256: hashBytes("throw new Error('must never run');\n"),
    });
  });

  it('rejects a YAML alias bomb', async () => {
    await seedPack();
    const anchors = Array.from({ length: 150 }, () => '*a').join(', ');
    await write('policies/bomb.yaml', `base: &a [x]\nitems: [${anchors}]\n`);
    const loaded = await source().loadWorkspacePacks();
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) {
      expect(loaded.error.code).toBe('validation_failed');
    }
  });

  it('rejects duplicate YAML keys', () => {
    const parsed = parseSafeYaml('a: 1\na: 2\n');
    expect(parsed.ok).toBe(false);
  });

  it('rejects custom YAML tags', () => {
    expect(parseSafeYaml('value: !!js/function "x"\n').ok).toBe(false);
  });

  it('refuses a symlink that points out of the pack', async () => {
    await seedPack();
    const outside = await mkdtemp(path.join(os.tmpdir(), 'amb-pack-outside-'));
    try {
      await writeFile(path.join(outside, 'secret.yaml'), 'token: nope\n');
      await symlink(path.join(outside, 'secret.yaml'), path.join(root, 'policies/link.yaml'));
      const loaded = await source().loadWorkspacePacks();
      expect(loaded.ok).toBe(false);
      if (!loaded.ok) {
        const issues = loaded.error.details?.['issues'] as { path: string }[];
        expect(issues.map((issue) => issue.path)).toEqual(['policies/link.yaml']);
      }
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('refuses files above the size limit', async () => {
    await seedPack();
    await write('policies/huge.yaml', `${'a'.repeat(1_048_577)}: 1\n`);
    const loaded = await source().loadWorkspacePacks();
    expect(loaded.ok).toBe(false);
  });

  it('collects an issue for every bad file rather than only the first', async () => {
    await seedPack();
    await write('policies/one.yaml', 'a: 1\na: 2\n');
    await write('policies/two.yaml', 'b: 1\nb: 2\n');
    const loaded = await source().loadWorkspacePacks();
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) {
      const issues = loaded.error.details?.['issues'] as { path: string }[];
      expect(issues.map((issue) => issue.path)).toEqual(['policies/one.yaml', 'policies/two.yaml']);
    }
  });

  it('reports content kinds the loader does not know as unknown-key issues', async () => {
    await seedPack(MANIFEST.replace('- hooks', '- mystery'));
    const loaded = await source().loadWorkspacePacks();
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) {
      expect(JSON.stringify(loaded.error.details)).toContain('unknown-key');
    }
  });

  it('reports manifest schema problems with their json path', async () => {
    await seedPack(MANIFEST.replace('kind: Pack', 'kind: Other'));
    const loaded = await source().loadWorkspacePacks();
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) {
      const issues = loaded.error.details?.['issues'] as { path: string; jsonPath: string }[];
      expect(issues[0]?.path).toBe('pack.yaml');
      expect(issues[0]?.jsonPath).toContain('kind');
    }
  });

  it('validates v2 package manifests found inside a pack', async () => {
    await seedPack(MANIFEST.replace('- hooks', '- packages'));
    await write(
      'packages/demo/ambrosio-package.yaml',
      'apiVersion: ambrosio/v2\nkind: AgentPackage\n',
    );
    const loaded = await source().loadWorkspacePacks();
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) {
      const issues = loaded.error.details?.['issues'] as { path: string }[];
      expect(issues.some((issue) => issue.path === 'packages/demo/ambrosio-package.yaml')).toBe(
        true,
      );
    }
  });

  it('hands legacy agent folders to the injected upgrader', async () => {
    await seedPack(MANIFEST.replace('- hooks', '- packages'));
    await write('packages/legacy/agent.yaml', 'kind: Agent\n');
    await write('packages/legacy/blueprint.yaml', 'kind: Blueprint\n');
    const seen: string[] = [];
    const loaded = await source({
      upgradeLegacyManifest: (tree) => {
        seen.push(...Object.keys(tree));
        return ok({});
      },
    }).loadWorkspacePacks();
    expect(loaded.ok).toBe(true);
    expect(seen.sort()).toEqual(['agent.yaml', 'blueprint.yaml']);
  });

  it('skips an optional pack directory that does not exist', async () => {
    await seedPack();
    const loaded = await new FsPackSource({
      directories: [
        { dir: root, layer: 'core', source: 'core', trusted: true },
        {
          dir: path.join(root, 'absent'),
          layer: 'personal',
          source: 'me',
          trusted: false,
          optional: true,
        },
      ],
    }).loadWorkspacePacks();
    expect(loaded.ok && loaded.value).toHaveLength(1);
  });

  it('fails when a required pack directory is missing', async () => {
    const loaded = await new FsPackSource({
      directories: [
        { dir: path.join(root, 'absent'), layer: 'core', source: 'core', trusted: true },
      ],
    }).loadWorkspacePacks();
    expect(!loaded.ok && loaded.error.code).toBe('not_found');
  });
});
