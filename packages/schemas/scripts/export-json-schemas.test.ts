// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { getSchema } from '../src/registry.js';
import {
  exportJsonSchemas,
  schemaIdToFileName,
  toJsonSchemaDocument,
} from './export-json-schemas.js';

describe('export-json-schemas', () => {
  it('maps schema ids to filename-safe paths', () => {
    expect(schemaIdToFileName('ambrosio.ticket-spec@1')).toBe('ambrosio.ticket-spec_at_1.json');
    expect(schemaIdToFileName('ambrosio.ticket/spike@1')).toBe('ambrosio.ticket__spike_at_1.json');
  });

  it('adds draft 2020-12 metadata and preserves $id', () => {
    const schemaResult = getSchema('ambrosio.ticket-spec@1');
    expect(schemaResult.ok).toBe(true);
    if (!schemaResult.ok) {
      return;
    }
    const document = toJsonSchemaDocument(schemaResult.value);
    expect(document['$schema']).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(document['$id']).toBe('ambrosio.ticket-spec@1');
  });

  it('writes one file per registry entry plus index.json', async () => {
    const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'ambrosio-schema-export-'));
    try {
      await exportJsonSchemas(tempDirectory);
      const indexRaw = await readFile(path.join(tempDirectory, 'index.json'), 'utf8');
      const index = JSON.parse(indexRaw) as { schemas: { id: string; file: string }[] };
      expect(index.schemas.length).toBeGreaterThan(0);
      for (const entry of index.schemas) {
        const filePath = path.join(tempDirectory, entry.file);
        const contents = await readFile(filePath, 'utf8');
        const parsed = JSON.parse(contents) as Record<string, unknown>;
        expect(parsed['$id']).toBe(entry.id);
        expect(entry.file).toBe(schemaIdToFileName(entry.id));
      }
    } finally {
      await rm(tempDirectory, { recursive: true, force: true });
    }
  });
});
