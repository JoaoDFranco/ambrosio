#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Writes JSON Schema files for every registry entry under packages/schemas/json.

import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { TSchema } from '@sinclair/typebox';

import { SCHEMA_REGISTRY, listSchemaIds } from '../src/registry.js';

const JSON_SCHEMA_META = 'https://json-schema.org/draft/2020-12/schema' as const;

export function schemaIdToFileName(id: string): string {
  return `${id.replaceAll('/', '__').replaceAll('@', '_at_')}.json`;
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sortKeysDeep(item));
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort((left, right) => left.localeCompare(right))) {
      sorted[key] = sortKeysDeep(record[key]);
    }
    return sorted;
  }
  return value;
}

/** Builds a draft 2020-12 document for one registry schema with stable key order. */
export function toJsonSchemaDocument(schema: TSchema): Record<string, unknown> {
  const document: Record<string, unknown> = {
    $schema: JSON_SCHEMA_META,
    ...schema,
  };
  if (typeof schema.$id === 'string') {
    document['$id'] = schema.$id;
  }
  return sortKeysDeep(document) as Record<string, unknown>;
}

function stableJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function writeAtomic(filePath: string, contents: string): Promise<void> {
  const directory = path.dirname(filePath);
  await mkdir(directory, { recursive: true });
  const tempPath = path.join(directory, `.${path.basename(filePath)}.tmp-${process.pid}`);
  await writeFile(tempPath, contents, 'utf8');
  await rename(tempPath, filePath);
}

export async function exportJsonSchemas(outputDirectory: string): Promise<void> {
  const ids = listSchemaIds();
  const indexEntries: { id: string; file: string }[] = [];

  for (const id of ids) {
    const schema = SCHEMA_REGISTRY[id];
    if (schema === undefined) {
      throw new Error(`Missing registry schema for ${id}`);
    }
    const fileName = schemaIdToFileName(id);
    const document = toJsonSchemaDocument(schema);
    await writeAtomic(path.join(outputDirectory, fileName), stableJson(document));
    indexEntries.push({ id, file: fileName });
  }

  const indexDocument = sortKeysDeep({
    schemas: indexEntries.sort((left, right) => left.id.localeCompare(right.id)),
  }) as Record<string, unknown>;
  await writeAtomic(path.join(outputDirectory, 'index.json'), stableJson(indexDocument));
}

async function main(): Promise<void> {
  const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
  const packageRoot = path.resolve(scriptDirectory, '..');
  const outputDirectory = process.argv[2]
    ? path.resolve(process.cwd(), process.argv[2])
    : path.join(packageRoot, 'json');

  try {
    await exportJsonSchemas(outputDirectory);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    process.exitCode = 1;
  }
}

const modulePath = fileURLToPath(import.meta.url);
const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === modulePath) {
  await main();
}
