// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ColumnType } from 'kysely';
import { describe, expect, expectTypeOf, it } from 'vitest';

import type {
  ApprovalTable,
  BrainChangesetTable,
  Database,
  ExpectedDatabaseKeys,
  Generated,
  IntakeRunTable,
  JobTable,
  Json,
  McpCallTable,
  McpTool,
  SlackOutboxTable,
  WorkItemTable,
} from '@ambrosio/adapters/postgres';
import type { ApprovalAction } from '@ambrosio/schemas';

const here = dirname(fileURLToPath(import.meta.url));
const typesSource = readFileSync(join(here, 'db-types.ts'), 'utf8');

const QUALIFIED_KEY = /^(public|work|brain|eval|collab)\.[a-z][a-z0-9_]*$/;

function blockBetween(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  if (from < 0) throw new Error(`missing ${start}`);
  const to = source.indexOf(end, from);
  if (to < 0) throw new Error(`missing ${end}`);
  return source.slice(from + start.length, to);
}

function quotedKeys(block: string, linePattern: RegExp): string[] {
  return block
    .split('\n')
    .map((line) => linePattern.exec(line)?.[1])
    .filter((key): key is string => key !== undefined);
}

describe('postgres db-types', () => {
  it('aligns Database keys with migrated tables and views', () => {
    expectTypeOf<keyof Database>().toEqualTypeOf<ExpectedDatabaseKeys>();
    expectTypeOf<ExpectedDatabaseKeys>().toEqualTypeOf<keyof Database>();
  });

  it('qualifies every Database key with its schema', () => {
    expectTypeOf<Exclude<keyof Database, `${string}.${string}`>>().toEqualTypeOf<never>();
    expectTypeOf<Database['public.job']>().toEqualTypeOf<JobTable>();
    expectTypeOf<Database['public.flyway_schema_history']['version']>().toEqualTypeOf<
      string | null
    >();

    const sample: Partial<Record<keyof Database, true>> = {
      'public.job': true,
      'public.event': true,
      'public.flyway_schema_history': true,
      'work.source': true,
      'brain.knowledge_unit': true,
      'eval.run': true,
      'collab.acl_rule': true,
    };
    for (const key of Object.keys(sample)) {
      expect(key).toMatch(QUALIFIED_KEY);
    }
  });

  it('declares only schema-qualified keys in the Database interface and the expected key list', () => {
    const databaseKeys = quotedKeys(
      blockBetween(typesSource, 'export interface Database {', '\n}\n'),
      /^ {2}'([^']+)': \w+;$/,
    );
    const expectedKeys = quotedKeys(
      blockBetween(typesSource, 'export type ExpectedDatabaseKeys =', ';\n'),
      /^ {2}\| '([^']+)'$/,
    );

    expect(databaseKeys.length).toBeGreaterThan(100);
    for (const key of databaseKeys) {
      expect(key).toMatch(QUALIFIED_KEY);
    }
    expect(expectedKeys).toEqual(databaseKeys);
    expect(new Set(databaseKeys).size).toBe(databaseKeys.length);
  });

  it('keeps the retired vendor tables and the old Dream table out of the Database', () => {
    const databaseKeys = quotedKeys(
      blockBetween(typesSource, 'export interface Database {', '\n}\n'),
      /^ {2}'([^']+)': \w+;$/,
    );
    expect(databaseKeys).not.toContain('public.dream_run');
    expect(databaseKeys).not.toContain('public.team_profile');
    expect(databaseKeys).toContain('work.dream_run');
    expect(databaseKeys).toContain('work.ticket_operation');
    expect(databaseKeys).toContain('work.ticket_field_map');
    expect(databaseKeys).toContain('public.ticket_source_snapshot');
  });

  it('types representative CHECK-constrained columns from migrations', () => {
    expectTypeOf<JobTable['status']>().toEqualTypeOf<
      Generated<'queued' | 'running' | 'retry_wait' | 'succeeded' | 'dead' | 'cancelled'>
    >();
    expectTypeOf<SlackOutboxTable['delivery_path']>().toEqualTypeOf<
      'copy_and_deep_link' | 'slack_app' | 'user_token' | 'slack_mcp' | null
    >();
    expectTypeOf<IntakeRunTable['confirmation_path']>().toEqualTypeOf<'publish_time' | null>();
    expectTypeOf<Database['brain.changeset']['gate_verdict']>().toEqualTypeOf<
      'pass' | 'quality_block' | 'safety_block' | null
    >();
    expectTypeOf<BrainChangesetTable['status']>().toEqualTypeOf<
      Generated<'staged' | 'published' | 'blocked' | 'reverted' | 'abandoned'>
    >();
    expectTypeOf<Database['work.use_ledger']['check_kind']>().toEqualTypeOf<
      'test' | 'ci' | 'execution'
    >();
  });

  it('types provider-neutral ticket columns and approval actions', () => {
    expectTypeOf<ApprovalTable['action']>().toEqualTypeOf<ApprovalAction>();
    expectTypeOf<McpCallTable['tool']>().toEqualTypeOf<ColumnType<string, McpTool, McpTool>>();
    expectTypeOf<WorkItemTable['source']>().toEqualTypeOf<'ticket' | 'local'>();
    expectTypeOf<WorkItemTable['imported_via']>().toEqualTypeOf<
      'key' | 'url' | 'query' | 'parent' | null
    >();
    expectTypeOf<WorkItemTable['ticket_provider']>().toEqualTypeOf<string | null>();
    expectTypeOf<Database['public.pr']['ticket_keys']>().toEqualTypeOf<Generated<string[]>>();
    expectTypeOf<Database['public.ticket_link']['external_key']>().toEqualTypeOf<string>();
    expectTypeOf<Database['public.ticket_draft']['provider_body']>().toEqualTypeOf<Json | null>();
  });
});
