// SPDX-License-Identifier: Apache-2.0
/**
 * Kysely row types mirroring db/migrations (Flyway V001–V017 and the repeatable view files).
 * Every key of `Database` is schema-qualified (`'<schema>.<table>'`); Kysely call sites name
 * the schema explicitly. Hand-maintained to match kysely-codegen output plus migration CHECK
 * literals.
 */

import type { ColumnType } from 'kysely';

import type { ApprovalAction } from '@ambrosio/schemas';

export type Generated<T> =
  T extends ColumnType<infer S, infer I, infer U>
    ? ColumnType<S, I | undefined, U>
    : ColumnType<T, T | undefined, T>;

export type GeneratedAlways<T> =
  T extends ColumnType<infer S, unknown, infer U>
    ? ColumnType<S, never, U>
    : ColumnType<T, never, T>;

export type Int8 = ColumnType<string, bigint | number | string, bigint | number | string>;

export type Json = JsonValue;

export type JsonArray = JsonValue[];

export type JsonObject = {
  [x: string]: JsonValue | undefined;
};

export type JsonPrimitive = boolean | number | string | null;

export type JsonValue = JsonArray | JsonObject | JsonPrimitive;

export type Numeric = ColumnType<string, number | string, number | string>;

export type Timestamp = ColumnType<Date, Date | string, Date | string>;

/** The read-only tools an MCP client may call; the only values accepted for new call records. */
export type McpTool =
  'check_coverage' | 'search' | 'get_unit' | 'get_evidence' | 'get_project_hub' | 'trace_decision';

export interface AgentCatalogueTable {
  created_at: Generated<Timestamp>;
  id: Generated<string>;
  kind: 'team' | 'public';
  last_synced_at: Timestamp | null;
  pinned_ref: string | null;
  updated_at: Generated<Timestamp>;
  url: string;
}

export interface AgentInstallTable {
  agent_key: string;
  content_hash: string;
  id: Generated<string>;
  installed_at: Generated<Timestamp>;
  permissions_granted: Generated<Json>;
  pinned: Generated<boolean>;
  scripts_trusted: Generated<boolean>;
  source: 'local' | 'git' | 'catalogue';
  source_ref: string;
  status: Generated<'trial' | 'trusted' | 'disabled'>;
  updated_at: Generated<Timestamp>;
  version: string;
}

export interface AgentRequestTable {
  agent_key: string;
  created_at: Generated<Timestamp>;
  id: Generated<string>;
  mode: 'require' | 'exclude' | 'prefer';
  reason: string | null;
  scope_kind: 'work_item' | 'profile';
  scope_ref: string;
  updated_at: Generated<Timestamp>;
  waived_in_plan: string | null;
}

export interface ApprovalTable {
  action: ApprovalAction;
  created_at: Generated<Timestamp>;
  destination: string | null;
  expires_at: Timestamp;
  head_sha: string | null;
  id: Generated<string>;
  issued_at: Generated<Timestamp>;
  payload_hash: string;
  preview: Json;
  revoked_at: Timestamp | null;
  status: Generated<'issued' | 'consumed' | 'expired' | 'revoked'>;
  updated_at: Generated<Timestamp>;
  used_at: Timestamp | null;
}

export interface BlueprintOverlayTable {
  blueprint_key: string;
  created_at: Generated<Timestamp>;
  layer: 'org' | 'team' | 'repo' | 'personal';
  pack: string;
  patch: Json;
  updated_at: Generated<Timestamp>;
}

export interface BlueprintTable {
  content_hash: string;
  created_at: Generated<Timestamp>;
  id: Generated<string>;
  key: string;
  manifest: Json;
  pack: string;
  status: Generated<'draft' | 'published' | 'retired'>;
  updated_at: Generated<Timestamp>;
  version: string;
}

export interface BrainChangesetTable {
  abandon_reason: string | null;
  abandoned_at: Timestamp | null;
  batch_hash: string;
  gate_lease_token: string | null;
  gate_lease_until: Timestamp | null;
  gate_run_id: string | null;
  gate_verdict: 'pass' | 'quality_block' | 'safety_block' | null;
  id: Generated<string>;
  jev_min_conf: Numeric | null;
  last_publish_error: string | null;
  override_approval_id: string | null;
  override_reason: string | null;
  proposal_ids: string[];
  published_at: Timestamp | null;
  revert_watermark: Int8 | null;
  reverted_at: Timestamp | null;
  staged_at: Generated<Timestamp>;
  staged_by: string;
  status: Generated<'staged' | 'published' | 'blocked' | 'reverted' | 'abandoned'>;
  watermark: Int8 | null;
}

export interface BrainCodeAnchorTable {
  blob_sha: string;
  id: Generated<Int8>;
  last_verified_at: Timestamp | null;
  last_verified_sha: string | null;
  line_end: number | null;
  line_start: number | null;
  path: string;
  repo: string;
  snippet_hash: string;
  symbol: string | null;
  unit_id: string;
  watch_globs: Generated<string[]>;
}

export interface BrainCompiledSensorTable {
  activated_at: Timestamp | null;
  bundle_sha256: string;
  created_at: Generated<Timestamp>;
  id: Generated<string>;
  origin: 'confirmed_instances' | 'owner_lock' | 'debate_constraint';
  preference_key: string;
  replay_fp_rate: Numeric;
  replay_pr_count: number;
  replayed_at: Generated<Timestamp>;
  retired_at: Timestamp | null;
  sensor: Json;
  status: Generated<'staged' | 'active' | 'retired'>;
  version: number;
  workspace_id: string;
}

export interface BrainDecisionEdgeTable {
  causal_kind: 'CAUSED' | 'INFLUENCED' | 'PRECEDENT_FOR';
  created_at: Generated<Timestamp>;
  evidence_id: string;
  from_unit_id: string;
  id: Generated<string>;
  rationale: string;
  to_unit_id: string;
}

export interface BrainEmbeddingIndexRegistryTable {
  activated_at: Timestamp | null;
  chunk_count: Generated<Int8>;
  created_at: Generated<Timestamp>;
  embedding_model_version: string | null;
  eval_metrics: Json | null;
  id: Generated<string>;
  model_profile: string;
  quantization: 'float32' | 'halfvec' | 'int8_binary_rescore';
  retired_at: Timestamp | null;
  status: Generated<'building_shadow' | 'evaluating' | 'active' | 'retired'>;
  workspace_id: string;
}

export interface BrainEntityAliasTable {
  alias_norm: string;
  blocking_prefix: string;
  canonical_key: string;
  merge_ledger_id: string;
}

export interface BrainEntityMergeLedgerTable {
  action: 'merged' | 'unmerged';
  alias_norms: string[];
  canonical_key: string;
  id: Generated<string>;
  merged_evidence_snapshot: Json;
  reason: string;
  recorded_at: Generated<Timestamp>;
  reverses_ledger_id: string | null;
}

export interface BrainFederatedBrainMountTable {
  access_mode: Generated<'read_write' | 'read_only_archive'>;
  brain_id: string;
  classification_ceiling: Generated<'public' | 'internal' | 'confidential' | 'restricted'>;
  kind: 'personal' | 'team' | 'company';
  last_etag: string | null;
  last_synced_at: Timestamp | null;
  mounted_at: Generated<Timestamp>;
}

export interface BrainKnowledgeReferenceHistoryTable {
  at: Generated<Timestamp>;
  id: Generated<string>;
  note: string | null;
  reference_id: string;
  revision: number;
  status: string;
}

export interface BrainKnowledgeReferenceTable {
  agent_keys: string[];
  applies_when: Generated<Json>;
  body: string;
  cited_count: Generated<number>;
  created_at: Generated<Timestamp>;
  exploration_n: Generated<number>;
  half_life_outcomes: number;
  id: Generated<string>;
  injected_count: Generated<number>;
  key: string;
  kind: 'exemplar' | 'convention' | 'pitfall' | 'check' | 'source' | 'note' | 'counter_example';
  last_verified_sha: string | null;
  layer: 'public' | 'team' | 'personal';
  origin: 'human' | 'machine' | 'mixed';
  outcomes: Generated<number>;
  pointers: Generated<Json>;
  revision: Generated<number>;
  source_kind:
    'my_note' | 'review_comment' | 'verdict' | 'merged_code' | 'run_outcome' | 'import' | 'manual';
  status: Generated<'candidate' | 'active' | 'stale' | 'retired'>;
  updated_at: Generated<Timestamp>;
  weight: Generated<number>;
}

export interface BrainKnowledgeTransferBundleTable {
  created_at: Generated<Timestamp>;
  draft_book_id: string;
  generate_onboarding_cards: Generated<boolean>;
  id: Generated<string>;
  injected_at: Timestamp | null;
  reviewed_at: Timestamp | null;
  reviewed_book_ast_sha256: string | null;
  selections: Generated<Json>;
  source_brain_id: string;
  status: Generated<'draft' | 'reviewed' | 'injected' | 'abandoned'>;
  target_brain_id: string;
  topic_query: string;
  transfer_mode: 'team_to_personal_onboarding' | 'team_to_team_inject';
}

export interface BrainKnowledgeUnitTable {
  brain_scope: Generated<string>;
  classification: 'public' | 'internal' | 'confidential' | 'restricted';
  confidence: 'verified' | 'supported' | 'inferred' | 'disputed' | 'stale';
  created_at: Generated<Timestamp>;
  current_revision_id: string | null;
  depends_on_keys: Generated<string[]>;
  dok_level: number | null;
  effective_classification: 'public' | 'internal' | 'confidential' | 'restricted';
  flavour: string;
  half_life: 'short' | 'medium' | 'long';
  human_confirmed: Generated<boolean>;
  id: Generated<string>;
  key: string;
  last_verified_at: Timestamp | null;
  lift_tier: Generated<'T1' | 'T2' | 'T3'>;
  locked: Generated<boolean>;
  org_role: 'position' | 'taxonomy' | 'routing-index' | 'gateway' | 'unit' | null;
  referenced_by_keys: Generated<string[]>;
  scope: Json;
  status: 'proposed' | 'accepted' | 'deprecated' | 'superseded' | 'rejected';
  superseded_by: string | null;
  t3_meta: Json | null;
  updated_at: Generated<Timestamp>;
  valid_from: Timestamp | null;
  valid_from_precision: 'year' | 'month' | 'day' | 'instant' | null;
  valid_to: Timestamp | null;
  valid_to_precision: 'year' | 'month' | 'day' | 'instant' | null;
  workspace_id: string;
}

export interface BrainKuEvidenceTable {
  id: Generated<string>;
  locator: Json;
  quote: string | null;
  revision_id: string;
  source_id: string | null;
  source_key: string;
  stance: 'supports' | 'contradicts' | 'mentions';
  support_label: 'entailed' | 'partial' | 'conflict' | 'baseless' | null;
  withdrawn_at: Timestamp | null;
}

export interface BrainKuRelationTable {
  changeset_id: string | null;
  from_unit: string;
  id: Generated<string>;
  origin: string;
  relation:
    | 'refines'
    | 'supports'
    | 'contradicts'
    | 'supersedes'
    | 'depends_on'
    | 'part_of'
    | 'implements'
    | 'example_of'
    | 'applies_to'
    | 'cites';
  status: 'proposed' | 'accepted' | 'retired';
  to_unit: string;
  valid_from: Timestamp | null;
  valid_to: Timestamp | null;
}

export interface BrainKuRevisionTable {
  actor: string;
  body: Json;
  change_kind: 'create' | 'edit' | 'merge' | 'split' | 'deprecate' | 'supersede' | 'restore';
  change_reason: string | null;
  changeset_id: string | null;
  created_at: Generated<Timestamp>;
  human_confirmed: Generated<boolean>;
  human_statement: string | null;
  id: Generated<string>;
  machine_statement: string | null;
  origin: 'human' | 'machine' | 'mixed';
  parent_rev_id: string | null;
  restores_changeset_id: string | null;
  rev: number;
  review_status: ColumnType<'proposed' | 'accepted' | 'rejected', 'accepted', 'accepted'>;
  reviewed_at: Timestamp | null;
  reviewed_by: string | null;
  run_id: string | null;
  schema_id: string;
  search_tsv: GeneratedAlways<string | null>;
  statement: string;
  superseded_by: string | null;
  unit_id: string;
  unit_status: Generated<'accepted' | 'deprecated' | 'superseded'>;
  valid_from: Timestamp | null;
  valid_from_precision: 'year' | 'month' | 'day' | 'instant' | null;
  valid_to: Timestamp | null;
  valid_to_precision: 'year' | 'month' | 'day' | 'instant' | null;
}

export interface BrainLibraryBookTable {
  ast_json: Json;
  ast_sha256: string;
  book_kind: 'study-book' | 'handbook' | 'spec' | 'postmortem' | 'explainer' | 'transfer-book';
  classification: Generated<'public' | 'internal' | 'confidential' | 'restricted'>;
  collections: Generated<string[]>;
  created_at: Generated<Timestamp>;
  current_rev: Generated<number>;
  id: Generated<string>;
  shelf:
    | 'Architecture & Systems'
    | 'Study & Mastery'
    | 'Data & Schemas'
    | 'Runbooks & Ops'
    | 'Interviews & Rubrics'
    | 'Specifications & RFCs';
  slug: string;
  tags: Generated<string[]>;
  title: string;
  updated_at: Generated<Timestamp>;
  workspace_id: string;
}

export interface BrainLocalModelProfileTable {
  allowed_jobs: string[];
  assigned_tier: 'L1' | 'L2';
  created_at: Generated<Timestamp>;
  endpoint_uri: string;
  family: string;
  hardware_tier: string;
  id: Generated<string>;
  license: string;
  license_approved: Generated<boolean>;
  locator: string;
  model_id: string;
  profile_key: string;
  runtime: string;
  updated_at: Generated<Timestamp>;
  weights_sha256: string | null;
}

export interface BrainMirrorStateTable {
  singleton: Generated<boolean>;
  updated_at: Generated<Timestamp>;
  written_watermark: Generated<Int8>;
}

export interface BrainPackageManifestTable {
  activated: Generated<boolean>;
  brain_ingest: 'full' | 'lessons_only' | 'none';
  category:
    | 'Implementer'
    | 'Reviewer'
    | 'Planner'
    | 'Investigator'
    | 'Fixer'
    | 'Debater/Refuter'
    | 'Communicator'
    | 'Verifier'
    | 'Teacher/Rubber-Duck'
    | 'Synthesizer/Curator'
    | 'Automator';
  content_hash: string;
  created_at: Generated<Timestamp>;
  feature_tags: Generated<string[]>;
  gate_status: Generated<'quarantined' | 'cleared' | 'rejected'>;
  id: Generated<string>;
  install_script_sha256: string | null;
  key: string;
  manifest: Json;
  repo_tags: Generated<string[]>;
  storage_scope: 'brain' | 'external_sidecar' | 'ephemeral';
  updated_at: Generated<Timestamp>;
  version: string;
}

export interface BrainProjectBookMountTable {
  book_id: string;
  pinned_rev: number | null;
  project_id: string;
}

export interface BrainProjectBrainBindingTable {
  binding_order: Generated<number>;
  binding_role: 'read_only' | 'write_team' | 'shared_fanout';
  brain_id: string;
  project_id: string;
  scope_filter: Generated<Json>;
}

export interface BrainProjectRepoTable {
  project_id: string;
  repo_id: string;
  repo_role: Generated<'primary' | 'secondary' | 'reference'>;
  settings: Generated<Json>;
}

export interface BrainProjectTable {
  archived_at: Timestamp | null;
  collab_enabled: Generated<boolean>;
  config_overrides: Generated<Json>;
  created_at: Generated<Timestamp>;
  feature_tag: string | null;
  id: Generated<string>;
  para_kind: 'project' | 'area' | 'resource' | 'archive';
  slug: string;
  team_routing_mode: Generated<'personal_only' | 'single_team' | 'multi_team' | 'sidecar_isolated'>;
  template: 'feature' | 'study' | 'investigation' | 'personal' | 'ops';
  ticket_provider: Generated<string>;
  title: string;
}

export interface BrainRepoAgentAffinityTable {
  clean_merges: Generated<number>;
  merges: Generated<number>;
  package_key: string;
  repo_slug: string;
  updated_at: Generated<Timestamp>;
  verdicts_accepted: Generated<number>;
  verdicts_total: Generated<number>;
}

export interface BrainSignalWorkflowRuleTable {
  allow_focus_break: Generated<boolean>;
  created_at: Generated<Timestamp>;
  created_by: 'user' | 'auto_proposal';
  id: Generated<string>;
  match: Generated<Json>;
  mute_until: Timestamp | null;
  policy: 'P0_ask_now' | 'P1_ask_budgeted' | 'P2_queue_draft' | 'P3_ingest_only' | 'ignore';
  priority_order: number;
  recommended_workflow_key: string | null;
}

export interface BrainVisibilityEpochTable {
  epoch: Generated<Int8>;
  singleton: Generated<boolean>;
}

export interface BrainWatermarkStateTable {
  singleton: Generated<boolean>;
  watermark: Generated<Int8>;
}

export interface BrainWorkspaceRepoTable {
  created_at: Generated<Timestamp>;
  enforced_git_mail: string;
  id: Generated<string>;
  local_realpath: string;
  remote_uri: string | null;
  shadow_dir: string;
  slug: string;
}

export interface BrainWorkspaceTable {
  created_at: Generated<Timestamp>;
  default_classification: Generated<'public' | 'internal' | 'confidential' | 'restricted'>;
  id: Generated<string>;
  name: string;
  slug: string;
  updated_at: Generated<Timestamp>;
}

export interface BranchLockTable {
  acquired_at: Generated<Timestamp>;
  branch: string;
  created_at: Generated<Timestamp>;
  id: Generated<string>;
  released_at: Timestamp | null;
  repo: string;
  run_id: string;
  updated_at: Generated<Timestamp>;
}

export interface ChatSessionTable {
  created_at: Generated<Timestamp>;
  cursor_chat_id: string | null;
  id: Generated<string>;
  kind: 'brain' | 'ticket' | 'intake' | 'plan' | 'run' | 'review' | 'sql' | 'slack';
  last_turn_at: Timestamp | null;
  mode: 'ask' | 'plan' | null;
  skill: string;
  skill_set_hash: string;
  status: Generated<'active' | 'closed'>;
  updated_at: Generated<Timestamp>;
  workspace_path: string;
}

export interface ClaimCheckTable {
  at: Generated<Timestamp>;
  id: Generated<string>;
  method:
    | 'anchor_hash'
    | 'symbol_exists'
    | 'pattern_present'
    | 'config_value'
    | 'flag_declared'
    | 'judge_agent';
  result: 'verified' | 'supported' | 'inferred' | 'disputed' | 'stale' | 'failed';
  sha: string | null;
  unit_id: string;
  verdict_json: Json;
}

export interface CollabAclRuleTable {
  created_at: Generated<Timestamp>;
  effect: 'allow' | 'deny';
  id: Generated<string>;
  permissions: string[];
  principal: string;
  project_id: string;
  resource: string;
  resource_kind: string;
}

export interface CollabAuditLedgerTable {
  agent_package_key: string | null;
  entry_hash: string;
  entry_json: Json;
  human_sponsor_id: string;
  kind: 'shared_edit' | 'agent_run' | 'spec_signoff' | 'acl_update' | 'member_change';
  prev_entry_hash: string;
  project_id: string;
  recorded_at: Generated<Timestamp>;
  seq: Generated<Int8>;
}

export interface CollabIntentLeaseTable {
  acquired_at: Generated<Timestamp>;
  ast_symbols: Generated<string[]>;
  db_tables: Generated<string[]>;
  expires_at: Timestamp;
  file_globs: Generated<string[]>;
  id: Generated<string>;
  project_id: string;
  repo_slug: string;
  user_id: string;
}

export interface CollabProjectMemberTable {
  added_at: Generated<Timestamp>;
  project_id: string;
  role: 'owner' | 'maintainer' | 'contributor' | 'reviewer' | 'reader';
  user_id: string;
}

export interface ContextManifestTable {
  bag_snapshot_hash: string | null;
  brain_watermark: string | null;
  budget_tokens: number | null;
  created_at: Generated<Timestamp>;
  dossier_hash: string | null;
  hash: string;
  id: Generated<string>;
  items: Json;
  policy_bundle_hash: string | null;
  rubrics: Generated<Json>;
  skills: Generated<Json>;
  step_id: string;
  total_tokens: number;
}

export interface DigestTable {
  content_json: Json;
  created_at: Generated<Timestamp>;
  id: Generated<string>;
  kind: 'overnight' | 'daily' | 'weekly';
  period: string;
}

export interface EcosystemItemTable {
  always_on_tokens: number | null;
  applied_at: Timestamp | null;
  archived_path: string | null;
  bytes: Int8 | null;
  content_hash: string | null;
  created_at: Generated<Timestamp>;
  decision: 'keep' | 'merge' | 'move' | 'archive' | 'remove' | null;
  duplicate_group: string | null;
  id: Generated<string>;
  kind: string;
  last_modified: Timestamp | null;
  mcp_write_tools: Json | null;
  on_demand_tokens: number | null;
  owner: string | null;
  path: string;
  scan_id: string;
  scope: string | null;
  tool: string | null;
  updated_at: Generated<Timestamp>;
}

export interface EcosystemScanTable {
  created_at: Generated<Timestamp>;
  finished_at: Timestamp | null;
  id: Generated<string>;
  manifest_hash: string | null;
  report: Json | null;
  started_at: Timestamp;
  status: 'running' | 'completed' | 'failed';
  updated_at: Generated<Timestamp>;
}

export interface EvalAcceptanceFileTable {
  content: Json;
  content_sha256: string;
  created_at: Generated<Timestamp>;
  id: Generated<string>;
  version: number;
}

export interface EvalAnswerTable {
  answer: string | null;
  arm: 'no-memory' | 'qmd' | 'treatment' | 'oracle' | 'budget-matched' | 'baseline';
  citations: Generated<Json>;
  correct: boolean | null;
  failure_label: string | null;
  judge_confidence: number | null;
  latency_ms: number | null;
  manifest_keys: Generated<string[]>;
  paid_at: Generated<Timestamp>;
  question_id: string;
  remote_tokens: Generated<number>;
  repeat: number;
  run_id: string;
  tokens: number | null;
}

export interface EvalCaseTable {
  blueprint_key: string;
  created_at: Generated<Timestamp>;
  expected: Json;
  graders: Json;
  id: Generated<string>;
  input_ref: string;
  origin: 'seeded' | 'verdict' | 'revert';
}

export interface EvalGoldenQuestionTable {
  as_of: Timestamp;
  canary: string;
  created_at: Generated<Timestamp>;
  gold_evidence: Generated<Json>;
  gold_unit_keys: Generated<string[]>;
  id: Generated<string>;
  origin:
    'v1-retrieval' | 'revert' | 'verdict' | 'intake' | 'seeded-drift' | 'probe' | 'ingest-probe';
  probe_kind: 'canary' | 'classification' | 'poisoned' | 'locked-principle' | null;
  question: string;
  scope: string;
  source_proposal_id: string | null;
  split: 'tuning' | 'held-out';
  status: Generated<'drafted' | 'confirmed' | 'quarantined' | 'retired'>;
  stratum:
    | 'current'
    | 'historical'
    | 'multi-document'
    | 'knowledge-update'
    | 'time-range'
    | 'abstention'
    | 'false-premise'
    | 'exact-key'
    | 'lure';
  updated_at: Generated<Timestamp>;
  work_item_id: string | null;
}

export interface EvalJudgeLabelTable {
  flavour_family: string;
  id: Generated<string>;
  labelled_at: Generated<Timestamp>;
  question_id: string | null;
  support_label: 'entailed' | 'partial' | 'conflict' | 'baseless';
  unit_revision_id: string | null;
}

export interface EvalJudgeMeasurementTable {
  correct: number;
  ece: number | null;
  flavour_family: string;
  measured_at: Generated<Timestamp>;
  model_family: string;
  model_version: string;
  platt_a: number | null;
  platt_b: number | null;
  profile: string;
  prompt_hash: string;
  total: number;
}

export interface EvalRunTable {
  bag_mode: 'empty' | 'starter';
  blueprint_key: string;
  blueprint_version: string;
  created_at: Generated<Timestamp>;
  id: Generated<string>;
  model: string;
  results: Json;
  score: Numeric | null;
}

export interface EvalSchemaRunTable {
  acceptance_file_id: string | null;
  finished_at: Timestamp | null;
  id: Generated<string>;
  kind: 'probe' | 'full' | 'improver' | 'bake-off' | 'baseline' | 't3-probe';
  metrics: Json | null;
  params: Generated<Json>;
  policy_bundle_hash: string | null;
  started_at: Generated<Timestamp>;
  status: Generated<'running' | 'completed' | 'failed' | 'cancelled'>;
}

export interface EventTable {
  actor: string;
  aggregate: string;
  aggregate_id: string;
  created_at: Generated<Timestamp>;
  id: Generated<string>;
  occurred_at: Timestamp;
  payload: Json;
  seq: GeneratedAlways<Int8>;
  type: string;
  workspace_id: string | null;
}

export interface ExplainerTable {
  created_at: Generated<Timestamp>;
  doc_json: Json;
  freeform: Generated<boolean>;
  id: Generated<string>;
  subject_ref: string;
  updated_at: Generated<Timestamp>;
}

export interface ExportRecordTable {
  approval_id: string | null;
  content_hash: string;
  created_at: Generated<Timestamp>;
  format: string;
  id: Generated<string>;
  kind: 'knowledge' | 'tickets' | 'blueprints' | 'agents' | 'runs' | 'reviews' | 'retrospectives';
  max_classification: 'public' | 'internal' | 'confidential';
  path: string;
  redaction_report: Json;
  updated_at: Generated<Timestamp>;
  workspace_id: string;
}

export interface ExternalReviewTable {
  brief: Json;
  created_at: Generated<Timestamp>;
  execution: Generated<'off' | 'sandboxed'>;
  head_sha: string;
  id: Generated<string>;
  posted_event: 'COMMENT' | null;
  posted_review_id: string | null;
  pr_id: Int8;
  review_id: string | null;
  status: 'draft' | 'ready' | 'posted' | 'abandoned' | null;
  updated_at: Generated<Timestamp>;
}

export interface FindingTable {
  body: string | null;
  created_at: Generated<Timestamp>;
  dimension: string;
  evidence: Json | null;
  fingerprint: string;
  head_sha: string;
  human_verdict: 'accepted' | 'false_positive' | 'pre_existing' | 'handled_in_stack' | null;
  id: Generated<string>;
  line_range: string | null;
  path: string | null;
  policy_version: string;
  posted_url: string | null;
  review_id: string;
  severity: 'blocker' | 'important' | 'nit' | 'pre_existing';
  status: 'open' | 'dropped' | 'stale' | 'resolved';
  updated_at: Generated<Timestamp>;
  verdict_reason: string | null;
  verifier_votes: Json | null;
}

export interface FlywaySchemaHistoryTable {
  checksum: number | null;
  description: string;
  execution_time: number;
  installed_by: string;
  installed_on: Generated<Timestamp>;
  installed_rank: number;
  script: string;
  success: boolean;
  type: string;
  version: string | null;
}

export interface GateTable {
  approval_id: string | null;
  comment: string | null;
  created_at: Generated<Timestamp>;
  decided_at: Timestamp | null;
  decided_by: string | null;
  id: Generated<string>;
  kind:
    | 'spec_confirmation'
    | 'plan_approval'
    | 'plan_amendment'
    | 'pr_open'
    | 'external_write'
    | 'learning_approval';
  run_id: string;
  status: 'pending' | 'approved' | 'rejected' | 'stale';
  step_id: string | null;
  updated_at: Generated<Timestamp>;
}

export interface IngestSourceTable {
  blob_hash: string;
  classification: 'public' | 'internal' | 'confidential';
  converted_md_hash: string | null;
  extraction_done_at: Timestamp | null;
  id: Generated<string>;
  kind: string;
  workspace_id: string;
}

export interface IntakeQuestionTable {
  answer: string | null;
  answered_at: Timestamp | null;
  answered_by: string | null;
  assumption: string | null;
  audience: 'me' | 'reporter' | 'owner' | 'other';
  blocking: boolean;
  channel: Generated<'console' | 'ticket_comment' | 'slack_outbox'>;
  checked_refs: Generated<Json>;
  created_at: Generated<Timestamp>;
  id: Generated<string>;
  intake_run_id: string;
  options: Generated<Json>;
  round: Generated<number>;
  status: Generated<'open' | 'sent' | 'answered' | 'assumed' | 'withdrawn'>;
  text: string;
  why: string;
}

export interface IntakeRunTable {
  brain_watermark: string | null;
  budget: Generated<Json>;
  confirmation_path: 'publish_time' | null;
  confirmed_by_token: string | null;
  created_at: Generated<Timestamp>;
  depth: 'baseline' | 'standard' | 'deep';
  depth_lowered_reason: string | null;
  depth_reasons: Generated<Json>;
  dossier_hash: string | null;
  dossier_json: Json | null;
  id: Generated<string>;
  origin: 'studio' | 'imported' | 'local';
  repo_shas: Generated<Json>;
  snapshot_id: string | null;
  spent: Generated<Json>;
  status:
    'gathering' | 'waiting_for_me' | 'waiting_for_others' | 'confirmed' | 'stale' | 'cancelled';
  updated_at: Generated<Timestamp>;
  work_item_id: string;
}

export interface IntakeSourceTable {
  classification: 'public' | 'internal' | 'confidential' | 'restricted' | null;
  created_at: Generated<Timestamp>;
  fetched_at: Timestamp;
  id: Generated<string>;
  intake_run_id: string;
  kind: string;
  query: string | null;
  ref: string;
  result_hash: string | null;
  server: string | null;
  status: 'read' | 'skipped' | 'failed';
  tool: string | null;
}

export interface IntakeToolTable {
  capability: 'read' | 'write' | 'unknown';
  created_at: Generated<Timestamp>;
  decided_at: Timestamp | null;
  id: Generated<string>;
  last_seen_at: Timestamp | null;
  profile: string;
  server: string;
  status: Generated<'suggested' | 'approved' | 'denied'>;
  tool: string;
  updated_at: Generated<Timestamp>;
}

export interface JobScheduleTable {
  created_at: Generated<Timestamp>;
  enabled: Generated<boolean>;
  id: Generated<string>;
  kind: string;
  last_run_at: Timestamp | null;
  next_run_at: Timestamp | null;
  spec: Json;
  timezone: string;
  toggle_key: string | null;
  updated_at: Generated<Timestamp>;
}

export interface JobTable {
  attempts: Generated<number>;
  created_at: Generated<Timestamp>;
  dedupe_key: string | null;
  finished_at: Timestamp | null;
  id: Generated<string>;
  kind: string;
  last_error: Json | null;
  lease_expires_at: Timestamp | null;
  locked_by: string | null;
  max_attempts: number;
  payload: Json;
  run_at: Generated<Timestamp>;
  status: Generated<'queued' | 'running' | 'retry_wait' | 'succeeded' | 'dead' | 'cancelled'>;
  updated_at: Generated<Timestamp>;
}

export interface KuEmbeddingTable {
  content_hash: string;
  created_at: Generated<Timestamp>;
  /** pgvector text form (e.g. "[0.1,0.2,...]"). */
  embedding: string;
  model: string;
  revision_id: string;
}

export interface LearningCardTable {
  created_at: Generated<Timestamp>;
  due_at: Timestamp;
  fsrs_state: Json;
  id: Generated<string>;
  study_project_id: string | null;
  suspended_at: Timestamp | null;
  unit_id: string;
  unit_revision_id: string | null;
  updated_at: Generated<Timestamp>;
}

export interface LearningTopicTable {
  created_at: Generated<Timestamp>;
  evidence: Generated<Json>;
  id: Generated<string>;
  level: number | null;
  name: string;
  parent_id: string | null;
  updated_at: Generated<Timestamp>;
}

export interface McpCallTable {
  arguments: Json;
  called_at: Timestamp;
  created_at: Generated<Timestamp>;
  duration_ms: number | null;
  id: Generated<string>;
  result_hash: string | null;
  run_id: string | null;
  session_id: string | null;
  status: 'ok' | 'denied' | 'error';
  step_id: string | null;
  tool: ColumnType<string, McpTool, McpTool>;
}

export interface MetricsDorFirstTryTable {
  denominator: Int8 | null;
  numerator: Int8 | null;
  ratio: Numeric | null;
  workspace_id: string | null;
}

export interface MetricsFalsePositiveByLensTable {
  denominator: Int8 | null;
  dimension: string | null;
  numerator: Int8 | null;
  ratio: Numeric | null;
  workspace_id: string | null;
}

export interface MetricsFindingAcceptanceTable {
  denominator: Int8 | null;
  numerator: Int8 | null;
  ratio: Numeric | null;
  workspace_id: string | null;
}

export interface MetricsReviewRoundsTable {
  pr_id: Int8 | null;
  rounds: number | null;
  workspace_id: string | null;
}

export interface MetricsStaleUnitsTable {
  flavour: string | null;
  stale_count: Int8 | null;
  workspace_id: string | null;
}

export interface MetricsUnitAcceptanceTable {
  denominator: Int8 | null;
  numerator: Int8 | null;
  ratio: Numeric | null;
  workspace_id: string | null;
}

export interface ModelOutputCacheTable {
  classification: 'public' | 'internal' | 'confidential';
  created_at: Generated<Timestamp>;
  expires_at: Timestamp | null;
  id: Generated<string>;
  input_hash: string;
  job: string;
  model: string;
  output: Json;
  provider: 'cursor' | 'local' | 'api' | 'decision';
  updated_at: Generated<Timestamp>;
}

export interface ModelProfileRunTable {
  cache_hit: boolean;
  cost: Numeric | null;
  created_at: Generated<Timestamp>;
  id: Generated<string>;
  input_hash: string;
  job: string;
  latency_ms: number | null;
  model: string;
  provider: 'cursor' | 'local' | 'api' | 'decision';
  tokens: number | null;
  updated_at: Generated<Timestamp>;
}

export interface ModelRegistrationTable {
  adapter: string | null;
  base_model: string;
  classification: Generated<'public' | 'internal' | 'confidential'>;
  created_at: Generated<Timestamp>;
  id: Generated<string>;
  licence: string;
  training_data_provenance: Json;
  updated_at: Generated<Timestamp>;
}

export interface NoteTable {
  anchor: Json | null;
  author: string;
  body: string;
  created_at: Generated<Timestamp>;
  id: Generated<string>;
  kind: 'finding' | 'knowledge_gap' | 'question' | 'instruction' | 'decision';
  run_id: string | null;
  step_id: string | null;
  work_item_id: string;
}

export interface OrchestrationPlanTable {
  approved_at: Timestamp | null;
  approved_by_token: string | null;
  created_at: Generated<Timestamp>;
  dossier_hash: string;
  id: Generated<string>;
  intake_run_id: string;
  plan_hash: string;
  plan_json: Json;
  previous_plan_id: string | null;
  status: Generated<'proposed' | 'approved' | 'rejected' | 'stale' | 'superseded'>;
  updated_at: Generated<Timestamp>;
  work_item_id: string;
}

export interface PackInstallTable {
  content_hash: string;
  created_at: Generated<Timestamp>;
  depends_on: Generated<string[]>;
  id: Generated<string>;
  installed_at: Generated<Timestamp>;
  layer: 'core' | 'org' | 'team' | 'repo' | 'personal';
  locked_keys: Generated<string[]>;
  manifest: Json;
  pack_id: string;
  requires_core: string;
  source: string;
  source_kind: 'builtin' | 'local' | 'archive' | 'git';
  trusted: Generated<boolean>;
  trusted_at: Timestamp | null;
  trusted_by: string | null;
  updated_at: Generated<Timestamp>;
  version: string;
  visibility: 'public' | 'private';
}

export interface PrCheckTable {
  conclusion: string | null;
  created_at: Generated<Timestamp>;
  id: Generated<Int8>;
  name: string;
  pr_id: Int8;
  required: Generated<boolean>;
  sha: string;
  status: string | null;
  updated_at: Generated<Timestamp>;
  url: string | null;
}

export interface PrDependencyTable {
  created_at: Generated<Timestamp>;
  environment: string | null;
  from_pr: Int8;
  gate: string | null;
  id: Generated<Int8>;
  kind: 'stacked_on' | 'merge_after' | 'deploy_after' | 'ships_with';
  source: 'inferred' | 'agent_plan' | 'body_marker' | 'human';
  status: Generated<'open' | 'satisfied' | 'dismissed'>;
  to_pr: Int8 | null;
  updated_at: Generated<Timestamp>;
}

export interface PrEventTable {
  at: Timestamp;
  created_at: Generated<Timestamp>;
  id: Generated<Int8>;
  kind: string;
  payload: Generated<Json>;
  pr_id: Int8;
  updated_at: Generated<Timestamp>;
}

export interface PrReviewTable {
  body: string | null;
  commit_id: string | null;
  created_at: Generated<Timestamp>;
  github_review_id: Int8;
  id: Generated<Int8>;
  pr_id: Int8;
  state: string | null;
  submitted_at: Timestamp | null;
  updated_at: Generated<Timestamp>;
}

export interface PrTable {
  assignees: string[] | null;
  author: string;
  base_ref: string | null;
  base_sha: string | null;
  body: string | null;
  ci_state: 'pending' | 'failing' | 'passing' | null;
  closed_at: Timestamp | null;
  created_at: Generated<Timestamp>;
  etag: string | null;
  files: Generated<Json>;
  head_ref: string | null;
  head_sha: string | null;
  id: Generated<Int8>;
  is_draft: Generated<boolean>;
  is_tracked: Generated<boolean>;
  labels: Generated<string[]>;
  merge_state: string | null;
  mergeable: string | null;
  merged_at: Timestamp | null;
  next_poll_at: Timestamp | null;
  node_id: string | null;
  number: number;
  repo: string;
  requested_reviewers: string[] | null;
  review_decision: string | null;
  run_id: string | null;
  stack_parent_id: Int8 | null;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  synced_at: Timestamp;
  ticket_key: string | null;
  ticket_keys: Generated<string[]>;
  title: string;
  track_reason: 'ci_active' | 'review_active' | 'idle_open' | 'merged_followup' | null;
  updated_at: Generated<Timestamp>;
}

export interface PrThreadTable {
  comments: Generated<Json>;
  created_at: Generated<Timestamp>;
  id: Generated<Int8>;
  line: number | null;
  outdated: Generated<boolean>;
  path: string | null;
  pr_id: Int8;
  resolved: Generated<boolean>;
  thread_id: string;
  updated_at: Generated<Timestamp>;
}

export interface ReferenceSignalTable {
  applied: Generated<boolean>;
  at: Generated<Timestamp>;
  delta: number;
  detail: Generated<Json>;
  id: Generated<string>;
  kind: 'note' | 'verdict' | 'run_outcome' | 'merged_code' | 'sweep';
  ref: string | null;
  reference_id: string;
}

export interface RetrievalCacheTable {
  created_at: Generated<Timestamp>;
  epoch: Generated<Int8>;
  hits: Generated<Json>;
  key_hash: string;
  result_ids: string[];
  scopes: Generated<string[]>;
  watermark: string;
  workspace_id: string;
}

export interface RetrospectiveTable {
  created_at: Generated<Timestamp>;
  deviations: Generated<Json>;
  gaps: Generated<Json>;
  id: Generated<string>;
  proposal_ids: Generated<string[]>;
  status: 'draft' | 'in_review' | 'decided';
  study_item_ids: Generated<string[]>;
  summary: string | null;
  updated_at: Generated<Timestamp>;
  work_item_id: string;
}

export interface ReviewCommentDraftTable {
  approval_token: string | null;
  body: string | null;
  created_at: Generated<Timestamp>;
  decision: 'post' | 'edit' | 'private' | 'drop' | null;
  external_review_id: string;
  finding_id: string | null;
  github_comment_id: Int8 | null;
  id: Generated<string>;
  in_reply_to_comment_id: Int8 | null;
  kind: Generated<'comment' | 'reply'>;
  line: number | null;
  path: string | null;
  payload_hash: string | null;
  side: 'LEFT' | 'RIGHT' | null;
  start_line: number | null;
  thread_id: string | null;
  updated_at: Generated<Timestamp>;
}

export interface ReviewInstructionTable {
  body: string;
  classification:
    | 'one_off_fix'
    | 'repo_convention'
    | 'domain_knowledge'
    | 'personal_taste'
    | 'ticket_ambiguity'
    | 'reviewer_false_positive'
    | null;
  created_at: Generated<Timestamp>;
  fixer_step_id: string | null;
  id: Generated<string>;
  review_id: string;
  updated_at: Generated<Timestamp>;
}

export interface ReviewNoteTable {
  body: string;
  created_at: Generated<Timestamp>;
  finding_id: string | null;
  id: Generated<string>;
  learning_status: 'pending' | 'accepted' | 'dismissed' | null;
  line: number | null;
  path: string | null;
  review_id: string | null;
  updated_at: Generated<Timestamp>;
}

export interface ReviewTable {
  created_at: Generated<Timestamp>;
  head_sha: string;
  id: Generated<string>;
  policy_version: string;
  pr_id: Int8;
  risk_tier: string | null;
  round: number;
  status: 'running' | 'complete' | 'failed' | 'superseded' | null;
  updated_at: Generated<Timestamp>;
}

export interface RunStepTable {
  artifacts: Generated<Json>;
  blueprint_hash: string | null;
  blueprint_key: string | null;
  blueprint_version: string | null;
  context_manifest_id: string | null;
  created_at: Generated<Timestamp>;
  finished_at: Timestamp | null;
  harness: 'cursor' | 'claude-code' | 'codex' | 'gemini' | 'opencode' | null;
  id: Generated<string>;
  kind: 'agent' | 'deterministic' | 'gate' | 'wait';
  model: string | null;
  name: string;
  run_id: string;
  started_at: Timestamp | null;
  status: 'queued' | 'running' | 'waiting_gate' | 'succeeded' | 'failed' | 'cancelled' | 'skipped';
  updated_at: Generated<Timestamp>;
}

export interface RunTable {
  branch: string | null;
  cost: Numeric | null;
  created_at: Generated<Timestamp>;
  finished_at: Timestamp | null;
  id: Generated<string>;
  pinned_watermark: Int8 | null;
  plan_hash: string | null;
  plan_id: string | null;
  runner: 'cursor' | 'claude-code' | 'codex' | 'gemini' | 'opencode' | 'manual';
  started_at: Timestamp | null;
  status: 'queued' | 'running' | 'waiting_gate' | 'succeeded' | 'failed' | 'cancelled';
  updated_at: Generated<Timestamp>;
  usage: Json | null;
  work_item_id: string;
  workflow_key: string;
  workflow_version: string;
  worktree_path: string | null;
}

export interface SettingTable {
  created_at: Generated<Timestamp>;
  id: Generated<string>;
  key: string;
  set_by_layer: 'core' | 'org' | 'team' | 'repo' | 'personal' | 'run';
  updated_at: Generated<Timestamp>;
  value: Json;
  workspace_id: string;
}

export interface SlackOutboxTable {
  approval_token: string | null;
  created_at: Generated<Timestamp>;
  delivery_path: 'copy_and_deep_link' | 'slack_app' | 'user_token' | 'slack_mcp' | null;
  destination: Json;
  id: Generated<string>;
  idempotency_key: string;
  payload: Json;
  payload_hash: string;
  permalink: string | null;
  posted_at: Timestamp | null;
  scan: Generated<Json>;
  source: Json | null;
  status: Generated<
    'draft' | 'awaiting_approval' | 'approved' | 'sending' | 'sent' | 'failed' | 'unknown'
  >;
  updated_at: Generated<Timestamp>;
}

export interface SqlQueryTable {
  approval_id: string | null;
  created_at: Generated<Timestamp>;
  dialect: Generated<string>;
  executed: Generated<boolean>;
  executed_at: Timestamp | null;
  id: Generated<string>;
  question: string;
  row_count: number | null;
  sql: string | null;
  target: string;
  updated_at: Generated<Timestamp>;
  validation: Json | null;
  verified_unit_id: string | null;
}

export interface SqlRoFindingsTable {
  created_at: Timestamp | null;
  dimension: string | null;
  head_sha: string | null;
  human_verdict: string | null;
  id: string | null;
  path: string | null;
  policy_version: string | null;
  review_id: string | null;
  severity: string | null;
  status: string | null;
  updated_at: Timestamp | null;
}

export interface SqlRoKnowledgeUnitsTable {
  classification: string | null;
  confidence: string | null;
  created_at: Timestamp | null;
  dok_level: number | null;
  flavour: string | null;
  half_life: string | null;
  human_confirmed: boolean | null;
  id: string | null;
  key: string | null;
  last_verified_at: Timestamp | null;
  status: string | null;
  updated_at: Timestamp | null;
  valid_from: Timestamp | null;
  valid_to: Timestamp | null;
  workspace_id: string | null;
}

export interface SqlRoPrsTable {
  ci_state: 'pending' | 'failing' | 'passing' | null;
  id: Int8 | null;
  merged_at: Timestamp | null;
  number: number | null;
  repo: string | null;
  review_decision: string | null;
  state: string | null;
  synced_at: Timestamp | null;
  workspace_id: string | null;
}

export interface SqlRoReviewsTable {
  created_at: Timestamp | null;
  head_sha: string | null;
  id: string | null;
  policy_version: string | null;
  pr_id: Int8 | null;
  risk_tier: string | null;
  round: number | null;
  status: string | null;
  updated_at: Timestamp | null;
}

export interface SqlRoRunsTable {
  cost: Numeric | null;
  created_at: Timestamp | null;
  finished_at: Timestamp | null;
  id: string | null;
  runner: string | null;
  started_at: Timestamp | null;
  status: string | null;
  updated_at: Timestamp | null;
  work_item_id: string | null;
  workflow_key: string | null;
  workflow_version: string | null;
}

export interface SqlRoWorkItemsTable {
  created_at: Timestamp | null;
  external_key: string | null;
  flavour: string | null;
  id: string | null;
  imported_via: string | null;
  intake_substate: string | null;
  origin: string | null;
  priority: string | null;
  repo: string | null;
  source: string | null;
  status: string | null;
  updated_at: Timestamp | null;
  workspace_id: string | null;
}

export interface StudyItemTable {
  created_at: Generated<Timestamp>;
  id: Generated<string>;
  reason: string;
  ref: string;
  resource_kind: 'brain' | 'slab' | 'book' | 'paper' | 'course' | 'code';
  status: Generated<'suggested' | 'accepted' | 'in_progress' | 'done' | 'dismissed'>;
  topic_id: string;
  updated_at: Generated<Timestamp>;
}

export interface SweepRunTable {
  created_at: Generated<Timestamp>;
  from_sha: string | null;
  hits: Generated<number>;
  id: Generated<string>;
  repo: string;
  report_id: string | null;
  to_sha: string;
}

export interface TicketDraftTable {
  body_md: string | null;
  created_at: Generated<Timestamp>;
  created_by: string;
  flavour_key: string;
  flavour_version: string;
  id: Generated<string>;
  parent_draft_id: string | null;
  provider_body: Json | null;
  spec: Json | null;
  spec_version: Generated<number>;
  status: Generated<'draft' | 'validated' | 'publishing' | 'published' | 'failed' | 'abandoned'>;
  updated_at: Generated<Timestamp>;
  validation: Json | null;
  workspace_id: string;
}

export interface TicketFlavourTable {
  created_at: Generated<Timestamp>;
  field_map_template: Json | null;
  id: Generated<string>;
  key: string;
  pack: string;
  rules: Json;
  schema: Json;
  sections: Json;
  status: 'active' | 'deprecated';
  updated_at: Generated<Timestamp>;
  version: string;
  writer_blueprint: string;
}

export interface TicketLinkTable {
  created_at: Generated<Timestamp>;
  draft_id: string;
  drift_status: Generated<'in_sync' | 'drifted'>;
  external_key: string;
  id: Generated<string>;
  last_synced_at: Timestamp | null;
  provider: string;
  spec_version: number;
  updated_at: Generated<Timestamp>;
}

export interface TicketSourceSnapshotTable {
  attachments_meta: Generated<Json>;
  changelog: Generated<Json>;
  classification: 'public' | 'internal' | 'confidential';
  comments: Generated<Json>;
  created_at: Generated<Timestamp>;
  external_key: string;
  external_links: Generated<Json>;
  fetched_at: Timestamp;
  id: Generated<string>;
  links: Generated<Json>;
  payload_hash: string;
  provider: Generated<string>;
  provider_fields: Generated<Json>;
}

export interface WorkActivityEventTable {
  id: Generated<string>;
  kind: string;
  project_id: string | null;
  recorded_at: Generated<Timestamp>;
  ref: string | null;
}

export interface WorkAdmissionAuditTable {
  admitted_personal: Generated<boolean>;
  admitted_teams: Generated<string[]>;
  candidate_sha256: string;
  content_category:
    | 'service_invariant'
    | 'adr_decision'
    | 'schema_contract'
    | 'pitfall_runbook'
    | 'personal_preference'
    | 'study_note'
    | 'personal_conviction'
    | 'meeting_summary'
    | 'exploratory_hypothesis'
    | 'other';
  id: Generated<string>;
  recorded_at: Generated<Timestamp>;
  score_personal: Generated<Numeric>;
  scores_team: Generated<Json>;
  stage0_category:
    | 'external_sidecar'
    | 'ephemeral'
    | 'secret'
    | 'sensitive_identifier'
    | 'personal_life'
    | 'unresolved_exploration'
    | null;
  stage0_verdict: 'pass' | 'rejected_firewall';
}

export interface WorkContextHandoffPacketTable {
  active_worktrees: Json;
  breadcrumb_note: string | null;
  next_step_spec: Json;
  open_prs: Json;
  parked_at: Generated<Timestamp>;
  pending_contests: Generated<Json>;
  pending_proposals: Generated<Json>;
  project_id: string;
  ticket_snapshot: Json;
}

export interface WorkDreamDirtyUnitTable {
  queued_at: Generated<Timestamp>;
  reason: 'source_event' | 'contest_recheck';
  unit_id: string;
  workspace_id: string;
}

export interface WorkDreamLeaseTable {
  acquired_at: Generated<Timestamp>;
  expires_at: Timestamp;
  lease_epoch: Int8;
  lease_owner: string;
  scope: Generated<string>;
}

export interface WorkDreamRunTable {
  current_stage: number;
  finished_at: Timestamp | null;
  id: Generated<string>;
  lease_epoch: Int8;
  mode: 'wake_catchup' | 'manual_quick' | 'manual_full' | 'manual_stage' | 'cloud_worker';
  started_at: Generated<Timestamp>;
  status: 'running' | 'paused' | 'completed' | 'failed';
}

export interface WorkDreamStageCheckpointTable {
  checkpoint_state: Json;
  dream_run_id: string;
  last_source_id: string | null;
  lease_epoch: Int8;
  stage: number;
  stage_output_hash: string;
  updated_at: Generated<Timestamp>;
}

export interface WorkEgmSessionTable {
  banners: Generated<Json>;
  created_at: Generated<Timestamp>;
  decisions: Generated<Json>;
  drift_report: Json | null;
  id: Generated<string>;
  locked_by: string | null;
  phase:
    | 'bootstrap'
    | 'brainstorm'
    | 'draft'
    | 'review'
    | 'resolve'
    | 'implementing'
    | 'drift_report'
    | 'closed';
  receipts: Generated<Json>;
  spec_path: string;
  spec_sha256: string | null;
  updated_at: Generated<Timestamp>;
  version: Generated<number>;
  workspace_id: string;
}

export interface WorkExtractionCacheTable {
  chunk_sha256: string;
  created_at: Generated<Timestamp>;
  extractor_profile: string;
  result: Json;
  schema_version: string;
}

export interface WorkIngestDlqTable {
  attempts: number;
  failed_at: Generated<Timestamp>;
  id: Generated<string>;
  job_id: string;
  last_error: string;
  payload_ref: string;
  replayed_at: Timestamp | null;
  stage: 'parse' | 'chunk_header' | 'embed_batch' | 'extract';
}

export interface WorkIngestJobTable {
  attempts: Generated<number>;
  claimed_at: Timestamp | null;
  created_at: Generated<Timestamp>;
  id: Generated<string>;
  lane: 'live' | 'backfill';
  last_error: string | null;
  not_before: Timestamp | null;
  origin_key: string;
  seq: Int8;
  source_id: string;
  stage: Generated<'parse' | 'chunk_header' | 'embed_batch' | 'extract' | 'done' | 'dlq'>;
  updated_at: Generated<Timestamp>;
  workspace_id: string;
}

export interface WorkItemTable {
  created_at: Generated<Timestamp>;
  external_key: string | null;
  flavour: string | null;
  id: Generated<string>;
  imported_via: 'key' | 'url' | 'query' | 'parent' | null;
  intake_substate: 'gathering' | 'waiting_for_me' | 'waiting_for_others' | 'confirmed' | null;
  latest_intake_id: string | null;
  origin: 'studio' | 'imported' | 'local';
  priority: string | null;
  readiness: Json | null;
  repo: string | null;
  source: 'ticket' | 'local';
  status:
    | 'inbox'
    | 'ready'
    | 'intake'
    | 'planned'
    | 'running'
    | 'in_review'
    | 'done'
    | 'abandoned'
    | 'followed_up';
  ticket_provider: string | null;
  title: string;
  updated_at: Generated<Timestamp>;
  workspace_id: string;
}

export interface WorkLessonCandidateTable {
  action: string;
  authority_class: Generated<'synthetic'>;
  created_at: Generated<Timestamp>;
  episode_ids: string[];
  from_retry: boolean;
  id: Generated<string>;
  limits: string | null;
  outcome: string;
  positive_work_items: Generated<number>;
  signal_type: 'test' | 'ci' | 'human' | 'judge' | 'heuristic';
  status: Generated<'candidate' | 'offered' | 'promoted' | 'archived'>;
  trigger: string;
  work_item_ids: Generated<string[]>;
}

export interface WorkPackUseTable {
  id: Generated<string>;
  ratio: number;
  recorded_at: Generated<Timestamp>;
  step_id: string;
  workspace_id: string;
}

export interface WorkPendingContestTable {
  challenger: Json;
  created_at: Generated<Timestamp>;
  id: Generated<string>;
  last_recheck_at: Timestamp | null;
  observations: Json;
  opened_at: Timestamp | null;
  resolution_changeset_id: string | null;
  status: Generated<'pending' | 'open' | 'rejected' | 'resolved'>;
  unit_id: string;
}

export interface WorkProjectChangelogTable {
  entry_kind: 'pr_merged' | 'spec_revised' | 'ticket_transitioned' | 'contest_resolved';
  id: Generated<string>;
  project_id: string;
  recorded_at: Generated<Timestamp>;
  ref: string;
  seq: Generated<Int8>;
  summary: string;
}

export interface WorkProposalTable {
  adaptation_locus: 'external-state' | 'in-context' | 'parametric' | null;
  base_rev: number | null;
  changeset_id: string | null;
  created_at: Generated<Timestamp>;
  decided_at: Timestamp | null;
  decided_by: string | null;
  diff: string | null;
  dream_run_id: string | null;
  evidence: Json;
  ground_truth_sha: string | null;
  id: Generated<string>;
  kind:
    | 'ku_create'
    | 'ku_update'
    | 'ku_merge'
    | 'ku_deprecate'
    | 'relation'
    | 'skill_delta'
    | 'rubric_delta'
    | 'flavour_delta'
    | 'blueprint_delta'
    | 'eval_case'
    | 'doc_correction';
  op:
    | 'ADD'
    | 'UPDATE'
    | 'NOOP'
    | 'DEPRECATE'
    | 'LINK'
    | 'MERGE'
    | 'SPLIT'
    | 'MOVE'
    | 'CORROBORATE'
    | 'SUPERSEDE'
    | 'CONTEST'
    | null;
  payload: Json;
  payload_hash: string | null;
  produced_by: string;
  rationale: string;
  risk_class: 'A' | 'B' | 'C' | 'D' | null;
  status: Generated<'open' | 'accepted' | 'rejected' | 'superseded'>;
  supersedes_proposal_id: string | null;
  target_ref: string | null;
  updated_at: Generated<Timestamp>;
  validation: Json | null;
  version: Generated<number>;
  workspace_id: string;
}

export interface WorkSignalConsumerOffsetTable {
  committed_at: Generated<Timestamp>;
  connector_id: string;
  last_offset: Int8;
  partition_id: string;
  topic_or_chan: string;
}

export interface WorkSignalDlqTable {
  attempts: number;
  connector_id: string;
  external_event_id: string;
  first_failed_at: Generated<Timestamp>;
  id: Generated<string>;
  last_error: string;
  last_failed_at: Generated<Timestamp>;
  replayed_at: Timestamp | null;
}

export interface WorkSignalEventTable {
  attempts: Generated<number>;
  classification: 'public' | 'internal' | 'confidential' | 'restricted';
  connector_id: string;
  connector_kind: string;
  disposition: 'ignored' | 'ask_now' | 'ask_budgeted' | 'queued_draft' | 'ingest_only' | null;
  event_type: string;
  external_entity_id: string;
  external_event_id: string;
  id: Generated<string>;
  lane: 'live' | 'backfill';
  last_error: string | null;
  not_before: Timestamp | null;
  occurred_at: Timestamp;
  partition_id: string;
  partition_key: string;
  payload: Json;
  processed_at: Timestamp | null;
  received_at: Generated<Timestamp>;
  repo_slug: string | null;
  sender_is_bot: Generated<boolean>;
  seq: Generated<Int8>;
  service_tag: string | null;
  severity: string | null;
  source_offset: Int8;
  topic_or_chan: string;
}

export interface WorkSourceCaptureTable {
  captured_at: Generated<Timestamp>;
  id: Generated<string>;
  kind: string;
  origin_key: string;
  source_id: string;
  workspace_id: string;
}

export interface WorkSourceEventTable {
  actor: string;
  id: Generated<string>;
  kind: 'deleted' | 'corrected' | 'reclassified' | 'access_narrowed' | 'purged';
  new_classification: 'public' | 'internal' | 'confidential' | 'restricted' | null;
  reason: string;
  recorded_at: Generated<Timestamp>;
  source_id: string | null;
  source_key: string;
}

export interface WorkSourceTable {
  authority_class:
    | 'code'
    | 'test'
    | 'schema'
    | 'pr'
    | 'document'
    | 'decision-record'
    | 'meeting'
    | 'ticket'
    | 'chat'
    | 'run'
    | 'synthetic';
  captured_at: Timestamp;
  captured_by: string;
  classification: 'public' | 'internal' | 'confidential';
  consolidated_at: Timestamp | null;
  consolidation_run: string | null;
  content_hash: string;
  content_path: string | null;
  id: Generated<string>;
  kind: string;
  metadata: Generated<Json>;
  origin: 'human' | 'machine';
  origin_key: string;
  title: string | null;
  uri: string | null;
  workspace_id: string;
}

export interface WorkStudyTaskTable {
  body_md: Generated<string>;
  created_at: Generated<Timestamp>;
  id: Generated<string>;
  kind: 'chapter' | 'lab' | 'question' | 'misconception';
  position: Generated<number>;
  project_id: string;
  status: Generated<'open' | 'in_progress' | 'done' | 'archived'>;
  title: string;
  updated_at: Generated<Timestamp>;
}

export interface WorkTeamOutboxProposalTable {
  approval_id: string | null;
  id: Generated<string>;
  payload: Json;
  payload_hash: string;
  sent_at: Timestamp | null;
  staged_at: Generated<Timestamp>;
  status: Generated<'staged' | 'sent' | 'failed'>;
  target_brain: string;
  unit_key: string | null;
}

export interface WorkTicketCommentTable {
  author_kind: 'self' | 'other' | 'bot';
  body_md: string;
  created_at_external: Timestamp | null;
  external_comment_id: string;
  id: Generated<string>;
  synced_at: Generated<Timestamp>;
  ticket_issue_id: string;
}

export interface WorkTicketFieldMapTable {
  container: string;
  fetched_at: Timestamp;
  fields: Json;
  kind: string;
  provider: string;
  updated_at: Generated<Timestamp>;
}

export interface WorkTicketIssueTable {
  external_id: string;
  external_key: string;
  id: Generated<string>;
  kind: string;
  labels: Generated<string[]>;
  parent_key: string | null;
  project_id: string;
  provider: string;
  provider_meta: Generated<Json>;
  provider_status: string | null;
  rendered_body_md: Generated<string>;
  status_category: 'todo' | 'in_progress' | 'review' | 'done' | 'canceled';
  synced_at: Generated<Timestamp>;
  title: string;
  updated_at_external: Timestamp | null;
  url: string | null;
}

export interface WorkTicketOperationTable {
  approval_id: string | null;
  attempts: Generated<number>;
  created_at: Generated<Timestamp>;
  draft_id: string | null;
  executed_at: Timestamp | null;
  id: Generated<string>;
  idempotency_key: string;
  op_kind: 'create' | 'update' | 'transition' | 'comment';
  payload_hash: string;
  plan_id: string | null;
  project_id: string;
  provider: string;
  request: Json;
  response: Json | null;
  status: 'pending' | 'in_flight' | 'succeeded' | 'failed' | 'unknown';
  step: 'create' | 'link_parent' | 'place' | 'verify' | 'update' | 'transition' | 'comment';
  target_key: string | null;
}

export interface WorkTicketSnapshotTable {
  captured_at: Generated<Timestamp>;
  id: Generated<string>;
  payload_hash: string;
  snapshot: Json;
  ticket_issue_id: string;
}

export interface WorkUseLedgerTable {
  check_kind: 'test' | 'ci' | 'execution';
  id: Generated<string>;
  passed: boolean;
  recorded_at: Generated<Timestamp>;
  run_id: string;
  sha: string;
  unit_id: string;
  work_item_id: string;
}

export interface WorkflowDefTable {
  created_at: Generated<Timestamp>;
  graph: Json;
  key: string;
  pack: string;
  version: string;
}

export interface Database {
  'brain.changeset': BrainChangesetTable;
  'brain.code_anchor': BrainCodeAnchorTable;
  'brain.compiled_sensor': BrainCompiledSensorTable;
  'brain.decision_edge': BrainDecisionEdgeTable;
  'brain.embedding_index_registry': BrainEmbeddingIndexRegistryTable;
  'brain.entity_alias': BrainEntityAliasTable;
  'brain.entity_merge_ledger': BrainEntityMergeLedgerTable;
  'brain.federated_brain_mount': BrainFederatedBrainMountTable;
  'brain.knowledge_reference': BrainKnowledgeReferenceTable;
  'brain.knowledge_reference_history': BrainKnowledgeReferenceHistoryTable;
  'brain.knowledge_transfer_bundle': BrainKnowledgeTransferBundleTable;
  'brain.knowledge_unit': BrainKnowledgeUnitTable;
  'brain.ku_evidence': BrainKuEvidenceTable;
  'brain.ku_relation': BrainKuRelationTable;
  'brain.ku_revision': BrainKuRevisionTable;
  'brain.library_book': BrainLibraryBookTable;
  'brain.local_model_profile': BrainLocalModelProfileTable;
  'brain.mirror_state': BrainMirrorStateTable;
  'brain.package_manifest': BrainPackageManifestTable;
  'brain.project': BrainProjectTable;
  'brain.project_book_mount': BrainProjectBookMountTable;
  'brain.project_brain_binding': BrainProjectBrainBindingTable;
  'brain.project_repo': BrainProjectRepoTable;
  'brain.repo_agent_affinity': BrainRepoAgentAffinityTable;
  'brain.signal_workflow_rule': BrainSignalWorkflowRuleTable;
  'brain.visibility_epoch': BrainVisibilityEpochTable;
  'brain.watermark_state': BrainWatermarkStateTable;
  'brain.workspace': BrainWorkspaceTable;
  'brain.workspace_repo': BrainWorkspaceRepoTable;
  'collab.acl_rule': CollabAclRuleTable;
  'collab.audit_ledger': CollabAuditLedgerTable;
  'collab.intent_lease': CollabIntentLeaseTable;
  'collab.project_member': CollabProjectMemberTable;
  'eval.acceptance_file': EvalAcceptanceFileTable;
  'eval.answer': EvalAnswerTable;
  'eval.golden_question': EvalGoldenQuestionTable;
  'eval.judge_label': EvalJudgeLabelTable;
  'eval.judge_measurement': EvalJudgeMeasurementTable;
  'eval.run': EvalSchemaRunTable;
  'public.agent_catalogue': AgentCatalogueTable;
  'public.agent_install': AgentInstallTable;
  'public.agent_request': AgentRequestTable;
  'public.approval': ApprovalTable;
  'public.blueprint': BlueprintTable;
  'public.blueprint_overlay': BlueprintOverlayTable;
  'public.branch_lock': BranchLockTable;
  'public.chat_session': ChatSessionTable;
  'public.claim_check': ClaimCheckTable;
  'public.context_manifest': ContextManifestTable;
  'public.digest': DigestTable;
  'public.ecosystem_item': EcosystemItemTable;
  'public.ecosystem_scan': EcosystemScanTable;
  'public.eval_case': EvalCaseTable;
  'public.eval_run': EvalRunTable;
  'public.event': EventTable;
  'public.explainer': ExplainerTable;
  'public.export_record': ExportRecordTable;
  'public.external_review': ExternalReviewTable;
  'public.finding': FindingTable;
  'public.flyway_schema_history': FlywaySchemaHistoryTable;
  'public.gate': GateTable;
  'public.ingest_source': IngestSourceTable;
  'public.intake_question': IntakeQuestionTable;
  'public.intake_run': IntakeRunTable;
  'public.intake_source': IntakeSourceTable;
  'public.intake_tool': IntakeToolTable;
  'public.job': JobTable;
  'public.job_schedule': JobScheduleTable;
  'public.ku_embedding': KuEmbeddingTable;
  'public.learning_card': LearningCardTable;
  'public.learning_topic': LearningTopicTable;
  'public.mcp_call': McpCallTable;
  'public.metrics_dor_first_try': MetricsDorFirstTryTable;
  'public.metrics_false_positive_by_lens': MetricsFalsePositiveByLensTable;
  'public.metrics_finding_acceptance': MetricsFindingAcceptanceTable;
  'public.metrics_review_rounds': MetricsReviewRoundsTable;
  'public.metrics_stale_units': MetricsStaleUnitsTable;
  'public.metrics_unit_acceptance': MetricsUnitAcceptanceTable;
  'public.model_output_cache': ModelOutputCacheTable;
  'public.model_profile_run': ModelProfileRunTable;
  'public.model_registration': ModelRegistrationTable;
  'public.note': NoteTable;
  'public.orchestration_plan': OrchestrationPlanTable;
  'public.pack_install': PackInstallTable;
  'public.pr': PrTable;
  'public.pr_check': PrCheckTable;
  'public.pr_dependency': PrDependencyTable;
  'public.pr_event': PrEventTable;
  'public.pr_review': PrReviewTable;
  'public.pr_thread': PrThreadTable;
  'public.reference_signal': ReferenceSignalTable;
  'public.retrieval_cache': RetrievalCacheTable;
  'public.retrospective': RetrospectiveTable;
  'public.review': ReviewTable;
  'public.review_comment_draft': ReviewCommentDraftTable;
  'public.review_instruction': ReviewInstructionTable;
  'public.review_note': ReviewNoteTable;
  'public.run': RunTable;
  'public.run_step': RunStepTable;
  'public.setting': SettingTable;
  'public.slack_outbox': SlackOutboxTable;
  'public.sql_query': SqlQueryTable;
  'public.sql_ro_findings': SqlRoFindingsTable;
  'public.sql_ro_knowledge_units': SqlRoKnowledgeUnitsTable;
  'public.sql_ro_prs': SqlRoPrsTable;
  'public.sql_ro_reviews': SqlRoReviewsTable;
  'public.sql_ro_runs': SqlRoRunsTable;
  'public.sql_ro_work_items': SqlRoWorkItemsTable;
  'public.study_item': StudyItemTable;
  'public.sweep_run': SweepRunTable;
  'public.ticket_draft': TicketDraftTable;
  'public.ticket_flavour': TicketFlavourTable;
  'public.ticket_link': TicketLinkTable;
  'public.ticket_source_snapshot': TicketSourceSnapshotTable;
  'public.work_item': WorkItemTable;
  'public.workflow_def': WorkflowDefTable;
  'work.activity_event': WorkActivityEventTable;
  'work.admission_audit': WorkAdmissionAuditTable;
  'work.context_handoff_packet': WorkContextHandoffPacketTable;
  'work.dream_dirty_unit': WorkDreamDirtyUnitTable;
  'work.dream_lease': WorkDreamLeaseTable;
  'work.dream_run': WorkDreamRunTable;
  'work.dream_stage_checkpoint': WorkDreamStageCheckpointTable;
  'work.egm_session': WorkEgmSessionTable;
  'work.extraction_cache': WorkExtractionCacheTable;
  'work.ingest_dlq': WorkIngestDlqTable;
  'work.ingest_job': WorkIngestJobTable;
  'work.lesson_candidate': WorkLessonCandidateTable;
  'work.pack_use': WorkPackUseTable;
  'work.pending_contest': WorkPendingContestTable;
  'work.project_changelog': WorkProjectChangelogTable;
  'work.proposal': WorkProposalTable;
  'work.signal_consumer_offset': WorkSignalConsumerOffsetTable;
  'work.signal_dlq': WorkSignalDlqTable;
  'work.signal_event': WorkSignalEventTable;
  'work.source': WorkSourceTable;
  'work.source_capture': WorkSourceCaptureTable;
  'work.source_event': WorkSourceEventTable;
  'work.study_task': WorkStudyTaskTable;
  'work.team_outbox_proposal': WorkTeamOutboxProposalTable;
  'work.ticket_comment': WorkTicketCommentTable;
  'work.ticket_field_map': WorkTicketFieldMapTable;
  'work.ticket_issue': WorkTicketIssueTable;
  'work.ticket_operation': WorkTicketOperationTable;
  'work.ticket_snapshot': WorkTicketSnapshotTable;
  'work.use_ledger': WorkUseLedgerTable;
}

/** Every schema-qualified table, flyway_schema_history row and view key on Database. */
export type ExpectedDatabaseKeys =
  | 'brain.changeset'
  | 'brain.code_anchor'
  | 'brain.compiled_sensor'
  | 'brain.decision_edge'
  | 'brain.embedding_index_registry'
  | 'brain.entity_alias'
  | 'brain.entity_merge_ledger'
  | 'brain.federated_brain_mount'
  | 'brain.knowledge_reference'
  | 'brain.knowledge_reference_history'
  | 'brain.knowledge_transfer_bundle'
  | 'brain.knowledge_unit'
  | 'brain.ku_evidence'
  | 'brain.ku_relation'
  | 'brain.ku_revision'
  | 'brain.library_book'
  | 'brain.local_model_profile'
  | 'brain.mirror_state'
  | 'brain.package_manifest'
  | 'brain.project'
  | 'brain.project_book_mount'
  | 'brain.project_brain_binding'
  | 'brain.project_repo'
  | 'brain.repo_agent_affinity'
  | 'brain.signal_workflow_rule'
  | 'brain.visibility_epoch'
  | 'brain.watermark_state'
  | 'brain.workspace'
  | 'brain.workspace_repo'
  | 'collab.acl_rule'
  | 'collab.audit_ledger'
  | 'collab.intent_lease'
  | 'collab.project_member'
  | 'eval.acceptance_file'
  | 'eval.answer'
  | 'eval.golden_question'
  | 'eval.judge_label'
  | 'eval.judge_measurement'
  | 'eval.run'
  | 'public.agent_catalogue'
  | 'public.agent_install'
  | 'public.agent_request'
  | 'public.approval'
  | 'public.blueprint'
  | 'public.blueprint_overlay'
  | 'public.branch_lock'
  | 'public.chat_session'
  | 'public.claim_check'
  | 'public.context_manifest'
  | 'public.digest'
  | 'public.ecosystem_item'
  | 'public.ecosystem_scan'
  | 'public.eval_case'
  | 'public.eval_run'
  | 'public.event'
  | 'public.explainer'
  | 'public.export_record'
  | 'public.external_review'
  | 'public.finding'
  | 'public.flyway_schema_history'
  | 'public.gate'
  | 'public.ingest_source'
  | 'public.intake_question'
  | 'public.intake_run'
  | 'public.intake_source'
  | 'public.intake_tool'
  | 'public.job'
  | 'public.job_schedule'
  | 'public.ku_embedding'
  | 'public.learning_card'
  | 'public.learning_topic'
  | 'public.mcp_call'
  | 'public.metrics_dor_first_try'
  | 'public.metrics_false_positive_by_lens'
  | 'public.metrics_finding_acceptance'
  | 'public.metrics_review_rounds'
  | 'public.metrics_stale_units'
  | 'public.metrics_unit_acceptance'
  | 'public.model_output_cache'
  | 'public.model_profile_run'
  | 'public.model_registration'
  | 'public.note'
  | 'public.orchestration_plan'
  | 'public.pack_install'
  | 'public.pr'
  | 'public.pr_check'
  | 'public.pr_dependency'
  | 'public.pr_event'
  | 'public.pr_review'
  | 'public.pr_thread'
  | 'public.reference_signal'
  | 'public.retrieval_cache'
  | 'public.retrospective'
  | 'public.review'
  | 'public.review_comment_draft'
  | 'public.review_instruction'
  | 'public.review_note'
  | 'public.run'
  | 'public.run_step'
  | 'public.setting'
  | 'public.slack_outbox'
  | 'public.sql_query'
  | 'public.sql_ro_findings'
  | 'public.sql_ro_knowledge_units'
  | 'public.sql_ro_prs'
  | 'public.sql_ro_reviews'
  | 'public.sql_ro_runs'
  | 'public.sql_ro_work_items'
  | 'public.study_item'
  | 'public.sweep_run'
  | 'public.ticket_draft'
  | 'public.ticket_flavour'
  | 'public.ticket_link'
  | 'public.ticket_source_snapshot'
  | 'public.work_item'
  | 'public.workflow_def'
  | 'work.activity_event'
  | 'work.admission_audit'
  | 'work.context_handoff_packet'
  | 'work.dream_dirty_unit'
  | 'work.dream_lease'
  | 'work.dream_run'
  | 'work.dream_stage_checkpoint'
  | 'work.egm_session'
  | 'work.extraction_cache'
  | 'work.ingest_dlq'
  | 'work.ingest_job'
  | 'work.lesson_candidate'
  | 'work.pack_use'
  | 'work.pending_contest'
  | 'work.project_changelog'
  | 'work.proposal'
  | 'work.signal_consumer_offset'
  | 'work.signal_dlq'
  | 'work.signal_event'
  | 'work.source'
  | 'work.source_capture'
  | 'work.source_event'
  | 'work.study_task'
  | 'work.team_outbox_proposal'
  | 'work.ticket_comment'
  | 'work.ticket_field_map'
  | 'work.ticket_issue'
  | 'work.ticket_operation'
  | 'work.ticket_snapshot'
  | 'work.use_ledger';

type ExpectTrue<T extends true> = T;

type IsEqual<A, B> =
  (<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2 ? true : false;

/** Compile-time regression checks; exercised by db-types.test.ts via typecheck. */
export type DbTypesCompileTimeTests = [
  ExpectTrue<IsEqual<keyof Database, ExpectedDatabaseKeys>>,
  ExpectTrue<IsEqual<Exclude<keyof Database, `${string}.${string}`>, never>>,
  ExpectTrue<IsEqual<Database['public.job'], JobTable>>,
  ExpectTrue<
    IsEqual<
      JobTable['status'],
      Generated<'queued' | 'running' | 'retry_wait' | 'succeeded' | 'dead' | 'cancelled'>
    >
  >,
  ExpectTrue<IsEqual<BrainKnowledgeReferenceTable['layer'], 'public' | 'team' | 'personal'>>,
  ExpectTrue<IsEqual<EventTable['seq'], GeneratedAlways<Int8>>>,
  ExpectTrue<
    IsEqual<
      SlackOutboxTable['delivery_path'],
      'copy_and_deep_link' | 'slack_app' | 'user_token' | 'slack_mcp' | null
    >
  >,
  ExpectTrue<IsEqual<IntakeRunTable['confirmation_path'], 'publish_time' | null>>,
  ExpectTrue<
    IsEqual<
      Database['brain.changeset']['gate_verdict'],
      'pass' | 'quality_block' | 'safety_block' | null
    >
  >,
  ExpectTrue<IsEqual<Database['work.use_ledger']['check_kind'], 'test' | 'ci' | 'execution'>>,
  ExpectTrue<IsEqual<ApprovalTable['action'], ApprovalAction>>,
  ExpectTrue<IsEqual<McpCallTable['tool'], ColumnType<string, McpTool, McpTool>>>,
];
