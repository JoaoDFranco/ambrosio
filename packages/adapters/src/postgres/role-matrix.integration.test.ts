// SPDX-License-Identifier: Apache-2.0
/**
 * Grant matrix of the nine runtime database roles, checked against a migrated database.
 *
 * Every cell of the expected-grants table is attempted as the role it names: group roles through
 * `SET LOCAL ROLE` on an owner connection, and the two login roles (`ambrosio_app`,
 * `ambrosio_sql_ro`) through their own connections, because the owner holds no `SET` membership
 * of a login role. Each attempt runs in its own transaction and is rolled back.
 *
 * A cell observes `42501` only for a plain "permission denied" error. A statement that passes the
 * privilege check and then fails on a constraint, a row-level security policy or a trigger counts
 * as granted, so the attempts use statements that touch no rows (`WHERE false`, `DEFAULT VALUES`)
 * and still exercise the privilege check, which runs before any row is read.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_RUNTIME_ROLES, ROLE_POOL_MAX, type DbRuntimeRole } from './role-pools.js';

type MatrixRole = DbRuntimeRole;
type GrantOutcome = 'allow' | '42501' | 'trigger-error';
type Privilege = 'select' | 'insert' | 'update' | 'delete';
type ColumnGrant = '*' | readonly string[];

interface TriggerCell {
  readonly role: MatrixRole;
  readonly column: string;
  /** Statements run as the owner before the role is assumed, so a row exists for the trigger. */
  readonly fixture: string;
  readonly statement: string;
}

interface RelationRule {
  readonly select: readonly MatrixRole[];
  readonly insert?: readonly MatrixRole[];
  readonly update?: Readonly<Partial<Record<MatrixRole, ColumnGrant>>>;
  readonly delete?: readonly MatrixRole[];
  readonly triggers?: readonly TriggerCell[];
}

interface Cell {
  readonly role: MatrixRole;
  readonly relation: string;
  readonly privilege: Privilege;
  readonly column: string | undefined;
  readonly expected: GrantOutcome;
  readonly fixture: string | undefined;
  readonly statement: string;
}

interface Behaviour {
  readonly title: string;
  readonly role: MatrixRole;
  readonly statement: string;
  readonly expected: GrantOutcome;
  readonly fixture?: string;
}

const ROLES: readonly MatrixRole[] = [
  'ingest',
  'dream',
  'review',
  'meta',
  'read',
  'eval',
  'privacy',
  'app',
  'sql_ro',
];
const GROUP_ROLES: readonly MatrixRole[] = ROLES.filter(
  (role) => role !== 'app' && role !== 'sql_ro',
);
const GOVERNED_SCHEMAS = ['work', 'brain', 'eval', 'collab'] as const;
const PRIVILEGES: readonly Privilege[] = ['select', 'insert', 'update', 'delete'];

const BRAIN_READERS: readonly MatrixRole[] = ['dream', 'eval', 'ingest', 'meta', 'read', 'review'];
const BRAIN_READERS_WITHOUT_EVAL: readonly MatrixRole[] = [
  'dream',
  'ingest',
  'meta',
  'read',
  'review',
];
const REVIEW_ONLY: readonly MatrixRole[] = ['review'];
const INGEST_AND_REVIEW: readonly MatrixRole[] = ['ingest', 'review'];
const APP_AND_REVIEW: readonly MatrixRole[] = ['app', 'review'];
const APP_ONLY: readonly MatrixRole[] = ['app'];
const EVAL_ONLY: readonly MatrixRole[] = ['eval'];
const DREAM_ONLY: readonly MatrixRole[] = ['dream'];

const CHANGESET_FIXTURE =
  "INSERT INTO brain.changeset (batch_hash, proposal_ids, staged_by, gate_verdict) VALUES ('sha256:' || repeat('a', 64), ARRAY[gen_random_uuid()], 'role-matrix', 'pass')";

const EVAL_TABLE: RelationRule = {
  select: EVAL_ONLY,
  insert: EVAL_ONLY,
  update: { eval: '*' },
};

const APP_DAY_STORE_TABLE: RelationRule = {
  select: APP_AND_REVIEW,
  insert: APP_ONLY,
  update: { app: '*' },
};

const INGEST_QUEUE_TABLE: RelationRule = {
  select: INGEST_AND_REVIEW,
  insert: ['ingest'],
  update: { ingest: '*' },
};

const BRAIN_REVIEW_TABLE = (columns: readonly string[]): RelationRule => ({
  select: BRAIN_READERS,
  insert: REVIEW_ONLY,
  update: { review: columns },
});

/** Expected grants of every table in the four governed schemas; a table missing here fails the suite. */
const RELATION_RULES: Readonly<Record<string, RelationRule>> = {
  'brain.changeset': {
    select: BRAIN_READERS_WITHOUT_EVAL,
    insert: REVIEW_ONLY,
    update: {
      review: [
        'status',
        'gate_run_id',
        'gate_verdict',
        'jev_min_conf',
        'gate_lease_until',
        'gate_lease_token',
        'override_reason',
        'override_approval_id',
        'watermark',
        'published_at',
        'revert_watermark',
        'reverted_at',
        'abandoned_at',
        'abandon_reason',
        'last_publish_error',
      ],
    },
    triggers: [
      {
        role: 'review',
        column: 'gate_verdict',
        fixture: CHANGESET_FIXTURE,
        statement: "UPDATE brain.changeset SET gate_verdict = 'quality_block'",
      },
    ],
  },
  'brain.code_anchor': { select: BRAIN_READERS, insert: REVIEW_ONLY },
  'brain.compiled_sensor': BRAIN_REVIEW_TABLE([
    'status',
    'replay_pr_count',
    'replay_fp_rate',
    'replayed_at',
    'activated_at',
    'retired_at',
  ]),
  'brain.decision_edge': { select: BRAIN_READERS, insert: REVIEW_ONLY },
  'brain.embedding_index_registry': {
    select: BRAIN_READERS_WITHOUT_EVAL,
    insert: REVIEW_ONLY,
    update: {
      review: [
        'embedding_model_version',
        'status',
        'chunk_count',
        'eval_metrics',
        'activated_at',
        'retired_at',
      ],
    },
  },
  'brain.entity_alias': BRAIN_REVIEW_TABLE(['canonical_key', 'merge_ledger_id']),
  'brain.entity_merge_ledger': { select: REVIEW_ONLY, insert: REVIEW_ONLY },
  'brain.federated_brain_mount': BRAIN_REVIEW_TABLE([
    'access_mode',
    'classification_ceiling',
    'last_etag',
    'last_synced_at',
  ]),
  'brain.knowledge_reference': {
    select: BRAIN_READERS,
    insert: REVIEW_ONLY,
    update: {
      meta: [
        'weight',
        'injected_count',
        'cited_count',
        'last_verified_sha',
        'updated_at',
        'outcomes',
        'exploration_n',
      ],
      review: ['body', 'pointers', 'applies_when', 'status', 'revision', 'updated_at'],
    },
  },
  'brain.knowledge_reference_history': { select: BRAIN_READERS, insert: ['meta', 'review'] },
  'brain.knowledge_transfer_bundle': {
    select: REVIEW_ONLY,
    insert: REVIEW_ONLY,
    update: {
      review: ['reviewed_book_ast_sha256', 'selections', 'status', 'reviewed_at', 'injected_at'],
    },
  },
  'brain.knowledge_unit': {
    select: BRAIN_READERS,
    insert: REVIEW_ONLY,
    update: {
      meta: ['confidence', 'last_verified_at', 'updated_at'],
      review: ['confidence', 'updated_at', 'effective_classification'],
    },
  },
  'brain.ku_evidence': {
    select: REVIEW_ONLY,
    insert: REVIEW_ONLY,
    update: { review: ['support_label', 'withdrawn_at'] },
  },
  'brain.ku_relation': { select: REVIEW_ONLY, insert: REVIEW_ONLY },
  'brain.ku_revision': { select: REVIEW_ONLY, insert: REVIEW_ONLY },
  'brain.library_book': BRAIN_REVIEW_TABLE([
    'title',
    'shelf',
    'collections',
    'tags',
    'classification',
    'ast_json',
    'ast_sha256',
    'current_rev',
    'updated_at',
  ]),
  'brain.local_model_profile': BRAIN_REVIEW_TABLE([
    'endpoint_uri',
    'weights_sha256',
    'license_approved',
    'assigned_tier',
    'allowed_jobs',
    'updated_at',
  ]),
  'brain.mirror_state': {
    select: BRAIN_READERS,
    update: { review: ['written_watermark', 'updated_at'] },
  },
  'brain.package_manifest': BRAIN_REVIEW_TABLE([
    'gate_status',
    'activated',
    'install_script_sha256',
    'updated_at',
  ]),
  'brain.project': BRAIN_REVIEW_TABLE([
    'title',
    'para_kind',
    'ticket_provider',
    'team_routing_mode',
    'feature_tag',
    'collab_enabled',
    'config_overrides',
    'archived_at',
  ]),
  'brain.project_book_mount': BRAIN_REVIEW_TABLE(['pinned_rev']),
  'brain.project_brain_binding': BRAIN_REVIEW_TABLE([
    'binding_role',
    'binding_order',
    'scope_filter',
  ]),
  'brain.project_repo': BRAIN_REVIEW_TABLE(['repo_role', 'settings']),
  'brain.repo_agent_affinity': BRAIN_REVIEW_TABLE([
    'clean_merges',
    'merges',
    'verdicts_accepted',
    'verdicts_total',
    'updated_at',
  ]),
  'brain.signal_workflow_rule': BRAIN_REVIEW_TABLE([
    'priority_order',
    'match',
    'policy',
    'mute_until',
    'allow_focus_break',
    'recommended_workflow_key',
  ]),
  'brain.visibility_epoch': { select: BRAIN_READERS },
  'brain.watermark_state': { select: [] },
  'brain.workspace': { select: ['app', ...BRAIN_READERS] },
  'brain.workspace_repo': BRAIN_REVIEW_TABLE(['remote_uri', 'enforced_git_mail', 'shadow_dir']),

  'collab.acl_rule': { select: APP_ONLY, insert: APP_ONLY, update: { app: '*' }, delete: APP_ONLY },
  'collab.audit_ledger': { select: APP_ONLY, insert: APP_ONLY },
  'collab.intent_lease': {
    select: APP_ONLY,
    insert: APP_ONLY,
    update: { app: '*' },
    delete: APP_ONLY,
  },
  'collab.project_member': {
    select: APP_ONLY,
    insert: APP_ONLY,
    update: { app: '*' },
    delete: APP_ONLY,
  },

  'eval.acceptance_file': EVAL_TABLE,
  'eval.answer': EVAL_TABLE,
  'eval.golden_question': EVAL_TABLE,
  'eval.judge_label': EVAL_TABLE,
  'eval.judge_measurement': EVAL_TABLE,
  'eval.run': EVAL_TABLE,

  'work.activity_event': APP_DAY_STORE_TABLE,
  'work.admission_audit': { select: REVIEW_ONLY },
  'work.context_handoff_packet': { select: [], insert: DREAM_ONLY },
  'work.dream_dirty_unit': {
    select: ['dream', 'review'],
    insert: REVIEW_ONLY,
    delete: ['dream', 'review'],
  },
  'work.dream_lease': { select: DREAM_ONLY, insert: DREAM_ONLY, update: { dream: '*' } },
  'work.dream_run': { select: DREAM_ONLY, insert: DREAM_ONLY, update: { dream: '*' } },
  'work.dream_stage_checkpoint': {
    select: DREAM_ONLY,
    insert: DREAM_ONLY,
    update: { dream: '*' },
  },
  'work.egm_session': { select: APP_ONLY, insert: APP_ONLY, update: { app: '*' } },
  'work.extraction_cache': { select: INGEST_AND_REVIEW, insert: ['ingest'] },
  'work.ingest_dlq': INGEST_QUEUE_TABLE,
  'work.ingest_job': INGEST_QUEUE_TABLE,
  'work.lesson_candidate': {
    select: DREAM_ONLY,
    insert: DREAM_ONLY,
    update: {
      dream: ['work_item_ids', 'positive_work_items', 'episode_ids', 'from_retry', 'status'],
    },
  },
  'work.pack_use': { select: APP_AND_REVIEW, insert: APP_ONLY },
  'work.pending_contest': {
    select: ['dream', 'review'],
    insert: REVIEW_ONLY,
    update: { review: '*' },
    delete: REVIEW_ONLY,
  },
  'work.project_changelog': { select: APP_AND_REVIEW, insert: APP_ONLY },
  'work.proposal': {
    select: ['app', 'dream', 'ingest', 'read', 'review'],
    insert: ['app', 'dream', 'ingest', 'review'],
    update: {
      review: ['status', 'decided_by', 'decided_at', 'updated_at', 'changeset_id'],
    },
  },
  'work.signal_consumer_offset': INGEST_QUEUE_TABLE,
  'work.signal_dlq': INGEST_QUEUE_TABLE,
  'work.signal_event': INGEST_QUEUE_TABLE,
  'work.source': {
    select: ['dream', 'ingest', 'privacy', 'read', 'review'],
    insert: ['ingest'],
    update: { dream: ['consolidated_at', 'consolidation_run'] },
    delete: ['privacy'],
  },
  'work.source_capture': { select: ['read', 'review'], insert: ['ingest'] },
  'work.source_event': { select: REVIEW_ONLY, insert: REVIEW_ONLY },
  'work.study_task': APP_DAY_STORE_TABLE,
  'work.team_outbox_proposal': { select: REVIEW_ONLY },
  'work.ticket_comment': APP_DAY_STORE_TABLE,
  'work.ticket_field_map': { select: APP_ONLY, insert: APP_ONLY, update: { app: '*' } },
  'work.ticket_issue': APP_DAY_STORE_TABLE,
  'work.ticket_operation': APP_DAY_STORE_TABLE,
  'work.ticket_snapshot': APP_DAY_STORE_TABLE,
  'work.use_ledger': { select: ['meta', 'review'], insert: ['app', 'dream'] },
};

/** Views of the governed schemas: SELECT only, for the readers listed here. */
const GOVERNED_VIEW_READERS: Readonly<Record<string, readonly MatrixRole[]>> = {
  'brain.current_revision': BRAIN_READERS,
  'brain.visible_evidence_now': BRAIN_READERS,
  'brain.visible_relation': BRAIN_READERS,
  'brain.visible_revision': BRAIN_READERS,
  'brain.visible_unit': BRAIN_READERS,
};

/** The twelve allowlisted views of the read-only SQL role; the application role reads them too. */
const SQL_ALLOWLIST_VIEWS = [
  'public.sql_ro_knowledge_units',
  'public.sql_ro_work_items',
  'public.sql_ro_runs',
  'public.sql_ro_prs',
  'public.sql_ro_reviews',
  'public.sql_ro_findings',
  'public.metrics_dor_first_try',
  'public.metrics_review_rounds',
  'public.metrics_finding_acceptance',
  'public.metrics_false_positive_by_lens',
  'public.metrics_unit_acceptance',
  'public.metrics_stale_units',
] as const;

/**
 * Tables left in `public` whose grants differ from the default (the application role reads and
 * writes every other table in `public`, and no other role holds any right on it).
 */
const PUBLIC_RULES: Readonly<Record<string, RelationRule>> = {
  'public.approval': {
    select: APP_AND_REVIEW,
    insert: APP_ONLY,
    update: { app: '*', review: ['status', 'used_at', 'updated_at'] },
    delete: APP_ONLY,
  },
  'public.event': { select: APP_ONLY, insert: ['app', 'ingest', 'meta', 'review'] },
  'public.flyway_schema_history': { select: APP_ONLY },
  'public.ingest_source': {
    select: ['app', 'ingest'],
    insert: ['app', 'ingest'],
    update: { app: '*', ingest: '*' },
    delete: APP_ONLY,
  },
  'public.ku_embedding': {
    select: ['app', 'read'],
    insert: APP_ONLY,
    update: { app: '*' },
    delete: APP_ONLY,
  },
  'public.retrieval_cache': {
    select: APP_ONLY,
    insert: APP_ONLY,
    update: { app: '*' },
    delete: APP_ONLY,
  },
  'public.reference_signal': {
    select: ['app', 'meta'],
    insert: ['app', 'meta'],
    update: { app: '*' },
    delete: APP_ONLY,
  },
};

const DEFAULT_PUBLIC_TABLE_RULE: RelationRule = {
  select: APP_ONLY,
  insert: APP_ONLY,
  update: { app: '*' },
  delete: APP_ONLY,
};

const SCHEMA_USAGE: Readonly<Record<string, readonly MatrixRole[]>> = {
  work: ['ingest', 'dream', 'review', 'meta', 'read', 'eval', 'privacy', 'app'],
  brain: ['ingest', 'dream', 'review', 'meta', 'read', 'eval', 'app', 'sql_ro'],
  eval: ['eval'],
  collab: ['app'],
};

const SEQUENCE_USAGE: Readonly<Record<string, readonly MatrixRole[]>> = {
  'brain.changeset_watermark_seq': REVIEW_ONLY,
  'brain.code_anchor_id_seq': REVIEW_ONLY,
  'collab.audit_ledger_seq_seq': APP_ONLY,
  'work.project_changelog_seq_seq': APP_ONLY,
  'work.signal_event_seq_seq': ['ingest'],
};

const EXECUTORS_OF_VISIBILITY_HELPERS: readonly MatrixRole[] = [
  'app',
  'dream',
  'eval',
  'ingest',
  'meta',
  'read',
  'review',
  'sql_ro',
];

const FUNCTION_EXECUTE: Readonly<Record<string, readonly MatrixRole[]>> = {
  'brain.bump_visibility_epoch': [],
  'brain.current_epoch': EXECUTORS_OF_VISIBILITY_HELPERS,
  'brain.current_watermark': EXECUTORS_OF_VISIBILITY_HELPERS,
  'brain.guard_effective_classification': [],
  'brain.raise_unit_classification': REVIEW_ONLY,
  'brain.raise_watermark_state': [],
  'brain.recompute_effective_classification': REVIEW_ONLY,
  'brain.reject_gate_verdict_rewrite': [],
  'brain.reject_pinned_watermark_change': [],
  'brain.reject_revision_change': [],
  'brain.revision_evidence_rank': REVIEW_ONLY,
  'brain.revision_visible': EXECUTORS_OF_VISIBILITY_HELPERS,
  'brain.revision_visible_for_gate': [],
  'brain.read_visible_evidence': BRAIN_READERS,
  'brain.read_visible_evidence_for_gate': EVAL_ONLY,
  'brain.read_visible_revisions': BRAIN_READERS,
  'brain.read_visible_revisions_for_gate': EVAL_ONLY,
  'brain.search_visible_embeddings': BRAIN_READERS,
  'brain.search_visible_embeddings_for_gate': EVAL_ONLY,
  'brain.search_visible_revisions': BRAIN_READERS,
  'brain.search_visible_revisions_for_gate': EVAL_ONLY,
  'brain.sql_visible_evidence': ['app', 'sql_ro'],
  'brain.sql_visible_relations': ['app', 'sql_ro'],
  'brain.sql_visible_revisions': ['app', 'sql_ro'],
  'brain.sql_visible_units': ['app', 'sql_ro'],
  'brain.sync_unit_state': REVIEW_ONLY,
  'brain.visible_evidence': BRAIN_READERS,
  'brain.visible_evidence_for_gate': EVAL_ONLY,
  'brain.visible_relations': BRAIN_READERS,
  'brain.visible_relations_for_gate': EVAL_ONLY,
  'brain.visible_revisions': BRAIN_READERS,
  'brain.visible_revisions_for_gate': EVAL_ONLY,
  'brain.visible_revisions_of': BRAIN_READERS,
  'brain.visible_units': BRAIN_READERS,
  'brain.visible_units_for_gate': EVAL_ONLY,
  'brain.visible_units_of': BRAIN_READERS,
  'collab.acl_allows': APP_ONLY,
  'collab.current_user_id': APP_ONLY,
  'collab.glob_matches': APP_ONLY,
  'collab.member_role': APP_ONLY,
  'collab.project_has_members': APP_ONLY,
  'eval.canary_hits': EVAL_ONLY,
  'eval.create_run_schema': EVAL_ONLY,
  'eval.drop_run_schema': EVAL_ONLY,
  'eval.replay_embeddings': EVAL_ONLY,
  'eval.replay_evidence': EVAL_ONLY,
  'eval.replay_relations': EVAL_ONLY,
  'eval.replay_revisions': EVAL_ONLY,
  'eval.replay_sources': EVAL_ONLY,
  'eval.replay_window': EVAL_ONLY,
};

const here = dirname(fileURLToPath(import.meta.url));

function readDotEnvValue(key: string): string | undefined {
  try {
    const text = readFileSync(join(here, '../../../../.env'), 'utf8');
    return text.match(new RegExp(`^${key}=(.*)$`, 'm'))?.[1]?.trim();
  } catch {
    return undefined;
  }
}

function envValue(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === '' ? undefined : value;
}

function loginUrl(configured: string, user: string, password: string | undefined): string | null {
  if (!password) return null;
  const url = new URL(configured);
  url.username = user;
  url.password = password;
  return url.toString();
}

interface LoginUrls {
  readonly owner: string;
  readonly app: string;
  readonly sqlRo: string;
}

/** Resolves the three logins the matrix needs, or names the credentials that are missing. */
function resolveLoginUrls(configured: string): LoginUrls | { readonly missing: readonly string[] } {
  const configuredPassword = decodeURIComponent(new URL(configured).password);
  const configuredUser = new URL(configured).username;
  const owner = loginUrl(
    configured,
    'ambrosio_owner',
    envValue('AMBROSIO_OWNER_PASSWORD') ??
      envValue('FLYWAY_PASSWORD') ??
      readDotEnvValue('AMBROSIO_OWNER_PASSWORD'),
  );
  const app = loginUrl(
    configured,
    'ambrosio_app',
    envValue('AMBROSIO_APP_PASSWORD') ??
      readDotEnvValue('AMBROSIO_APP_PASSWORD') ??
      (configuredUser === 'ambrosio_app' ? configuredPassword : undefined),
  );
  const sqlRo = loginUrl(
    configured,
    'ambrosio_sql_ro',
    envValue('AMBROSIO_SQL_RO_PASSWORD') ?? readDotEnvValue('AMBROSIO_SQL_RO_PASSWORD'),
  );
  const missing: string[] = [];
  if (!owner) missing.push('AMBROSIO_OWNER_PASSWORD or FLYWAY_PASSWORD');
  if (!app) missing.push('AMBROSIO_APP_PASSWORD');
  if (!sqlRo) missing.push('AMBROSIO_SQL_RO_PASSWORD');
  if (!owner || !app || !sqlRo) return { missing };
  return { owner, app, sqlRo };
}

interface DatabaseErrorShape {
  readonly code: string;
  readonly message: string;
  readonly where?: string;
}

/** Only errors raised by the database server carry a SQLSTATE; anything else is a test failure. */
function asDatabaseError(error: unknown): DatabaseErrorShape {
  if (error instanceof Error && typeof (error as { code?: unknown }).code === 'string') {
    return error as Error & DatabaseErrorShape;
  }
  throw error;
}

function observe(error: unknown): GrantOutcome {
  const failure = asDatabaseError(error);
  if (failure.code === '42501' && failure.message.startsWith('permission denied')) return '42501';
  if (failure.where?.startsWith('PL/pgSQL function')) return 'trigger-error';
  return 'allow';
}

/** A statement that reached a trigger passed the privilege check, so it also satisfies `allow`. */
function matches(expected: GrantOutcome, observed: GrantOutcome): boolean {
  if (expected === 'allow') return observed !== '42501';
  return expected === observed;
}

function quoteRelation(relation: string): string {
  return relation
    .split('.')
    .map((part) => `"${part}"`)
    .join('.');
}

function quoteColumn(column: string): string {
  return `"${column}"`;
}

function statementFor(privilege: Privilege, relation: string, column: string | undefined): string {
  const target = quoteRelation(relation);
  switch (privilege) {
    case 'select':
      return `SELECT 1 FROM ${target} WHERE false`;
    case 'insert':
      return `INSERT INTO ${target} DEFAULT VALUES`;
    case 'update':
      return `UPDATE ${target} SET ${quoteColumn(column ?? 'id')} = DEFAULT WHERE false`;
    case 'delete':
      return `DELETE FROM ${target} WHERE false`;
  }
}

function grantFor(rule: RelationRule, role: MatrixRole, privilege: Privilege): boolean {
  switch (privilege) {
    case 'select':
      return rule.select.includes(role);
    case 'insert':
      return rule.insert?.includes(role) ?? false;
    case 'delete':
      return rule.delete?.includes(role) ?? false;
    case 'update':
      return rule.update?.[role] !== undefined;
  }
}

function updateColumnAllowed(rule: RelationRule, role: MatrixRole, column: string): boolean {
  const grant = rule.update?.[role];
  if (grant === undefined) return false;
  return grant === '*' || grant.includes(column);
}

function hasColumnLists(rule: RelationRule): boolean {
  return Object.values(rule.update ?? {}).some((grant) => Array.isArray(grant));
}

/** Expands the rule of one table into one cell per role, privilege and (for updates) column. */
function expandTable(
  relation: string,
  rule: RelationRule,
  columns: readonly string[],
): readonly Cell[] {
  const cells: Cell[] = [];
  for (const role of ROLES) {
    for (const privilege of PRIVILEGES) {
      if (privilege !== 'update') {
        cells.push({
          role,
          relation,
          privilege,
          column: undefined,
          expected: grantFor(rule, role, privilege) ? 'allow' : '42501',
          fixture: undefined,
          statement: statementFor(privilege, relation, undefined),
        });
        continue;
      }
      const probed = hasColumnLists(rule) ? columns : columns.slice(0, 1);
      for (const column of probed) {
        const trigger = rule.triggers?.find((t) => t.role === role && t.column === column);
        cells.push({
          role,
          relation,
          privilege,
          column,
          expected: trigger
            ? 'trigger-error'
            : updateColumnAllowed(rule, role, column)
              ? 'allow'
              : '42501',
          fixture: trigger?.fixture,
          statement: trigger?.statement ?? statementFor(privilege, relation, column),
        });
      }
    }
  }
  return cells;
}

function expandView(relation: string, readers: readonly MatrixRole[]): readonly Cell[] {
  return ROLES.map((role) => ({
    role,
    relation,
    privilege: 'select' as const,
    column: undefined,
    expected: readers.includes(role) ? ('allow' as const) : ('42501' as const),
    fixture: undefined,
    statement: statementFor('select', relation, undefined),
  }));
}

interface Session {
  readonly role: MatrixRole;
  readonly client: Client;
  readonly assumesRole: boolean;
}

async function attempt(
  session: Session,
  statement: string,
  fixture: string | undefined,
): Promise<GrantOutcome> {
  if (fixture !== undefined && !session.assumesRole) {
    throw new Error(`a fixture cannot run for the login role ${session.role}`);
  }
  const assume = session.assumesRole ? `SET LOCAL ROLE "ambrosio_${session.role}"; ` : '';
  const prepare = fixture === undefined ? '' : `${fixture}; `;
  try {
    await session.client.query(`BEGIN READ WRITE; ${prepare}${assume}${statement}; ROLLBACK`);
    return 'allow';
  } catch (error) {
    const outcome = observe(error);
    await session.client.query('ROLLBACK');
    return outcome;
  }
}

interface MatrixFixture {
  readonly cells: readonly Cell[];
  readonly viewRelations: readonly string[];
  readonly unruledRelations: readonly string[];
  readonly unknownPublicViews: readonly string[];
}

interface RelationRow extends Record<string, unknown> {
  readonly relation: string;
  readonly kind: string;
}

interface ColumnRow extends Record<string, unknown> {
  readonly relation: string;
  readonly column_name: string;
}

async function loadMatrix(owner: Client): Promise<MatrixFixture> {
  const relations = await owner.query<RelationRow>(
    `SELECT n.nspname || '.' || c.relname AS relation, c.relkind AS kind
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY($1) AND c.relkind IN ('r', 'p', 'v', 'm')
      ORDER BY 1`,
    [['public', ...GOVERNED_SCHEMAS]],
  );
  const columnRows = await owner.query<ColumnRow>(
    `SELECT n.nspname || '.' || c.relname AS relation, a.attname AS column_name
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY($1) AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY 1, a.attnum`,
    [['public', ...GOVERNED_SCHEMAS]],
  );
  const columns = new Map<string, string[]>();
  for (const row of columnRows.rows) {
    const list = columns.get(row.relation) ?? [];
    list.push(row.column_name);
    columns.set(row.relation, list);
  }

  const cells: Cell[] = [];
  const viewRelations: string[] = [];
  const unruledRelations: string[] = [];
  const unknownPublicViews: string[] = [];
  const allowlist = new Set<string>(SQL_ALLOWLIST_VIEWS);
  for (const { relation, kind } of relations.rows) {
    const isView = kind === 'v' || kind === 'm';
    const isPublic = relation.startsWith('public.');
    if (isView) {
      const readers = isPublic
        ? allowlist.has(relation)
          ? (['app', 'sql_ro'] as const)
          : undefined
        : GOVERNED_VIEW_READERS[relation];
      if (readers === undefined) {
        (isPublic ? unknownPublicViews : unruledRelations).push(relation);
        continue;
      }
      viewRelations.push(relation);
      cells.push(...expandView(relation, readers));
      continue;
    }
    const rule = isPublic
      ? (PUBLIC_RULES[relation] ?? DEFAULT_PUBLIC_TABLE_RULE)
      : RELATION_RULES[relation];
    if (rule === undefined) {
      unruledRelations.push(relation);
      continue;
    }
    cells.push(...expandTable(relation, rule, columns.get(relation) ?? []));
  }
  return { cells, viewRelations, unruledRelations, unknownPublicViews };
}

const configuredUrl = process.env.AMBROSIO_TEST_DATABASE_URL;
const dbDescribe = configuredUrl ? describe : describe.skip;

dbDescribe('[db] role grant matrix', () => {
  let owner: Client;
  let app: Client;
  let sqlRo: Client;
  let matrix: MatrixFixture;
  const sessions = new Map<MatrixRole, Session>();

  beforeAll(async () => {
    const urls = resolveLoginUrls(configuredUrl as string);
    if ('missing' in urls) {
      throw new Error(
        `role matrix requires database credentials that are missing: ${urls.missing.join(', ')}`,
      );
    }
    owner = new Client({ connectionString: urls.owner });
    app = new Client({ connectionString: urls.app });
    sqlRo = new Client({ connectionString: urls.sqlRo });
    await Promise.all([owner.connect(), app.connect(), sqlRo.connect()]);

    for (const role of GROUP_ROLES) {
      try {
        await owner.query(`BEGIN; SET LOCAL ROLE "ambrosio_${role}"; ROLLBACK`);
      } catch {
        await owner.query('ROLLBACK');
        throw new Error(
          'role matrix requires a connection that can SET ROLE to every ambrosio group role',
        );
      }
      sessions.set(role, { role, client: owner, assumesRole: true });
    }
    sessions.set('app', { role: 'app', client: app, assumesRole: false });
    sessions.set('sql_ro', { role: 'sql_ro', client: sqlRo, assumesRole: false });

    const identities = await Promise.all(
      [app, sqlRo].map((client) => client.query<{ who: string }>('SELECT current_user AS who')),
    );
    expect(identities.map((identity) => identity.rows[0]?.who)).toEqual([
      'ambrosio_app',
      'ambrosio_sql_ro',
    ]);
    matrix = await loadMatrix(owner);
  });

  afterAll(async () => {
    await Promise.all([owner?.end(), app?.end(), sqlRo?.end()]);
  });

  function session(role: MatrixRole): Session {
    const found = sessions.get(role);
    if (!found) throw new Error(`no session for ${role}`);
    return found;
  }

  async function catalogRows<T extends Record<string, unknown>>(
    text: string,
    values: unknown[],
  ): Promise<T[]> {
    return (await owner.query<T>(text, values)).rows;
  }

  describe('the role list', () => {
    it('covers exactly the nine runtime roles that the pools open', () => {
      expect([...ROLES].sort()).toEqual([...DB_RUNTIME_ROLES].sort());
      expect(Object.keys(ROLE_POOL_MAX).sort()).toEqual([...ROLES].sort());
    });

    it('never gives the migration owner a runtime pool', () => {
      expect(Object.keys(ROLE_POOL_MAX)).not.toContain('owner');
      expect(DB_RUNTIME_ROLES as readonly string[]).not.toContain('owner');
    });

    it('keeps every runtime role a plain role that neither owns objects nor bypasses security', async () => {
      const rows = await catalogRows<{ rolname: string; flags: string }>(
        `SELECT rolname,
                concat_ws(',',
                  CASE WHEN rolsuper THEN 'superuser' END,
                  CASE WHEN rolbypassrls THEN 'bypassrls' END,
                  CASE WHEN rolcreaterole THEN 'createrole' END,
                  CASE WHEN rolcreatedb THEN 'createdb' END) AS flags
           FROM pg_roles WHERE rolname = ANY($1)`,
        [ROLES.map((role) => `ambrosio_${role}`)],
      );
      expect(rows).toHaveLength(ROLES.length);
      expect(rows.filter((row) => row.flags !== '')).toEqual([]);
    });
  });

  describe('schema privileges', () => {
    it.each(ROLES)('%s holds USAGE on exactly the schemas that its grants need', async (role) => {
      const mismatches: string[] = [];
      for (const schema of GOVERNED_SCHEMAS) {
        const rows = await catalogRows<{ usage: boolean }>(
          'SELECT has_schema_privilege($1, $2, $3) AS usage',
          [`ambrosio_${role}`, schema, 'USAGE'],
        );
        const expected = SCHEMA_USAGE[schema]?.includes(role) ?? false;
        if (rows[0]?.usage !== expected) {
          mismatches.push(`${role} USAGE on ${schema}: expected ${expected}`);
        }
      }
      expect(mismatches).toEqual([]);
    });

    it('lets every role that holds a grant in a governed schema use that schema', () => {
      const missing: string[] = [];
      for (const cell of matrix.cells) {
        const schema = cell.relation.split('.')[0] ?? '';
        if (cell.expected === '42501' || schema === 'public') continue;
        if (!SCHEMA_USAGE[schema]?.includes(cell.role)) {
          missing.push(`${cell.role} is granted ${cell.relation} but has no USAGE on ${schema}`);
        }
      }
      expect([...new Set(missing)]).toEqual([]);
    });

    it('lets no role create objects in any schema', async () => {
      const rows = await catalogRows<{ role: string; schema: string }>(
        `SELECT r AS role, s AS schema
           FROM unnest($1::text[]) AS r, unnest($2::text[]) AS s
          WHERE has_schema_privilege(r, s, 'CREATE')`,
        [ROLES.map((role) => `ambrosio_${role}`), ['public', ...GOVERNED_SCHEMAS]],
      );
      expect(rows).toEqual([]);
    });
  });

  describe('relation privileges', () => {
    it('has an explicit rule for every table and view of work, brain, eval and collab', () => {
      expect(matrix.unruledRelations).toEqual([]);
    });

    it('has an allowlist entry for every view in public', () => {
      expect(matrix.unknownPublicViews).toEqual([]);
    });

    it('names no table in the expected grants that the database no longer has', async () => {
      const rows = await catalogRows<{ relation: string }>(
        `SELECT n.nspname || '.' || c.relname AS relation
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = ANY($1) AND c.relkind IN ('r', 'p', 'v', 'm')`,
        [['public', ...GOVERNED_SCHEMAS]],
      );
      const present = new Set(rows.map((row) => row.relation));
      const named = [
        ...Object.keys(RELATION_RULES),
        ...Object.keys(GOVERNED_VIEW_READERS),
        ...Object.keys(PUBLIC_RULES),
        ...SQL_ALLOWLIST_VIEWS,
      ];
      expect(named.filter((relation) => !present.has(relation))).toEqual([]);
    });

    it('lists only columns that exist in the expected column grants', async () => {
      const rows = await catalogRows<ColumnRow>(
        `SELECT n.nspname || '.' || c.relname AS relation, a.attname AS column_name
           FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = ANY($1) AND a.attnum > 0 AND NOT a.attisdropped`,
        [['public', ...GOVERNED_SCHEMAS]],
      );
      const present = new Set(rows.map((row) => `${row.relation}.${row.column_name}`));
      const unknown: string[] = [];
      for (const [relation, rule] of [
        ...Object.entries(RELATION_RULES),
        ...Object.entries(PUBLIC_RULES),
      ]) {
        for (const [role, grant] of Object.entries(rule.update ?? {})) {
          if (!Array.isArray(grant)) continue;
          for (const column of grant) {
            if (!present.has(`${relation}.${column}`))
              unknown.push(`${role}: ${relation}.${column}`);
          }
        }
      }
      expect(unknown).toEqual([]);
    });

    it.each(ROLES)(
      '%s holds exactly the table and view privileges of the expected grants',
      async (role) => {
        const own = matrix.cells.filter((cell) => cell.role === role);
        expect(own.length).toBeGreaterThan(0);
        const mismatches: string[] = [];
        for (const cell of own) {
          const observed = await attempt(session(role), cell.statement, cell.fixture);
          if (!matches(cell.expected, observed)) {
            const column = cell.column === undefined ? '' : `(${cell.column})`;
            mismatches.push(
              `${role} ${cell.privilege}${column} on ${cell.relation}: expected ${cell.expected}, observed ${observed}`,
            );
          }
        }
        expect(mismatches).toEqual([]);
      },
      120_000,
    );

    it('gives views no write, TRUNCATE, REFERENCES or TRIGGER privilege to any role', async () => {
      const rows = await catalogRows<{ role: string; relation: string; privilege: string }>(
        `SELECT r AS role, v AS relation, p AS privilege
           FROM unnest($1::text[]) AS r, unnest($2::text[]) AS v,
                unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) AS p
          WHERE has_table_privilege(r, v, p)`,
        [ROLES.map((role) => `ambrosio_${role}`), matrix.viewRelations],
      );
      expect(rows).toEqual([]);
    });

    it('gives no role TRUNCATE, REFERENCES or TRIGGER on any table', async () => {
      const rows = await catalogRows<{ role: string; relation: string; privilege: string }>(
        `SELECT r AS role, n.nspname || '.' || c.relname AS relation, p AS privilege
           FROM unnest($1::text[]) AS r, pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace,
                unnest(ARRAY['TRUNCATE', 'REFERENCES', 'TRIGGER']) AS p
          WHERE n.nspname = ANY($2) AND c.relkind IN ('r', 'p') AND has_table_privilege(r, c.oid, p)`,
        [ROLES.map((role) => `ambrosio_${role}`), ['public', ...GOVERNED_SCHEMAS]],
      );
      expect(rows).toEqual([]);
    });

    it('gives no role any column-level privilege beyond the expected UPDATE lists', async () => {
      const rows = await catalogRows<{ role: string; relation: string; privilege: string }>(
        `SELECT DISTINCT r AS role, n.nspname || '.' || c.relname AS relation, p AS privilege
           FROM unnest($1::text[]) AS r, pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped,
                unnest(ARRAY['SELECT', 'INSERT', 'REFERENCES']) AS p
          WHERE n.nspname = ANY($2) AND c.relkind IN ('r', 'p', 'v', 'm')
            AND NOT has_table_privilege(r, c.oid, p) AND has_column_privilege(r, c.oid, a.attnum, p)`,
        [ROLES.map((role) => `ambrosio_${role}`), ['public', ...GOVERNED_SCHEMAS]],
      );
      expect(rows).toEqual([]);
    });
  });

  describe('sequences and functions', () => {
    it('grants sequence USAGE only to the roles that insert into the owning table', async () => {
      const rows = await catalogRows<{
        relation: string;
        role: string;
        usage: boolean;
        write: boolean;
      }>(
        `SELECT n.nspname || '.' || c.relname AS relation, r AS role,
                has_sequence_privilege(r, c.oid, 'USAGE') AS usage,
                has_sequence_privilege(r, c.oid, 'UPDATE') AS write
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, unnest($1::text[]) AS r
          WHERE n.nspname = ANY($2) AND c.relkind = 'S'`,
        [ROLES.map((role) => `ambrosio_${role}`), [...GOVERNED_SCHEMAS]],
      );
      const governed = new Set(rows.map((row) => row.relation));
      expect([...governed].sort()).toEqual(Object.keys(SEQUENCE_USAGE).sort());
      const mismatches: string[] = [];
      for (const row of rows) {
        const role = row.role.replace('ambrosio_', '');
        const expected = SEQUENCE_USAGE[row.relation]?.includes(role as MatrixRole) ?? false;
        if (row.usage !== expected) mismatches.push(`${role} USAGE on ${row.relation}`);
        if (row.write) mismatches.push(`${role} may set ${row.relation} directly`);
      }
      expect(mismatches).toEqual([]);
    });

    it('grants EXECUTE on every function of the governed schemas to exactly the listed roles', async () => {
      const rows = await catalogRows<{ name: string; role: string; allowed: boolean }>(
        `SELECT n.nspname || '.' || p.proname AS name, r AS role,
                has_function_privilege(r, p.oid, 'EXECUTE') AS allowed
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace,
                unnest($1::text[]) AS r
          WHERE n.nspname = ANY($2) AND p.prokind IN ('f', 'p')`,
        [[...ROLES.map((role) => `ambrosio_${role}`), 'public'], [...GOVERNED_SCHEMAS]],
      );
      const governed = new Set(rows.map((row) => row.name));
      expect([...governed].sort()).toEqual(Object.keys(FUNCTION_EXECUTE).sort());
      const mismatches: string[] = [];
      for (const row of rows) {
        const role = row.role.replace('ambrosio_', '');
        const expected =
          role !== 'public' && (FUNCTION_EXECUTE[row.name]?.includes(role as MatrixRole) ?? false);
        if (row.allowed !== expected) {
          mismatches.push(`${role} EXECUTE on ${row.name}: expected ${expected}`);
        }
      }
      expect(mismatches).toEqual([]);
    });
  });

  const behaviours: readonly Behaviour[] = [
    {
      title: 'ingest cannot write durable knowledge',
      role: 'ingest',
      statement: 'INSERT INTO brain.knowledge_unit DEFAULT VALUES',
      expected: '42501',
    },
    {
      title: 'dream cannot write durable knowledge',
      role: 'dream',
      statement: 'INSERT INTO brain.ku_revision DEFAULT VALUES',
      expected: '42501',
    },
    {
      title: 'review inserts into the brain content tables',
      role: 'review',
      statement: 'INSERT INTO brain.knowledge_unit DEFAULT VALUES',
      expected: 'allow',
    },
    {
      title: 'review appends knowledge revisions',
      role: 'review',
      statement: 'INSERT INTO brain.ku_revision DEFAULT VALUES',
      expected: 'allow',
    },
    {
      title: 'review cannot delete a knowledge unit',
      role: 'review',
      statement: 'DELETE FROM brain.knowledge_unit WHERE false',
      expected: '42501',
    },
    {
      title: 'review cannot delete a knowledge revision',
      role: 'review',
      statement: 'DELETE FROM brain.ku_revision WHERE false',
      expected: '42501',
    },
    {
      title: 'review cannot update a knowledge unit column outside its granted list',
      role: 'review',
      statement: 'UPDATE brain.knowledge_unit SET "key" = DEFAULT WHERE false',
      expected: '42501',
    },
    {
      title: 'review updates the confidence of a knowledge unit',
      role: 'review',
      statement: 'UPDATE brain.knowledge_unit SET confidence = DEFAULT WHERE false',
      expected: 'allow',
    },
    {
      title: 'meta updates the verification time of a knowledge unit',
      role: 'meta',
      statement: 'UPDATE brain.knowledge_unit SET last_verified_at = DEFAULT WHERE false',
      expected: 'allow',
    },
    {
      title: 'meta cannot update the effective classification of a knowledge unit',
      role: 'meta',
      statement: 'UPDATE brain.knowledge_unit SET effective_classification = DEFAULT WHERE false',
      expected: '42501',
    },
    {
      title: 'meta cannot insert a knowledge unit',
      role: 'meta',
      statement: 'INSERT INTO brain.knowledge_unit DEFAULT VALUES',
      expected: '42501',
    },
    {
      title: 'a granted gate verdict rewrite is rejected by the changeset trigger',
      role: 'review',
      statement: "UPDATE brain.changeset SET gate_verdict = 'quality_block'",
      fixture: CHANGESET_FIXTURE,
      expected: 'trigger-error',
    },
    ...ROLES.map((role): Behaviour => ({
      title: `${role} cannot update a knowledge revision`,
      role,
      statement: 'UPDATE brain.ku_revision SET body = DEFAULT WHERE false',
      expected: '42501',
    })),
    ...ROLES.map((role): Behaviour => ({
      title: `${role} cannot rewrite the content hash of a source`,
      role,
      statement: 'UPDATE work.source SET content_hash = DEFAULT WHERE false',
      expected: '42501',
    })),
    ...ROLES.map((role): Behaviour => ({
      title: role === 'privacy' ? 'privacy deletes sources' : `${role} cannot delete a source`,
      role,
      statement: 'DELETE FROM work.source WHERE false',
      expected: role === 'privacy' ? 'allow' : '42501',
    })),
    ...ROLES.map((role): Behaviour => ({
      title: role === 'eval' ? 'eval reads evaluation runs' : `${role} cannot read evaluation runs`,
      role,
      statement: 'SELECT 1 FROM eval.run WHERE false',
      expected: role === 'eval' ? 'allow' : '42501',
    })),
    {
      title: 'dream marks a source as consolidated',
      role: 'dream',
      statement: 'UPDATE work.source SET consolidated_at = DEFAULT WHERE false',
      expected: 'allow',
    },
    {
      title: 'review locks and updates the status of an approval',
      role: 'review',
      statement: 'SELECT id FROM public.approval WHERE false FOR UPDATE',
      expected: 'allow',
    },
    {
      title: 'review marks an approval as used',
      role: 'review',
      statement:
        'UPDATE public.approval SET status = DEFAULT, used_at = DEFAULT, updated_at = DEFAULT WHERE false',
      expected: 'allow',
    },
    {
      title: 'review cannot change the payload hash of an approval',
      role: 'review',
      statement: 'UPDATE public.approval SET payload_hash = DEFAULT WHERE false',
      expected: '42501',
    },
    {
      title: 'review cannot delete an approval',
      role: 'review',
      statement: 'DELETE FROM public.approval WHERE false',
      expected: '42501',
    },
    {
      title: 'review appends events',
      role: 'review',
      statement: 'INSERT INTO public.event DEFAULT VALUES',
      expected: 'allow',
    },
    {
      title: 'review inserts proposals',
      role: 'review',
      statement: 'INSERT INTO work.proposal DEFAULT VALUES',
      expected: 'allow',
    },
    {
      title: 'review updates the decision columns of a proposal',
      role: 'review',
      statement:
        'UPDATE work.proposal SET status = DEFAULT, decided_by = DEFAULT, decided_at = DEFAULT WHERE false',
      expected: 'allow',
    },
    {
      title: 'review cannot change the payload of a proposal',
      role: 'review',
      statement: 'UPDATE work.proposal SET payload = DEFAULT WHERE false',
      expected: '42501',
    },
    {
      title: 'app inserts proposals',
      role: 'app',
      statement: 'INSERT INTO work.proposal DEFAULT VALUES',
      expected: 'allow',
    },
    {
      title: 'app cannot update a proposal',
      role: 'app',
      statement: 'UPDATE work.proposal SET status = DEFAULT WHERE false',
      expected: '42501',
    },
    {
      title: 'app cannot delete a proposal',
      role: 'app',
      statement: 'DELETE FROM work.proposal WHERE false',
      expected: '42501',
    },
    {
      title: 'app cannot update an event',
      role: 'app',
      statement: 'UPDATE public.event SET payload = DEFAULT WHERE false',
      expected: '42501',
    },
    {
      title: 'sql_ro cannot insert into an application table',
      role: 'sql_ro',
      statement: 'INSERT INTO public.job DEFAULT VALUES',
      expected: '42501',
    },
    {
      title: 'sql_ro cannot insert into an event',
      role: 'sql_ro',
      statement: 'INSERT INTO public.event DEFAULT VALUES',
      expected: '42501',
    },
    {
      title: 'sql_ro cannot insert into a source',
      role: 'sql_ro',
      statement: 'INSERT INTO work.source DEFAULT VALUES',
      expected: '42501',
    },
    {
      title: 'sql_ro reads an allowlisted view',
      role: 'sql_ro',
      statement: 'SELECT 1 FROM public.sql_ro_work_items WHERE false',
      expected: 'allow',
    },
    {
      title: 'sql_ro cannot read the table behind an allowlisted view',
      role: 'sql_ro',
      statement: 'SELECT 1 FROM public.work_item WHERE false',
      expected: '42501',
    },
    {
      title: 'sql_ro cannot read knowledge units directly',
      role: 'sql_ro',
      statement: 'SELECT 1 FROM brain.knowledge_unit WHERE false',
      expected: '42501',
    },
    {
      title: 'sql_ro cannot read the settings table',
      role: 'sql_ro',
      statement: 'SELECT 1 FROM public.setting WHERE false',
      expected: '42501',
    },
    ...(['sql_ro', 'app'] as const).map((role): Behaviour => ({
      title: `${role} cannot call the unrestricted visible-units function`,
      role,
      statement: 'SELECT * FROM brain.visible_units(0)',
      expected: '42501',
    })),
    ...(['sql_ro', 'app'] as const).flatMap((role) =>
      (['units', 'revisions', 'evidence', 'relations'] as const).map((name): Behaviour => ({
        title: `${role} calls the restricted visible-${name} function`,
        role,
        statement: `SELECT * FROM brain.sql_visible_${name}(0)`,
        expected: 'allow',
      })),
    ),
    {
      title: 'app has no write on a brain table',
      role: 'app',
      statement: 'UPDATE brain.knowledge_unit SET confidence = DEFAULT WHERE false',
      expected: '42501',
    },
  ];

  describe('behaviours', () => {
    it.each(behaviours)('$title', async ({ role, statement, expected, fixture }) => {
      const observed = await attempt(session(role), statement, fixture);
      expect(matches(expected, observed), `${role}: ${statement} observed ${observed}`).toBe(true);
    });

    it('gives the application role no write privilege on any brain table', async () => {
      const brainTables = await catalogRows<{ relation: string; first_column: string }>(
        `SELECT n.nspname || '.' || c.relname AS relation,
                (array_agg(a.attname ORDER BY a.attnum))[1] AS first_column
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          WHERE n.nspname = 'brain' AND c.relkind IN ('r', 'p')
          GROUP BY 1`,
        [],
      );
      expect(brainTables.length).toBeGreaterThan(0);
      const writable: string[] = [];
      for (const { relation, first_column: column } of brainTables) {
        for (const privilege of ['insert', 'update', 'delete'] as const) {
          const outcome = await attempt(
            session('app'),
            statementFor(privilege, relation, column),
            undefined,
          );
          if (outcome !== '42501') writable.push(`${privilege} on ${relation}`);
        }
      }
      expect(writable).toEqual([]);
    });
  });
});
