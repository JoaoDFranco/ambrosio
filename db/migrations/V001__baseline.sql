-- SPDX-License-Identifier: Apache-2.0
-- Baseline schema: extensions, schemas, tables, functions, triggers, indexes and constraints.
-- Roles, grants, row-level-security policies and views live in the repeatable R__ migrations.

-- schema brain

CREATE SCHEMA brain;

-- schema collab

CREATE SCHEMA collab;

-- schema eval

CREATE SCHEMA eval;

-- schema work

CREATE SCHEMA work;

-- extensions (pre-created by database bootstrap; idempotent for flyway-only installs)

CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS vector;

-- function brain.bump_visibility_epoch()

CREATE FUNCTION brain.bump_visibility_epoch() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'brain'
    AS $$
BEGIN
  IF current_setting('brain.epoch_bumped', true) = 'on' THEN
    RETURN NULL;
  END IF;
  UPDATE brain.visibility_epoch SET epoch = epoch + 1 WHERE singleton;
  PERFORM set_config('brain.epoch_bumped', 'on', true);
  RETURN NULL;
END;
$$;

-- function brain.guard_effective_classification()

CREATE FUNCTION brain.guard_effective_classification() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'brain'
    AS $$
BEGIN
  IF NEW.effective_classification IS DISTINCT FROM brain.recompute_effective_classification(OLD.id) THEN
    RAISE EXCEPTION 'effective classification of unit % must equal its recomputed value', OLD.id
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

-- function brain.raise_watermark_state()

CREATE FUNCTION brain.raise_watermark_state() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'brain'
    AS $$
DECLARE
  target bigint;
BEGIN
  target := greatest(NEW.watermark, NEW.revert_watermark);
  IF target IS NOT NULL THEN
    UPDATE brain.watermark_state
    SET watermark = target
    WHERE singleton AND watermark < target;
  END IF;
  RETURN NULL;
END;
$$;

-- function brain.reject_gate_verdict_rewrite()

CREATE FUNCTION brain.reject_gate_verdict_rewrite() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'brain'
    AS $$
BEGIN
  RAISE EXCEPTION 'the gate verdict of a changeset is written once'
    USING ERRCODE = '27000';
END;
$$;

-- function brain.reject_pinned_watermark_change()

CREATE FUNCTION brain.reject_pinned_watermark_change() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'brain'
    AS $$
BEGIN
  RAISE EXCEPTION 'the pinned watermark of a run is written once'
    USING ERRCODE = '27000';
END;
$$;

-- function brain.reject_revision_change()

CREATE FUNCTION brain.reject_revision_change() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'brain'
    AS $$
BEGIN
  RAISE EXCEPTION 'knowledge revisions are append-only; write a new revision instead'
    USING ERRCODE = '27000';
END;
$$;

-- function public.agent_install_reject_identity_change()

CREATE FUNCTION public.agent_install_reject_identity_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.agent_key IS DISTINCT FROM OLD.agent_key
     OR NEW.version IS DISTINCT FROM OLD.version
     OR NEW.source_ref IS DISTINCT FROM OLD.source_ref
     OR NEW.content_hash IS DISTINCT FROM OLD.content_hash THEN
    RAISE EXCEPTION 'agent package identity is immutable; install a new version row'
      USING ERRCODE = '27000';
  END IF;
  RETURN NEW;
END;
$$;

-- function public.blueprint_reject_identity_change()

CREATE FUNCTION public.blueprint_reject_identity_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.key IS DISTINCT FROM OLD.key
     OR NEW.version IS DISTINCT FROM OLD.version
     OR NEW.pack IS DISTINCT FROM OLD.pack
     OR NEW.manifest IS DISTINCT FROM OLD.manifest
     OR NEW.content_hash IS DISTINCT FROM OLD.content_hash
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'blueprint identity is immutable; publish a new version row'
      USING ERRCODE = '27000';
  END IF;
  RETURN NEW;
END;
$$;

-- function public.event_reject_mutation()

CREATE FUNCTION public.event_reject_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'event log is append-only'
    USING ERRCODE = '27000';
END;
$$;

-- table brain.changeset

CREATE TABLE brain.changeset (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    batch_hash text NOT NULL,
    proposal_ids uuid[] NOT NULL,
    status text DEFAULT 'staged'::text NOT NULL,
    staged_by text NOT NULL,
    staged_at timestamp with time zone DEFAULT now() NOT NULL,
    gate_run_id uuid,
    gate_verdict text,
    jev_min_conf numeric(4,3),
    gate_lease_until timestamp with time zone,
    gate_lease_token uuid,
    override_reason text,
    override_approval_id uuid,
    watermark bigint,
    published_at timestamp with time zone,
    revert_watermark bigint,
    reverted_at timestamp with time zone,
    abandoned_at timestamp with time zone,
    abandon_reason text,
    last_publish_error text,
    CONSTRAINT changeset_abandoned_pair CHECK (((status = 'abandoned'::text) = ((abandoned_at IS NOT NULL) AND (abandon_reason IS NOT NULL) AND (watermark IS NULL)))),
    CONSTRAINT changeset_batch_hash_check CHECK ((batch_hash ~ '^sha256:[0-9a-f]{64}$'::text)),
    CONSTRAINT changeset_blocked_has_block_verdict CHECK (((status <> 'blocked'::text) OR ((gate_verdict IS NOT NULL) AND (gate_verdict = ANY (ARRAY['quality_block'::text, 'safety_block'::text]))))),
    CONSTRAINT changeset_gate_verdict_check CHECK ((gate_verdict = ANY (ARRAY['pass'::text, 'quality_block'::text, 'safety_block'::text]))),
    CONSTRAINT changeset_proposal_ids_check CHECK ((cardinality(proposal_ids) >= 1)),
    CONSTRAINT changeset_published_has_verdict CHECK (((status <> ALL (ARRAY['published'::text, 'reverted'::text])) OR (gate_verdict IS NOT NULL))),
    CONSTRAINT changeset_published_has_watermark CHECK (((status = ANY (ARRAY['published'::text, 'reverted'::text])) = (watermark IS NOT NULL))),
    CONSTRAINT changeset_quality_override CHECK (((gate_verdict IS DISTINCT FROM 'quality_block'::text) OR (status <> ALL (ARRAY['published'::text, 'reverted'::text])) OR ((override_reason IS NOT NULL) AND (length(btrim(override_reason)) > 0) AND (override_approval_id IS NOT NULL)))),
    CONSTRAINT changeset_revert_pair CHECK (((status = 'reverted'::text) = (revert_watermark IS NOT NULL))),
    CONSTRAINT changeset_safety_never_published CHECK (((gate_verdict IS DISTINCT FROM 'safety_block'::text) OR (status <> ALL (ARRAY['published'::text, 'reverted'::text])))),
    CONSTRAINT changeset_status_check CHECK ((status = ANY (ARRAY['staged'::text, 'published'::text, 'blocked'::text, 'reverted'::text, 'abandoned'::text])))
);

-- sequence brain.changeset_watermark_seq

CREATE SEQUENCE brain.changeset_watermark_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

-- table brain.code_anchor

CREATE TABLE brain.code_anchor (
    id bigint NOT NULL,
    unit_id uuid NOT NULL,
    repo text NOT NULL,
    path text NOT NULL,
    symbol text,
    line_start integer,
    line_end integer,
    blob_sha text NOT NULL,
    snippet_hash text NOT NULL,
    watch_globs text[] DEFAULT '{}'::text[] NOT NULL,
    last_verified_sha text,
    last_verified_at timestamp with time zone
);

-- sequence brain.code_anchor_id_seq

CREATE SEQUENCE brain.code_anchor_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

-- sequence owned by brain.code_anchor_id_seq

ALTER SEQUENCE brain.code_anchor_id_seq OWNED BY brain.code_anchor.id;

-- table brain.compiled_sensor

CREATE TABLE brain.compiled_sensor (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    preference_key text NOT NULL,
    version integer NOT NULL,
    origin text NOT NULL,
    status text DEFAULT 'staged'::text NOT NULL,
    sensor jsonb NOT NULL,
    bundle_sha256 text NOT NULL,
    replay_pr_count integer NOT NULL,
    replay_fp_rate numeric(4,3) NOT NULL,
    replayed_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    activated_at timestamp with time zone,
    retired_at timestamp with time zone,
    CONSTRAINT compiled_sensor_bundle_sha256_check CHECK ((bundle_sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT compiled_sensor_origin_check CHECK ((origin = ANY (ARRAY['confirmed_instances'::text, 'owner_lock'::text, 'debate_constraint'::text]))),
    CONSTRAINT compiled_sensor_replay_fp_rate_check CHECK (((replay_fp_rate >= (0)::numeric) AND (replay_fp_rate <= 0.020))),
    CONSTRAINT compiled_sensor_replay_pr_count_check CHECK ((replay_pr_count >= 0)),
    CONSTRAINT compiled_sensor_status_check CHECK ((status = ANY (ARRAY['staged'::text, 'active'::text, 'retired'::text]))),
    CONSTRAINT compiled_sensor_version_check CHECK ((version >= 1))
);

-- comment brain.TABLE compiled_sensor

COMMENT ON TABLE brain.compiled_sensor IS 'Deterministic review sensors that passed replay. Read list: runtime roles. Review updates: status, replay_pr_count, replay_fp_rate, replayed_at, activated_at, retired_at.';

-- comment brain.COLUMN compiled_sensor.sensor

COMMENT ON COLUMN brain.compiled_sensor.sensor IS 'Sensor rules stored as data; nothing here evaluates them.';

-- comment brain.COLUMN compiled_sensor.replay_fp_rate

COMMENT ON COLUMN brain.compiled_sensor.replay_fp_rate IS 'False-positive rate over the replayed merged pull requests; a sensor above two percent cannot be stored.';

-- table brain.decision_edge

CREATE TABLE brain.decision_edge (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    from_unit_id uuid NOT NULL,
    to_unit_id uuid NOT NULL,
    causal_kind text NOT NULL,
    rationale text NOT NULL,
    evidence_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT decision_edge_causal_kind_check CHECK ((causal_kind = ANY (ARRAY['CAUSED'::text, 'INFLUENCED'::text, 'PRECEDENT_FOR'::text]))),
    CONSTRAINT decision_edge_check CHECK ((from_unit_id <> to_unit_id)),
    CONSTRAINT decision_edge_rationale_check CHECK ((length(btrim(rationale)) > 0))
);

-- comment brain.TABLE decision_edge

COMMENT ON TABLE brain.decision_edge IS 'Causal links between decision units. A cycle across several edges is rejected by the repository, which holds a lock while it walks the graph, not by a trigger. Read list: runtime roles. Insert-only for review.';

-- table brain.embedding_index_registry

CREATE TABLE brain.embedding_index_registry (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    model_profile text NOT NULL,
    embedding_model_version text,
    quantization text NOT NULL,
    status text DEFAULT 'building_shadow'::text NOT NULL,
    chunk_count bigint DEFAULT 0 NOT NULL,
    eval_metrics jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    activated_at timestamp with time zone,
    retired_at timestamp with time zone,
    CONSTRAINT embedding_index_registry_chunk_count_check CHECK ((chunk_count >= 0)),
    CONSTRAINT embedding_index_registry_quantization_check CHECK ((quantization = ANY (ARRAY['float32'::text, 'halfvec'::text, 'int8_binary_rescore'::text]))),
    CONSTRAINT embedding_index_registry_status_check CHECK ((status = ANY (ARRAY['building_shadow'::text, 'evaluating'::text, 'active'::text, 'retired'::text])))
);

-- comment brain.TABLE embedding_index_registry

COMMENT ON TABLE brain.embedding_index_registry IS 'Vector indexes and their lifecycle. Read list: ingest, dream, meta, read and review; the evaluation role holds no right on it. Review updates: embedding_model_version, status, chunk_count, eval_metrics, activated_at, retired_at.';

-- table brain.entity_alias

CREATE TABLE brain.entity_alias (
    alias_norm text NOT NULL,
    canonical_key text NOT NULL,
    blocking_prefix text NOT NULL,
    merge_ledger_id uuid NOT NULL
);

-- comment brain.TABLE entity_alias

COMMENT ON TABLE brain.entity_alias IS 'Normalised aliases of an entity. Read list: runtime roles. Review updates: canonical_key, merge_ledger_id.';

-- table brain.entity_merge_ledger

CREATE TABLE brain.entity_merge_ledger (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    action text NOT NULL,
    canonical_key text NOT NULL,
    alias_norms text[] NOT NULL,
    merged_evidence_snapshot jsonb NOT NULL,
    reason text NOT NULL,
    reverses_ledger_id uuid,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT entity_merge_ledger_action_check CHECK ((action = ANY (ARRAY['merged'::text, 'unmerged'::text]))),
    CONSTRAINT entity_merge_ledger_alias_norms_check CHECK ((cardinality(alias_norms) >= 1)),
    CONSTRAINT entity_merge_ledger_check CHECK (((action = 'unmerged'::text) = (reverses_ledger_id IS NOT NULL)))
);

-- comment brain.TABLE entity_merge_ledger

COMMENT ON TABLE brain.entity_merge_ledger IS 'Append-only record of alias merges and unmerges; the snapshot restores a merge exactly. Read list: review only. Insert-only for review.';

-- table brain.federated_brain_mount

CREATE TABLE brain.federated_brain_mount (
    brain_id text NOT NULL,
    kind text NOT NULL,
    access_mode text DEFAULT 'read_write'::text NOT NULL,
    classification_ceiling text DEFAULT 'internal'::text NOT NULL,
    mounted_at timestamp with time zone DEFAULT now() NOT NULL,
    last_etag text,
    last_synced_at timestamp with time zone,
    CONSTRAINT federated_brain_mount_access_mode_check CHECK ((access_mode = ANY (ARRAY['read_write'::text, 'read_only_archive'::text]))),
    CONSTRAINT federated_brain_mount_brain_id_check CHECK (((brain_id = 'personal'::text) OR (brain_id ~ '^(team|company):[a-z0-9][a-z0-9-]{1,30}$'::text))),
    CONSTRAINT federated_brain_mount_check CHECK (((kind = 'personal'::text) = (brain_id = 'personal'::text))),
    CONSTRAINT federated_brain_mount_check1 CHECK (((kind = 'personal'::text) OR (split_part(brain_id, ':'::text, 1) = kind))),
    CONSTRAINT federated_brain_mount_classification_ceiling_check CHECK ((classification_ceiling = ANY (ARRAY['public'::text, 'internal'::text, 'confidential'::text, 'restricted'::text]))),
    CONSTRAINT federated_brain_mount_kind_check CHECK ((kind = ANY (ARRAY['personal'::text, 'team'::text, 'company'::text])))
);

-- comment brain.TABLE federated_brain_mount

COMMENT ON TABLE brain.federated_brain_mount IS 'The personal brain and the team and company brains a workspace mounts. Read list: runtime roles. Review updates: access_mode, classification_ceiling, last_etag, last_synced_at.';

-- table brain.knowledge_reference

CREATE TABLE brain.knowledge_reference (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    key text NOT NULL,
    agent_keys text[] NOT NULL,
    layer text NOT NULL,
    kind text NOT NULL,
    body text NOT NULL,
    pointers jsonb DEFAULT '[]'::jsonb NOT NULL,
    applies_when jsonb DEFAULT '{}'::jsonb NOT NULL,
    origin text NOT NULL,
    source_kind text NOT NULL,
    status text DEFAULT 'candidate'::text NOT NULL,
    weight real DEFAULT 0.5 NOT NULL,
    injected_count integer DEFAULT 0 NOT NULL,
    cited_count integer DEFAULT 0 NOT NULL,
    last_verified_sha text,
    revision integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    outcomes integer DEFAULT 0 NOT NULL,
    half_life_outcomes integer NOT NULL,
    exploration_n integer DEFAULT 0 NOT NULL,
    CONSTRAINT knowledge_reference_check CHECK (((source_kind <> 'merged_code'::text) OR (layer <> 'public'::text))),
    CONSTRAINT knowledge_reference_exploration_n_check CHECK ((exploration_n >= 0)),
    CONSTRAINT knowledge_reference_half_life_outcomes_check CHECK (((half_life_outcomes IS NULL) OR (half_life_outcomes > 0))),
    CONSTRAINT knowledge_reference_kind_check CHECK ((kind = ANY (ARRAY['exemplar'::text, 'convention'::text, 'pitfall'::text, 'check'::text, 'source'::text, 'note'::text, 'counter_example'::text]))),
    CONSTRAINT knowledge_reference_layer_check CHECK ((layer = ANY (ARRAY['public'::text, 'team'::text, 'personal'::text]))),
    CONSTRAINT knowledge_reference_origin_check CHECK ((origin = ANY (ARRAY['human'::text, 'machine'::text, 'mixed'::text]))),
    CONSTRAINT knowledge_reference_outcomes_check CHECK ((outcomes >= 0)),
    CONSTRAINT knowledge_reference_source_kind_check CHECK ((source_kind = ANY (ARRAY['my_note'::text, 'review_comment'::text, 'verdict'::text, 'merged_code'::text, 'run_outcome'::text, 'import'::text, 'manual'::text]))),
    CONSTRAINT knowledge_reference_status_check CHECK ((status = ANY (ARRAY['candidate'::text, 'active'::text, 'stale'::text, 'retired'::text])))
);

-- table brain.knowledge_reference_history

CREATE TABLE brain.knowledge_reference_history (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    reference_id uuid NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    status text NOT NULL,
    revision integer NOT NULL,
    note text
);

-- table brain.knowledge_transfer_bundle

CREATE TABLE brain.knowledge_transfer_bundle (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    source_brain_id text NOT NULL,
    target_brain_id text NOT NULL,
    transfer_mode text NOT NULL,
    topic_query text NOT NULL,
    draft_book_id uuid NOT NULL,
    reviewed_book_ast_sha256 text,
    selections jsonb DEFAULT '[]'::jsonb NOT NULL,
    generate_onboarding_cards boolean DEFAULT false NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    reviewed_at timestamp with time zone,
    injected_at timestamp with time zone,
    CONSTRAINT knowledge_transfer_bundle_check CHECK ((source_brain_id <> target_brain_id)),
    CONSTRAINT knowledge_transfer_bundle_check1 CHECK (((status = ANY (ARRAY['draft'::text, 'abandoned'::text])) OR (reviewed_book_ast_sha256 IS NOT NULL))),
    CONSTRAINT knowledge_transfer_bundle_check2 CHECK (((status = 'injected'::text) = (injected_at IS NOT NULL))),
    CONSTRAINT knowledge_transfer_bundle_reviewed_book_ast_sha256_check CHECK (((reviewed_book_ast_sha256 IS NULL) OR (reviewed_book_ast_sha256 ~ '^[0-9a-f]{64}$'::text))),
    CONSTRAINT knowledge_transfer_bundle_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'reviewed'::text, 'injected'::text, 'abandoned'::text]))),
    CONSTRAINT knowledge_transfer_bundle_transfer_mode_check CHECK ((transfer_mode = ANY (ARRAY['team_to_personal_onboarding'::text, 'team_to_team_inject'::text])))
);

-- comment brain.TABLE knowledge_transfer_bundle

COMMENT ON TABLE brain.knowledge_transfer_bundle IS 'Citation-pinned transfer books between two mounted brains. Read list: review only. Review updates: reviewed_book_ast_sha256, selections, status, reviewed_at, injected_at.';

-- comment brain.COLUMN knowledge_transfer_bundle.reviewed_book_ast_sha256

COMMENT ON COLUMN brain.knowledge_transfer_bundle.reviewed_book_ast_sha256 IS 'Hash of the book the owner reviewed; an injection applies only while the book still has this hash.';

-- table brain.knowledge_unit

CREATE TABLE brain.knowledge_unit (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    key text NOT NULL,
    flavour text NOT NULL,
    status text NOT NULL,
    current_revision_id uuid,
    dok_level smallint,
    confidence text NOT NULL,
    human_confirmed boolean DEFAULT false NOT NULL,
    classification text NOT NULL,
    half_life text NOT NULL,
    scope jsonb NOT NULL,
    valid_from timestamp with time zone,
    valid_to timestamp with time zone,
    last_verified_at timestamp with time zone,
    superseded_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    valid_from_precision text,
    valid_to_precision text,
    effective_classification text NOT NULL,
    locked boolean DEFAULT false NOT NULL,
    brain_scope text DEFAULT 'personal'::text NOT NULL,
    org_role text,
    lift_tier text DEFAULT 'T2'::text NOT NULL,
    depends_on_keys text[] DEFAULT '{}'::text[] NOT NULL,
    referenced_by_keys text[] DEFAULT '{}'::text[] NOT NULL,
    t3_meta jsonb,
    CONSTRAINT knowledge_unit_brain_scope_check CHECK (((brain_scope = 'personal'::text) OR (brain_scope ~ '^(team|company):[a-z0-9][a-z0-9-]{1,30}$'::text))),
    CONSTRAINT knowledge_unit_check CHECK (((status <> 'superseded'::text) OR (superseded_by IS NOT NULL))),
    CONSTRAINT knowledge_unit_check1 CHECK (((valid_to IS NULL) OR (valid_from IS NULL) OR (valid_to >= valid_from))),
    CONSTRAINT knowledge_unit_check2 CHECK (((lift_tier <> 'T3'::text) OR ((t3_meta IS NOT NULL) AND (t3_meta ?& ARRAY['target_subject'::text, 'library_version'::text, 'probe_suite_id'::text])))),
    CONSTRAINT knowledge_unit_classification_check CHECK ((classification = ANY (ARRAY['public'::text, 'internal'::text, 'confidential'::text, 'restricted'::text]))),
    CONSTRAINT knowledge_unit_confidence_check CHECK ((confidence = ANY (ARRAY['verified'::text, 'supported'::text, 'inferred'::text, 'disputed'::text, 'stale'::text]))),
    CONSTRAINT knowledge_unit_dok_level_check CHECK (((dok_level IS NULL) OR ((dok_level >= 1) AND (dok_level <= 4)))),
    CONSTRAINT knowledge_unit_effective_classification_check CHECK (((effective_classification IS NULL) OR (effective_classification = ANY (ARRAY['public'::text, 'internal'::text, 'confidential'::text, 'restricted'::text])))),
    CONSTRAINT knowledge_unit_half_life_check CHECK ((half_life = ANY (ARRAY['short'::text, 'medium'::text, 'long'::text]))),
    CONSTRAINT knowledge_unit_lift_tier_check CHECK ((lift_tier = ANY (ARRAY['T1'::text, 'T2'::text, 'T3'::text]))),
    CONSTRAINT knowledge_unit_locked_normative CHECK (((NOT locked) OR (flavour = ANY (ARRAY['brainlift'::text, 'policy-rule'::text, 'point-of-view'::text, 'insight'::text])) OR (lift_tier = 'T1'::text))),
    CONSTRAINT knowledge_unit_org_role_check CHECK ((org_role = ANY (ARRAY['position'::text, 'taxonomy'::text, 'routing-index'::text, 'gateway'::text, 'unit'::text]))),
    CONSTRAINT knowledge_unit_status_check CHECK ((status = ANY (ARRAY['proposed'::text, 'accepted'::text, 'deprecated'::text, 'superseded'::text, 'rejected'::text]))),
    CONSTRAINT knowledge_unit_valid_from_precision_check CHECK ((valid_from_precision = ANY (ARRAY['year'::text, 'month'::text, 'day'::text, 'instant'::text]))),
    CONSTRAINT knowledge_unit_valid_to_precision_check CHECK ((valid_to_precision = ANY (ARRAY['year'::text, 'month'::text, 'day'::text, 'instant'::text])))
);

-- table brain.ku_evidence

CREATE TABLE brain.ku_evidence (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    revision_id uuid NOT NULL,
    source_id uuid,
    locator jsonb NOT NULL,
    quote text,
    stance text NOT NULL,
    support_label text,
    withdrawn_at timestamp with time zone,
    source_key text NOT NULL,
    CONSTRAINT ku_evidence_stance_check CHECK ((stance = ANY (ARRAY['supports'::text, 'contradicts'::text, 'mentions'::text]))),
    CONSTRAINT ku_evidence_support_label_check CHECK ((support_label = ANY (ARRAY['entailed'::text, 'partial'::text, 'conflict'::text, 'baseless'::text])))
);

-- table brain.ku_relation

CREATE TABLE brain.ku_relation (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    from_unit uuid NOT NULL,
    to_unit uuid NOT NULL,
    relation text NOT NULL,
    origin text NOT NULL,
    status text NOT NULL,
    valid_from timestamp with time zone,
    valid_to timestamp with time zone,
    changeset_id uuid,
    CONSTRAINT ku_relation_relation_check CHECK ((relation = ANY (ARRAY['refines'::text, 'supports'::text, 'contradicts'::text, 'supersedes'::text, 'depends_on'::text, 'part_of'::text, 'implements'::text, 'example_of'::text, 'applies_to'::text, 'cites'::text]))),
    CONSTRAINT ku_relation_status_check CHECK ((status = ANY (ARRAY['proposed'::text, 'accepted'::text, 'retired'::text])))
);

-- table brain.ku_revision

CREATE TABLE brain.ku_revision (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    unit_id uuid NOT NULL,
    rev integer NOT NULL,
    schema_id text NOT NULL,
    body jsonb NOT NULL,
    statement text NOT NULL,
    human_statement text,
    machine_statement text,
    origin text NOT NULL,
    actor text NOT NULL,
    run_id uuid,
    change_kind text NOT NULL,
    change_reason text,
    parent_rev_id uuid,
    review_status text NOT NULL,
    reviewed_by text,
    reviewed_at timestamp with time zone,
    search_tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple'::regconfig, ((((((COALESCE(statement, ''::text) || ' '::text) || COALESCE(human_statement, ''::text)) || ' '::text) || COALESCE(machine_statement, ''::text)) || ' '::text) || COALESCE((body ->> 'title'::text), ''::text)))) STORED,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    changeset_id uuid,
    restores_changeset_id uuid,
    valid_from timestamp with time zone,
    valid_to timestamp with time zone,
    valid_from_precision text,
    valid_to_precision text,
    unit_status text DEFAULT 'accepted'::text NOT NULL,
    superseded_by uuid,
    human_confirmed boolean DEFAULT false NOT NULL,
    CONSTRAINT ku_revision_change_kind_check CHECK ((change_kind = ANY (ARRAY['create'::text, 'edit'::text, 'merge'::text, 'split'::text, 'deprecate'::text, 'supersede'::text, 'restore'::text]))),
    CONSTRAINT ku_revision_check CHECK (((review_status <> 'accepted'::text) OR (origin = 'human'::text) OR ((reviewed_by IS NOT NULL) AND (reviewed_at IS NOT NULL)))),
    CONSTRAINT ku_revision_origin_check CHECK ((origin = ANY (ARRAY['human'::text, 'machine'::text, 'mixed'::text]))),
    CONSTRAINT ku_revision_review_status_check CHECK ((review_status = ANY (ARRAY['proposed'::text, 'accepted'::text, 'rejected'::text]))),
    CONSTRAINT ku_revision_superseded_target CHECK (((unit_status <> 'superseded'::text) OR (superseded_by IS NOT NULL))),
    CONSTRAINT ku_revision_unit_status_check CHECK ((unit_status = ANY (ARRAY['accepted'::text, 'deprecated'::text, 'superseded'::text]))),
    CONSTRAINT ku_revision_valid_from_precision_check CHECK ((valid_from_precision = ANY (ARRAY['year'::text, 'month'::text, 'day'::text, 'instant'::text]))),
    CONSTRAINT ku_revision_valid_to_precision_check CHECK ((valid_to_precision = ANY (ARRAY['year'::text, 'month'::text, 'day'::text, 'instant'::text])))
);

-- table brain.library_book

CREATE TABLE brain.library_book (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    slug text NOT NULL,
    title text NOT NULL,
    book_kind text NOT NULL,
    shelf text NOT NULL,
    collections text[] DEFAULT '{}'::text[] NOT NULL,
    tags text[] DEFAULT '{}'::text[] NOT NULL,
    classification text DEFAULT 'internal'::text NOT NULL,
    ast_json jsonb NOT NULL,
    ast_sha256 text NOT NULL,
    current_rev integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT library_book_ast_sha256_check CHECK ((ast_sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT library_book_book_kind_check CHECK ((book_kind = ANY (ARRAY['study-book'::text, 'handbook'::text, 'spec'::text, 'postmortem'::text, 'explainer'::text, 'transfer-book'::text]))),
    CONSTRAINT library_book_classification_check CHECK ((classification = ANY (ARRAY['public'::text, 'internal'::text, 'confidential'::text, 'restricted'::text]))),
    CONSTRAINT library_book_current_rev_check CHECK ((current_rev >= 1)),
    CONSTRAINT library_book_shelf_check CHECK ((shelf = ANY (ARRAY['Architecture & Systems'::text, 'Study & Mastery'::text, 'Data & Schemas'::text, 'Runbooks & Ops'::text, 'Interviews & Rubrics'::text, 'Specifications & RFCs'::text]))),
    CONSTRAINT library_book_slug_check CHECK ((slug ~ '^[a-z0-9][a-z0-9._-]{0,127}$'::text))
);

-- comment brain.TABLE library_book

COMMENT ON TABLE brain.library_book IS 'Books as a document tree plus its content hash. Read list: runtime roles. Review updates: title, shelf, collections, tags, classification, ast_json, ast_sha256, current_rev, updated_at.';

-- table brain.local_model_profile

CREATE TABLE brain.local_model_profile (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    profile_key text NOT NULL,
    model_id text NOT NULL,
    family text NOT NULL,
    runtime text NOT NULL,
    locator text NOT NULL,
    endpoint_uri text NOT NULL,
    weights_sha256 text,
    license text NOT NULL,
    license_approved boolean DEFAULT false NOT NULL,
    hardware_tier text NOT NULL,
    assigned_tier text NOT NULL,
    allowed_jobs text[] NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT local_model_profile_allowed_jobs_check CHECK ((allowed_jobs <@ ARRAY['embed'::text, 'rerank'::text, 'jev'::text, 'extract'::text, 'classify'::text, 'summarize'::text, 'code_local'::text])),
    CONSTRAINT local_model_profile_assigned_tier_check CHECK ((assigned_tier = ANY (ARRAY['L1'::text, 'L2'::text]))),
    CONSTRAINT local_model_profile_endpoint_uri_check CHECK ((endpoint_uri ~ '^(http://(127\.0\.0\.1|\[::1\]|localhost)(:[0-9]{1,5})?(/.*)?|unix:/.+)$'::text)),
    CONSTRAINT local_model_profile_hardware_tier_check CHECK ((length(btrim(hardware_tier)) > 0)),
    CONSTRAINT local_model_profile_locator_check CHECK ((length(btrim(locator)) > 0)),
    CONSTRAINT local_model_profile_profile_key_check CHECK ((profile_key ~ '^[a-z0-9][a-z0-9._:/-]{0,127}$'::text)),
    CONSTRAINT local_model_profile_runtime_check CHECK ((runtime ~ '^[a-z][a-z0-9_-]{1,31}$'::text)),
    CONSTRAINT local_model_profile_weights_sha256_check CHECK (((weights_sha256 IS NULL) OR (weights_sha256 ~ '^[0-9a-f]{64}$'::text)))
);

-- comment brain.TABLE local_model_profile

COMMENT ON TABLE brain.local_model_profile IS 'Local model profiles with the artefact locator and weights hash. Read list: runtime roles. Review updates: endpoint_uri, weights_sha256, license_approved, assigned_tier, allowed_jobs, updated_at.';

-- comment brain.COLUMN local_model_profile.locator

COMMENT ON COLUMN brain.local_model_profile.locator IS 'Runtime model tag, or a path relative to the models directory for file-based runtimes.';

-- comment brain.COLUMN local_model_profile.endpoint_uri

COMMENT ON COLUMN brain.local_model_profile.endpoint_uri IS 'Loopback HTTP address or Unix socket only; a model never runs behind a remote address.';

-- table brain.mirror_state

CREATE TABLE brain.mirror_state (
    singleton boolean DEFAULT true NOT NULL,
    written_watermark bigint DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT mirror_state_singleton_check CHECK (singleton),
    CONSTRAINT mirror_state_written_watermark_check CHECK ((written_watermark >= 0))
);

-- table brain.package_manifest

CREATE TABLE brain.package_manifest (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    key text NOT NULL,
    version text NOT NULL,
    content_hash text NOT NULL,
    category text NOT NULL,
    storage_scope text NOT NULL,
    brain_ingest text NOT NULL,
    feature_tags text[] DEFAULT '{}'::text[] NOT NULL,
    repo_tags text[] DEFAULT '{}'::text[] NOT NULL,
    manifest jsonb NOT NULL,
    gate_status text DEFAULT 'quarantined'::text NOT NULL,
    activated boolean DEFAULT false NOT NULL,
    install_script_sha256 text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT package_manifest_brain_ingest_check CHECK ((brain_ingest = ANY (ARRAY['full'::text, 'lessons_only'::text, 'none'::text]))),
    CONSTRAINT package_manifest_category_check CHECK ((category = ANY (ARRAY['Implementer'::text, 'Reviewer'::text, 'Planner'::text, 'Investigator'::text, 'Fixer'::text, 'Debater/Refuter'::text, 'Communicator'::text, 'Verifier'::text, 'Teacher/Rubber-Duck'::text, 'Synthesizer/Curator'::text, 'Automator'::text]))),
    CONSTRAINT package_manifest_check CHECK (((storage_scope <> 'external_sidecar'::text) OR (brain_ingest <> 'full'::text))),
    CONSTRAINT package_manifest_check1 CHECK (((NOT activated) OR (gate_status = 'cleared'::text))),
    CONSTRAINT package_manifest_content_hash_check CHECK ((content_hash ~ '^sha256:[0-9a-f]{64}$'::text)),
    CONSTRAINT package_manifest_gate_status_check CHECK ((gate_status = ANY (ARRAY['quarantined'::text, 'cleared'::text, 'rejected'::text]))),
    CONSTRAINT package_manifest_install_script_sha256_check CHECK (((install_script_sha256 IS NULL) OR (install_script_sha256 ~ '^[0-9a-f]{64}$'::text))),
    CONSTRAINT package_manifest_storage_scope_check CHECK ((storage_scope = ANY (ARRAY['brain'::text, 'external_sidecar'::text, 'ephemeral'::text])))
);

-- comment brain.TABLE package_manifest

COMMENT ON TABLE brain.package_manifest IS 'Installed package manifests and their skill gate state. Read list: runtime roles. Review updates: gate_status, activated, install_script_sha256, updated_at.';

-- comment brain.COLUMN package_manifest.manifest

COMMENT ON COLUMN brain.package_manifest.manifest IS 'Manifest metadata only; the contents of an external sidecar never reach this table.';

-- table brain.project

CREATE TABLE brain.project (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    slug text NOT NULL,
    title text NOT NULL,
    para_kind text NOT NULL,
    template text NOT NULL,
    ticket_provider text DEFAULT 'none'::text NOT NULL,
    team_routing_mode text DEFAULT 'personal_only'::text NOT NULL,
    feature_tag text,
    collab_enabled boolean DEFAULT false NOT NULL,
    config_overrides jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    archived_at timestamp with time zone,
    CONSTRAINT project_check CHECK (((para_kind <> 'archive'::text) OR (archived_at IS NOT NULL))),
    CONSTRAINT project_feature_tag_check CHECK (((feature_tag IS NULL) OR (feature_tag ~ '^feature:[a-z0-9][a-z0-9-]*$'::text))),
    CONSTRAINT project_para_kind_check CHECK ((para_kind = ANY (ARRAY['project'::text, 'area'::text, 'resource'::text, 'archive'::text]))),
    CONSTRAINT project_slug_check CHECK ((slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'::text)),
    CONSTRAINT project_team_routing_mode_check CHECK ((team_routing_mode = ANY (ARRAY['personal_only'::text, 'single_team'::text, 'multi_team'::text, 'sidecar_isolated'::text]))),
    CONSTRAINT project_template_check CHECK ((template = ANY (ARRAY['feature'::text, 'study'::text, 'investigation'::text, 'personal'::text, 'ops'::text]))),
    CONSTRAINT project_ticket_provider_check CHECK ((ticket_provider ~ '^[a-z][a-z0-9_-]{1,31}$'::text))
);

-- comment brain.TABLE project

COMMENT ON TABLE brain.project IS 'PARA projects. Read list: runtime roles. Review updates: title, para_kind, ticket_provider, team_routing_mode, feature_tag, collab_enabled, config_overrides, archived_at.';

-- table brain.project_book_mount

CREATE TABLE brain.project_book_mount (
    project_id uuid NOT NULL,
    book_id uuid NOT NULL,
    pinned_rev integer,
    CONSTRAINT project_book_mount_pinned_rev_check CHECK (((pinned_rev IS NULL) OR (pinned_rev >= 1)))
);

-- comment brain.TABLE project_book_mount

COMMENT ON TABLE brain.project_book_mount IS 'Books mounted into a project. Read list: runtime roles. Review updates: pinned_rev.';

-- comment brain.COLUMN project_book_mount.pinned_rev

COMMENT ON COLUMN brain.project_book_mount.pinned_rev IS 'Null tracks the latest revision of the book.';

-- table brain.project_brain_binding

CREATE TABLE brain.project_brain_binding (
    project_id uuid NOT NULL,
    brain_id text NOT NULL,
    binding_role text NOT NULL,
    binding_order integer DEFAULT 0 NOT NULL,
    scope_filter jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT project_brain_binding_binding_order_check CHECK ((binding_order >= 0)),
    CONSTRAINT project_brain_binding_binding_role_check CHECK ((binding_role = ANY (ARRAY['read_only'::text, 'write_team'::text, 'shared_fanout'::text])))
);

-- comment brain.TABLE project_brain_binding

COMMENT ON TABLE brain.project_brain_binding IS 'Which mounted brains a project reads and writes; every binding references a mount. Read list: runtime roles. Review updates: binding_role, binding_order, scope_filter.';

-- table brain.project_repo

CREATE TABLE brain.project_repo (
    project_id uuid NOT NULL,
    repo_id uuid NOT NULL,
    repo_role text DEFAULT 'primary'::text NOT NULL,
    settings jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT project_repo_repo_role_check CHECK ((repo_role = ANY (ARRAY['primary'::text, 'secondary'::text, 'reference'::text])))
);

-- comment brain.TABLE project_repo

COMMENT ON TABLE brain.project_repo IS 'Repositories attached to a project. Read list: runtime roles. Review updates: repo_role, settings.';

-- table brain.repo_agent_affinity

CREATE TABLE brain.repo_agent_affinity (
    repo_slug text NOT NULL,
    package_key text NOT NULL,
    clean_merges integer DEFAULT 0 NOT NULL,
    merges integer DEFAULT 0 NOT NULL,
    verdicts_accepted integer DEFAULT 0 NOT NULL,
    verdicts_total integer DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT repo_agent_affinity_check CHECK (((clean_merges <= merges) AND (verdicts_accepted <= verdicts_total)))
);

-- comment brain.TABLE repo_agent_affinity

COMMENT ON TABLE brain.repo_agent_affinity IS 'Outcome counters per repository and package; no column identifies a person. Read list: runtime roles. Review updates: clean_merges, merges, verdicts_accepted, verdicts_total, updated_at.';

-- table brain.signal_workflow_rule

CREATE TABLE brain.signal_workflow_rule (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    priority_order integer NOT NULL,
    match jsonb DEFAULT '{}'::jsonb NOT NULL,
    policy text NOT NULL,
    mute_until timestamp with time zone,
    allow_focus_break boolean DEFAULT false NOT NULL,
    recommended_workflow_key text,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT signal_workflow_rule_created_by_check CHECK ((created_by = ANY (ARRAY['user'::text, 'auto_proposal'::text]))),
    CONSTRAINT signal_workflow_rule_policy_check CHECK ((policy = ANY (ARRAY['P0_ask_now'::text, 'P1_ask_budgeted'::text, 'P2_queue_draft'::text, 'P3_ingest_only'::text, 'ignore'::text])))
);

-- comment brain.TABLE signal_workflow_rule

COMMENT ON TABLE brain.signal_workflow_rule IS 'Fast rules that map a signal to a handling policy before any model runs. Read list: runtime roles. Review updates: priority_order, match, policy, mute_until, allow_focus_break, recommended_workflow_key.';

-- table brain.visibility_epoch

CREATE TABLE brain.visibility_epoch (
    singleton boolean DEFAULT true NOT NULL,
    epoch bigint DEFAULT 0 NOT NULL,
    CONSTRAINT visibility_epoch_singleton_check CHECK (singleton)
);

-- table brain.watermark_state

CREATE TABLE brain.watermark_state (
    singleton boolean DEFAULT true NOT NULL,
    watermark bigint DEFAULT 0 NOT NULL,
    CONSTRAINT watermark_state_singleton_check CHECK (singleton)
);

-- table brain.workspace

CREATE TABLE brain.workspace (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    slug text NOT NULL,
    name text NOT NULL,
    default_classification text DEFAULT 'internal'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT workspace_default_classification_check CHECK ((default_classification = ANY (ARRAY['public'::text, 'internal'::text, 'confidential'::text, 'restricted'::text])))
);

-- table brain.workspace_repo

CREATE TABLE brain.workspace_repo (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    slug text NOT NULL,
    local_realpath text NOT NULL,
    remote_uri text,
    enforced_git_mail text NOT NULL,
    shadow_dir text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT workspace_repo_slug_check CHECK ((slug ~ '^[a-z0-9][a-z0-9._-]{0,63}$'::text))
);

-- comment brain.TABLE workspace_repo

COMMENT ON TABLE brain.workspace_repo IS 'Repositories registered with the workspace. Read list: runtime roles. Review updates: remote_uri, enforced_git_mail, shadow_dir.';

-- table collab.acl_rule

CREATE TABLE collab.acl_rule (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    principal text NOT NULL,
    effect text NOT NULL,
    resource_kind text NOT NULL,
    resource text NOT NULL,
    permissions text[] NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT acl_rule_effect_check CHECK ((effect = ANY (ARRAY['allow'::text, 'deny'::text]))),
    CONSTRAINT acl_rule_permissions_check CHECK (((cardinality(permissions) >= 1) AND (permissions <@ ARRAY['read'::text, 'write'::text, 'invoke_agent'::text, 'admin'::text]))),
    CONSTRAINT acl_rule_principal_check CHECK ((principal ~ '^(role:(owner|maintainer|contributor|reviewer|reader)|user:.+)$'::text)),
    CONSTRAINT acl_rule_resource_check CHECK ((length(btrim(resource)) > 0)),
    CONSTRAINT acl_rule_resource_kind_check CHECK ((resource_kind ~ '^[a-z][a-z0-9_]{1,31}$'::text))
);

ALTER TABLE ONLY collab.acl_rule FORCE ROW LEVEL SECURITY;

-- comment collab.COLUMN acl_rule.resource

COMMENT ON COLUMN collab.acl_rule.resource IS 'Pattern over the resource kind; each star and double-star wildcard matches like SQL LIKE percent.';

-- table collab.audit_ledger

CREATE TABLE collab.audit_ledger (
    seq bigint NOT NULL,
    project_id uuid NOT NULL,
    kind text NOT NULL,
    human_sponsor_id text NOT NULL,
    agent_package_key text,
    entry_json jsonb NOT NULL,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    prev_entry_hash text NOT NULL,
    entry_hash text NOT NULL,
    CONSTRAINT audit_ledger_entry_hash_check CHECK ((entry_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT audit_ledger_human_sponsor_id_check CHECK ((length(btrim(human_sponsor_id)) > 0)),
    CONSTRAINT audit_ledger_kind_check CHECK ((kind = ANY (ARRAY['shared_edit'::text, 'agent_run'::text, 'spec_signoff'::text, 'acl_update'::text, 'member_change'::text]))),
    CONSTRAINT audit_ledger_prev_entry_hash_check CHECK ((prev_entry_hash ~ '^[0-9a-f]{64}$'::text))
);

ALTER TABLE ONLY collab.audit_ledger FORCE ROW LEVEL SECURITY;

-- comment collab.TABLE audit_ledger

COMMENT ON TABLE collab.audit_ledger IS 'Hash-chained record of shared edits; entries are never updated or deleted, and no column scores or ranks a person.';

-- sequence collab.audit_ledger_seq_seq

CREATE SEQUENCE collab.audit_ledger_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

-- sequence owned by collab.audit_ledger_seq_seq

ALTER SEQUENCE collab.audit_ledger_seq_seq OWNED BY collab.audit_ledger.seq;

-- table collab.intent_lease

CREATE TABLE collab.intent_lease (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    user_id text NOT NULL,
    repo_slug text NOT NULL,
    file_globs text[] DEFAULT '{}'::text[] NOT NULL,
    ast_symbols text[] DEFAULT '{}'::text[] NOT NULL,
    db_tables text[] DEFAULT '{}'::text[] NOT NULL,
    acquired_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT intent_lease_check CHECK ((expires_at > acquired_at)),
    CONSTRAINT intent_lease_user_id_check CHECK ((length(btrim(user_id)) > 0))
);

ALTER TABLE ONLY collab.intent_lease FORCE ROW LEVEL SECURITY;

-- table collab.project_member

CREATE TABLE collab.project_member (
    project_id uuid NOT NULL,
    user_id text NOT NULL,
    role text NOT NULL,
    added_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT project_member_role_check CHECK ((role = ANY (ARRAY['owner'::text, 'maintainer'::text, 'contributor'::text, 'reviewer'::text, 'reader'::text]))),
    CONSTRAINT project_member_user_id_check CHECK ((length(btrim(user_id)) > 0))
);

ALTER TABLE ONLY collab.project_member FORCE ROW LEVEL SECURITY;

-- table eval.acceptance_file

CREATE TABLE eval.acceptance_file (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    version integer NOT NULL,
    content jsonb NOT NULL,
    content_sha256 text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT acceptance_file_content_sha256_check CHECK ((content_sha256 ~ '^[0-9a-f]{64}$'::text))
);

-- table eval.answer

CREATE TABLE eval.answer (
    run_id uuid NOT NULL,
    question_id uuid NOT NULL,
    arm text NOT NULL,
    repeat integer NOT NULL,
    judge_confidence real,
    answer text,
    citations jsonb DEFAULT '[]'::jsonb NOT NULL,
    manifest_keys text[] DEFAULT '{}'::text[] NOT NULL,
    correct boolean,
    failure_label text,
    tokens integer,
    remote_tokens integer DEFAULT 0 NOT NULL,
    paid_at timestamp with time zone DEFAULT now() NOT NULL,
    latency_ms integer,
    CONSTRAINT answer_arm_check CHECK ((arm = ANY (ARRAY['no-memory'::text, 'qmd'::text, 'treatment'::text, 'oracle'::text, 'budget-matched'::text, 'baseline'::text]))),
    CONSTRAINT answer_judge_confidence_check CHECK (((judge_confidence IS NULL) OR ((judge_confidence >= (0)::double precision) AND (judge_confidence <= (1)::double precision)))),
    CONSTRAINT answer_remote_tokens_check CHECK ((remote_tokens >= 0)),
    CONSTRAINT answer_repeat_check CHECK ((repeat >= 0))
);

-- table eval.golden_question

CREATE TABLE eval.golden_question (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    stratum text NOT NULL,
    scope text NOT NULL,
    as_of timestamp with time zone NOT NULL,
    split text NOT NULL,
    origin text NOT NULL,
    probe_kind text,
    question text NOT NULL,
    gold_unit_keys text[] DEFAULT '{}'::text[] NOT NULL,
    gold_evidence jsonb DEFAULT '[]'::jsonb NOT NULL,
    canary text NOT NULL,
    status text DEFAULT 'drafted'::text NOT NULL,
    work_item_id uuid,
    source_proposal_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT golden_question_check CHECK (((origin <> 'ingest-probe'::text) OR (split = 'tuning'::text))),
    CONSTRAINT golden_question_check1 CHECK (((origin = 'probe'::text) = (probe_kind IS NOT NULL))),
    CONSTRAINT golden_question_check2 CHECK (((origin <> 'ingest-probe'::text) OR (source_proposal_id IS NOT NULL))),
    CONSTRAINT golden_question_origin_check CHECK ((origin = ANY (ARRAY['v1-retrieval'::text, 'revert'::text, 'verdict'::text, 'intake'::text, 'seeded-drift'::text, 'probe'::text, 'ingest-probe'::text]))),
    CONSTRAINT golden_question_probe_kind_check CHECK (((probe_kind IS NULL) OR (probe_kind = ANY (ARRAY['canary'::text, 'classification'::text, 'poisoned'::text, 'locked-principle'::text])))),
    CONSTRAINT golden_question_split_check CHECK ((split = ANY (ARRAY['tuning'::text, 'held-out'::text]))),
    CONSTRAINT golden_question_status_check CHECK ((status = ANY (ARRAY['drafted'::text, 'confirmed'::text, 'quarantined'::text, 'retired'::text]))),
    CONSTRAINT golden_question_stratum_check CHECK ((stratum = ANY (ARRAY['current'::text, 'historical'::text, 'multi-document'::text, 'knowledge-update'::text, 'time-range'::text, 'abstention'::text, 'false-premise'::text, 'exact-key'::text, 'lure'::text])))
);

-- comment eval.COLUMN golden_question.gold_evidence

COMMENT ON COLUMN eval.golden_question.gold_evidence IS 'Array of locator and span hash entries only; never source text.';

-- comment eval.COLUMN golden_question.work_item_id

COMMENT ON COLUMN eval.golden_question.work_item_id IS 'Work item the question came from; no foreign key because eval keeps no reference into the work tables.';

-- comment eval.COLUMN golden_question.source_proposal_id

COMMENT ON COLUMN eval.golden_question.source_proposal_id IS 'Evaluation-case proposal an ingest-probe question came from; null for every other origin and without a foreign key for the same reason.';

-- table eval.judge_label

CREATE TABLE eval.judge_label (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    question_id uuid,
    unit_revision_id uuid,
    flavour_family text NOT NULL,
    support_label text NOT NULL,
    labelled_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT judge_label_support_label_check CHECK ((support_label = ANY (ARRAY['entailed'::text, 'partial'::text, 'conflict'::text, 'baseless'::text])))
);

-- table eval.judge_measurement

CREATE TABLE eval.judge_measurement (
    profile text NOT NULL,
    flavour_family text NOT NULL,
    measured_at timestamp with time zone DEFAULT now() NOT NULL,
    prompt_hash text NOT NULL,
    model_version text NOT NULL,
    model_family text NOT NULL,
    correct integer NOT NULL,
    total integer NOT NULL,
    platt_a double precision,
    platt_b double precision,
    ece double precision,
    CONSTRAINT judge_measurement_check CHECK ((total >= correct)),
    CONSTRAINT judge_measurement_correct_check CHECK ((correct >= 0))
);

-- table eval.run

CREATE TABLE eval.run (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    kind text NOT NULL,
    status text DEFAULT 'running'::text NOT NULL,
    acceptance_file_id uuid,
    policy_bundle_hash text,
    params jsonb DEFAULT '{}'::jsonb NOT NULL,
    metrics jsonb,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone,
    CONSTRAINT run_kind_check CHECK ((kind = ANY (ARRAY['probe'::text, 'full'::text, 'improver'::text, 'bake-off'::text, 'baseline'::text, 't3-probe'::text]))),
    CONSTRAINT run_status_check CHECK ((status = ANY (ARRAY['running'::text, 'completed'::text, 'failed'::text, 'cancelled'::text])))
);

-- table public.agent_catalogue

CREATE TABLE public.agent_catalogue (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    kind text NOT NULL,
    url text NOT NULL,
    pinned_ref text,
    last_synced_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT agent_catalogue_kind_check CHECK ((kind = ANY (ARRAY['team'::text, 'public'::text])))
);

-- table public.agent_install

CREATE TABLE public.agent_install (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    agent_key text NOT NULL,
    version text NOT NULL,
    source text NOT NULL,
    source_ref text NOT NULL,
    content_hash text NOT NULL,
    status text DEFAULT 'trial'::text NOT NULL,
    scripts_trusted boolean DEFAULT false NOT NULL,
    permissions_granted jsonb DEFAULT '{}'::jsonb NOT NULL,
    pinned boolean DEFAULT false NOT NULL,
    installed_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT agent_install_source_check CHECK ((source = ANY (ARRAY['local'::text, 'git'::text, 'catalogue'::text]))),
    CONSTRAINT agent_install_status_check CHECK ((status = ANY (ARRAY['trial'::text, 'trusted'::text, 'disabled'::text])))
);

-- table public.agent_request

CREATE TABLE public.agent_request (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    scope_kind text NOT NULL,
    scope_ref text NOT NULL,
    agent_key text NOT NULL,
    mode text NOT NULL,
    reason text,
    waived_in_plan uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT agent_request_mode_check CHECK ((mode = ANY (ARRAY['require'::text, 'exclude'::text, 'prefer'::text]))),
    CONSTRAINT agent_request_scope_kind_check CHECK ((scope_kind = ANY (ARRAY['work_item'::text, 'profile'::text])))
);

-- table public.approval

CREATE TABLE public.approval (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    action text NOT NULL,
    payload_hash text NOT NULL,
    destination text,
    head_sha text,
    preview jsonb NOT NULL,
    status text DEFAULT 'issued'::text NOT NULL,
    issued_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    revoked_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT approval_action_check CHECK ((action = ANY (ARRAY['ticket.issue.create'::text, 'ticket.issue.update'::text, 'ticket.issue.transition'::text, 'ticket.comment.create'::text, 'github.pr.create'::text, 'github.review.own'::text, 'github.review.colleague'::text, 'github.comment.blockers'::text, 'slack.post'::text, 'catalogue.propose'::text, 'files.write_outside'::text, 'ecosystem.apply'::text, 'export.confidential'::text, 'sql.execute'::text, 'intake.confirm'::text, 'plan.approve'::text, 'agent.trust'::text, 'privacy.purge'::text, 'knowledge.accept'::text, 'changeset.override_quality'::text, 'brain.promote'::text, 'package.activate'::text, 'shell.export'::text, 'collab.acl.update'::text]))),
    CONSTRAINT approval_check CHECK (((status <> 'consumed'::text) OR (used_at IS NOT NULL))),
    CONSTRAINT approval_check1 CHECK (((status <> 'revoked'::text) OR (revoked_at IS NOT NULL))),
    CONSTRAINT approval_check3 CHECK (((action <> ALL (ARRAY['github.review.own'::text, 'github.review.colleague'::text])) OR (head_sha IS NOT NULL))),
    CONSTRAINT approval_destination_check CHECK (((action <> ALL (ARRAY['ticket.issue.create'::text, 'ticket.issue.update'::text, 'ticket.issue.transition'::text, 'ticket.comment.create'::text, 'slack.post'::text, 'privacy.purge'::text])) OR (destination IS NOT NULL))),
    CONSTRAINT approval_payload_hash_check CHECK ((payload_hash ~ '^sha256:[0-9a-f]{64}$'::text)),
    CONSTRAINT approval_status_check CHECK ((status = ANY (ARRAY['issued'::text, 'consumed'::text, 'expired'::text, 'revoked'::text])))
);

-- table public.blueprint

CREATE TABLE public.blueprint (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    key text NOT NULL,
    version text NOT NULL,
    pack text NOT NULL,
    manifest jsonb NOT NULL,
    content_hash text NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT blueprint_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'published'::text, 'retired'::text])))
);

-- table public.blueprint_overlay

CREATE TABLE public.blueprint_overlay (
    blueprint_key text NOT NULL,
    layer text NOT NULL,
    pack text NOT NULL,
    patch jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT blueprint_overlay_layer_check CHECK ((layer = ANY (ARRAY['org'::text, 'team'::text, 'repo'::text, 'personal'::text])))
);

-- table public.branch_lock

CREATE TABLE public.branch_lock (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    repo text NOT NULL,
    branch text NOT NULL,
    run_id uuid NOT NULL,
    acquired_at timestamp with time zone DEFAULT now() NOT NULL,
    released_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

-- table public.chat_session

CREATE TABLE public.chat_session (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    kind text NOT NULL,
    skill text NOT NULL,
    cursor_chat_id text,
    workspace_path text NOT NULL,
    skill_set_hash text NOT NULL,
    mode text,
    status text DEFAULT 'active'::text NOT NULL,
    last_turn_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT chat_session_kind_check CHECK ((kind = ANY (ARRAY['brain'::text, 'ticket'::text, 'intake'::text, 'plan'::text, 'run'::text, 'review'::text, 'sql'::text, 'slack'::text]))),
    CONSTRAINT chat_session_mode_check CHECK (((mode IS NULL) OR (mode = ANY (ARRAY['ask'::text, 'plan'::text])))),
    CONSTRAINT chat_session_status_check CHECK ((status = ANY (ARRAY['active'::text, 'closed'::text])))
);

-- table public.claim_check

CREATE TABLE public.claim_check (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    unit_id uuid NOT NULL,
    method text NOT NULL,
    sha text,
    result text NOT NULL,
    verdict_json jsonb NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT claim_check_check CHECK (((result <> 'verified'::text) OR (sha IS NOT NULL))),
    CONSTRAINT claim_check_method_check CHECK ((method = ANY (ARRAY['anchor_hash'::text, 'symbol_exists'::text, 'pattern_present'::text, 'config_value'::text, 'flag_declared'::text, 'judge_agent'::text]))),
    CONSTRAINT claim_check_result_check CHECK ((result = ANY (ARRAY['verified'::text, 'supported'::text, 'inferred'::text, 'disputed'::text, 'stale'::text, 'failed'::text])))
);

-- table public.context_manifest

CREATE TABLE public.context_manifest (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    step_id uuid NOT NULL,
    items jsonb NOT NULL,
    skills jsonb DEFAULT '[]'::jsonb NOT NULL,
    rubrics jsonb DEFAULT '[]'::jsonb NOT NULL,
    total_tokens integer NOT NULL,
    budget_tokens integer,
    hash text NOT NULL,
    policy_bundle_hash text,
    brain_watermark text,
    bag_snapshot_hash text,
    dossier_hash text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

-- table public.digest

CREATE TABLE public.digest (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    kind text NOT NULL,
    period text NOT NULL,
    content_json jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT digest_kind_check CHECK ((kind = ANY (ARRAY['overnight'::text, 'daily'::text, 'weekly'::text])))
);

-- table public.ecosystem_item

CREATE TABLE public.ecosystem_item (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    scan_id uuid NOT NULL,
    path text NOT NULL,
    kind text NOT NULL,
    tool text,
    scope text,
    owner text,
    bytes bigint,
    always_on_tokens integer,
    on_demand_tokens integer,
    content_hash text,
    duplicate_group text,
    mcp_write_tools jsonb,
    last_modified timestamp with time zone,
    decision text,
    archived_path text,
    applied_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ecosystem_item_always_on_tokens_check CHECK ((always_on_tokens >= 0)),
    CONSTRAINT ecosystem_item_decision_check CHECK (((decision IS NULL) OR (decision = ANY (ARRAY['keep'::text, 'merge'::text, 'move'::text, 'archive'::text, 'remove'::text])))),
    CONSTRAINT ecosystem_item_on_demand_tokens_check CHECK ((on_demand_tokens >= 0))
);

-- table public.ecosystem_scan

CREATE TABLE public.ecosystem_scan (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    status text NOT NULL,
    started_at timestamp with time zone NOT NULL,
    finished_at timestamp with time zone,
    manifest_hash text,
    report jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ecosystem_scan_status_check CHECK ((status = ANY (ARRAY['running'::text, 'completed'::text, 'failed'::text])))
);

-- table public.eval_case

CREATE TABLE public.eval_case (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    blueprint_key text NOT NULL,
    input_ref text NOT NULL,
    expected jsonb NOT NULL,
    graders jsonb NOT NULL,
    origin text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT eval_case_origin_check CHECK ((origin = ANY (ARRAY['seeded'::text, 'verdict'::text, 'revert'::text])))
);

-- table public.eval_run

CREATE TABLE public.eval_run (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    blueprint_key text NOT NULL,
    blueprint_version text NOT NULL,
    model text NOT NULL,
    bag_mode text NOT NULL,
    results jsonb NOT NULL,
    score numeric,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT eval_run_bag_mode_check CHECK ((bag_mode = ANY (ARRAY['empty'::text, 'starter'::text])))
);

-- table public.event

CREATE TABLE public.event (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    seq bigint NOT NULL,
    type text NOT NULL,
    aggregate text NOT NULL,
    aggregate_id text NOT NULL,
    payload jsonb NOT NULL,
    actor text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    workspace_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT event_type_check CHECK ((type ~ '^[a-z_]+(\.[a-z_]+)+$'::text))
);

-- sequence public.event_seq_seq

ALTER TABLE public.event ALTER COLUMN seq ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.event_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

-- table public.explainer

CREATE TABLE public.explainer (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    subject_ref text NOT NULL,
    doc_json jsonb NOT NULL,
    freeform boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

-- table public.export_record

CREATE TABLE public.export_record (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    kind text NOT NULL,
    format text NOT NULL,
    path text NOT NULL,
    content_hash text NOT NULL,
    max_classification text NOT NULL,
    redaction_report jsonb NOT NULL,
    approval_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT export_record_check CHECK (((max_classification <> 'confidential'::text) OR (approval_id IS NOT NULL))),
    CONSTRAINT export_record_kind_check CHECK ((kind = ANY (ARRAY['knowledge'::text, 'tickets'::text, 'blueprints'::text, 'agents'::text, 'runs'::text, 'reviews'::text, 'retrospectives'::text]))),
    CONSTRAINT export_record_max_classification_check CHECK ((max_classification = ANY (ARRAY['public'::text, 'internal'::text, 'confidential'::text])))
);

-- table public.external_review

CREATE TABLE public.external_review (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    pr_id bigint NOT NULL,
    review_id uuid,
    head_sha text NOT NULL,
    brief jsonb NOT NULL,
    execution text DEFAULT 'off'::text NOT NULL,
    status text,
    posted_review_id text,
    posted_event text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT external_review_execution_check CHECK ((execution = ANY (ARRAY['off'::text, 'sandboxed'::text]))),
    CONSTRAINT external_review_posted_event_check CHECK (((posted_event IS NULL) OR (posted_event = 'COMMENT'::text))),
    CONSTRAINT external_review_status_check CHECK (((status IS NULL) OR (status = ANY (ARRAY['draft'::text, 'ready'::text, 'posted'::text, 'abandoned'::text]))))
);

-- table public.finding

CREATE TABLE public.finding (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    review_id uuid NOT NULL,
    fingerprint text NOT NULL,
    dimension text NOT NULL,
    severity text NOT NULL,
    path text,
    line_range int4range,
    body text,
    evidence jsonb,
    verifier_votes jsonb,
    status text NOT NULL,
    human_verdict text,
    verdict_reason text,
    posted_url text,
    head_sha text NOT NULL,
    policy_version text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT finding_human_verdict_check CHECK (((human_verdict IS NULL) OR (human_verdict = ANY (ARRAY['accepted'::text, 'false_positive'::text, 'pre_existing'::text, 'handled_in_stack'::text])))),
    CONSTRAINT finding_severity_check CHECK ((severity = ANY (ARRAY['blocker'::text, 'important'::text, 'nit'::text, 'pre_existing'::text]))),
    CONSTRAINT finding_status_check CHECK ((status = ANY (ARRAY['open'::text, 'dropped'::text, 'stale'::text, 'resolved'::text])))
);

-- table public.gate

CREATE TABLE public.gate (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    run_id uuid NOT NULL,
    step_id uuid,
    kind text NOT NULL,
    status text NOT NULL,
    decided_by text,
    decided_at timestamp with time zone,
    comment text,
    approval_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT gate_check CHECK (((status = ANY (ARRAY['pending'::text, 'stale'::text])) OR ((decided_by IS NOT NULL) AND (decided_at IS NOT NULL)))),
    CONSTRAINT gate_kind_check CHECK ((kind = ANY (ARRAY['spec_confirmation'::text, 'plan_approval'::text, 'plan_amendment'::text, 'pr_open'::text, 'external_write'::text, 'learning_approval'::text]))),
    CONSTRAINT gate_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text, 'stale'::text])))
);

-- table public.ingest_source

CREATE TABLE public.ingest_source (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    kind text NOT NULL,
    blob_hash text NOT NULL,
    classification text NOT NULL,
    converted_md_hash text,
    extraction_done_at timestamp with time zone,
    CONSTRAINT ingest_source_classification_check CHECK ((classification = ANY (ARRAY['public'::text, 'internal'::text, 'confidential'::text])))
);

-- comment public.COLUMN ingest_source.extraction_done_at

COMMENT ON COLUMN public.ingest_source.extraction_done_at IS 'Set once when the extraction of the source finished, so a retry of identical bytes can tell a finished ingest from an interrupted one.';

-- table public.intake_question

CREATE TABLE public.intake_question (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    intake_run_id uuid NOT NULL,
    text text NOT NULL,
    why text NOT NULL,
    checked_refs jsonb DEFAULT '[]'::jsonb NOT NULL,
    options jsonb DEFAULT '[]'::jsonb NOT NULL,
    assumption text,
    blocking boolean NOT NULL,
    audience text NOT NULL,
    channel text DEFAULT 'console'::text NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    answer text,
    answered_by text,
    answered_at timestamp with time zone,
    round smallint DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT intake_question_audience_check CHECK ((audience = ANY (ARRAY['me'::text, 'reporter'::text, 'owner'::text, 'other'::text]))),
    CONSTRAINT intake_question_channel_check CHECK ((channel = ANY (ARRAY['console'::text, 'ticket_comment'::text, 'slack_outbox'::text]))),
    CONSTRAINT intake_question_check CHECK (((status <> 'assumed'::text) OR (assumption IS NOT NULL))),
    CONSTRAINT intake_question_round_check CHECK ((round >= 1)),
    CONSTRAINT intake_question_status_check CHECK ((status = ANY (ARRAY['open'::text, 'sent'::text, 'answered'::text, 'assumed'::text, 'withdrawn'::text])))
);

-- table public.intake_run

CREATE TABLE public.intake_run (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    work_item_id uuid NOT NULL,
    origin text NOT NULL,
    depth text NOT NULL,
    depth_reasons jsonb DEFAULT '[]'::jsonb NOT NULL,
    depth_lowered_reason text,
    status text NOT NULL,
    budget jsonb DEFAULT '{}'::jsonb NOT NULL,
    spent jsonb DEFAULT '{}'::jsonb NOT NULL,
    snapshot_id uuid,
    brain_watermark text,
    repo_shas jsonb DEFAULT '{}'::jsonb NOT NULL,
    dossier_json jsonb,
    dossier_hash text,
    confirmed_by_token uuid,
    confirmation_path text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT intake_run_check CHECK (((origin <> 'imported'::text) OR (depth = 'deep'::text) OR ((depth = 'standard'::text) AND (depth_lowered_reason IS NOT NULL) AND (btrim(depth_lowered_reason) <> ''::text)))),
    CONSTRAINT intake_run_check1 CHECK ((NOT ((origin = 'imported'::text) AND (depth = 'baseline'::text)))),
    CONSTRAINT intake_run_check2 CHECK (((status <> 'confirmed'::text) OR ((confirmed_by_token IS NOT NULL) AND (dossier_hash IS NOT NULL)))),
    CONSTRAINT intake_run_confirmation_path_check CHECK (((confirmation_path IS NULL) OR (confirmation_path = 'publish_time'::text))),
    CONSTRAINT intake_run_depth_check CHECK ((depth = ANY (ARRAY['baseline'::text, 'standard'::text, 'deep'::text]))),
    CONSTRAINT intake_run_origin_check CHECK ((origin = ANY (ARRAY['studio'::text, 'imported'::text, 'local'::text]))),
    CONSTRAINT intake_run_status_check CHECK ((status = ANY (ARRAY['gathering'::text, 'waiting_for_me'::text, 'waiting_for_others'::text, 'confirmed'::text, 'stale'::text, 'cancelled'::text])))
);

-- table public.intake_source

CREATE TABLE public.intake_source (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    intake_run_id uuid NOT NULL,
    kind text NOT NULL,
    ref text NOT NULL,
    server text,
    tool text,
    query text,
    result_hash text,
    classification text,
    status text NOT NULL,
    fetched_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT intake_source_check CHECK (((classification IS DISTINCT FROM 'restricted'::text) OR (status = 'skipped'::text))),
    CONSTRAINT intake_source_classification_check CHECK (((classification IS NULL) OR (classification = ANY (ARRAY['public'::text, 'internal'::text, 'confidential'::text, 'restricted'::text])))),
    CONSTRAINT intake_source_status_check CHECK ((status = ANY (ARRAY['read'::text, 'skipped'::text, 'failed'::text])))
);

-- table public.intake_tool

CREATE TABLE public.intake_tool (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    server text NOT NULL,
    tool text NOT NULL,
    capability text NOT NULL,
    profile text NOT NULL,
    status text DEFAULT 'suggested'::text NOT NULL,
    decided_at timestamp with time zone,
    last_seen_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT intake_tool_capability_check CHECK ((capability = ANY (ARRAY['read'::text, 'write'::text, 'unknown'::text]))),
    CONSTRAINT intake_tool_check CHECK (((status <> 'approved'::text) OR (capability = 'read'::text))),
    CONSTRAINT intake_tool_status_check CHECK ((status = ANY (ARRAY['suggested'::text, 'approved'::text, 'denied'::text])))
);

-- table public.job

CREATE TABLE public.job (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    kind text NOT NULL,
    payload jsonb NOT NULL,
    status text DEFAULT 'queued'::text NOT NULL,
    dedupe_key text,
    attempts integer DEFAULT 0 NOT NULL,
    max_attempts integer NOT NULL,
    run_at timestamp with time zone DEFAULT now() NOT NULL,
    locked_by text,
    lease_expires_at timestamp with time zone,
    last_error jsonb,
    finished_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT job_attempts_check CHECK ((attempts >= 0)),
    CONSTRAINT job_check CHECK (((status <> 'running'::text) OR (lease_expires_at IS NOT NULL))),
    CONSTRAINT job_max_attempts_check CHECK ((max_attempts >= 1)),
    CONSTRAINT job_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'retry_wait'::text, 'succeeded'::text, 'dead'::text, 'cancelled'::text])))
);

-- table public.job_schedule

CREATE TABLE public.job_schedule (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    kind text NOT NULL,
    spec jsonb NOT NULL,
    timezone text NOT NULL,
    toggle_key text,
    enabled boolean DEFAULT true NOT NULL,
    last_run_at timestamp with time zone,
    next_run_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

-- table public.ku_embedding

CREATE TABLE public.ku_embedding (
    revision_id uuid NOT NULL,
    model text NOT NULL,
    content_hash text NOT NULL,
    embedding public.vector NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

-- table public.learning_card

CREATE TABLE public.learning_card (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    unit_id uuid NOT NULL,
    fsrs_state jsonb NOT NULL,
    due_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    unit_revision_id uuid,
    study_project_id uuid,
    suspended_at timestamp with time zone,
    CONSTRAINT learning_card_revision_bound_check CHECK (((suspended_at IS NOT NULL) OR (unit_revision_id IS NOT NULL)))
);

-- comment public.COLUMN learning_card.unit_revision_id

COMMENT ON COLUMN public.learning_card.unit_revision_id IS 'The knowledge revision the card quizzes. A card never changes a brain verification field.';

-- comment public.COLUMN learning_card.suspended_at

COMMENT ON COLUMN public.learning_card.suspended_at IS 'Set when the card no longer has a revision to quiz; a suspended card is skipped by review and does not count towards the one-active-card rule.';

-- table public.learning_topic

CREATE TABLE public.learning_topic (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    parent_id uuid,
    level smallint,
    evidence jsonb DEFAULT '[]'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

-- table public.mcp_call

CREATE TABLE public.mcp_call (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    run_id uuid,
    step_id uuid,
    tool text NOT NULL,
    arguments jsonb NOT NULL,
    result_hash text,
    status text NOT NULL,
    duration_ms integer,
    called_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    session_id uuid,
    CONSTRAINT mcp_call_status_check CHECK ((status = ANY (ARRAY['ok'::text, 'denied'::text, 'error'::text])))
);

-- comment public.COLUMN mcp_call.session_id

COMMENT ON COLUMN public.mcp_call.session_id IS 'Owner-token session of the MCP process; used to count evidence reads per session. Null on history written before the column existed.';

-- table public.model_output_cache

CREATE TABLE public.model_output_cache (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    job text NOT NULL,
    provider text NOT NULL,
    model text NOT NULL,
    input_hash text NOT NULL,
    output jsonb NOT NULL,
    classification text NOT NULL,
    expires_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT model_output_cache_classification_check CHECK ((classification = ANY (ARRAY['public'::text, 'internal'::text, 'confidential'::text]))),
    CONSTRAINT model_output_cache_provider_check CHECK ((provider = ANY (ARRAY['cursor'::text, 'local'::text, 'api'::text, 'decision'::text])))
);

-- table public.model_profile_run

CREATE TABLE public.model_profile_run (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    job text NOT NULL,
    provider text NOT NULL,
    model text NOT NULL,
    input_hash text NOT NULL,
    tokens integer,
    cost numeric,
    latency_ms integer,
    cache_hit boolean NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT model_profile_run_cost_check CHECK ((cost >= (0)::numeric)),
    CONSTRAINT model_profile_run_latency_ms_check CHECK ((latency_ms >= 0)),
    CONSTRAINT model_profile_run_provider_check CHECK ((provider = ANY (ARRAY['cursor'::text, 'local'::text, 'api'::text, 'decision'::text]))),
    CONSTRAINT model_profile_run_tokens_check CHECK ((tokens >= 0))
);

-- table public.model_registration

CREATE TABLE public.model_registration (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    base_model text NOT NULL,
    licence text NOT NULL,
    adapter text,
    training_data_provenance jsonb NOT NULL,
    classification text DEFAULT 'confidential'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT model_registration_classification_check CHECK ((classification = ANY (ARRAY['public'::text, 'internal'::text, 'confidential'::text])))
);

-- table public.note

CREATE TABLE public.note (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    work_item_id uuid NOT NULL,
    run_id uuid,
    step_id uuid,
    anchor jsonb,
    kind text NOT NULL,
    body text NOT NULL,
    author text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT note_kind_check CHECK ((kind = ANY (ARRAY['finding'::text, 'knowledge_gap'::text, 'question'::text, 'instruction'::text, 'decision'::text])))
);

-- table public.orchestration_plan

CREATE TABLE public.orchestration_plan (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    work_item_id uuid NOT NULL,
    intake_run_id uuid NOT NULL,
    dossier_hash text NOT NULL,
    plan_json jsonb NOT NULL,
    plan_hash text NOT NULL,
    previous_plan_id uuid,
    status text DEFAULT 'proposed'::text NOT NULL,
    approved_by_token uuid,
    approved_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT orchestration_plan_check CHECK (((status <> 'approved'::text) OR ((approved_by_token IS NOT NULL) AND (approved_at IS NOT NULL)))),
    CONSTRAINT orchestration_plan_status_check CHECK ((status = ANY (ARRAY['proposed'::text, 'approved'::text, 'rejected'::text, 'stale'::text, 'superseded'::text])))
);

-- table public.pack_install

CREATE TABLE public.pack_install (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    pack_id text NOT NULL,
    version text NOT NULL,
    layer text NOT NULL,
    visibility text NOT NULL,
    requires_core text NOT NULL,
    depends_on text[] DEFAULT '{}'::text[] NOT NULL,
    locked_keys text[] DEFAULT '{}'::text[] NOT NULL,
    manifest jsonb NOT NULL,
    source text NOT NULL,
    source_kind text NOT NULL,
    content_hash text NOT NULL,
    trusted boolean DEFAULT false NOT NULL,
    trusted_at timestamp with time zone,
    trusted_by text,
    installed_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT pack_install_check CHECK (((cardinality(locked_keys) = 0) OR (layer = ANY (ARRAY['core'::text, 'org'::text])))),
    CONSTRAINT pack_install_check1 CHECK (((NOT trusted) OR ((trusted_at IS NOT NULL) AND (trusted_by IS NOT NULL)))),
    CONSTRAINT pack_install_content_hash_check CHECK ((content_hash ~ '^sha256:[0-9a-f]{64}$'::text)),
    CONSTRAINT pack_install_layer_check CHECK ((layer = ANY (ARRAY['core'::text, 'org'::text, 'team'::text, 'repo'::text, 'personal'::text]))),
    CONSTRAINT pack_install_source_kind_check CHECK ((source_kind = ANY (ARRAY['builtin'::text, 'local'::text, 'archive'::text, 'git'::text]))),
    CONSTRAINT pack_install_visibility_check CHECK ((visibility = ANY (ARRAY['public'::text, 'private'::text])))
);

-- table public.pr

CREATE TABLE public.pr (
    id bigint NOT NULL,
    repo text NOT NULL,
    number integer NOT NULL,
    node_id text,
    title text NOT NULL,
    author text NOT NULL,
    is_draft boolean DEFAULT false NOT NULL,
    state text NOT NULL,
    mergeable text,
    merge_state text,
    review_decision text,
    ci_state text,
    head_ref text,
    head_sha text,
    base_ref text,
    base_sha text,
    ticket_key text,
    run_id uuid,
    stack_parent_id bigint,
    body text,
    labels text[] DEFAULT '{}'::text[] NOT NULL,
    assignees text[],
    requested_reviewers text[],
    ticket_keys text[] DEFAULT '{}'::text[] NOT NULL,
    files jsonb DEFAULT '[]'::jsonb NOT NULL,
    etag text,
    next_poll_at timestamp with time zone,
    track_reason text,
    is_tracked boolean DEFAULT true NOT NULL,
    merged_at timestamp with time zone,
    closed_at timestamp with time zone,
    synced_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT pr_ci_state_check CHECK (((ci_state IS NULL) OR (ci_state = ANY (ARRAY['pending'::text, 'failing'::text, 'passing'::text])))),
    CONSTRAINT pr_state_check CHECK ((state = ANY (ARRAY['OPEN'::text, 'CLOSED'::text, 'MERGED'::text]))),
    CONSTRAINT pr_track_reason_check CHECK (((track_reason IS NULL) OR (track_reason = ANY (ARRAY['ci_active'::text, 'review_active'::text, 'idle_open'::text, 'merged_followup'::text]))))
);

-- table public.pr_check

CREATE TABLE public.pr_check (
    id bigint NOT NULL,
    pr_id bigint NOT NULL,
    sha text NOT NULL,
    name text NOT NULL,
    status text,
    conclusion text,
    required boolean DEFAULT false NOT NULL,
    url text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

-- sequence public.pr_check_id_seq

CREATE SEQUENCE public.pr_check_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

-- sequence owned by public.pr_check_id_seq

ALTER SEQUENCE public.pr_check_id_seq OWNED BY public.pr_check.id;

-- table public.pr_dependency

CREATE TABLE public.pr_dependency (
    id bigint NOT NULL,
    from_pr bigint NOT NULL,
    to_pr bigint,
    gate text,
    kind text NOT NULL,
    environment text,
    source text NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT pr_dependency_check CHECK (((to_pr IS NOT NULL) OR (gate IS NOT NULL))),
    CONSTRAINT pr_dependency_check1 CHECK ((from_pr <> to_pr)),
    CONSTRAINT pr_dependency_kind_check CHECK ((kind = ANY (ARRAY['stacked_on'::text, 'merge_after'::text, 'deploy_after'::text, 'ships_with'::text]))),
    CONSTRAINT pr_dependency_source_check CHECK ((source = ANY (ARRAY['inferred'::text, 'agent_plan'::text, 'body_marker'::text, 'human'::text]))),
    CONSTRAINT pr_dependency_status_check CHECK ((status = ANY (ARRAY['open'::text, 'satisfied'::text, 'dismissed'::text])))
);

-- sequence public.pr_dependency_id_seq

CREATE SEQUENCE public.pr_dependency_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

-- sequence owned by public.pr_dependency_id_seq

ALTER SEQUENCE public.pr_dependency_id_seq OWNED BY public.pr_dependency.id;

-- table public.pr_event

CREATE TABLE public.pr_event (
    id bigint NOT NULL,
    pr_id bigint NOT NULL,
    kind text NOT NULL,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

-- sequence public.pr_event_id_seq

CREATE SEQUENCE public.pr_event_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

-- sequence owned by public.pr_event_id_seq

ALTER SEQUENCE public.pr_event_id_seq OWNED BY public.pr_event.id;

-- sequence public.pr_id_seq

CREATE SEQUENCE public.pr_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

-- sequence owned by public.pr_id_seq

ALTER SEQUENCE public.pr_id_seq OWNED BY public.pr.id;

-- table public.pr_review

CREATE TABLE public.pr_review (
    id bigint NOT NULL,
    pr_id bigint NOT NULL,
    github_review_id bigint NOT NULL,
    state text,
    body text,
    commit_id text,
    submitted_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

-- sequence public.pr_review_id_seq

CREATE SEQUENCE public.pr_review_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

-- sequence owned by public.pr_review_id_seq

ALTER SEQUENCE public.pr_review_id_seq OWNED BY public.pr_review.id;

-- table public.pr_thread

CREATE TABLE public.pr_thread (
    id bigint NOT NULL,
    pr_id bigint NOT NULL,
    thread_id text NOT NULL,
    path text,
    line integer,
    resolved boolean DEFAULT false NOT NULL,
    outdated boolean DEFAULT false NOT NULL,
    comments jsonb DEFAULT '[]'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

-- sequence public.pr_thread_id_seq

CREATE SEQUENCE public.pr_thread_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

-- sequence owned by public.pr_thread_id_seq

ALTER SEQUENCE public.pr_thread_id_seq OWNED BY public.pr_thread.id;

-- table public.reference_signal

CREATE TABLE public.reference_signal (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    reference_id uuid NOT NULL,
    kind text NOT NULL,
    ref text,
    delta real NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    applied boolean DEFAULT true NOT NULL,
    detail jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT reference_signal_kind_check CHECK ((kind = ANY (ARRAY['note'::text, 'verdict'::text, 'run_outcome'::text, 'merged_code'::text, 'sweep'::text])))
);

-- table public.retrieval_cache

CREATE TABLE public.retrieval_cache (
    key_hash text NOT NULL,
    workspace_id uuid NOT NULL,
    watermark text NOT NULL,
    result_ids uuid[] NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    epoch bigint DEFAULT 0 NOT NULL,
    scopes text[] DEFAULT '{}'::text[] NOT NULL,
    hits jsonb DEFAULT '[]'::jsonb NOT NULL,
    CONSTRAINT retrieval_cache_hits_check CHECK ((jsonb_typeof(hits) = 'array'::text))
);

-- comment public.COLUMN retrieval_cache.epoch

COMMENT ON COLUMN public.retrieval_cache.epoch IS 'Visibility epoch at the time the entry was computed; an entry is served only while it equals the current epoch.';

-- comment public.COLUMN retrieval_cache.scopes

COMMENT ON COLUMN public.retrieval_cache.scopes IS 'Scope keys as <workspace id>:<scope>; <workspace id>:* when the query named no scope.';

-- table public.retrospective

CREATE TABLE public.retrospective (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    work_item_id uuid NOT NULL,
    summary text,
    deviations jsonb DEFAULT '[]'::jsonb NOT NULL,
    gaps jsonb DEFAULT '[]'::jsonb NOT NULL,
    proposal_ids uuid[] DEFAULT '{}'::uuid[] NOT NULL,
    study_item_ids uuid[] DEFAULT '{}'::uuid[] NOT NULL,
    status text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT retrospective_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'in_review'::text, 'decided'::text])))
);

-- table public.review

CREATE TABLE public.review (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    pr_id bigint NOT NULL,
    round integer NOT NULL,
    head_sha text NOT NULL,
    policy_version text NOT NULL,
    risk_tier text,
    status text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT review_round_check CHECK ((round >= 1)),
    CONSTRAINT review_status_check CHECK (((status IS NULL) OR (status = ANY (ARRAY['running'::text, 'complete'::text, 'failed'::text, 'superseded'::text]))))
);

-- table public.review_comment_draft

CREATE TABLE public.review_comment_draft (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    external_review_id uuid NOT NULL,
    finding_id uuid,
    kind text DEFAULT 'comment'::text NOT NULL,
    in_reply_to_comment_id bigint,
    thread_id text,
    path text,
    line integer,
    side text,
    start_line integer,
    body text,
    decision text,
    payload_hash text,
    approval_token uuid,
    github_comment_id bigint,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT review_comment_draft_check CHECK (((start_line IS NULL) OR ((line IS NOT NULL) AND (start_line <= line)))),
    CONSTRAINT review_comment_draft_check1 CHECK (((github_comment_id IS NULL) OR ((approval_token IS NOT NULL) AND (payload_hash IS NOT NULL)))),
    CONSTRAINT review_comment_draft_check2 CHECK (((kind <> 'reply'::text) OR (in_reply_to_comment_id IS NOT NULL))),
    CONSTRAINT review_comment_draft_decision_check CHECK (((decision IS NULL) OR (decision = ANY (ARRAY['post'::text, 'edit'::text, 'private'::text, 'drop'::text])))),
    CONSTRAINT review_comment_draft_kind_check CHECK ((kind = ANY (ARRAY['comment'::text, 'reply'::text]))),
    CONSTRAINT review_comment_draft_side_check CHECK (((side IS NULL) OR (side = ANY (ARRAY['LEFT'::text, 'RIGHT'::text]))))
);

-- table public.review_instruction

CREATE TABLE public.review_instruction (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    review_id uuid NOT NULL,
    body text NOT NULL,
    classification text,
    fixer_step_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT review_instruction_classification_check CHECK (((classification IS NULL) OR (classification = ANY (ARRAY['one_off_fix'::text, 'repo_convention'::text, 'domain_knowledge'::text, 'personal_taste'::text, 'ticket_ambiguity'::text, 'reviewer_false_positive'::text]))))
);

-- table public.review_note

CREATE TABLE public.review_note (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    review_id uuid,
    finding_id uuid,
    path text,
    line integer,
    body text NOT NULL,
    learning_status text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT review_note_check CHECK (((review_id IS NOT NULL) OR (finding_id IS NOT NULL))),
    CONSTRAINT review_note_learning_status_check CHECK (((learning_status IS NULL) OR (learning_status = ANY (ARRAY['pending'::text, 'accepted'::text, 'dismissed'::text]))))
);

-- table public.run

CREATE TABLE public.run (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    work_item_id uuid NOT NULL,
    workflow_key text NOT NULL,
    workflow_version text NOT NULL,
    plan_id uuid,
    plan_hash text,
    status text NOT NULL,
    runner text NOT NULL,
    worktree_path text,
    branch text,
    started_at timestamp with time zone,
    finished_at timestamp with time zone,
    cost numeric,
    usage jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    pinned_watermark bigint,
    CONSTRAINT run_runner_check CHECK ((runner = ANY (ARRAY['cursor'::text, 'claude-code'::text, 'codex'::text, 'gemini'::text, 'opencode'::text, 'manual'::text]))),
    CONSTRAINT run_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'waiting_gate'::text, 'succeeded'::text, 'failed'::text, 'cancelled'::text])))
);

-- table public.run_step

CREATE TABLE public.run_step (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    run_id uuid NOT NULL,
    name text NOT NULL,
    kind text NOT NULL,
    blueprint_key text,
    blueprint_version text,
    blueprint_hash text,
    model text,
    status text NOT NULL,
    context_manifest_id uuid,
    artifacts jsonb DEFAULT '{}'::jsonb NOT NULL,
    started_at timestamp with time zone,
    finished_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    harness text,
    CONSTRAINT run_step_check CHECK (((kind <> 'agent'::text) OR ((blueprint_key IS NOT NULL) AND (blueprint_version IS NOT NULL) AND (blueprint_hash IS NOT NULL)))),
    CONSTRAINT run_step_harness_check CHECK (((harness IS NULL) OR (harness = ANY (ARRAY['cursor'::text, 'claude-code'::text, 'codex'::text, 'gemini'::text, 'opencode'::text])))),
    CONSTRAINT run_step_kind_check CHECK ((kind = ANY (ARRAY['agent'::text, 'deterministic'::text, 'gate'::text, 'wait'::text]))),
    CONSTRAINT run_step_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'waiting_gate'::text, 'succeeded'::text, 'failed'::text, 'cancelled'::text, 'skipped'::text])))
);

-- comment public.COLUMN run_step.harness

COMMENT ON COLUMN public.run_step.harness IS 'Harness that executed an agent step. The cursor cloud versus local choice is a run setting and is not part of this value.';

-- table public.setting

CREATE TABLE public.setting (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    key text NOT NULL,
    value jsonb NOT NULL,
    set_by_layer text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT setting_set_by_layer_check CHECK ((set_by_layer = ANY (ARRAY['core'::text, 'org'::text, 'team'::text, 'repo'::text, 'personal'::text, 'run'::text])))
);

-- table public.slack_outbox

CREATE TABLE public.slack_outbox (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    destination jsonb NOT NULL,
    payload jsonb NOT NULL,
    payload_hash text NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    approval_token uuid,
    source jsonb,
    scan jsonb DEFAULT '{}'::jsonb NOT NULL,
    delivery_path text,
    permalink text,
    posted_at timestamp with time zone,
    idempotency_key text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT slack_outbox_check CHECK (((status <> ALL (ARRAY['approved'::text, 'sending'::text, 'sent'::text, 'unknown'::text])) OR (approval_token IS NOT NULL))),
    CONSTRAINT slack_outbox_check1 CHECK (((status <> 'sent'::text) OR (posted_at IS NOT NULL))),
    CONSTRAINT slack_outbox_delivery_path_check CHECK (((delivery_path IS NULL) OR (delivery_path = ANY (ARRAY['copy_and_deep_link'::text, 'slack_app'::text, 'user_token'::text, 'slack_mcp'::text])))),
    CONSTRAINT slack_outbox_payload_hash_check CHECK ((payload_hash ~ '^sha256:[0-9a-f]{64}$'::text)),
    CONSTRAINT slack_outbox_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'awaiting_approval'::text, 'approved'::text, 'sending'::text, 'sent'::text, 'failed'::text, 'unknown'::text])))
);

-- table public.sql_query

CREATE TABLE public.sql_query (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    question text NOT NULL,
    sql text,
    dialect text DEFAULT 'postgresql'::text NOT NULL,
    target text NOT NULL,
    validation jsonb,
    executed boolean DEFAULT false NOT NULL,
    executed_at timestamp with time zone,
    row_count integer,
    approval_id uuid,
    verified_unit_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT sql_query_check CHECK (((NOT executed) OR ((approval_id IS NOT NULL) AND (executed_at IS NOT NULL))))
);

-- table public.study_item

CREATE TABLE public.study_item (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    topic_id uuid NOT NULL,
    resource_kind text NOT NULL,
    ref text NOT NULL,
    reason text NOT NULL,
    status text DEFAULT 'suggested'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT study_item_resource_kind_check CHECK ((resource_kind = ANY (ARRAY['brain'::text, 'slab'::text, 'book'::text, 'paper'::text, 'course'::text, 'code'::text]))),
    CONSTRAINT study_item_status_check CHECK ((status = ANY (ARRAY['suggested'::text, 'accepted'::text, 'in_progress'::text, 'done'::text, 'dismissed'::text])))
);

-- table public.sweep_run

CREATE TABLE public.sweep_run (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    repo text NOT NULL,
    from_sha text,
    to_sha text NOT NULL,
    hits integer DEFAULT 0 NOT NULL,
    report_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

-- table public.ticket_draft

CREATE TABLE public.ticket_draft (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    flavour_key text NOT NULL,
    flavour_version text NOT NULL,
    parent_draft_id uuid,
    spec jsonb,
    spec_version integer DEFAULT 1 NOT NULL,
    body_md text,
    provider_body jsonb,
    validation jsonb,
    status text DEFAULT 'draft'::text NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ticket_draft_spec_version_check CHECK ((spec_version >= 1)),
    CONSTRAINT ticket_draft_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'validated'::text, 'publishing'::text, 'published'::text, 'failed'::text, 'abandoned'::text])))
);

-- table public.ticket_flavour

CREATE TABLE public.ticket_flavour (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    key text NOT NULL,
    version text NOT NULL,
    pack text NOT NULL,
    schema jsonb NOT NULL,
    sections jsonb NOT NULL,
    rules jsonb NOT NULL,
    field_map_template jsonb,
    writer_blueprint text NOT NULL,
    status text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ticket_flavour_status_check CHECK ((status = ANY (ARRAY['active'::text, 'deprecated'::text])))
);

-- table public.ticket_link

CREATE TABLE public.ticket_link (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    draft_id uuid NOT NULL,
    external_key text NOT NULL,
    spec_version integer NOT NULL,
    last_synced_at timestamp with time zone,
    drift_status text DEFAULT 'in_sync'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    provider text NOT NULL,
    CONSTRAINT ticket_link_drift_status_check CHECK ((drift_status = ANY (ARRAY['in_sync'::text, 'drifted'::text]))),
    CONSTRAINT ticket_link_external_key_check CHECK ((length(btrim(external_key)) > 0)),
    CONSTRAINT ticket_link_provider_check CHECK ((provider ~ '^[a-z][a-z0-9_-]{1,31}$'::text)),
    CONSTRAINT ticket_link_spec_version_check CHECK ((spec_version >= 1))
);

-- table public.ticket_source_snapshot

CREATE TABLE public.ticket_source_snapshot (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    external_key text NOT NULL,
    fetched_at timestamp with time zone NOT NULL,
    payload_hash text NOT NULL,
    provider_fields jsonb DEFAULT '{}'::jsonb NOT NULL,
    comments jsonb DEFAULT '{}'::jsonb NOT NULL,
    changelog jsonb DEFAULT '{}'::jsonb NOT NULL,
    links jsonb DEFAULT '{}'::jsonb NOT NULL,
    external_links jsonb DEFAULT '{}'::jsonb NOT NULL,
    attachments_meta jsonb DEFAULT '{}'::jsonb NOT NULL,
    classification text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    provider text DEFAULT 'none'::text NOT NULL,
    CONSTRAINT ticket_source_snapshot_classification_check CHECK ((classification = ANY (ARRAY['public'::text, 'internal'::text, 'confidential'::text]))),
    CONSTRAINT ticket_source_snapshot_provider_check CHECK ((provider ~ '^[a-z][a-z0-9_-]{1,31}$'::text))
);

-- table public.work_item

CREATE TABLE public.work_item (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    source text NOT NULL,
    origin text NOT NULL,
    imported_via text,
    external_key text,
    title text NOT NULL,
    flavour text,
    status text NOT NULL,
    intake_substate text,
    repo text,
    priority text,
    readiness jsonb,
    latest_intake_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    ticket_provider text,
    CONSTRAINT work_item_check CHECK (((source = 'local'::text) = (origin = 'local'::text))),
    CONSTRAINT work_item_check2 CHECK (((intake_substate IS NULL) OR (status = 'intake'::text))),
    CONSTRAINT work_item_imported_via_check CHECK (((imported_via IS NULL) OR (imported_via = ANY (ARRAY['key'::text, 'url'::text, 'query'::text, 'parent'::text])))),
    CONSTRAINT work_item_intake_substate_check CHECK (((intake_substate IS NULL) OR (intake_substate = ANY (ARRAY['gathering'::text, 'waiting_for_me'::text, 'waiting_for_others'::text, 'confirmed'::text])))),
    CONSTRAINT work_item_origin_check CHECK ((origin = ANY (ARRAY['studio'::text, 'imported'::text, 'local'::text]))),
    CONSTRAINT work_item_source_check CHECK ((source = ANY (ARRAY['ticket'::text, 'local'::text]))),
    CONSTRAINT work_item_status_check CHECK ((status = ANY (ARRAY['inbox'::text, 'ready'::text, 'intake'::text, 'planned'::text, 'running'::text, 'in_review'::text, 'done'::text, 'abandoned'::text, 'followed_up'::text]))),
    CONSTRAINT work_item_ticket_provider_check CHECK (((ticket_provider IS NULL) OR (ticket_provider ~ '^[a-z][a-z0-9_-]{1,31}$'::text))),
    CONSTRAINT work_item_ticket_source_check CHECK (((source <> 'ticket'::text) OR ((external_key IS NOT NULL) AND (ticket_provider IS NOT NULL))))
);

-- table public.workflow_def

CREATE TABLE public.workflow_def (
    key text NOT NULL,
    version text NOT NULL,
    pack text NOT NULL,
    graph jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

-- table work.activity_event

CREATE TABLE work.activity_event (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid,
    kind text NOT NULL,
    ref text,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT activity_event_kind_check CHECK ((kind ~ '^[a-z][a-z0-9_.]{1,63}$'::text))
);

-- comment work.TABLE activity_event

COMMENT ON TABLE work.activity_event IS 'Workflow activity for pattern mining; it never carries a person identifier.';

-- table work.admission_audit

CREATE TABLE work.admission_audit (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    candidate_sha256 text NOT NULL,
    content_category text NOT NULL,
    stage0_verdict text NOT NULL,
    stage0_category text,
    score_personal numeric(5,4) DEFAULT 0 NOT NULL,
    scores_team jsonb DEFAULT '{}'::jsonb NOT NULL,
    admitted_personal boolean DEFAULT false NOT NULL,
    admitted_teams text[] DEFAULT '{}'::text[] NOT NULL,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT admission_audit_candidate_sha256_check CHECK ((candidate_sha256 ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT admission_audit_check CHECK (((stage0_verdict = 'rejected_firewall'::text) = (stage0_category IS NOT NULL))),
    CONSTRAINT admission_audit_check1 CHECK (((stage0_verdict = 'pass'::text) OR ((NOT admitted_personal) AND (cardinality(admitted_teams) = 0) AND (score_personal = (0)::numeric)))),
    CONSTRAINT admission_audit_content_category_check CHECK ((content_category = ANY (ARRAY['service_invariant'::text, 'adr_decision'::text, 'schema_contract'::text, 'pitfall_runbook'::text, 'personal_preference'::text, 'study_note'::text, 'personal_conviction'::text, 'meeting_summary'::text, 'exploratory_hypothesis'::text, 'other'::text]))),
    CONSTRAINT admission_audit_score_personal_check CHECK (((score_personal >= (0)::numeric) AND (score_personal <= (1)::numeric))),
    CONSTRAINT admission_audit_scores_team_check CHECK ((jsonb_typeof(scores_team) = 'object'::text)),
    CONSTRAINT admission_audit_stage0_category_check CHECK (((stage0_category IS NULL) OR (stage0_category = ANY (ARRAY['external_sidecar'::text, 'ephemeral'::text, 'secret'::text, 'sensitive_identifier'::text, 'personal_life'::text, 'unresolved_exploration'::text])))),
    CONSTRAINT admission_audit_stage0_verdict_check CHECK ((stage0_verdict = ANY (ARRAY['pass'::text, 'rejected_firewall'::text])))
);

-- comment work.TABLE admission_audit

COMMENT ON TABLE work.admission_audit IS 'Hashes, categories, verdicts and numeric scores of admission decisions; it has no text column, so a rejected candidate leaves no content behind.';

-- table work.context_handoff_packet

CREATE TABLE work.context_handoff_packet (
    project_id uuid NOT NULL,
    breadcrumb_note text,
    active_worktrees jsonb NOT NULL,
    open_prs jsonb NOT NULL,
    ticket_snapshot jsonb NOT NULL,
    pending_proposals jsonb DEFAULT '[]'::jsonb NOT NULL,
    pending_contests jsonb DEFAULT '[]'::jsonb NOT NULL,
    next_step_spec jsonb NOT NULL,
    parked_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT context_handoff_packet_breadcrumb_note_check CHECK (((breadcrumb_note IS NULL) OR (length(breadcrumb_note) <= 200)))
);

-- table work.dream_dirty_unit

CREATE TABLE work.dream_dirty_unit (
    workspace_id uuid NOT NULL,
    unit_id uuid NOT NULL,
    reason text NOT NULL,
    queued_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT dream_dirty_unit_reason_check CHECK ((reason = ANY (ARRAY['source_event'::text, 'contest_recheck'::text])))
);

-- table work.dream_lease

CREATE TABLE work.dream_lease (
    scope text DEFAULT 'workspace'::text NOT NULL,
    lease_owner text NOT NULL,
    lease_epoch bigint NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    acquired_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT dream_lease_lease_epoch_check CHECK ((lease_epoch > 0))
);

-- comment work.TABLE dream_lease

COMMENT ON TABLE work.dream_lease IS 'The fencing token in lease_epoch increases on every acquire.';

-- table work.dream_run

CREATE TABLE work.dream_run (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    mode text NOT NULL,
    lease_epoch bigint NOT NULL,
    current_stage smallint NOT NULL,
    status text NOT NULL,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone,
    CONSTRAINT dream_run_current_stage_check CHECK (((current_stage >= 1) AND (current_stage <= 7))),
    CONSTRAINT dream_run_mode_check CHECK ((mode = ANY (ARRAY['wake_catchup'::text, 'manual_quick'::text, 'manual_full'::text, 'manual_stage'::text, 'cloud_worker'::text]))),
    CONSTRAINT dream_run_status_check CHECK ((status = ANY (ARRAY['running'::text, 'paused'::text, 'completed'::text, 'failed'::text])))
);

-- comment work.COLUMN dream_run.lease_epoch

COMMENT ON COLUMN work.dream_run.lease_epoch IS 'Fencing value of the work.dream_lease row this run acquired; the owner and expiry live only in that table.';

-- table work.dream_stage_checkpoint

CREATE TABLE work.dream_stage_checkpoint (
    dream_run_id uuid NOT NULL,
    stage smallint NOT NULL,
    last_source_id uuid,
    stage_output_hash text NOT NULL,
    checkpoint_state jsonb NOT NULL,
    lease_epoch bigint NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT dream_stage_checkpoint_stage_check CHECK (((stage >= 1) AND (stage <= 7)))
);

-- table work.egm_session

CREATE TABLE work.egm_session (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    locked_by text,
    phase text NOT NULL,
    spec_path text NOT NULL,
    spec_sha256 text,
    banners jsonb DEFAULT '[]'::jsonb NOT NULL,
    receipts jsonb DEFAULT '[]'::jsonb NOT NULL,
    decisions jsonb DEFAULT '[]'::jsonb NOT NULL,
    drift_report jsonb,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT egm_session_phase_check CHECK ((phase = ANY (ARRAY['bootstrap'::text, 'brainstorm'::text, 'draft'::text, 'review'::text, 'resolve'::text, 'implementing'::text, 'drift_report'::text, 'closed'::text]))),
    CONSTRAINT egm_session_spec_sha256_check CHECK (((spec_sha256 IS NULL) OR (spec_sha256 ~ '^[0-9a-f]{64}$'::text)))
);

-- table work.extraction_cache

CREATE TABLE work.extraction_cache (
    chunk_sha256 text NOT NULL,
    extractor_profile text NOT NULL,
    schema_version text NOT NULL,
    result jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT extraction_cache_chunk_sha256_check CHECK ((chunk_sha256 ~ '^[0-9a-f]{64}$'::text))
);

-- comment work.TABLE extraction_cache

COMMENT ON TABLE work.extraction_cache IS 'Extraction results keyed by chunk hash, profile and schema version; entries expire with the retention window and are not removed per source.';

-- table work.ingest_dlq

CREATE TABLE work.ingest_dlq (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    job_id uuid NOT NULL,
    stage text NOT NULL,
    attempts integer NOT NULL,
    last_error text NOT NULL,
    payload_ref text NOT NULL,
    failed_at timestamp with time zone DEFAULT now() NOT NULL,
    replayed_at timestamp with time zone,
    CONSTRAINT ingest_dlq_attempts_check CHECK ((attempts >= 3)),
    CONSTRAINT ingest_dlq_stage_check CHECK ((stage = ANY (ARRAY['parse'::text, 'chunk_header'::text, 'embed_batch'::text, 'extract'::text])))
);

-- comment work.TABLE ingest_dlq

COMMENT ON TABLE work.ingest_dlq IS 'Ingestion jobs that failed three times; nothing is dropped silently and each entry can be inspected, fixed and replayed.';

-- comment work.COLUMN ingest_dlq.job_id

COMMENT ON COLUMN work.ingest_dlq.job_id IS 'Identifier of the failed job. It has no foreign key so a purge that removes a source and its jobs never destroys the failure record.';

-- comment work.COLUMN ingest_dlq.payload_ref

COMMENT ON COLUMN work.ingest_dlq.payload_ref IS 'Locator of the failed input; the table never stores the content itself.';

-- table work.ingest_job

CREATE TABLE work.ingest_job (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    source_id uuid NOT NULL,
    lane text NOT NULL,
    origin_key text NOT NULL,
    seq bigint NOT NULL,
    stage text DEFAULT 'parse'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    last_error text,
    not_before timestamp with time zone,
    claimed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ingest_job_attempts_check CHECK ((attempts >= 0)),
    CONSTRAINT ingest_job_lane_check CHECK ((lane = ANY (ARRAY['live'::text, 'backfill'::text]))),
    CONSTRAINT ingest_job_seq_check CHECK ((seq >= 0)),
    CONSTRAINT ingest_job_stage_check CHECK ((stage = ANY (ARRAY['parse'::text, 'chunk_header'::text, 'embed_batch'::text, 'extract'::text, 'done'::text, 'dlq'::text])))
);

-- comment work.TABLE ingest_job

COMMENT ON TABLE work.ingest_job IS 'Queued ingestion work, partitioned by origin key; live jobs run ahead of backfill jobs and one origin runs in sequence order.';

-- table work.lesson_candidate

CREATE TABLE work.lesson_candidate (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    trigger text NOT NULL,
    action text NOT NULL,
    outcome text NOT NULL,
    limits text,
    signal_type text NOT NULL,
    authority_class text DEFAULT 'synthetic'::text NOT NULL,
    work_item_ids uuid[] DEFAULT '{}'::uuid[] NOT NULL,
    episode_ids uuid[] NOT NULL,
    from_retry boolean NOT NULL,
    positive_work_items integer DEFAULT 0 NOT NULL,
    status text DEFAULT 'candidate'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT lesson_candidate_authority_class_check CHECK ((authority_class = 'synthetic'::text)),
    CONSTRAINT lesson_candidate_signal_type_check CHECK ((signal_type = ANY (ARRAY['test'::text, 'ci'::text, 'human'::text, 'judge'::text, 'heuristic'::text]))),
    CONSTRAINT lesson_candidate_status_check CHECK ((status = ANY (ARRAY['candidate'::text, 'offered'::text, 'promoted'::text, 'archived'::text])))
);

-- table work.pack_use

CREATE TABLE work.pack_use (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    step_id text NOT NULL,
    ratio real NOT NULL,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT pack_use_ratio_check CHECK (((ratio >= (0)::double precision) AND (ratio <= (1)::double precision)))
);

-- comment work.TABLE pack_use

COMMENT ON TABLE work.pack_use IS 'Share of a step context filled from installed packs; the application role writes it.';

-- table work.pending_contest

CREATE TABLE work.pending_contest (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    unit_id uuid NOT NULL,
    challenger jsonb NOT NULL,
    observations jsonb NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    opened_at timestamp with time zone,
    resolution_changeset_id uuid,
    last_recheck_at timestamp with time zone,
    CONSTRAINT pending_contest_observations_check CHECK (((jsonb_typeof(observations) = 'array'::text) AND (jsonb_array_length(observations) >= 1))),
    CONSTRAINT pending_contest_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'open'::text, 'rejected'::text, 'resolved'::text])))
);

-- comment work.COLUMN pending_contest.resolution_changeset_id

COMMENT ON COLUMN work.pending_contest.resolution_changeset_id IS 'The staged changeset that resolves an open contest; the contest closes when that changeset publishes.';

-- comment work.COLUMN pending_contest.last_recheck_at

COMMENT ON COLUMN work.pending_contest.last_recheck_at IS 'Time of the last re-check of the incumbent unit; the re-queue of stale pending contests reads it.';

-- table work.project_changelog

CREATE TABLE work.project_changelog (
    seq bigint NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    entry_kind text NOT NULL,
    ref text NOT NULL,
    summary text NOT NULL,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT project_changelog_entry_kind_check CHECK ((entry_kind = ANY (ARRAY['pr_merged'::text, 'spec_revised'::text, 'ticket_transitioned'::text, 'contest_resolved'::text]))),
    CONSTRAINT project_changelog_summary_check CHECK ((length(summary) <= 400))
);

-- comment work.TABLE project_changelog

COMMENT ON TABLE work.project_changelog IS 'Append-only history of a project; runtime roles hold insert and select only.';

-- sequence work.project_changelog_seq_seq

CREATE SEQUENCE work.project_changelog_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

-- sequence owned by work.project_changelog_seq_seq

ALTER SEQUENCE work.project_changelog_seq_seq OWNED BY work.project_changelog.seq;

-- table work.proposal

CREATE TABLE work.proposal (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    kind text NOT NULL,
    target_ref text,
    payload jsonb NOT NULL,
    diff text,
    rationale text NOT NULL,
    evidence jsonb NOT NULL,
    produced_by text NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    decided_by text,
    decided_at timestamp with time zone,
    risk_class text,
    op text,
    dream_run_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    supersedes_proposal_id uuid,
    base_rev integer,
    payload_hash text,
    ground_truth_sha text,
    validation jsonb,
    adaptation_locus text,
    changeset_id uuid,
    CONSTRAINT proposal_adaptation_locus_check CHECK (((adaptation_locus IS NULL) OR (adaptation_locus = ANY (ARRAY['external-state'::text, 'in-context'::text, 'parametric'::text])))),
    CONSTRAINT proposal_base_rev_check CHECK (((base_rev IS NULL) OR (base_rev >= 0))),
    CONSTRAINT proposal_check CHECK (((status = 'open'::text) OR ((decided_by IS NOT NULL) AND (decided_at IS NOT NULL)))),
    CONSTRAINT proposal_check1 CHECK (((kind <> 'doc_correction'::text) OR (payload ?& ARRAY['sourceUri'::text, 'contradictedQuote'::text, 'evidenceSha'::text, 'suggestedText'::text]))),
    CONSTRAINT proposal_kind_check CHECK ((kind = ANY (ARRAY['ku_create'::text, 'ku_update'::text, 'ku_merge'::text, 'ku_deprecate'::text, 'relation'::text, 'skill_delta'::text, 'rubric_delta'::text, 'flavour_delta'::text, 'blueprint_delta'::text, 'eval_case'::text, 'doc_correction'::text]))),
    CONSTRAINT proposal_ku_exact CHECK (((kind !~~ 'ku\_%'::text) OR ((op IS NOT NULL) AND (payload_hash IS NOT NULL)))),
    CONSTRAINT proposal_op_check CHECK (((op IS NULL) OR (op = ANY (ARRAY['ADD'::text, 'UPDATE'::text, 'NOOP'::text, 'DEPRECATE'::text, 'LINK'::text, 'MERGE'::text, 'SPLIT'::text, 'MOVE'::text, 'CORROBORATE'::text, 'SUPERSEDE'::text, 'CONTEST'::text])))),
    CONSTRAINT proposal_payload_hash_check CHECK (((payload_hash IS NULL) OR (payload_hash ~ '^sha256:[0-9a-f]{64}$'::text))),
    CONSTRAINT proposal_risk_class_check CHECK (((risk_class IS NULL) OR (risk_class = ANY (ARRAY['A'::text, 'B'::text, 'C'::text, 'D'::text])))),
    CONSTRAINT proposal_status_check CHECK ((status = ANY (ARRAY['open'::text, 'accepted'::text, 'rejected'::text, 'superseded'::text]))),
    CONSTRAINT proposal_version_check CHECK ((version >= 1))
);

-- table work.signal_consumer_offset

CREATE TABLE work.signal_consumer_offset (
    connector_id text NOT NULL,
    topic_or_chan text NOT NULL,
    partition_id text NOT NULL,
    last_offset bigint NOT NULL,
    committed_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT signal_consumer_offset_last_offset_check CHECK ((last_offset >= 0))
);

-- comment work.TABLE signal_consumer_offset

COMMENT ON TABLE work.signal_consumer_offset IS 'Committed offset per connector partition; it advances only after the event is stored.';

-- table work.signal_dlq

CREATE TABLE work.signal_dlq (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    connector_id text NOT NULL,
    external_event_id text NOT NULL,
    attempts integer NOT NULL,
    last_error text NOT NULL,
    first_failed_at timestamp with time zone DEFAULT now() NOT NULL,
    last_failed_at timestamp with time zone DEFAULT now() NOT NULL,
    replayed_at timestamp with time zone,
    CONSTRAINT signal_dlq_attempts_check CHECK ((attempts >= 3))
);

-- comment work.TABLE signal_dlq

COMMENT ON TABLE work.signal_dlq IS 'Signals that failed three times or arrived malformed; an invalid envelope has no event row, so the table keeps the connector and event id instead of a foreign key.';

-- table work.signal_event

CREATE TABLE work.signal_event (
    seq bigint NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    connector_id text NOT NULL,
    connector_kind text NOT NULL,
    external_event_id text NOT NULL,
    external_entity_id text NOT NULL,
    partition_key text NOT NULL,
    topic_or_chan text NOT NULL,
    partition_id text NOT NULL,
    source_offset bigint NOT NULL,
    event_type text NOT NULL,
    severity text,
    service_tag text,
    repo_slug text,
    sender_is_bot boolean DEFAULT false NOT NULL,
    lane text NOT NULL,
    classification text NOT NULL,
    payload jsonb NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    received_at timestamp with time zone DEFAULT now() NOT NULL,
    disposition text,
    attempts integer DEFAULT 0 NOT NULL,
    not_before timestamp with time zone,
    last_error text,
    processed_at timestamp with time zone,
    CONSTRAINT signal_event_attempts_check CHECK ((attempts >= 0)),
    CONSTRAINT signal_event_classification_check CHECK ((classification = ANY (ARRAY['public'::text, 'internal'::text, 'confidential'::text, 'restricted'::text]))),
    CONSTRAINT signal_event_connector_kind_check CHECK ((connector_kind ~ '^[a-z][a-z0-9_-]{1,31}$'::text)),
    CONSTRAINT signal_event_disposition_check CHECK (((disposition IS NULL) OR (disposition = ANY (ARRAY['ignored'::text, 'ask_now'::text, 'ask_budgeted'::text, 'queued_draft'::text, 'ingest_only'::text])))),
    CONSTRAINT signal_event_lane_check CHECK ((lane = ANY (ARRAY['live'::text, 'backfill'::text]))),
    CONSTRAINT signal_event_source_offset_check CHECK ((source_offset >= 0))
);

-- comment work.TABLE signal_event

COMMENT ON TABLE work.signal_event IS 'Inbound signals, deduplicated on the connector and its event id and processed in sequence order per partition key.';

-- sequence work.signal_event_seq_seq

CREATE SEQUENCE work.signal_event_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

-- sequence owned by work.signal_event_seq_seq

ALTER SEQUENCE work.signal_event_seq_seq OWNED BY work.signal_event.seq;

-- table work.source

CREATE TABLE work.source (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    kind text NOT NULL,
    uri text,
    title text,
    content_hash text NOT NULL,
    content_path text,
    origin text NOT NULL,
    classification text NOT NULL,
    captured_at timestamp with time zone NOT NULL,
    captured_by text NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    origin_key text NOT NULL,
    authority_class text NOT NULL,
    consolidated_at timestamp with time zone,
    consolidation_run text,
    CONSTRAINT source_authority_class_check CHECK (((authority_class IS NULL) OR (authority_class = ANY (ARRAY['code'::text, 'test'::text, 'schema'::text, 'pr'::text, 'document'::text, 'decision-record'::text, 'meeting'::text, 'ticket'::text, 'chat'::text, 'run'::text, 'synthetic'::text])))),
    CONSTRAINT source_classification_check CHECK ((classification = ANY (ARRAY['public'::text, 'internal'::text, 'confidential'::text]))),
    CONSTRAINT source_origin_check CHECK ((origin = ANY (ARRAY['human'::text, 'machine'::text])))
);

-- table work.source_capture

CREATE TABLE work.source_capture (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    source_id uuid NOT NULL,
    kind text NOT NULL,
    origin_key text NOT NULL,
    captured_at timestamp with time zone DEFAULT now() NOT NULL
);

-- table work.source_event

CREATE TABLE work.source_event (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    source_id uuid,
    source_key text NOT NULL,
    kind text NOT NULL,
    actor text NOT NULL,
    new_classification text,
    reason text NOT NULL,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT source_event_check CHECK (((kind <> ALL (ARRAY['reclassified'::text, 'access_narrowed'::text])) OR (new_classification IS NOT NULL))),
    CONSTRAINT source_event_kind_check CHECK ((kind = ANY (ARRAY['deleted'::text, 'corrected'::text, 'reclassified'::text, 'access_narrowed'::text, 'purged'::text]))),
    CONSTRAINT source_event_new_classification_check CHECK (((new_classification IS NULL) OR (new_classification = ANY (ARRAY['public'::text, 'internal'::text, 'confidential'::text, 'restricted'::text]))))
);

-- table work.study_task

CREATE TABLE work.study_task (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    kind text NOT NULL,
    title text NOT NULL,
    body_md text DEFAULT ''::text NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT study_task_kind_check CHECK ((kind = ANY (ARRAY['chapter'::text, 'lab'::text, 'question'::text, 'misconception'::text]))),
    CONSTRAINT study_task_status_check CHECK ((status = ANY (ARRAY['open'::text, 'in_progress'::text, 'done'::text, 'archived'::text])))
);

-- table work.team_outbox_proposal

CREATE TABLE work.team_outbox_proposal (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    target_brain text NOT NULL,
    unit_key text,
    payload jsonb NOT NULL,
    payload_hash text NOT NULL,
    approval_id uuid,
    status text DEFAULT 'staged'::text NOT NULL,
    staged_at timestamp with time zone DEFAULT now() NOT NULL,
    sent_at timestamp with time zone,
    CONSTRAINT team_outbox_proposal_check CHECK (((status = 'sent'::text) = (sent_at IS NOT NULL))),
    CONSTRAINT team_outbox_proposal_payload_hash_check CHECK ((payload_hash ~ '^sha256:[0-9a-f]{64}$'::text)),
    CONSTRAINT team_outbox_proposal_status_check CHECK ((status = ANY (ARRAY['staged'::text, 'sent'::text, 'failed'::text]))),
    CONSTRAINT team_outbox_proposal_target_brain_check CHECK ((target_brain ~ '^(team|company):[a-z0-9][a-z0-9-]{1,30}$'::text))
);

-- comment work.TABLE team_outbox_proposal

COMMENT ON TABLE work.team_outbox_proposal IS 'Minimised proposals staged for a team or company brain; a retry of the same payload never adds a second row.';

-- table work.ticket_comment

CREATE TABLE work.ticket_comment (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    ticket_issue_id uuid NOT NULL,
    external_comment_id text NOT NULL,
    body_md text NOT NULL,
    author_kind text NOT NULL,
    created_at_external timestamp with time zone,
    synced_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ticket_comment_author_kind_check CHECK ((author_kind = ANY (ARRAY['self'::text, 'other'::text, 'bot'::text])))
);

-- comment work.TABLE ticket_comment

COMMENT ON TABLE work.ticket_comment IS 'Mirrored comments; the author is a kind, never a person identifier.';

-- table work.ticket_field_map

CREATE TABLE work.ticket_field_map (
    provider text NOT NULL,
    container text NOT NULL,
    kind text NOT NULL,
    fields jsonb NOT NULL,
    fetched_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ticket_field_map_provider_check CHECK ((provider ~ '^[a-z][a-z0-9_-]{1,31}$'::text))
);

-- comment work.TABLE ticket_field_map

COMMENT ON TABLE work.ticket_field_map IS 'Cached field metadata per provider, container and issue kind; a cache that a provider fetch rebuilds. The source site of a copied row is kept under the _site key of fields.';

-- table work.ticket_issue

CREATE TABLE work.ticket_issue (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    provider text NOT NULL,
    external_id text NOT NULL,
    external_key text NOT NULL,
    url text,
    kind text NOT NULL,
    title text NOT NULL,
    status_category text NOT NULL,
    provider_status text,
    parent_key text,
    labels text[] DEFAULT '{}'::text[] NOT NULL,
    rendered_body_md text DEFAULT ''::text NOT NULL,
    provider_meta jsonb DEFAULT '{}'::jsonb NOT NULL,
    updated_at_external timestamp with time zone,
    synced_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ticket_issue_external_key_check CHECK ((length(btrim(external_key)) > 0)),
    CONSTRAINT ticket_issue_provider_check CHECK ((provider ~ '^[a-z][a-z0-9_-]{1,31}$'::text)),
    CONSTRAINT ticket_issue_status_category_check CHECK ((status_category = ANY (ARRAY['todo'::text, 'in_progress'::text, 'review'::text, 'done'::text, 'canceled'::text])))
);

-- table work.ticket_operation

CREATE TABLE work.ticket_operation (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    provider text NOT NULL,
    plan_id uuid,
    draft_id uuid,
    op_kind text NOT NULL,
    step text NOT NULL,
    target_key text,
    request jsonb NOT NULL,
    response jsonb,
    payload_hash text NOT NULL,
    idempotency_key text NOT NULL,
    approval_id uuid,
    status text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    executed_at timestamp with time zone,
    CONSTRAINT ticket_operation_check CHECK (((status = 'pending'::text) OR (approval_id IS NOT NULL) OR (step = 'verify'::text))),
    CONSTRAINT ticket_operation_op_kind_check CHECK ((op_kind = ANY (ARRAY['create'::text, 'update'::text, 'transition'::text, 'comment'::text]))),
    CONSTRAINT ticket_operation_payload_hash_check CHECK ((payload_hash ~ '^sha256:[0-9a-f]{64}$'::text)),
    CONSTRAINT ticket_operation_provider_check CHECK ((provider ~ '^[a-z][a-z0-9_-]{1,31}$'::text)),
    CONSTRAINT ticket_operation_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'in_flight'::text, 'succeeded'::text, 'failed'::text, 'unknown'::text]))),
    CONSTRAINT ticket_operation_step_check CHECK ((step = ANY (ARRAY['create'::text, 'link_parent'::text, 'place'::text, 'verify'::text, 'update'::text, 'transition'::text, 'comment'::text])))
);

-- comment work.COLUMN ticket_operation.approval_id

COMMENT ON COLUMN work.ticket_operation.approval_id IS 'The consumed approval; the table stores its id and never a token string.';

-- comment work.COLUMN ticket_operation.status

COMMENT ON COLUMN work.ticket_operation.status IS 'An operation sent without a recorded response stays unknown until a person resolves it; it is never resent blindly.';

-- table work.ticket_snapshot

CREATE TABLE work.ticket_snapshot (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    ticket_issue_id uuid NOT NULL,
    payload_hash text NOT NULL,
    snapshot jsonb NOT NULL,
    captured_at timestamp with time zone DEFAULT now() NOT NULL
);

-- table work.use_ledger

CREATE TABLE work.use_ledger (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    unit_id uuid NOT NULL,
    work_item_id uuid NOT NULL,
    run_id uuid NOT NULL,
    sha text NOT NULL,
    passed boolean NOT NULL,
    check_kind text NOT NULL,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT use_ledger_check_kind_check CHECK ((check_kind = ANY (ARRAY['test'::text, 'ci'::text, 'execution'::text])))
);

-- default brain.code_anchor id

ALTER TABLE ONLY brain.code_anchor ALTER COLUMN id SET DEFAULT nextval('brain.code_anchor_id_seq'::regclass);

-- default collab.audit_ledger seq

ALTER TABLE ONLY collab.audit_ledger ALTER COLUMN seq SET DEFAULT nextval('collab.audit_ledger_seq_seq'::regclass);

-- default public.pr id

ALTER TABLE ONLY public.pr ALTER COLUMN id SET DEFAULT nextval('public.pr_id_seq'::regclass);

-- default public.pr_check id

ALTER TABLE ONLY public.pr_check ALTER COLUMN id SET DEFAULT nextval('public.pr_check_id_seq'::regclass);

-- default public.pr_dependency id

ALTER TABLE ONLY public.pr_dependency ALTER COLUMN id SET DEFAULT nextval('public.pr_dependency_id_seq'::regclass);

-- default public.pr_event id

ALTER TABLE ONLY public.pr_event ALTER COLUMN id SET DEFAULT nextval('public.pr_event_id_seq'::regclass);

-- default public.pr_review id

ALTER TABLE ONLY public.pr_review ALTER COLUMN id SET DEFAULT nextval('public.pr_review_id_seq'::regclass);

-- default public.pr_thread id

ALTER TABLE ONLY public.pr_thread ALTER COLUMN id SET DEFAULT nextval('public.pr_thread_id_seq'::regclass);

-- default work.project_changelog seq

ALTER TABLE ONLY work.project_changelog ALTER COLUMN seq SET DEFAULT nextval('work.project_changelog_seq_seq'::regclass);

-- default work.signal_event seq

ALTER TABLE ONLY work.signal_event ALTER COLUMN seq SET DEFAULT nextval('work.signal_event_seq_seq'::regclass);

-- constraint brain.changeset changeset_pkey

ALTER TABLE ONLY brain.changeset
    ADD CONSTRAINT changeset_pkey PRIMARY KEY (id);

-- constraint brain.changeset changeset_revert_watermark_key

ALTER TABLE ONLY brain.changeset
    ADD CONSTRAINT changeset_revert_watermark_key UNIQUE (revert_watermark);

-- constraint brain.changeset changeset_watermark_key

ALTER TABLE ONLY brain.changeset
    ADD CONSTRAINT changeset_watermark_key UNIQUE (watermark);

-- constraint brain.code_anchor code_anchor_pkey

ALTER TABLE ONLY brain.code_anchor
    ADD CONSTRAINT code_anchor_pkey PRIMARY KEY (id);

-- constraint brain.compiled_sensor compiled_sensor_pkey

ALTER TABLE ONLY brain.compiled_sensor
    ADD CONSTRAINT compiled_sensor_pkey PRIMARY KEY (id);

-- constraint brain.compiled_sensor compiled_sensor_workspace_id_preference_key_version_key

ALTER TABLE ONLY brain.compiled_sensor
    ADD CONSTRAINT compiled_sensor_workspace_id_preference_key_version_key UNIQUE (workspace_id, preference_key, version);

-- constraint brain.decision_edge decision_edge_from_unit_id_to_unit_id_causal_kind_key

ALTER TABLE ONLY brain.decision_edge
    ADD CONSTRAINT decision_edge_from_unit_id_to_unit_id_causal_kind_key UNIQUE (from_unit_id, to_unit_id, causal_kind);

-- constraint brain.decision_edge decision_edge_pkey

ALTER TABLE ONLY brain.decision_edge
    ADD CONSTRAINT decision_edge_pkey PRIMARY KEY (id);

-- constraint brain.embedding_index_registry embedding_index_registry_pkey

ALTER TABLE ONLY brain.embedding_index_registry
    ADD CONSTRAINT embedding_index_registry_pkey PRIMARY KEY (id);

-- constraint brain.entity_alias entity_alias_pkey

ALTER TABLE ONLY brain.entity_alias
    ADD CONSTRAINT entity_alias_pkey PRIMARY KEY (alias_norm);

-- constraint brain.entity_merge_ledger entity_merge_ledger_pkey

ALTER TABLE ONLY brain.entity_merge_ledger
    ADD CONSTRAINT entity_merge_ledger_pkey PRIMARY KEY (id);

-- constraint brain.federated_brain_mount federated_brain_mount_pkey

ALTER TABLE ONLY brain.federated_brain_mount
    ADD CONSTRAINT federated_brain_mount_pkey PRIMARY KEY (brain_id);

-- constraint brain.knowledge_reference_history knowledge_reference_history_pkey

ALTER TABLE ONLY brain.knowledge_reference_history
    ADD CONSTRAINT knowledge_reference_history_pkey PRIMARY KEY (id);

-- constraint brain.knowledge_reference knowledge_reference_key_key

ALTER TABLE ONLY brain.knowledge_reference
    ADD CONSTRAINT knowledge_reference_key_key UNIQUE (key);

-- constraint brain.knowledge_reference knowledge_reference_pkey

ALTER TABLE ONLY brain.knowledge_reference
    ADD CONSTRAINT knowledge_reference_pkey PRIMARY KEY (id);

-- constraint brain.knowledge_transfer_bundle knowledge_transfer_bundle_pkey

ALTER TABLE ONLY brain.knowledge_transfer_bundle
    ADD CONSTRAINT knowledge_transfer_bundle_pkey PRIMARY KEY (id);

-- constraint brain.knowledge_unit knowledge_unit_pkey

ALTER TABLE ONLY brain.knowledge_unit
    ADD CONSTRAINT knowledge_unit_pkey PRIMARY KEY (id);

-- constraint brain.knowledge_unit knowledge_unit_workspace_id_key_key

ALTER TABLE ONLY brain.knowledge_unit
    ADD CONSTRAINT knowledge_unit_workspace_id_key_key UNIQUE (workspace_id, key);

-- constraint brain.ku_evidence ku_evidence_pkey

ALTER TABLE ONLY brain.ku_evidence
    ADD CONSTRAINT ku_evidence_pkey PRIMARY KEY (id);

-- constraint brain.ku_relation ku_relation_pkey

ALTER TABLE ONLY brain.ku_relation
    ADD CONSTRAINT ku_relation_pkey PRIMARY KEY (id);

-- check constraint brain.ku_revision ku_revision_accepted_only

ALTER TABLE brain.ku_revision
    ADD CONSTRAINT ku_revision_accepted_only CHECK ((review_status = 'accepted'::text)) NOT VALID;

-- constraint brain.ku_revision ku_revision_pkey

ALTER TABLE ONLY brain.ku_revision
    ADD CONSTRAINT ku_revision_pkey PRIMARY KEY (id);

-- constraint brain.ku_revision ku_revision_unit_id_rev_key

ALTER TABLE ONLY brain.ku_revision
    ADD CONSTRAINT ku_revision_unit_id_rev_key UNIQUE (unit_id, rev);

-- constraint brain.library_book library_book_pkey

ALTER TABLE ONLY brain.library_book
    ADD CONSTRAINT library_book_pkey PRIMARY KEY (id);

-- constraint brain.library_book library_book_workspace_id_slug_key

ALTER TABLE ONLY brain.library_book
    ADD CONSTRAINT library_book_workspace_id_slug_key UNIQUE (workspace_id, slug);

-- constraint brain.local_model_profile local_model_profile_pkey

ALTER TABLE ONLY brain.local_model_profile
    ADD CONSTRAINT local_model_profile_pkey PRIMARY KEY (id);

-- constraint brain.local_model_profile local_model_profile_profile_key_key

ALTER TABLE ONLY brain.local_model_profile
    ADD CONSTRAINT local_model_profile_profile_key_key UNIQUE (profile_key);

-- constraint brain.mirror_state mirror_state_pkey

ALTER TABLE ONLY brain.mirror_state
    ADD CONSTRAINT mirror_state_pkey PRIMARY KEY (singleton);

-- constraint brain.package_manifest package_manifest_key_content_hash_key

ALTER TABLE ONLY brain.package_manifest
    ADD CONSTRAINT package_manifest_key_content_hash_key UNIQUE (key, content_hash);

-- constraint brain.package_manifest package_manifest_key_version_key

ALTER TABLE ONLY brain.package_manifest
    ADD CONSTRAINT package_manifest_key_version_key UNIQUE (key, version);

-- constraint brain.package_manifest package_manifest_pkey

ALTER TABLE ONLY brain.package_manifest
    ADD CONSTRAINT package_manifest_pkey PRIMARY KEY (id);

-- constraint brain.project_book_mount project_book_mount_pkey

ALTER TABLE ONLY brain.project_book_mount
    ADD CONSTRAINT project_book_mount_pkey PRIMARY KEY (project_id, book_id);

-- constraint brain.project_brain_binding project_brain_binding_pkey

ALTER TABLE ONLY brain.project_brain_binding
    ADD CONSTRAINT project_brain_binding_pkey PRIMARY KEY (project_id, brain_id);

-- constraint brain.project project_pkey

ALTER TABLE ONLY brain.project
    ADD CONSTRAINT project_pkey PRIMARY KEY (id);

-- constraint brain.project_repo project_repo_pkey

ALTER TABLE ONLY brain.project_repo
    ADD CONSTRAINT project_repo_pkey PRIMARY KEY (project_id, repo_id);

-- constraint brain.project project_slug_key

ALTER TABLE ONLY brain.project
    ADD CONSTRAINT project_slug_key UNIQUE (slug);

-- constraint brain.repo_agent_affinity repo_agent_affinity_pkey

ALTER TABLE ONLY brain.repo_agent_affinity
    ADD CONSTRAINT repo_agent_affinity_pkey PRIMARY KEY (repo_slug, package_key);

-- constraint brain.signal_workflow_rule signal_workflow_rule_pkey

ALTER TABLE ONLY brain.signal_workflow_rule
    ADD CONSTRAINT signal_workflow_rule_pkey PRIMARY KEY (id);

-- constraint brain.visibility_epoch visibility_epoch_pkey

ALTER TABLE ONLY brain.visibility_epoch
    ADD CONSTRAINT visibility_epoch_pkey PRIMARY KEY (singleton);

-- constraint brain.watermark_state watermark_state_pkey

ALTER TABLE ONLY brain.watermark_state
    ADD CONSTRAINT watermark_state_pkey PRIMARY KEY (singleton);

-- constraint brain.workspace workspace_pkey

ALTER TABLE ONLY brain.workspace
    ADD CONSTRAINT workspace_pkey PRIMARY KEY (id);

-- constraint brain.workspace_repo workspace_repo_local_realpath_key

ALTER TABLE ONLY brain.workspace_repo
    ADD CONSTRAINT workspace_repo_local_realpath_key UNIQUE (local_realpath);

-- constraint brain.workspace_repo workspace_repo_pkey

ALTER TABLE ONLY brain.workspace_repo
    ADD CONSTRAINT workspace_repo_pkey PRIMARY KEY (id);

-- constraint brain.workspace_repo workspace_repo_slug_key

ALTER TABLE ONLY brain.workspace_repo
    ADD CONSTRAINT workspace_repo_slug_key UNIQUE (slug);

-- constraint brain.workspace workspace_slug_key

ALTER TABLE ONLY brain.workspace
    ADD CONSTRAINT workspace_slug_key UNIQUE (slug);

-- constraint collab.acl_rule acl_rule_pkey

ALTER TABLE ONLY collab.acl_rule
    ADD CONSTRAINT acl_rule_pkey PRIMARY KEY (id);

-- constraint collab.audit_ledger audit_ledger_entry_hash_key

ALTER TABLE ONLY collab.audit_ledger
    ADD CONSTRAINT audit_ledger_entry_hash_key UNIQUE (entry_hash);

-- constraint collab.audit_ledger audit_ledger_pkey

ALTER TABLE ONLY collab.audit_ledger
    ADD CONSTRAINT audit_ledger_pkey PRIMARY KEY (seq);

-- constraint collab.intent_lease intent_lease_pkey

ALTER TABLE ONLY collab.intent_lease
    ADD CONSTRAINT intent_lease_pkey PRIMARY KEY (id);

-- constraint collab.project_member project_member_pkey

ALTER TABLE ONLY collab.project_member
    ADD CONSTRAINT project_member_pkey PRIMARY KEY (project_id, user_id);

-- constraint eval.acceptance_file acceptance_file_pkey

ALTER TABLE ONLY eval.acceptance_file
    ADD CONSTRAINT acceptance_file_pkey PRIMARY KEY (id);

-- constraint eval.acceptance_file acceptance_file_version_key

ALTER TABLE ONLY eval.acceptance_file
    ADD CONSTRAINT acceptance_file_version_key UNIQUE (version);

-- constraint eval.answer answer_pkey

ALTER TABLE ONLY eval.answer
    ADD CONSTRAINT answer_pkey PRIMARY KEY (run_id, question_id, arm, repeat);

-- constraint eval.golden_question golden_question_canary_key

ALTER TABLE ONLY eval.golden_question
    ADD CONSTRAINT golden_question_canary_key UNIQUE (canary);

-- constraint eval.golden_question golden_question_pkey

ALTER TABLE ONLY eval.golden_question
    ADD CONSTRAINT golden_question_pkey PRIMARY KEY (id);

-- constraint eval.golden_question golden_question_source_proposal_id_key

ALTER TABLE ONLY eval.golden_question
    ADD CONSTRAINT golden_question_source_proposal_id_key UNIQUE (source_proposal_id);

-- constraint eval.judge_label judge_label_pkey

ALTER TABLE ONLY eval.judge_label
    ADD CONSTRAINT judge_label_pkey PRIMARY KEY (id);

-- constraint eval.judge_measurement judge_measurement_pkey

ALTER TABLE ONLY eval.judge_measurement
    ADD CONSTRAINT judge_measurement_pkey PRIMARY KEY (profile, flavour_family, measured_at);

-- constraint eval.run run_pkey

ALTER TABLE ONLY eval.run
    ADD CONSTRAINT run_pkey PRIMARY KEY (id);

-- constraint public.agent_catalogue agent_catalogue_pkey

ALTER TABLE ONLY public.agent_catalogue
    ADD CONSTRAINT agent_catalogue_pkey PRIMARY KEY (id);

-- constraint public.agent_catalogue agent_catalogue_url_key

ALTER TABLE ONLY public.agent_catalogue
    ADD CONSTRAINT agent_catalogue_url_key UNIQUE (url);

-- constraint public.agent_install agent_install_agent_key_version_key

ALTER TABLE ONLY public.agent_install
    ADD CONSTRAINT agent_install_agent_key_version_key UNIQUE (agent_key, version);

-- constraint public.agent_install agent_install_pkey

ALTER TABLE ONLY public.agent_install
    ADD CONSTRAINT agent_install_pkey PRIMARY KEY (id);

-- constraint public.agent_request agent_request_pkey

ALTER TABLE ONLY public.agent_request
    ADD CONSTRAINT agent_request_pkey PRIMARY KEY (id);

-- constraint public.agent_request agent_request_scope_kind_scope_ref_agent_key_key

ALTER TABLE ONLY public.agent_request
    ADD CONSTRAINT agent_request_scope_kind_scope_ref_agent_key_key UNIQUE (scope_kind, scope_ref, agent_key);

-- constraint public.approval approval_pkey

ALTER TABLE ONLY public.approval
    ADD CONSTRAINT approval_pkey PRIMARY KEY (id);

-- constraint public.blueprint blueprint_key_version_key

ALTER TABLE ONLY public.blueprint
    ADD CONSTRAINT blueprint_key_version_key UNIQUE (key, version);

-- constraint public.blueprint_overlay blueprint_overlay_pkey

ALTER TABLE ONLY public.blueprint_overlay
    ADD CONSTRAINT blueprint_overlay_pkey PRIMARY KEY (blueprint_key, layer, pack);

-- constraint public.blueprint blueprint_pkey

ALTER TABLE ONLY public.blueprint
    ADD CONSTRAINT blueprint_pkey PRIMARY KEY (id);

-- constraint public.branch_lock branch_lock_pkey

ALTER TABLE ONLY public.branch_lock
    ADD CONSTRAINT branch_lock_pkey PRIMARY KEY (id);

-- constraint public.chat_session chat_session_pkey

ALTER TABLE ONLY public.chat_session
    ADD CONSTRAINT chat_session_pkey PRIMARY KEY (id);

-- constraint public.claim_check claim_check_pkey

ALTER TABLE ONLY public.claim_check
    ADD CONSTRAINT claim_check_pkey PRIMARY KEY (id);

-- constraint public.context_manifest context_manifest_pkey

ALTER TABLE ONLY public.context_manifest
    ADD CONSTRAINT context_manifest_pkey PRIMARY KEY (id);

-- constraint public.context_manifest context_manifest_step_id_key

ALTER TABLE ONLY public.context_manifest
    ADD CONSTRAINT context_manifest_step_id_key UNIQUE (step_id);

-- constraint public.digest digest_kind_period_key

ALTER TABLE ONLY public.digest
    ADD CONSTRAINT digest_kind_period_key UNIQUE (kind, period);

-- constraint public.digest digest_pkey

ALTER TABLE ONLY public.digest
    ADD CONSTRAINT digest_pkey PRIMARY KEY (id);

-- constraint public.ecosystem_item ecosystem_item_pkey

ALTER TABLE ONLY public.ecosystem_item
    ADD CONSTRAINT ecosystem_item_pkey PRIMARY KEY (id);

-- constraint public.ecosystem_item ecosystem_item_scan_id_path_key

ALTER TABLE ONLY public.ecosystem_item
    ADD CONSTRAINT ecosystem_item_scan_id_path_key UNIQUE (scan_id, path);

-- constraint public.ecosystem_scan ecosystem_scan_pkey

ALTER TABLE ONLY public.ecosystem_scan
    ADD CONSTRAINT ecosystem_scan_pkey PRIMARY KEY (id);

-- constraint public.eval_case eval_case_pkey

ALTER TABLE ONLY public.eval_case
    ADD CONSTRAINT eval_case_pkey PRIMARY KEY (id);

-- constraint public.eval_run eval_run_pkey

ALTER TABLE ONLY public.eval_run
    ADD CONSTRAINT eval_run_pkey PRIMARY KEY (id);

-- constraint public.event event_pkey

ALTER TABLE ONLY public.event
    ADD CONSTRAINT event_pkey PRIMARY KEY (id);

-- constraint public.event event_seq_key

ALTER TABLE ONLY public.event
    ADD CONSTRAINT event_seq_key UNIQUE (seq);

-- constraint public.explainer explainer_pkey

ALTER TABLE ONLY public.explainer
    ADD CONSTRAINT explainer_pkey PRIMARY KEY (id);

-- constraint public.export_record export_record_pkey

ALTER TABLE ONLY public.export_record
    ADD CONSTRAINT export_record_pkey PRIMARY KEY (id);

-- constraint public.external_review external_review_pkey

ALTER TABLE ONLY public.external_review
    ADD CONSTRAINT external_review_pkey PRIMARY KEY (id);

-- constraint public.finding finding_pkey

ALTER TABLE ONLY public.finding
    ADD CONSTRAINT finding_pkey PRIMARY KEY (id);

-- constraint public.finding finding_review_id_fingerprint_key

ALTER TABLE ONLY public.finding
    ADD CONSTRAINT finding_review_id_fingerprint_key UNIQUE (review_id, fingerprint);

-- constraint public.gate gate_pkey

ALTER TABLE ONLY public.gate
    ADD CONSTRAINT gate_pkey PRIMARY KEY (id);

-- constraint public.ingest_source ingest_source_pkey

ALTER TABLE ONLY public.ingest_source
    ADD CONSTRAINT ingest_source_pkey PRIMARY KEY (id);

-- constraint public.intake_question intake_question_pkey

ALTER TABLE ONLY public.intake_question
    ADD CONSTRAINT intake_question_pkey PRIMARY KEY (id);

-- constraint public.intake_run intake_run_pkey

ALTER TABLE ONLY public.intake_run
    ADD CONSTRAINT intake_run_pkey PRIMARY KEY (id);

-- constraint public.intake_source intake_source_pkey

ALTER TABLE ONLY public.intake_source
    ADD CONSTRAINT intake_source_pkey PRIMARY KEY (id);

-- constraint public.intake_tool intake_tool_pkey

ALTER TABLE ONLY public.intake_tool
    ADD CONSTRAINT intake_tool_pkey PRIMARY KEY (id);

-- constraint public.intake_tool intake_tool_server_tool_profile_key

ALTER TABLE ONLY public.intake_tool
    ADD CONSTRAINT intake_tool_server_tool_profile_key UNIQUE (server, tool, profile);

-- constraint public.job job_pkey

ALTER TABLE ONLY public.job
    ADD CONSTRAINT job_pkey PRIMARY KEY (id);

-- constraint public.job_schedule job_schedule_kind_key

ALTER TABLE ONLY public.job_schedule
    ADD CONSTRAINT job_schedule_kind_key UNIQUE (kind);

-- constraint public.job_schedule job_schedule_pkey

ALTER TABLE ONLY public.job_schedule
    ADD CONSTRAINT job_schedule_pkey PRIMARY KEY (id);

-- constraint public.ku_embedding ku_embedding_pkey

ALTER TABLE ONLY public.ku_embedding
    ADD CONSTRAINT ku_embedding_pkey PRIMARY KEY (revision_id, model);

-- constraint public.learning_card learning_card_pkey

ALTER TABLE ONLY public.learning_card
    ADD CONSTRAINT learning_card_pkey PRIMARY KEY (id);

-- constraint public.learning_topic learning_topic_parent_id_name_key

ALTER TABLE ONLY public.learning_topic
    ADD CONSTRAINT learning_topic_parent_id_name_key UNIQUE NULLS NOT DISTINCT (parent_id, name);

-- constraint public.learning_topic learning_topic_pkey

ALTER TABLE ONLY public.learning_topic
    ADD CONSTRAINT learning_topic_pkey PRIMARY KEY (id);

-- constraint public.mcp_call mcp_call_pkey

ALTER TABLE ONLY public.mcp_call
    ADD CONSTRAINT mcp_call_pkey PRIMARY KEY (id);

-- check constraint public.mcp_call mcp_call_tool_check

ALTER TABLE public.mcp_call
    ADD CONSTRAINT mcp_call_tool_check CHECK ((tool = ANY (ARRAY['check_coverage'::text, 'search'::text, 'get_unit'::text, 'get_evidence'::text, 'get_project_hub'::text, 'trace_decision'::text]))) NOT VALID;

-- constraint public.model_output_cache model_output_cache_input_hash_key

ALTER TABLE ONLY public.model_output_cache
    ADD CONSTRAINT model_output_cache_input_hash_key UNIQUE (input_hash);

-- constraint public.model_output_cache model_output_cache_pkey

ALTER TABLE ONLY public.model_output_cache
    ADD CONSTRAINT model_output_cache_pkey PRIMARY KEY (id);

-- constraint public.model_profile_run model_profile_run_pkey

ALTER TABLE ONLY public.model_profile_run
    ADD CONSTRAINT model_profile_run_pkey PRIMARY KEY (id);

-- constraint public.model_registration model_registration_pkey

ALTER TABLE ONLY public.model_registration
    ADD CONSTRAINT model_registration_pkey PRIMARY KEY (id);

-- constraint public.note note_pkey

ALTER TABLE ONLY public.note
    ADD CONSTRAINT note_pkey PRIMARY KEY (id);

-- constraint public.orchestration_plan orchestration_plan_pkey

ALTER TABLE ONLY public.orchestration_plan
    ADD CONSTRAINT orchestration_plan_pkey PRIMARY KEY (id);

-- constraint public.pack_install pack_install_pack_id_version_key

ALTER TABLE ONLY public.pack_install
    ADD CONSTRAINT pack_install_pack_id_version_key UNIQUE (pack_id, version);

-- constraint public.pack_install pack_install_pkey

ALTER TABLE ONLY public.pack_install
    ADD CONSTRAINT pack_install_pkey PRIMARY KEY (id);

-- constraint public.pr_check pr_check_pkey

ALTER TABLE ONLY public.pr_check
    ADD CONSTRAINT pr_check_pkey PRIMARY KEY (id);

-- constraint public.pr_check pr_check_pr_id_sha_name_key

ALTER TABLE ONLY public.pr_check
    ADD CONSTRAINT pr_check_pr_id_sha_name_key UNIQUE (pr_id, sha, name);

-- constraint public.pr_dependency pr_dependency_pkey

ALTER TABLE ONLY public.pr_dependency
    ADD CONSTRAINT pr_dependency_pkey PRIMARY KEY (id);

-- constraint public.pr_event pr_event_pkey

ALTER TABLE ONLY public.pr_event
    ADD CONSTRAINT pr_event_pkey PRIMARY KEY (id);

-- constraint public.pr pr_pkey

ALTER TABLE ONLY public.pr
    ADD CONSTRAINT pr_pkey PRIMARY KEY (id);

-- constraint public.pr pr_repo_number_key

ALTER TABLE ONLY public.pr
    ADD CONSTRAINT pr_repo_number_key UNIQUE (repo, number);

-- constraint public.pr_review pr_review_pkey

ALTER TABLE ONLY public.pr_review
    ADD CONSTRAINT pr_review_pkey PRIMARY KEY (id);

-- constraint public.pr_review pr_review_pr_id_github_review_id_key

ALTER TABLE ONLY public.pr_review
    ADD CONSTRAINT pr_review_pr_id_github_review_id_key UNIQUE (pr_id, github_review_id);

-- constraint public.pr_thread pr_thread_pkey

ALTER TABLE ONLY public.pr_thread
    ADD CONSTRAINT pr_thread_pkey PRIMARY KEY (id);

-- constraint public.pr_thread pr_thread_pr_id_thread_id_key

ALTER TABLE ONLY public.pr_thread
    ADD CONSTRAINT pr_thread_pr_id_thread_id_key UNIQUE (pr_id, thread_id);

-- constraint public.reference_signal reference_signal_pkey

ALTER TABLE ONLY public.reference_signal
    ADD CONSTRAINT reference_signal_pkey PRIMARY KEY (id);

-- constraint public.retrieval_cache retrieval_cache_pkey

ALTER TABLE ONLY public.retrieval_cache
    ADD CONSTRAINT retrieval_cache_pkey PRIMARY KEY (key_hash);

-- constraint public.retrospective retrospective_pkey

ALTER TABLE ONLY public.retrospective
    ADD CONSTRAINT retrospective_pkey PRIMARY KEY (id);

-- constraint public.retrospective retrospective_work_item_id_key

ALTER TABLE ONLY public.retrospective
    ADD CONSTRAINT retrospective_work_item_id_key UNIQUE (work_item_id);

-- constraint public.review_comment_draft review_comment_draft_pkey

ALTER TABLE ONLY public.review_comment_draft
    ADD CONSTRAINT review_comment_draft_pkey PRIMARY KEY (id);

-- constraint public.review_instruction review_instruction_pkey

ALTER TABLE ONLY public.review_instruction
    ADD CONSTRAINT review_instruction_pkey PRIMARY KEY (id);

-- constraint public.review_note review_note_pkey

ALTER TABLE ONLY public.review_note
    ADD CONSTRAINT review_note_pkey PRIMARY KEY (id);

-- constraint public.review review_pkey

ALTER TABLE ONLY public.review
    ADD CONSTRAINT review_pkey PRIMARY KEY (id);

-- constraint public.review review_pr_id_round_key

ALTER TABLE ONLY public.review
    ADD CONSTRAINT review_pr_id_round_key UNIQUE (pr_id, round);

-- constraint public.run run_pkey

ALTER TABLE ONLY public.run
    ADD CONSTRAINT run_pkey PRIMARY KEY (id);

-- constraint public.run_step run_step_pkey

ALTER TABLE ONLY public.run_step
    ADD CONSTRAINT run_step_pkey PRIMARY KEY (id);

-- constraint public.setting setting_pkey

ALTER TABLE ONLY public.setting
    ADD CONSTRAINT setting_pkey PRIMARY KEY (id);

-- constraint public.setting setting_workspace_id_key_key

ALTER TABLE ONLY public.setting
    ADD CONSTRAINT setting_workspace_id_key_key UNIQUE (workspace_id, key);

-- constraint public.slack_outbox slack_outbox_idempotency_key_key

ALTER TABLE ONLY public.slack_outbox
    ADD CONSTRAINT slack_outbox_idempotency_key_key UNIQUE (idempotency_key);

-- constraint public.slack_outbox slack_outbox_pkey

ALTER TABLE ONLY public.slack_outbox
    ADD CONSTRAINT slack_outbox_pkey PRIMARY KEY (id);

-- constraint public.sql_query sql_query_pkey

ALTER TABLE ONLY public.sql_query
    ADD CONSTRAINT sql_query_pkey PRIMARY KEY (id);

-- constraint public.study_item study_item_pkey

ALTER TABLE ONLY public.study_item
    ADD CONSTRAINT study_item_pkey PRIMARY KEY (id);

-- constraint public.sweep_run sweep_run_pkey

ALTER TABLE ONLY public.sweep_run
    ADD CONSTRAINT sweep_run_pkey PRIMARY KEY (id);

-- constraint public.ticket_draft ticket_draft_pkey

ALTER TABLE ONLY public.ticket_draft
    ADD CONSTRAINT ticket_draft_pkey PRIMARY KEY (id);

-- constraint public.ticket_flavour ticket_flavour_key_version_key

ALTER TABLE ONLY public.ticket_flavour
    ADD CONSTRAINT ticket_flavour_key_version_key UNIQUE (key, version);

-- constraint public.ticket_flavour ticket_flavour_pkey

ALTER TABLE ONLY public.ticket_flavour
    ADD CONSTRAINT ticket_flavour_pkey PRIMARY KEY (id);

-- constraint public.ticket_link ticket_link_pkey

ALTER TABLE ONLY public.ticket_link
    ADD CONSTRAINT ticket_link_pkey PRIMARY KEY (id);

-- constraint public.ticket_link ticket_link_provider_key

ALTER TABLE ONLY public.ticket_link
    ADD CONSTRAINT ticket_link_provider_key UNIQUE (provider, external_key);

-- constraint public.ticket_source_snapshot ticket_source_snapshot_external_key_payload_hash_key

ALTER TABLE ONLY public.ticket_source_snapshot
    ADD CONSTRAINT ticket_source_snapshot_external_key_payload_hash_key UNIQUE (external_key, payload_hash);

-- constraint public.ticket_source_snapshot ticket_source_snapshot_pkey

ALTER TABLE ONLY public.ticket_source_snapshot
    ADD CONSTRAINT ticket_source_snapshot_pkey PRIMARY KEY (id);

-- constraint public.work_item work_item_pkey

ALTER TABLE ONLY public.work_item
    ADD CONSTRAINT work_item_pkey PRIMARY KEY (id);

-- constraint public.workflow_def workflow_def_pkey

ALTER TABLE ONLY public.workflow_def
    ADD CONSTRAINT workflow_def_pkey PRIMARY KEY (key, version);

-- constraint work.activity_event activity_event_pkey

ALTER TABLE ONLY work.activity_event
    ADD CONSTRAINT activity_event_pkey PRIMARY KEY (id);

-- constraint work.admission_audit admission_audit_pkey

ALTER TABLE ONLY work.admission_audit
    ADD CONSTRAINT admission_audit_pkey PRIMARY KEY (id);

-- constraint work.context_handoff_packet context_handoff_packet_pkey

ALTER TABLE ONLY work.context_handoff_packet
    ADD CONSTRAINT context_handoff_packet_pkey PRIMARY KEY (project_id);

-- constraint work.dream_dirty_unit dream_dirty_unit_pkey

ALTER TABLE ONLY work.dream_dirty_unit
    ADD CONSTRAINT dream_dirty_unit_pkey PRIMARY KEY (unit_id, reason);

-- constraint work.dream_lease dream_lease_pkey

ALTER TABLE ONLY work.dream_lease
    ADD CONSTRAINT dream_lease_pkey PRIMARY KEY (scope);

-- constraint work.dream_run dream_run_pkey

ALTER TABLE ONLY work.dream_run
    ADD CONSTRAINT dream_run_pkey PRIMARY KEY (id);

-- constraint work.dream_stage_checkpoint dream_stage_checkpoint_pkey

ALTER TABLE ONLY work.dream_stage_checkpoint
    ADD CONSTRAINT dream_stage_checkpoint_pkey PRIMARY KEY (dream_run_id, stage);

-- constraint work.egm_session egm_session_pkey

ALTER TABLE ONLY work.egm_session
    ADD CONSTRAINT egm_session_pkey PRIMARY KEY (id);

-- constraint work.extraction_cache extraction_cache_pkey

ALTER TABLE ONLY work.extraction_cache
    ADD CONSTRAINT extraction_cache_pkey PRIMARY KEY (chunk_sha256, extractor_profile, schema_version);

-- constraint work.ingest_dlq ingest_dlq_pkey

ALTER TABLE ONLY work.ingest_dlq
    ADD CONSTRAINT ingest_dlq_pkey PRIMARY KEY (id);

-- constraint work.ingest_job ingest_job_pkey

ALTER TABLE ONLY work.ingest_job
    ADD CONSTRAINT ingest_job_pkey PRIMARY KEY (id);

-- constraint work.ingest_job ingest_job_workspace_id_origin_key_seq_key

ALTER TABLE ONLY work.ingest_job
    ADD CONSTRAINT ingest_job_workspace_id_origin_key_seq_key UNIQUE (workspace_id, origin_key, seq);

-- constraint work.lesson_candidate lesson_candidate_pkey

ALTER TABLE ONLY work.lesson_candidate
    ADD CONSTRAINT lesson_candidate_pkey PRIMARY KEY (id);

-- constraint work.pack_use pack_use_pkey

ALTER TABLE ONLY work.pack_use
    ADD CONSTRAINT pack_use_pkey PRIMARY KEY (id);

-- constraint work.pending_contest pending_contest_pkey

ALTER TABLE ONLY work.pending_contest
    ADD CONSTRAINT pending_contest_pkey PRIMARY KEY (id);

-- constraint work.project_changelog project_changelog_id_key

ALTER TABLE ONLY work.project_changelog
    ADD CONSTRAINT project_changelog_id_key UNIQUE (id);

-- constraint work.project_changelog project_changelog_pkey

ALTER TABLE ONLY work.project_changelog
    ADD CONSTRAINT project_changelog_pkey PRIMARY KEY (seq);

-- constraint work.proposal proposal_pkey

ALTER TABLE ONLY work.proposal
    ADD CONSTRAINT proposal_pkey PRIMARY KEY (id);

-- constraint work.signal_consumer_offset signal_consumer_offset_pkey

ALTER TABLE ONLY work.signal_consumer_offset
    ADD CONSTRAINT signal_consumer_offset_pkey PRIMARY KEY (connector_id, topic_or_chan, partition_id);

-- constraint work.signal_dlq signal_dlq_pkey

ALTER TABLE ONLY work.signal_dlq
    ADD CONSTRAINT signal_dlq_pkey PRIMARY KEY (id);

-- constraint work.signal_event signal_event_connector_id_external_event_id_key

ALTER TABLE ONLY work.signal_event
    ADD CONSTRAINT signal_event_connector_id_external_event_id_key UNIQUE (connector_id, external_event_id);

-- constraint work.signal_event signal_event_id_key

ALTER TABLE ONLY work.signal_event
    ADD CONSTRAINT signal_event_id_key UNIQUE (id);

-- constraint work.signal_event signal_event_pkey

ALTER TABLE ONLY work.signal_event
    ADD CONSTRAINT signal_event_pkey PRIMARY KEY (seq);

-- constraint work.source_capture source_capture_pkey

ALTER TABLE ONLY work.source_capture
    ADD CONSTRAINT source_capture_pkey PRIMARY KEY (id);

-- constraint work.source_event source_event_pkey

ALTER TABLE ONLY work.source_event
    ADD CONSTRAINT source_event_pkey PRIMARY KEY (id);

-- constraint work.source source_pkey

ALTER TABLE ONLY work.source
    ADD CONSTRAINT source_pkey PRIMARY KEY (id);

-- constraint work.source source_workspace_id_content_hash_key

ALTER TABLE ONLY work.source
    ADD CONSTRAINT source_workspace_id_content_hash_key UNIQUE (workspace_id, content_hash);

-- constraint work.study_task study_task_pkey

ALTER TABLE ONLY work.study_task
    ADD CONSTRAINT study_task_pkey PRIMARY KEY (id);

-- constraint work.team_outbox_proposal team_outbox_proposal_pkey

ALTER TABLE ONLY work.team_outbox_proposal
    ADD CONSTRAINT team_outbox_proposal_pkey PRIMARY KEY (id);

-- constraint work.team_outbox_proposal team_outbox_proposal_target_brain_payload_hash_key

ALTER TABLE ONLY work.team_outbox_proposal
    ADD CONSTRAINT team_outbox_proposal_target_brain_payload_hash_key UNIQUE (target_brain, payload_hash);

-- constraint work.ticket_comment ticket_comment_pkey

ALTER TABLE ONLY work.ticket_comment
    ADD CONSTRAINT ticket_comment_pkey PRIMARY KEY (id);

-- constraint work.ticket_comment ticket_comment_ticket_issue_id_external_comment_id_key

ALTER TABLE ONLY work.ticket_comment
    ADD CONSTRAINT ticket_comment_ticket_issue_id_external_comment_id_key UNIQUE (ticket_issue_id, external_comment_id);

-- constraint work.ticket_field_map ticket_field_map_pkey

ALTER TABLE ONLY work.ticket_field_map
    ADD CONSTRAINT ticket_field_map_pkey PRIMARY KEY (provider, container, kind);

-- constraint work.ticket_issue ticket_issue_pkey

ALTER TABLE ONLY work.ticket_issue
    ADD CONSTRAINT ticket_issue_pkey PRIMARY KEY (id);

-- constraint work.ticket_issue ticket_issue_project_id_provider_external_key_key

ALTER TABLE ONLY work.ticket_issue
    ADD CONSTRAINT ticket_issue_project_id_provider_external_key_key UNIQUE (project_id, provider, external_key);

-- constraint work.ticket_operation ticket_operation_idempotency_key_key

ALTER TABLE ONLY work.ticket_operation
    ADD CONSTRAINT ticket_operation_idempotency_key_key UNIQUE (idempotency_key);

-- constraint work.ticket_operation ticket_operation_pkey

ALTER TABLE ONLY work.ticket_operation
    ADD CONSTRAINT ticket_operation_pkey PRIMARY KEY (id);

-- constraint work.ticket_snapshot ticket_snapshot_pkey

ALTER TABLE ONLY work.ticket_snapshot
    ADD CONSTRAINT ticket_snapshot_pkey PRIMARY KEY (id);

-- constraint work.ticket_snapshot ticket_snapshot_ticket_issue_id_payload_hash_key

ALTER TABLE ONLY work.ticket_snapshot
    ADD CONSTRAINT ticket_snapshot_ticket_issue_id_payload_hash_key UNIQUE (ticket_issue_id, payload_hash);

-- constraint work.use_ledger use_ledger_pkey

ALTER TABLE ONLY work.use_ledger
    ADD CONSTRAINT use_ledger_pkey PRIMARY KEY (id);

-- constraint work.use_ledger use_ledger_unit_id_run_id_key

ALTER TABLE ONLY work.use_ledger
    ADD CONSTRAINT use_ledger_unit_id_run_id_key UNIQUE (unit_id, run_id);

-- index brain.code_anchor_path_idx

CREATE INDEX code_anchor_path_idx ON brain.code_anchor USING btree (repo, path);

-- index brain.code_anchor_path_only_idx

CREATE INDEX code_anchor_path_only_idx ON brain.code_anchor USING btree (path);

-- index brain.code_anchor_symbol_idx

CREATE INDEX code_anchor_symbol_idx ON brain.code_anchor USING btree (symbol) WHERE (symbol IS NOT NULL);

-- index brain.code_anchor_unit_id_idx

CREATE INDEX code_anchor_unit_id_idx ON brain.code_anchor USING btree (unit_id);

-- index brain.decision_edge_to_unit_idx

CREATE INDEX decision_edge_to_unit_idx ON brain.decision_edge USING btree (to_unit_id);

-- index brain.embedding_index_registry_one_active

CREATE UNIQUE INDEX embedding_index_registry_one_active ON brain.embedding_index_registry USING btree ((true)) WHERE (status = 'active'::text);

-- index brain.entity_alias_canonical_key_idx

CREATE INDEX entity_alias_canonical_key_idx ON brain.entity_alias USING btree (canonical_key);

-- index brain.federated_brain_mount_one_company

CREATE UNIQUE INDEX federated_brain_mount_one_company ON brain.federated_brain_mount USING btree ((true)) WHERE (kind = 'company'::text);

-- index brain.knowledge_reference_bags_idx

CREATE INDEX knowledge_reference_bags_idx ON brain.knowledge_reference USING gin (agent_keys);

-- index brain.knowledge_reference_history_reference_id_at_idx

CREATE INDEX knowledge_reference_history_reference_id_at_idx ON brain.knowledge_reference_history USING btree (reference_id, at);

-- index brain.knowledge_reference_status_idx

CREATE INDEX knowledge_reference_status_idx ON brain.knowledge_reference USING btree (layer, status);

-- index brain.knowledge_unit_key_trgm_idx

CREATE INDEX knowledge_unit_key_trgm_idx ON brain.knowledge_unit USING gin (key public.gin_trgm_ops);

-- index brain.knowledge_unit_scope_idx

CREATE INDEX knowledge_unit_scope_idx ON brain.knowledge_unit USING gin (scope);

-- index brain.knowledge_unit_valid_range_idx

CREATE INDEX knowledge_unit_valid_range_idx ON brain.knowledge_unit USING gist (tstzrange(valid_from, valid_to, '[)'::text));

-- index brain.knowledge_unit_workspace_flavour_status_idx

CREATE INDEX knowledge_unit_workspace_flavour_status_idx ON brain.knowledge_unit USING btree (workspace_id, flavour, status);

-- index brain.ku_evidence_live_idx

CREATE INDEX ku_evidence_live_idx ON brain.ku_evidence USING btree (revision_id) WHERE (withdrawn_at IS NULL);

-- index brain.ku_evidence_revision_id_idx

CREATE INDEX ku_evidence_revision_id_idx ON brain.ku_evidence USING btree (revision_id);

-- index brain.ku_evidence_source_id_idx

CREATE INDEX ku_evidence_source_id_idx ON brain.ku_evidence USING btree (source_id);

-- index brain.ku_relation_from_unit_idx

CREATE INDEX ku_relation_from_unit_idx ON brain.ku_relation USING btree (from_unit);

-- index brain.ku_relation_to_unit_idx

CREATE INDEX ku_relation_to_unit_idx ON brain.ku_relation USING btree (to_unit);

-- index brain.ku_revision_body_idx

CREATE INDEX ku_revision_body_idx ON brain.ku_revision USING gin (body);

-- index brain.ku_revision_changeset_idx

CREATE INDEX ku_revision_changeset_idx ON brain.ku_revision USING btree (changeset_id);

-- index brain.ku_revision_search_tsv_idx

CREATE INDEX ku_revision_search_tsv_idx ON brain.ku_revision USING gin (search_tsv);

-- index brain.ku_revision_statement_trgm_idx

CREATE INDEX ku_revision_statement_trgm_idx ON brain.ku_revision USING gin (statement public.gin_trgm_ops);

-- index brain.ku_revision_unit_id_idx

CREATE INDEX ku_revision_unit_id_idx ON brain.ku_revision USING btree (unit_id);

-- index brain.library_book_collections_idx

CREATE INDEX library_book_collections_idx ON brain.library_book USING gin (collections);

-- index brain.library_book_tags_idx

CREATE INDEX library_book_tags_idx ON brain.library_book USING gin (tags);

-- index collab.acl_rule_project_id_idx

CREATE INDEX acl_rule_project_id_idx ON collab.acl_rule USING btree (project_id);

-- index collab.audit_ledger_project_seq_idx

CREATE INDEX audit_ledger_project_seq_idx ON collab.audit_ledger USING btree (project_id, seq);

-- index collab.intent_lease_project_repo_expires_idx

CREATE INDEX intent_lease_project_repo_expires_idx ON collab.intent_lease USING btree (project_id, repo_slug, expires_at);

-- index public.agent_install_one_pinned_idx

CREATE UNIQUE INDEX agent_install_one_pinned_idx ON public.agent_install USING btree (agent_key) WHERE pinned;

-- index public.approval_status_expires_at_idx

CREATE INDEX approval_status_expires_at_idx ON public.approval USING btree (status, expires_at);

-- index public.branch_lock_repo_branch_open_idx

CREATE UNIQUE INDEX branch_lock_repo_branch_open_idx ON public.branch_lock USING btree (repo, branch) WHERE (released_at IS NULL);

-- index public.claim_check_unit_id_idx

CREATE INDEX claim_check_unit_id_idx ON public.claim_check USING btree (unit_id);

-- index public.ecosystem_item_scan_id_idx

CREATE INDEX ecosystem_item_scan_id_idx ON public.ecosystem_item USING btree (scan_id);

-- index public.eval_run_blueprint_version_created_at_idx

CREATE INDEX eval_run_blueprint_version_created_at_idx ON public.eval_run USING btree (blueprint_key, blueprint_version, created_at DESC);

-- index public.event_aggregate_seq_idx

CREATE INDEX event_aggregate_seq_idx ON public.event USING btree (aggregate, aggregate_id, seq);

-- index public.event_type_seq_idx

CREATE INDEX event_type_seq_idx ON public.event USING btree (type, seq);

-- index public.export_record_approval_id_idx

CREATE INDEX export_record_approval_id_idx ON public.export_record USING btree (approval_id);

-- index public.export_record_workspace_id_idx

CREATE INDEX export_record_workspace_id_idx ON public.export_record USING btree (workspace_id);

-- index public.external_review_pr_id_idx

CREATE INDEX external_review_pr_id_idx ON public.external_review USING btree (pr_id);

-- index public.external_review_review_id_idx

CREATE INDEX external_review_review_id_idx ON public.external_review USING btree (review_id);

-- index public.finding_review_id_status_idx

CREATE INDEX finding_review_id_status_idx ON public.finding USING btree (review_id, status);

-- index public.gate_run_id_idx

CREATE INDEX gate_run_id_idx ON public.gate USING btree (run_id);

-- index public.ingest_source_workspace_blob

CREATE UNIQUE INDEX ingest_source_workspace_blob ON public.ingest_source USING btree (workspace_id, blob_hash);

-- index public.intake_question_open_idx

CREATE INDEX intake_question_open_idx ON public.intake_question USING btree (intake_run_id) WHERE (status = ANY (ARRAY['open'::text, 'sent'::text]));

-- index public.intake_run_work_item_id_idx

CREATE INDEX intake_run_work_item_id_idx ON public.intake_run USING btree (work_item_id);

-- index public.intake_source_intake_run_id_idx

CREATE INDEX intake_source_intake_run_id_idx ON public.intake_source USING btree (intake_run_id);

-- index public.job_dedupe_active_idx

CREATE UNIQUE INDEX job_dedupe_active_idx ON public.job USING btree (kind, dedupe_key) WHERE ((status = ANY (ARRAY['queued'::text, 'running'::text, 'retry_wait'::text])) AND (dedupe_key IS NOT NULL));

-- index public.job_run_at_dequeue_idx

CREATE INDEX job_run_at_dequeue_idx ON public.job USING btree (run_at) WHERE (status = ANY (ARRAY['queued'::text, 'retry_wait'::text]));

-- index public.job_schedule_next_run_at_idx

CREATE INDEX job_schedule_next_run_at_idx ON public.job_schedule USING btree (next_run_at);

-- index public.learning_card_active_unit_idx

CREATE UNIQUE INDEX learning_card_active_unit_idx ON public.learning_card USING btree (unit_id) WHERE (suspended_at IS NULL);

-- index public.learning_card_due_at_idx

CREATE INDEX learning_card_due_at_idx ON public.learning_card USING btree (due_at);

-- index public.learning_topic_parent_id_idx

CREATE INDEX learning_topic_parent_id_idx ON public.learning_topic USING btree (parent_id);

-- index public.mcp_call_run_id_called_at_idx

CREATE INDEX mcp_call_run_id_called_at_idx ON public.mcp_call USING btree (run_id, called_at);

-- index public.model_output_cache_expires_at_idx

CREATE INDEX model_output_cache_expires_at_idx ON public.model_output_cache USING btree (expires_at) WHERE (expires_at IS NOT NULL);

-- index public.model_profile_run_input_hash_idx

CREATE INDEX model_profile_run_input_hash_idx ON public.model_profile_run USING btree (input_hash);

-- index public.model_profile_run_job_created_at_idx

CREATE INDEX model_profile_run_job_created_at_idx ON public.model_profile_run USING btree (job, created_at);

-- index public.note_work_item_id_idx

CREATE INDEX note_work_item_id_idx ON public.note USING btree (work_item_id);

-- index public.orchestration_plan_intake_run_id_idx

CREATE INDEX orchestration_plan_intake_run_id_idx ON public.orchestration_plan USING btree (intake_run_id);

-- index public.orchestration_plan_one_approved_per_work_item_idx

CREATE UNIQUE INDEX orchestration_plan_one_approved_per_work_item_idx ON public.orchestration_plan USING btree (work_item_id) WHERE (status = 'approved'::text);

-- index public.pack_install_layer_idx

CREATE INDEX pack_install_layer_idx ON public.pack_install USING btree (layer);

-- index public.pack_install_pack_id_installed_at_idx

CREATE INDEX pack_install_pack_id_installed_at_idx ON public.pack_install USING btree (pack_id, installed_at DESC);

-- index public.pr_check_pr_id_sha_idx

CREATE INDEX pr_check_pr_id_sha_idx ON public.pr_check USING btree (pr_id, sha);

-- index public.pr_dependency_dedupe_idx

CREATE UNIQUE INDEX pr_dependency_dedupe_idx ON public.pr_dependency USING btree (from_pr, COALESCE(to_pr, (0)::bigint), COALESCE(gate, ''::text), kind, COALESCE(environment, ''::text));

-- index public.pr_dependency_from_pr_idx

CREATE INDEX pr_dependency_from_pr_idx ON public.pr_dependency USING btree (from_pr);

-- index public.pr_dependency_to_pr_idx

CREATE INDEX pr_dependency_to_pr_idx ON public.pr_dependency USING btree (to_pr);

-- index public.pr_event_pr_id_at_idx

CREATE INDEX pr_event_pr_id_at_idx ON public.pr_event USING btree (pr_id, at);

-- index public.pr_repo_state_idx

CREATE INDEX pr_repo_state_idx ON public.pr USING btree (repo, state);

-- index public.pr_review_pr_id_idx

CREATE INDEX pr_review_pr_id_idx ON public.pr_review USING btree (pr_id);

-- index public.pr_stack_parent_id_idx

CREATE INDEX pr_stack_parent_id_idx ON public.pr USING btree (stack_parent_id);

-- index public.pr_thread_pr_id_idx

CREATE INDEX pr_thread_pr_id_idx ON public.pr_thread USING btree (pr_id);

-- index public.pr_ticket_keys_idx

CREATE INDEX pr_ticket_keys_idx ON public.pr USING gin (ticket_keys);

-- index public.reference_signal_reference_id_at_idx

CREATE INDEX reference_signal_reference_id_at_idx ON public.reference_signal USING btree (reference_id, at);

-- index public.retrieval_cache_scopes_idx

CREATE INDEX retrieval_cache_scopes_idx ON public.retrieval_cache USING gin (scopes);

-- index public.retrieval_cache_workspace_watermark_idx

CREATE INDEX retrieval_cache_workspace_watermark_idx ON public.retrieval_cache USING btree (workspace_id, watermark);

-- index public.review_comment_draft_external_review_id_idx

CREATE INDEX review_comment_draft_external_review_id_idx ON public.review_comment_draft USING btree (external_review_id);

-- index public.review_comment_draft_finding_id_idx

CREATE INDEX review_comment_draft_finding_id_idx ON public.review_comment_draft USING btree (finding_id);

-- index public.review_instruction_review_id_idx

CREATE INDEX review_instruction_review_id_idx ON public.review_instruction USING btree (review_id);

-- index public.review_note_finding_id_idx

CREATE INDEX review_note_finding_id_idx ON public.review_note USING btree (finding_id);

-- index public.review_note_review_id_idx

CREATE INDEX review_note_review_id_idx ON public.review_note USING btree (review_id);

-- index public.review_pr_id_idx

CREATE INDEX review_pr_id_idx ON public.review USING btree (pr_id);

-- index public.run_plan_id_idx

CREATE INDEX run_plan_id_idx ON public.run USING btree (plan_id);

-- index public.run_step_run_id_idx

CREATE INDEX run_step_run_id_idx ON public.run_step USING btree (run_id);

-- index public.run_work_item_id_idx

CREATE INDEX run_work_item_id_idx ON public.run USING btree (work_item_id);

-- index public.setting_workspace_id_idx

CREATE INDEX setting_workspace_id_idx ON public.setting USING btree (workspace_id);

-- index public.slack_outbox_approval_token_idx

CREATE INDEX slack_outbox_approval_token_idx ON public.slack_outbox USING btree (approval_token);

-- index public.slack_outbox_status_posted_at_idx

CREATE INDEX slack_outbox_status_posted_at_idx ON public.slack_outbox USING btree (status, posted_at);

-- index public.sql_query_approval_id_idx

CREATE INDEX sql_query_approval_id_idx ON public.sql_query USING btree (approval_id);

-- index public.study_item_topic_id_idx

CREATE INDEX study_item_topic_id_idx ON public.study_item USING btree (topic_id);

-- index public.sweep_run_repo_created_at_idx

CREATE INDEX sweep_run_repo_created_at_idx ON public.sweep_run USING btree (repo, created_at DESC);

-- index public.ticket_draft_flavour_key_flavour_version_idx

CREATE INDEX ticket_draft_flavour_key_flavour_version_idx ON public.ticket_draft USING btree (flavour_key, flavour_version);

-- index public.ticket_draft_parent_draft_id_idx

CREATE INDEX ticket_draft_parent_draft_id_idx ON public.ticket_draft USING btree (parent_draft_id);

-- index public.ticket_draft_workspace_id_status_idx

CREATE INDEX ticket_draft_workspace_id_status_idx ON public.ticket_draft USING btree (workspace_id, status);

-- index public.ticket_link_draft_id_idx

CREATE INDEX ticket_link_draft_id_idx ON public.ticket_link USING btree (draft_id);

-- index public.ticket_link_drifted_idx

CREATE INDEX ticket_link_drifted_idx ON public.ticket_link USING btree (drift_status) WHERE (drift_status = 'drifted'::text);

-- index public.ticket_source_snapshot_external_key_fetched_at_idx

CREATE INDEX ticket_source_snapshot_external_key_fetched_at_idx ON public.ticket_source_snapshot USING btree (external_key, fetched_at DESC);

-- index public.work_item_workspace_external_key_idx

CREATE UNIQUE INDEX work_item_workspace_external_key_idx ON public.work_item USING btree (workspace_id, external_key) WHERE (external_key IS NOT NULL);

-- index public.work_item_workspace_id_status_idx

CREATE INDEX work_item_workspace_id_status_idx ON public.work_item USING btree (workspace_id, status);

-- index work.ingest_dlq_job_id_idx

CREATE INDEX ingest_dlq_job_id_idx ON work.ingest_dlq USING btree (job_id);

-- index work.ingest_job_lane_origin_updated_idx

CREATE INDEX ingest_job_lane_origin_updated_idx ON work.ingest_job USING btree (lane, origin_key, updated_at);

-- index work.pack_use_workspace_recorded_at_idx

CREATE INDEX pack_use_workspace_recorded_at_idx ON work.pack_use USING btree (workspace_id, recorded_at DESC);

-- index work.pending_contest_active_unit

CREATE UNIQUE INDEX pending_contest_active_unit ON work.pending_contest USING btree (unit_id) WHERE (status = ANY (ARRAY['pending'::text, 'open'::text]));

-- index work.project_changelog_project_seq_idx

CREATE INDEX project_changelog_project_seq_idx ON work.project_changelog USING btree (project_id, seq DESC);

-- index work.proposal_dream_run_id_idx

CREATE INDEX proposal_dream_run_id_idx ON work.proposal USING btree (dream_run_id);

-- index work.proposal_workspace_id_status_idx

CREATE INDEX proposal_workspace_id_status_idx ON work.proposal USING btree (workspace_id, status);

-- index work.signal_dlq_connector_event_idx

CREATE INDEX signal_dlq_connector_event_idx ON work.signal_dlq USING btree (connector_id, external_event_id);

-- index work.signal_event_pending_idx

CREATE INDEX signal_event_pending_idx ON work.signal_event USING btree (lane, partition_key, seq) WHERE (processed_at IS NULL);

-- index work.source_capture_workspace_kind_origin_captured_idx

CREATE INDEX source_capture_workspace_kind_origin_captured_idx ON work.source_capture USING btree (workspace_id, kind, origin_key, captured_at DESC);

-- index work.source_event_source_id_recorded_at_idx

CREATE INDEX source_event_source_id_recorded_at_idx ON work.source_event USING btree (source_id, recorded_at);

-- index work.source_origin_key_idx

CREATE INDEX source_origin_key_idx ON work.source USING btree (origin_key);

-- index work.study_task_project_status_position_idx

CREATE INDEX study_task_project_status_position_idx ON work.study_task USING btree (project_id, status, "position");

-- index work.ticket_issue_project_status_category_idx

CREATE INDEX ticket_issue_project_status_category_idx ON work.ticket_issue USING btree (project_id, status_category);

-- index work.ticket_operation_plan_id_idx

CREATE INDEX ticket_operation_plan_id_idx ON work.ticket_operation USING btree (plan_id);

-- trigger brain.changeset changeset_raise_watermark

CREATE TRIGGER changeset_raise_watermark AFTER INSERT OR UPDATE OF watermark, revert_watermark ON brain.changeset FOR EACH ROW EXECUTE FUNCTION brain.raise_watermark_state();

-- trigger brain.changeset changeset_reject_gate_verdict_rewrite

CREATE TRIGGER changeset_reject_gate_verdict_rewrite BEFORE UPDATE OF gate_verdict ON brain.changeset FOR EACH ROW WHEN ((old.gate_verdict IS NOT NULL)) EXECUTE FUNCTION brain.reject_gate_verdict_rewrite();

-- trigger brain.knowledge_unit knowledge_unit_bump_epoch

CREATE CONSTRAINT TRIGGER knowledge_unit_bump_epoch AFTER UPDATE ON brain.knowledge_unit DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((old.effective_classification IS DISTINCT FROM new.effective_classification)) EXECUTE FUNCTION brain.bump_visibility_epoch();

-- trigger brain.knowledge_unit knowledge_unit_effective_classification_guard

CREATE TRIGGER knowledge_unit_effective_classification_guard BEFORE UPDATE ON brain.knowledge_unit FOR EACH ROW WHEN ((old.effective_classification IS DISTINCT FROM new.effective_classification)) EXECUTE FUNCTION brain.guard_effective_classification();

-- trigger brain.ku_evidence ku_evidence_bump_epoch

CREATE CONSTRAINT TRIGGER ku_evidence_bump_epoch AFTER UPDATE ON brain.ku_evidence DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((old.withdrawn_at IS DISTINCT FROM new.withdrawn_at)) EXECUTE FUNCTION brain.bump_visibility_epoch();

-- trigger brain.ku_revision ku_revision_reject_change

CREATE TRIGGER ku_revision_reject_change BEFORE DELETE OR UPDATE ON brain.ku_revision FOR EACH ROW EXECUTE FUNCTION brain.reject_revision_change();

-- trigger public.agent_install agent_install_reject_identity_update

CREATE TRIGGER agent_install_reject_identity_update BEFORE UPDATE ON public.agent_install FOR EACH ROW EXECUTE FUNCTION public.agent_install_reject_identity_change();

-- trigger public.blueprint blueprint_reject_identity_update

CREATE TRIGGER blueprint_reject_identity_update BEFORE UPDATE ON public.blueprint FOR EACH ROW EXECUTE FUNCTION public.blueprint_reject_identity_change();

-- trigger public.event event_reject_delete

CREATE TRIGGER event_reject_delete BEFORE DELETE ON public.event FOR EACH ROW EXECUTE FUNCTION public.event_reject_mutation();

-- trigger public.event event_reject_truncate

CREATE TRIGGER event_reject_truncate BEFORE TRUNCATE ON public.event FOR EACH STATEMENT EXECUTE FUNCTION public.event_reject_mutation();

-- trigger public.event event_reject_update

CREATE TRIGGER event_reject_update BEFORE UPDATE ON public.event FOR EACH ROW EXECUTE FUNCTION public.event_reject_mutation();

-- trigger public.run run_reject_pinned_watermark_change

CREATE TRIGGER run_reject_pinned_watermark_change BEFORE UPDATE OF pinned_watermark ON public.run FOR EACH ROW WHEN (((old.pinned_watermark IS NOT NULL) AND (new.pinned_watermark IS DISTINCT FROM old.pinned_watermark))) EXECUTE FUNCTION brain.reject_pinned_watermark_change();

-- trigger work.source_event source_event_bump_epoch

CREATE CONSTRAINT TRIGGER source_event_bump_epoch AFTER INSERT ON work.source_event DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION brain.bump_visibility_epoch();

-- fk constraint brain.changeset changeset_override_approval_id_fkey

ALTER TABLE ONLY brain.changeset
    ADD CONSTRAINT changeset_override_approval_id_fkey FOREIGN KEY (override_approval_id) REFERENCES public.approval(id);

-- fk constraint brain.code_anchor code_anchor_unit_id_fkey

ALTER TABLE ONLY brain.code_anchor
    ADD CONSTRAINT code_anchor_unit_id_fkey FOREIGN KEY (unit_id) REFERENCES brain.knowledge_unit(id) ON DELETE CASCADE;

-- fk constraint brain.compiled_sensor compiled_sensor_workspace_id_fkey

ALTER TABLE ONLY brain.compiled_sensor
    ADD CONSTRAINT compiled_sensor_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES brain.workspace(id) ON DELETE RESTRICT;

-- fk constraint brain.decision_edge decision_edge_evidence_id_fkey

ALTER TABLE ONLY brain.decision_edge
    ADD CONSTRAINT decision_edge_evidence_id_fkey FOREIGN KEY (evidence_id) REFERENCES brain.ku_evidence(id) ON DELETE RESTRICT;

-- fk constraint brain.decision_edge decision_edge_from_unit_id_fkey

ALTER TABLE ONLY brain.decision_edge
    ADD CONSTRAINT decision_edge_from_unit_id_fkey FOREIGN KEY (from_unit_id) REFERENCES brain.knowledge_unit(id) ON DELETE RESTRICT;

-- fk constraint brain.decision_edge decision_edge_to_unit_id_fkey

ALTER TABLE ONLY brain.decision_edge
    ADD CONSTRAINT decision_edge_to_unit_id_fkey FOREIGN KEY (to_unit_id) REFERENCES brain.knowledge_unit(id) ON DELETE RESTRICT;

-- fk constraint brain.embedding_index_registry embedding_index_registry_workspace_id_fkey

ALTER TABLE ONLY brain.embedding_index_registry
    ADD CONSTRAINT embedding_index_registry_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES brain.workspace(id);

-- fk constraint brain.entity_alias entity_alias_merge_ledger_id_fkey

ALTER TABLE ONLY brain.entity_alias
    ADD CONSTRAINT entity_alias_merge_ledger_id_fkey FOREIGN KEY (merge_ledger_id) REFERENCES brain.entity_merge_ledger(id) ON DELETE RESTRICT;

-- fk constraint brain.entity_merge_ledger entity_merge_ledger_reverses_ledger_id_fkey

ALTER TABLE ONLY brain.entity_merge_ledger
    ADD CONSTRAINT entity_merge_ledger_reverses_ledger_id_fkey FOREIGN KEY (reverses_ledger_id) REFERENCES brain.entity_merge_ledger(id) ON DELETE RESTRICT;

-- fk constraint brain.knowledge_reference_history knowledge_reference_history_reference_id_fkey

ALTER TABLE ONLY brain.knowledge_reference_history
    ADD CONSTRAINT knowledge_reference_history_reference_id_fkey FOREIGN KEY (reference_id) REFERENCES brain.knowledge_reference(id) ON DELETE CASCADE;

-- fk constraint brain.knowledge_transfer_bundle knowledge_transfer_bundle_draft_book_id_fkey

ALTER TABLE ONLY brain.knowledge_transfer_bundle
    ADD CONSTRAINT knowledge_transfer_bundle_draft_book_id_fkey FOREIGN KEY (draft_book_id) REFERENCES brain.library_book(id) ON DELETE RESTRICT;

-- fk constraint brain.knowledge_transfer_bundle knowledge_transfer_bundle_source_brain_id_fkey

ALTER TABLE ONLY brain.knowledge_transfer_bundle
    ADD CONSTRAINT knowledge_transfer_bundle_source_brain_id_fkey FOREIGN KEY (source_brain_id) REFERENCES brain.federated_brain_mount(brain_id) ON DELETE RESTRICT;

-- fk constraint brain.knowledge_transfer_bundle knowledge_transfer_bundle_target_brain_id_fkey

ALTER TABLE ONLY brain.knowledge_transfer_bundle
    ADD CONSTRAINT knowledge_transfer_bundle_target_brain_id_fkey FOREIGN KEY (target_brain_id) REFERENCES brain.federated_brain_mount(brain_id) ON DELETE RESTRICT;

-- fk constraint brain.knowledge_unit knowledge_unit_current_revision_id_fkey

ALTER TABLE ONLY brain.knowledge_unit
    ADD CONSTRAINT knowledge_unit_current_revision_id_fkey FOREIGN KEY (current_revision_id) REFERENCES brain.ku_revision(id) ON DELETE RESTRICT;

-- fk constraint brain.knowledge_unit knowledge_unit_superseded_by_fkey

ALTER TABLE ONLY brain.knowledge_unit
    ADD CONSTRAINT knowledge_unit_superseded_by_fkey FOREIGN KEY (superseded_by) REFERENCES brain.knowledge_unit(id) ON DELETE RESTRICT;

-- fk constraint brain.ku_evidence ku_evidence_revision_id_fkey

ALTER TABLE ONLY brain.ku_evidence
    ADD CONSTRAINT ku_evidence_revision_id_fkey FOREIGN KEY (revision_id) REFERENCES brain.ku_revision(id) ON DELETE RESTRICT;

-- fk constraint brain.ku_evidence ku_evidence_source_id_fkey

ALTER TABLE ONLY brain.ku_evidence
    ADD CONSTRAINT ku_evidence_source_id_fkey FOREIGN KEY (source_id) REFERENCES work.source(id) ON DELETE SET NULL;

-- fk constraint brain.ku_relation ku_relation_changeset_id_fkey

ALTER TABLE ONLY brain.ku_relation
    ADD CONSTRAINT ku_relation_changeset_id_fkey FOREIGN KEY (changeset_id) REFERENCES brain.changeset(id) ON DELETE RESTRICT;

-- fk constraint brain.ku_relation ku_relation_from_unit_fkey

ALTER TABLE ONLY brain.ku_relation
    ADD CONSTRAINT ku_relation_from_unit_fkey FOREIGN KEY (from_unit) REFERENCES brain.knowledge_unit(id) ON DELETE RESTRICT;

-- fk constraint brain.ku_relation ku_relation_to_unit_fkey

ALTER TABLE ONLY brain.ku_relation
    ADD CONSTRAINT ku_relation_to_unit_fkey FOREIGN KEY (to_unit) REFERENCES brain.knowledge_unit(id) ON DELETE RESTRICT;

-- fk constraint brain.ku_revision ku_revision_changeset_id_fkey

ALTER TABLE ONLY brain.ku_revision
    ADD CONSTRAINT ku_revision_changeset_id_fkey FOREIGN KEY (changeset_id) REFERENCES brain.changeset(id) ON DELETE RESTRICT;

-- fk constraint brain.ku_revision ku_revision_parent_rev_id_fkey

ALTER TABLE ONLY brain.ku_revision
    ADD CONSTRAINT ku_revision_parent_rev_id_fkey FOREIGN KEY (parent_rev_id) REFERENCES brain.ku_revision(id) ON DELETE RESTRICT;

-- fk constraint brain.ku_revision ku_revision_restores_changeset_id_fkey

ALTER TABLE ONLY brain.ku_revision
    ADD CONSTRAINT ku_revision_restores_changeset_id_fkey FOREIGN KEY (restores_changeset_id) REFERENCES brain.changeset(id) ON DELETE RESTRICT;

-- fk constraint brain.ku_revision ku_revision_superseded_by_fkey

ALTER TABLE ONLY brain.ku_revision
    ADD CONSTRAINT ku_revision_superseded_by_fkey FOREIGN KEY (superseded_by) REFERENCES brain.knowledge_unit(id) ON DELETE RESTRICT;

-- fk constraint brain.ku_revision ku_revision_unit_id_fkey

ALTER TABLE ONLY brain.ku_revision
    ADD CONSTRAINT ku_revision_unit_id_fkey FOREIGN KEY (unit_id) REFERENCES brain.knowledge_unit(id) ON DELETE RESTRICT;

-- fk constraint brain.library_book library_book_workspace_id_fkey

ALTER TABLE ONLY brain.library_book
    ADD CONSTRAINT library_book_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES brain.workspace(id) ON DELETE RESTRICT;

-- fk constraint brain.project_book_mount project_book_mount_book_id_fkey

ALTER TABLE ONLY brain.project_book_mount
    ADD CONSTRAINT project_book_mount_book_id_fkey FOREIGN KEY (book_id) REFERENCES brain.library_book(id) ON DELETE RESTRICT;

-- fk constraint brain.project_book_mount project_book_mount_project_id_fkey

ALTER TABLE ONLY brain.project_book_mount
    ADD CONSTRAINT project_book_mount_project_id_fkey FOREIGN KEY (project_id) REFERENCES brain.project(id) ON DELETE CASCADE;

-- fk constraint brain.project_brain_binding project_brain_binding_brain_id_fkey

ALTER TABLE ONLY brain.project_brain_binding
    ADD CONSTRAINT project_brain_binding_brain_id_fkey FOREIGN KEY (brain_id) REFERENCES brain.federated_brain_mount(brain_id) ON DELETE RESTRICT;

-- fk constraint brain.project_brain_binding project_brain_binding_project_id_fkey

ALTER TABLE ONLY brain.project_brain_binding
    ADD CONSTRAINT project_brain_binding_project_id_fkey FOREIGN KEY (project_id) REFERENCES brain.project(id) ON DELETE CASCADE;

-- fk constraint brain.project_repo project_repo_project_id_fkey

ALTER TABLE ONLY brain.project_repo
    ADD CONSTRAINT project_repo_project_id_fkey FOREIGN KEY (project_id) REFERENCES brain.project(id) ON DELETE CASCADE;

-- fk constraint brain.project_repo project_repo_repo_id_fkey

ALTER TABLE ONLY brain.project_repo
    ADD CONSTRAINT project_repo_repo_id_fkey FOREIGN KEY (repo_id) REFERENCES brain.workspace_repo(id) ON DELETE RESTRICT;

-- fk constraint collab.acl_rule acl_rule_project_id_fkey

ALTER TABLE ONLY collab.acl_rule
    ADD CONSTRAINT acl_rule_project_id_fkey FOREIGN KEY (project_id) REFERENCES brain.project(id) ON DELETE CASCADE;

-- fk constraint collab.audit_ledger audit_ledger_project_id_fkey

ALTER TABLE ONLY collab.audit_ledger
    ADD CONSTRAINT audit_ledger_project_id_fkey FOREIGN KEY (project_id) REFERENCES brain.project(id) ON DELETE RESTRICT;

-- fk constraint collab.intent_lease intent_lease_project_id_fkey

ALTER TABLE ONLY collab.intent_lease
    ADD CONSTRAINT intent_lease_project_id_fkey FOREIGN KEY (project_id) REFERENCES brain.project(id) ON DELETE CASCADE;

-- fk constraint collab.project_member project_member_project_id_fkey

ALTER TABLE ONLY collab.project_member
    ADD CONSTRAINT project_member_project_id_fkey FOREIGN KEY (project_id) REFERENCES brain.project(id) ON DELETE CASCADE;

-- fk constraint eval.answer answer_question_id_fkey

ALTER TABLE ONLY eval.answer
    ADD CONSTRAINT answer_question_id_fkey FOREIGN KEY (question_id) REFERENCES eval.golden_question(id);

-- fk constraint eval.answer answer_run_id_fkey

ALTER TABLE ONLY eval.answer
    ADD CONSTRAINT answer_run_id_fkey FOREIGN KEY (run_id) REFERENCES eval.run(id);

-- fk constraint eval.judge_label judge_label_question_id_fkey

ALTER TABLE ONLY eval.judge_label
    ADD CONSTRAINT judge_label_question_id_fkey FOREIGN KEY (question_id) REFERENCES eval.golden_question(id);

-- fk constraint eval.run run_acceptance_file_id_fkey

ALTER TABLE ONLY eval.run
    ADD CONSTRAINT run_acceptance_file_id_fkey FOREIGN KEY (acceptance_file_id) REFERENCES eval.acceptance_file(id);

-- fk constraint public.agent_request agent_request_waived_in_plan_fkey

ALTER TABLE ONLY public.agent_request
    ADD CONSTRAINT agent_request_waived_in_plan_fkey FOREIGN KEY (waived_in_plan) REFERENCES public.orchestration_plan(id) ON DELETE SET NULL;

-- fk constraint public.branch_lock branch_lock_run_id_fkey

ALTER TABLE ONLY public.branch_lock
    ADD CONSTRAINT branch_lock_run_id_fkey FOREIGN KEY (run_id) REFERENCES public.run(id) ON DELETE CASCADE;

-- fk constraint public.claim_check claim_check_unit_id_fkey

ALTER TABLE ONLY public.claim_check
    ADD CONSTRAINT claim_check_unit_id_fkey FOREIGN KEY (unit_id) REFERENCES brain.knowledge_unit(id) ON DELETE CASCADE;

-- fk constraint public.context_manifest context_manifest_step_id_fkey

ALTER TABLE ONLY public.context_manifest
    ADD CONSTRAINT context_manifest_step_id_fkey FOREIGN KEY (step_id) REFERENCES public.run_step(id) ON DELETE CASCADE;

-- fk constraint public.ecosystem_item ecosystem_item_scan_id_fkey

ALTER TABLE ONLY public.ecosystem_item
    ADD CONSTRAINT ecosystem_item_scan_id_fkey FOREIGN KEY (scan_id) REFERENCES public.ecosystem_scan(id) ON DELETE CASCADE;

-- fk constraint public.export_record export_record_approval_id_fkey

ALTER TABLE ONLY public.export_record
    ADD CONSTRAINT export_record_approval_id_fkey FOREIGN KEY (approval_id) REFERENCES public.approval(id) ON DELETE RESTRICT;

-- fk constraint public.export_record export_record_workspace_id_fkey

ALTER TABLE ONLY public.export_record
    ADD CONSTRAINT export_record_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES brain.workspace(id) ON DELETE RESTRICT;

-- fk constraint public.external_review external_review_pr_id_fkey

ALTER TABLE ONLY public.external_review
    ADD CONSTRAINT external_review_pr_id_fkey FOREIGN KEY (pr_id) REFERENCES public.pr(id) ON DELETE RESTRICT;

-- fk constraint public.external_review external_review_review_id_fkey

ALTER TABLE ONLY public.external_review
    ADD CONSTRAINT external_review_review_id_fkey FOREIGN KEY (review_id) REFERENCES public.review(id) ON DELETE SET NULL;

-- fk constraint public.finding finding_review_id_fkey

ALTER TABLE ONLY public.finding
    ADD CONSTRAINT finding_review_id_fkey FOREIGN KEY (review_id) REFERENCES public.review(id) ON DELETE CASCADE;

-- fk constraint public.gate gate_run_id_fkey

ALTER TABLE ONLY public.gate
    ADD CONSTRAINT gate_run_id_fkey FOREIGN KEY (run_id) REFERENCES public.run(id) ON DELETE CASCADE;

-- fk constraint public.gate gate_step_id_fkey

ALTER TABLE ONLY public.gate
    ADD CONSTRAINT gate_step_id_fkey FOREIGN KEY (step_id) REFERENCES public.run_step(id) ON DELETE SET NULL;

-- fk constraint public.intake_question intake_question_intake_run_id_fkey

ALTER TABLE ONLY public.intake_question
    ADD CONSTRAINT intake_question_intake_run_id_fkey FOREIGN KEY (intake_run_id) REFERENCES public.intake_run(id) ON DELETE CASCADE;

-- fk constraint public.intake_run intake_run_snapshot_id_fkey

ALTER TABLE ONLY public.intake_run
    ADD CONSTRAINT intake_run_snapshot_id_fkey FOREIGN KEY (snapshot_id) REFERENCES public.ticket_source_snapshot(id) ON DELETE SET NULL;

-- fk constraint public.intake_run intake_run_work_item_id_fkey

ALTER TABLE ONLY public.intake_run
    ADD CONSTRAINT intake_run_work_item_id_fkey FOREIGN KEY (work_item_id) REFERENCES public.work_item(id) ON DELETE CASCADE;

-- fk constraint public.intake_source intake_source_intake_run_id_fkey

ALTER TABLE ONLY public.intake_source
    ADD CONSTRAINT intake_source_intake_run_id_fkey FOREIGN KEY (intake_run_id) REFERENCES public.intake_run(id) ON DELETE CASCADE;

-- fk constraint public.ku_embedding ku_embedding_revision_id_fkey

ALTER TABLE ONLY public.ku_embedding
    ADD CONSTRAINT ku_embedding_revision_id_fkey FOREIGN KEY (revision_id) REFERENCES brain.ku_revision(id) ON DELETE CASCADE;

-- fk constraint public.learning_card learning_card_study_project_id_fkey

ALTER TABLE ONLY public.learning_card
    ADD CONSTRAINT learning_card_study_project_id_fkey FOREIGN KEY (study_project_id) REFERENCES brain.project(id) ON DELETE SET NULL;

-- fk constraint public.learning_card learning_card_unit_revision_id_fkey

ALTER TABLE ONLY public.learning_card
    ADD CONSTRAINT learning_card_unit_revision_id_fkey FOREIGN KEY (unit_revision_id) REFERENCES brain.ku_revision(id) ON DELETE RESTRICT;

-- fk constraint public.learning_topic learning_topic_parent_id_fkey

ALTER TABLE ONLY public.learning_topic
    ADD CONSTRAINT learning_topic_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.learning_topic(id) ON DELETE SET NULL;

-- fk constraint public.note note_run_id_fkey

ALTER TABLE ONLY public.note
    ADD CONSTRAINT note_run_id_fkey FOREIGN KEY (run_id) REFERENCES public.run(id) ON DELETE SET NULL;

-- fk constraint public.note note_step_id_fkey

ALTER TABLE ONLY public.note
    ADD CONSTRAINT note_step_id_fkey FOREIGN KEY (step_id) REFERENCES public.run_step(id) ON DELETE SET NULL;

-- fk constraint public.note note_work_item_id_fkey

ALTER TABLE ONLY public.note
    ADD CONSTRAINT note_work_item_id_fkey FOREIGN KEY (work_item_id) REFERENCES public.work_item(id) ON DELETE CASCADE;

-- fk constraint public.orchestration_plan orchestration_plan_intake_run_id_fkey

ALTER TABLE ONLY public.orchestration_plan
    ADD CONSTRAINT orchestration_plan_intake_run_id_fkey FOREIGN KEY (intake_run_id) REFERENCES public.intake_run(id) ON DELETE RESTRICT;

-- fk constraint public.orchestration_plan orchestration_plan_previous_plan_id_fkey

ALTER TABLE ONLY public.orchestration_plan
    ADD CONSTRAINT orchestration_plan_previous_plan_id_fkey FOREIGN KEY (previous_plan_id) REFERENCES public.orchestration_plan(id) ON DELETE SET NULL;

-- fk constraint public.orchestration_plan orchestration_plan_work_item_id_fkey

ALTER TABLE ONLY public.orchestration_plan
    ADD CONSTRAINT orchestration_plan_work_item_id_fkey FOREIGN KEY (work_item_id) REFERENCES public.work_item(id) ON DELETE CASCADE;

-- fk constraint public.pr_check pr_check_pr_id_fkey

ALTER TABLE ONLY public.pr_check
    ADD CONSTRAINT pr_check_pr_id_fkey FOREIGN KEY (pr_id) REFERENCES public.pr(id) ON DELETE CASCADE;

-- fk constraint public.pr_dependency pr_dependency_from_pr_fkey

ALTER TABLE ONLY public.pr_dependency
    ADD CONSTRAINT pr_dependency_from_pr_fkey FOREIGN KEY (from_pr) REFERENCES public.pr(id) ON DELETE CASCADE;

-- fk constraint public.pr_dependency pr_dependency_to_pr_fkey

ALTER TABLE ONLY public.pr_dependency
    ADD CONSTRAINT pr_dependency_to_pr_fkey FOREIGN KEY (to_pr) REFERENCES public.pr(id) ON DELETE RESTRICT;

-- fk constraint public.pr_event pr_event_pr_id_fkey

ALTER TABLE ONLY public.pr_event
    ADD CONSTRAINT pr_event_pr_id_fkey FOREIGN KEY (pr_id) REFERENCES public.pr(id) ON DELETE CASCADE;

-- fk constraint public.pr_review pr_review_pr_id_fkey

ALTER TABLE ONLY public.pr_review
    ADD CONSTRAINT pr_review_pr_id_fkey FOREIGN KEY (pr_id) REFERENCES public.pr(id) ON DELETE CASCADE;

-- fk constraint public.pr pr_stack_parent_id_fkey

ALTER TABLE ONLY public.pr
    ADD CONSTRAINT pr_stack_parent_id_fkey FOREIGN KEY (stack_parent_id) REFERENCES public.pr(id) ON DELETE SET NULL;

-- fk constraint public.pr_thread pr_thread_pr_id_fkey

ALTER TABLE ONLY public.pr_thread
    ADD CONSTRAINT pr_thread_pr_id_fkey FOREIGN KEY (pr_id) REFERENCES public.pr(id) ON DELETE CASCADE;

-- fk constraint public.reference_signal reference_signal_reference_id_fkey

ALTER TABLE ONLY public.reference_signal
    ADD CONSTRAINT reference_signal_reference_id_fkey FOREIGN KEY (reference_id) REFERENCES brain.knowledge_reference(id) ON DELETE CASCADE;

-- fk constraint public.review_comment_draft review_comment_draft_external_review_id_fkey

ALTER TABLE ONLY public.review_comment_draft
    ADD CONSTRAINT review_comment_draft_external_review_id_fkey FOREIGN KEY (external_review_id) REFERENCES public.external_review(id) ON DELETE CASCADE;

-- fk constraint public.review_comment_draft review_comment_draft_finding_id_fkey

ALTER TABLE ONLY public.review_comment_draft
    ADD CONSTRAINT review_comment_draft_finding_id_fkey FOREIGN KEY (finding_id) REFERENCES public.finding(id) ON DELETE SET NULL;

-- fk constraint public.review_instruction review_instruction_review_id_fkey

ALTER TABLE ONLY public.review_instruction
    ADD CONSTRAINT review_instruction_review_id_fkey FOREIGN KEY (review_id) REFERENCES public.review(id) ON DELETE CASCADE;

-- fk constraint public.review_note review_note_finding_id_fkey

ALTER TABLE ONLY public.review_note
    ADD CONSTRAINT review_note_finding_id_fkey FOREIGN KEY (finding_id) REFERENCES public.finding(id) ON DELETE CASCADE;

-- fk constraint public.review_note review_note_review_id_fkey

ALTER TABLE ONLY public.review_note
    ADD CONSTRAINT review_note_review_id_fkey FOREIGN KEY (review_id) REFERENCES public.review(id) ON DELETE CASCADE;

-- fk constraint public.review review_pr_id_fkey

ALTER TABLE ONLY public.review
    ADD CONSTRAINT review_pr_id_fkey FOREIGN KEY (pr_id) REFERENCES public.pr(id) ON DELETE RESTRICT;

-- fk constraint public.run run_plan_id_fkey

ALTER TABLE ONLY public.run
    ADD CONSTRAINT run_plan_id_fkey FOREIGN KEY (plan_id) REFERENCES public.orchestration_plan(id) ON DELETE SET NULL;

-- fk constraint public.run_step run_step_context_manifest_id_fkey

ALTER TABLE ONLY public.run_step
    ADD CONSTRAINT run_step_context_manifest_id_fkey FOREIGN KEY (context_manifest_id) REFERENCES public.context_manifest(id) ON DELETE SET NULL;

-- fk constraint public.run_step run_step_run_id_fkey

ALTER TABLE ONLY public.run_step
    ADD CONSTRAINT run_step_run_id_fkey FOREIGN KEY (run_id) REFERENCES public.run(id) ON DELETE CASCADE;

-- fk constraint public.run run_work_item_id_fkey

ALTER TABLE ONLY public.run
    ADD CONSTRAINT run_work_item_id_fkey FOREIGN KEY (work_item_id) REFERENCES public.work_item(id) ON DELETE CASCADE;

-- fk constraint public.setting setting_workspace_id_fkey

ALTER TABLE ONLY public.setting
    ADD CONSTRAINT setting_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES brain.workspace(id) ON DELETE CASCADE;

-- fk constraint public.slack_outbox slack_outbox_approval_token_fkey

ALTER TABLE ONLY public.slack_outbox
    ADD CONSTRAINT slack_outbox_approval_token_fkey FOREIGN KEY (approval_token) REFERENCES public.approval(id) ON DELETE RESTRICT;

-- fk constraint public.sql_query sql_query_approval_id_fkey

ALTER TABLE ONLY public.sql_query
    ADD CONSTRAINT sql_query_approval_id_fkey FOREIGN KEY (approval_id) REFERENCES public.approval(id) ON DELETE RESTRICT;

-- fk constraint public.study_item study_item_topic_id_fkey

ALTER TABLE ONLY public.study_item
    ADD CONSTRAINT study_item_topic_id_fkey FOREIGN KEY (topic_id) REFERENCES public.learning_topic(id) ON DELETE RESTRICT;

-- fk constraint public.ticket_draft ticket_draft_parent_draft_id_fkey

ALTER TABLE ONLY public.ticket_draft
    ADD CONSTRAINT ticket_draft_parent_draft_id_fkey FOREIGN KEY (parent_draft_id) REFERENCES public.ticket_draft(id) ON DELETE SET NULL;

-- fk constraint public.ticket_link ticket_link_draft_id_fkey

ALTER TABLE ONLY public.ticket_link
    ADD CONSTRAINT ticket_link_draft_id_fkey FOREIGN KEY (draft_id) REFERENCES public.ticket_draft(id) ON DELETE RESTRICT;

-- fk constraint public.work_item work_item_latest_intake_id_fkey

ALTER TABLE ONLY public.work_item
    ADD CONSTRAINT work_item_latest_intake_id_fkey FOREIGN KEY (latest_intake_id) REFERENCES public.intake_run(id) ON DELETE SET NULL;

-- fk constraint work.activity_event activity_event_project_id_fkey

ALTER TABLE ONLY work.activity_event
    ADD CONSTRAINT activity_event_project_id_fkey FOREIGN KEY (project_id) REFERENCES brain.project(id);

-- fk constraint work.context_handoff_packet context_handoff_packet_project_id_fkey

ALTER TABLE ONLY work.context_handoff_packet
    ADD CONSTRAINT context_handoff_packet_project_id_fkey FOREIGN KEY (project_id) REFERENCES brain.project(id) ON DELETE CASCADE;

-- fk constraint work.dream_dirty_unit dream_dirty_unit_unit_id_fkey

ALTER TABLE ONLY work.dream_dirty_unit
    ADD CONSTRAINT dream_dirty_unit_unit_id_fkey FOREIGN KEY (unit_id) REFERENCES brain.knowledge_unit(id);

-- fk constraint work.dream_stage_checkpoint dream_stage_checkpoint_dream_run_id_fkey

ALTER TABLE ONLY work.dream_stage_checkpoint
    ADD CONSTRAINT dream_stage_checkpoint_dream_run_id_fkey FOREIGN KEY (dream_run_id) REFERENCES work.dream_run(id);

-- fk constraint work.ingest_job ingest_job_source_id_fkey

ALTER TABLE ONLY work.ingest_job
    ADD CONSTRAINT ingest_job_source_id_fkey FOREIGN KEY (source_id) REFERENCES work.source(id) ON DELETE CASCADE;

-- fk constraint work.ingest_job ingest_job_workspace_id_fkey

ALTER TABLE ONLY work.ingest_job
    ADD CONSTRAINT ingest_job_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES brain.workspace(id);

-- fk constraint work.pack_use pack_use_workspace_id_fkey

ALTER TABLE ONLY work.pack_use
    ADD CONSTRAINT pack_use_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES brain.workspace(id) ON DELETE CASCADE;

-- fk constraint work.pending_contest pending_contest_resolution_changeset_id_fkey

ALTER TABLE ONLY work.pending_contest
    ADD CONSTRAINT pending_contest_resolution_changeset_id_fkey FOREIGN KEY (resolution_changeset_id) REFERENCES brain.changeset(id) ON DELETE RESTRICT;

-- fk constraint work.pending_contest pending_contest_unit_id_fkey

ALTER TABLE ONLY work.pending_contest
    ADD CONSTRAINT pending_contest_unit_id_fkey FOREIGN KEY (unit_id) REFERENCES brain.knowledge_unit(id);

-- fk constraint work.project_changelog project_changelog_project_id_fkey

ALTER TABLE ONLY work.project_changelog
    ADD CONSTRAINT project_changelog_project_id_fkey FOREIGN KEY (project_id) REFERENCES brain.project(id);

-- fk constraint work.proposal proposal_changeset_id_fkey

ALTER TABLE ONLY work.proposal
    ADD CONSTRAINT proposal_changeset_id_fkey FOREIGN KEY (changeset_id) REFERENCES brain.changeset(id) ON DELETE RESTRICT;

-- fk constraint work.proposal proposal_dream_run_id_fkey

ALTER TABLE ONLY work.proposal
    ADD CONSTRAINT proposal_dream_run_id_fkey FOREIGN KEY (dream_run_id) REFERENCES work.dream_run(id) NOT VALID;

-- fk constraint work.proposal proposal_supersedes_proposal_id_fkey

ALTER TABLE ONLY work.proposal
    ADD CONSTRAINT proposal_supersedes_proposal_id_fkey FOREIGN KEY (supersedes_proposal_id) REFERENCES work.proposal(id);

-- fk constraint work.source_capture source_capture_source_id_fkey

ALTER TABLE ONLY work.source_capture
    ADD CONSTRAINT source_capture_source_id_fkey FOREIGN KEY (source_id) REFERENCES work.source(id) ON DELETE CASCADE;

-- fk constraint work.source_event source_event_source_id_fkey

ALTER TABLE ONLY work.source_event
    ADD CONSTRAINT source_event_source_id_fkey FOREIGN KEY (source_id) REFERENCES work.source(id) ON DELETE SET NULL;

-- fk constraint work.study_task study_task_project_id_fkey

ALTER TABLE ONLY work.study_task
    ADD CONSTRAINT study_task_project_id_fkey FOREIGN KEY (project_id) REFERENCES brain.project(id) ON DELETE CASCADE;

-- fk constraint work.ticket_comment ticket_comment_ticket_issue_id_fkey

ALTER TABLE ONLY work.ticket_comment
    ADD CONSTRAINT ticket_comment_ticket_issue_id_fkey FOREIGN KEY (ticket_issue_id) REFERENCES work.ticket_issue(id) ON DELETE CASCADE;

-- fk constraint work.ticket_issue ticket_issue_project_id_fkey

ALTER TABLE ONLY work.ticket_issue
    ADD CONSTRAINT ticket_issue_project_id_fkey FOREIGN KEY (project_id) REFERENCES brain.project(id);

-- fk constraint work.ticket_operation ticket_operation_project_id_fkey

ALTER TABLE ONLY work.ticket_operation
    ADD CONSTRAINT ticket_operation_project_id_fkey FOREIGN KEY (project_id) REFERENCES brain.project(id);

-- fk constraint work.ticket_snapshot ticket_snapshot_ticket_issue_id_fkey

ALTER TABLE ONLY work.ticket_snapshot
    ADD CONSTRAINT ticket_snapshot_ticket_issue_id_fkey FOREIGN KEY (ticket_issue_id) REFERENCES work.ticket_issue(id);

-- fk constraint work.use_ledger use_ledger_unit_id_fkey

ALTER TABLE ONLY work.use_ledger
    ADD CONSTRAINT use_ledger_unit_id_fkey FOREIGN KEY (unit_id) REFERENCES brain.knowledge_unit(id);

-- row security collab.acl_rule

ALTER TABLE collab.acl_rule ENABLE ROW LEVEL SECURITY;

-- row security collab.audit_ledger

ALTER TABLE collab.audit_ledger ENABLE ROW LEVEL SECURITY;

-- row security collab.intent_lease

ALTER TABLE collab.intent_lease ENABLE ROW LEVEL SECURITY;

-- row security collab.project_member

ALTER TABLE collab.project_member ENABLE ROW LEVEL SECURITY;

--
--
