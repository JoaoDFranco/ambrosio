// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { KnowledgeReference } from '@ambrosio/schemas';

import { readBagLayer, writeBagLayer } from './bag-io.js';

let dir = '';

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'amb-bag-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function reference(
  key: string,
  layer: KnowledgeReference['layer'] = 'team',
  sourceKind: string = 'manual',
): KnowledgeReference {
  return {
    key,
    agents: ['acme/reviewer'],
    kind: 'convention',
    body: 'Prefer small functions.',
    pointers: [],
    appliesWhen: {},
    origin: 'human',
    status: 'active',
    weight: 0.5,
    usage: { injected: 0, cited: 0 },
    layer,
    source: { kind: sourceKind },
  } as KnowledgeReference;
}

describe('bag layer files', () => {
  it('round-trips references sorted by key with one canonical object per line', async () => {
    const file = path.join(dir, 'team.jsonl');
    const refs = [reference('acme/ref/zeta@r1'), reference('acme/ref/alpha@r1')];
    expect((await writeBagLayer(file, 'team', refs, { target: 'install' })).ok).toBe(true);
    const first = await readFile(file, 'utf8');
    expect(first.endsWith('\n')).toBe(true);
    expect(first.trimEnd().split('\n')).toHaveLength(2);
    const read = await readBagLayer(file, 'team');
    expect(read.ok && read.value.map((item) => item.key)).toEqual([
      'acme/ref/alpha@r1',
      'acme/ref/zeta@r1',
    ]);
    await writeBagLayer(file, 'team', [...refs].reverse(), { target: 'install' });
    expect(await readFile(file, 'utf8')).toBe(first);
  });

  it('rejects the whole file and lists line numbers when a line has the wrong layer', async () => {
    const file = path.join(dir, 'team.jsonl');
    const lines = [
      JSON.stringify(reference('acme/ref/one@r1')),
      JSON.stringify(reference('acme/ref/two@r1', 'public')),
      JSON.stringify(reference('acme/ref/three@r1')),
    ];
    await writeFile(file, `${lines.join('\n')}\n`);
    const read = await readBagLayer(file, 'team');
    expect(read.ok).toBe(false);
    if (!read.ok) {
      expect(read.error.code).toBe('validation_failed');
      expect(read.error.details?.['lines']).toEqual([2]);
    }
  });

  it('rejects a line that carries an author field and names its line number', async () => {
    const file = path.join(dir, 'team.jsonl');
    const withAuthor = { ...reference('acme/ref/two@r1'), author: 'someone' };
    await writeFile(
      file,
      `${JSON.stringify(reference('acme/ref/one@r1'))}\n${JSON.stringify(withAuthor)}\nnot json\n`,
    );
    const read = await readBagLayer(file, 'team');
    expect(read.ok).toBe(false);
    if (!read.ok) {
      expect(read.error.details?.['lines']).toEqual([2, 3]);
    }
  });

  it('refuses to write the personal layer to an export target', async () => {
    const result = await writeBagLayer(
      path.join(dir, 'personal.jsonl'),
      'personal',
      [reference('acme/ref/one@r1', 'personal')],
      { target: 'export' },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('forbidden');
    }
  });

  it('allows the personal layer for an install target', async () => {
    const result = await writeBagLayer(
      path.join(dir, 'personal.jsonl'),
      'personal',
      [reference('acme/ref/one@r1', 'personal')],
      { target: 'install' },
    );
    expect(result.ok).toBe(true);
  });

  it('refuses a public reference sourced from merged code', async () => {
    const result = await writeBagLayer(
      path.join(dir, 'public.jsonl'),
      'public',
      [reference('acme/ref/one@r1', 'public', 'merged_code')],
      { target: 'export' },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('forbidden');
    }
  });

  it('reports a missing file as not found', async () => {
    const read = await readBagLayer(path.join(dir, 'missing.jsonl'), 'team');
    expect(!read.ok && read.error.code).toBe('not_found');
  });
});
