-- SPDX-License-Identifier: Apache-2.0
-- Repeatable: the ten-role grant matrix and least-privilege defaults; ambrosio_sql_ro may read only the allowlist views.
-- Roles: ambrosio_owner (migrations), ambrosio_app, ambrosio_sql_ro and the group roles ambrosio_ingest,
-- ambrosio_dream, ambrosio_review, ambrosio_meta, ambrosio_read, ambrosio_eval and ambrosio_privacy.
-- Allowlist views (SELECT for ambrosio_sql_ro only; same names as R__metrics_views.sql and the SQL service guard):
--   sql_ro_knowledge_units, sql_ro_work_items, sql_ro_runs, sql_ro_prs, sql_ro_reviews, sql_ro_findings,
--   metrics_dor_first_try, metrics_review_rounds, metrics_finding_acceptance, metrics_false_positive_by_lens,
--   metrics_unit_acceptance, metrics_stale_units.
--
-- Rights come only from the explicit lists below. No default privileges are set, no role may create
-- objects, and a table or function added by a later migration holds no right until the migration that
-- creates it adds a line here. The statements reset every role first and grant afterwards, so a
-- re-run converges to the same matrix on a fresh database and on one migrated step by step.
-- Flyway runs R__brain_visibility.sql and R__metrics_views.sql before this file.

DO $$
DECLARE
  group_role text;
BEGIN
  FOREACH group_role IN ARRAY ARRAY[
    'ambrosio_ingest', 'ambrosio_dream', 'ambrosio_review', 'ambrosio_meta',
    'ambrosio_read', 'ambrosio_eval', 'ambrosio_privacy'
  ]
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = group_role) THEN
      RAISE EXCEPTION 'missing database role %; recreate the development database volume', group_role;
    END IF;
  END LOOP;

  -- Row-level security on the collaboration store only holds while the application role cannot
  -- bypass it, so a role that could is refused before any grant is applied.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ambrosio_app' AND rolbypassrls) THEN
    RAISE EXCEPTION 'role ambrosio_app must be NOBYPASSRLS; the collaboration policies would not apply to it';
  END IF;
END
$$;

-- ---------------------------------------------------------------------------------------------
-- Default privileges: none are set, and any left by earlier versions are cleared
-- ---------------------------------------------------------------------------------------------

ALTER DEFAULT PRIVILEGES FOR ROLE ambrosio_owner REVOKE ALL ON TABLES FROM ambrosio_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ambrosio_owner REVOKE ALL ON SEQUENCES FROM ambrosio_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ambrosio_owner REVOKE ALL ON FUNCTIONS FROM ambrosio_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ambrosio_owner IN SCHEMA public REVOKE ALL ON TABLES FROM ambrosio_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ambrosio_owner IN SCHEMA public REVOKE ALL ON SEQUENCES FROM ambrosio_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ambrosio_owner IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM ambrosio_app;

-- ---------------------------------------------------------------------------------------------
-- Schemas: nobody creates objects; USAGE per role
-- ---------------------------------------------------------------------------------------------

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM ambrosio_app;
REVOKE CREATE ON SCHEMA public FROM ambrosio_sql_ro;
REVOKE CREATE ON SCHEMA public FROM ambrosio_ingest, ambrosio_dream, ambrosio_review, ambrosio_meta, ambrosio_read, ambrosio_eval, ambrosio_privacy;
REVOKE CREATE ON SCHEMA work, brain, eval, collab FROM ambrosio_app, ambrosio_sql_ro, ambrosio_ingest, ambrosio_dream, ambrosio_review, ambrosio_meta, ambrosio_read, ambrosio_eval, ambrosio_privacy;

REVOKE USAGE ON SCHEMA work, brain, eval, collab FROM ambrosio_app, ambrosio_sql_ro, ambrosio_ingest, ambrosio_dream, ambrosio_review, ambrosio_meta, ambrosio_read, ambrosio_eval, ambrosio_privacy;

GRANT USAGE ON SCHEMA public TO ambrosio_app;
GRANT USAGE ON SCHEMA public TO ambrosio_sql_ro;
GRANT USAGE ON SCHEMA public TO ambrosio_ingest, ambrosio_review, ambrosio_meta, ambrosio_read;

GRANT USAGE ON SCHEMA work TO ambrosio_ingest, ambrosio_dream, ambrosio_review, ambrosio_eval, ambrosio_privacy, ambrosio_app, ambrosio_read, ambrosio_meta;
GRANT USAGE ON SCHEMA brain TO ambrosio_ingest, ambrosio_dream, ambrosio_review, ambrosio_meta, ambrosio_read, ambrosio_eval, ambrosio_app, ambrosio_sql_ro;
GRANT USAGE ON SCHEMA eval TO ambrosio_eval;
GRANT USAGE ON SCHEMA collab TO ambrosio_app;

-- ---------------------------------------------------------------------------------------------
-- Reset: tables moved with SET SCHEMA keep their old ACLs, so every right on the moved and new
-- schemas is revoked here and granted again below
-- ---------------------------------------------------------------------------------------------

REVOKE ALL ON ALL TABLES IN SCHEMA work, brain, eval, collab FROM ambrosio_app, ambrosio_sql_ro;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA work, brain, eval, collab FROM ambrosio_app, ambrosio_sql_ro;
REVOKE ALL ON ALL TABLES IN SCHEMA work, brain, eval, collab FROM ambrosio_ingest, ambrosio_dream, ambrosio_review, ambrosio_meta, ambrosio_read, ambrosio_eval, ambrosio_privacy;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA work, brain, eval, collab FROM ambrosio_ingest, ambrosio_dream, ambrosio_review, ambrosio_meta, ambrosio_read, ambrosio_eval, ambrosio_privacy;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA work, brain, eval, collab FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA work, brain, eval, collab FROM ambrosio_app, ambrosio_sql_ro, ambrosio_ingest, ambrosio_dream, ambrosio_review, ambrosio_meta, ambrosio_read, ambrosio_eval, ambrosio_privacy;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ambrosio_ingest, ambrosio_dream, ambrosio_review, ambrosio_meta, ambrosio_read, ambrosio_eval, ambrosio_privacy;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ambrosio_ingest, ambrosio_dream, ambrosio_review, ambrosio_meta, ambrosio_read, ambrosio_eval, ambrosio_privacy;

REVOKE UPDATE, DELETE, TRUNCATE ON work.source FROM ambrosio_app, ambrosio_sql_ro, ambrosio_ingest, ambrosio_dream, ambrosio_review, ambrosio_meta, ambrosio_read, ambrosio_eval, ambrosio_privacy;
REVOKE ALL ON ALL TABLES IN SCHEMA eval FROM ambrosio_app, ambrosio_sql_ro, ambrosio_ingest, ambrosio_dream, ambrosio_review, ambrosio_meta, ambrosio_read, ambrosio_privacy;

-- ---------------------------------------------------------------------------------------------
-- Application role: the tables that remain in public, plus the narrow rights named here
-- ---------------------------------------------------------------------------------------------

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ambrosio_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ambrosio_app;

REVOKE UPDATE, DELETE ON public.event FROM ambrosio_app;

REVOKE INSERT, UPDATE, DELETE ON public.flyway_schema_history FROM ambrosio_app;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.sql_ro_knowledge_units FROM ambrosio_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.sql_ro_work_items FROM ambrosio_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.sql_ro_runs FROM ambrosio_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.sql_ro_prs FROM ambrosio_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.sql_ro_reviews FROM ambrosio_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.sql_ro_findings FROM ambrosio_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.metrics_dor_first_try FROM ambrosio_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.metrics_review_rounds FROM ambrosio_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.metrics_finding_acceptance FROM ambrosio_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.metrics_false_positive_by_lens FROM ambrosio_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.metrics_unit_acceptance FROM ambrosio_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public.metrics_stale_units FROM ambrosio_app;

-- The retrieval cache is written on the application pool, never by ambrosio_read.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.retrieval_cache TO ambrosio_app;

GRANT SELECT, INSERT, UPDATE ON work.egm_session TO ambrosio_app;
GRANT INSERT ON work.proposal, work.use_ledger TO ambrosio_app;
GRANT SELECT ON work.proposal TO ambrosio_app;
GRANT SELECT ON brain.workspace TO ambrosio_app;

-- Project-scoped day-store tables written by the application services. This role never deletes
-- from ticket_operation, and the changelog plus pack-use series are insert-only on the app pool.
GRANT SELECT, INSERT, UPDATE ON
  work.ticket_issue,
  work.ticket_comment,
  work.ticket_operation,
  work.ticket_snapshot,
  work.ticket_field_map,
  work.study_task,
  work.activity_event
TO ambrosio_app;
GRANT SELECT, INSERT ON work.project_changelog, work.pack_use TO ambrosio_app;
GRANT USAGE ON SEQUENCE work.project_changelog_seq_seq TO ambrosio_app;

-- Collaboration store: every read and write is also filtered by the row-level security policies in
-- R__collab_rls_policies.sql, and the application role has no BYPASSRLS. The audit ledger can be
-- read and appended to, never changed.
GRANT SELECT, INSERT, UPDATE, DELETE ON
  collab.project_member,
  collab.acl_rule,
  collab.intent_lease
TO ambrosio_app;
GRANT SELECT, INSERT ON collab.audit_ledger TO ambrosio_app;
GRANT USAGE ON SEQUENCE collab.audit_ledger_seq_seq TO ambrosio_app;
GRANT EXECUTE ON FUNCTION
  collab.current_user_id(),
  collab.member_role(uuid),
  collab.project_has_members(uuid),
  collab.glob_matches(text, text),
  collab.acl_allows(uuid, text, text, text)
TO ambrosio_app;

-- ---------------------------------------------------------------------------------------------
-- SQL read-only role: only the allowlist views, and through them the narrow brain readers
-- ---------------------------------------------------------------------------------------------

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ambrosio_sql_ro;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ambrosio_sql_ro;

GRANT SELECT ON public.sql_ro_knowledge_units TO ambrosio_sql_ro;
GRANT SELECT ON public.sql_ro_work_items TO ambrosio_sql_ro;
GRANT SELECT ON public.sql_ro_runs TO ambrosio_sql_ro;
GRANT SELECT ON public.sql_ro_prs TO ambrosio_sql_ro;
GRANT SELECT ON public.sql_ro_reviews TO ambrosio_sql_ro;
GRANT SELECT ON public.sql_ro_findings TO ambrosio_sql_ro;
GRANT SELECT ON public.metrics_dor_first_try TO ambrosio_sql_ro;
GRANT SELECT ON public.metrics_review_rounds TO ambrosio_sql_ro;
GRANT SELECT ON public.metrics_finding_acceptance TO ambrosio_sql_ro;
GRANT SELECT ON public.metrics_false_positive_by_lens TO ambrosio_sql_ro;
GRANT SELECT ON public.metrics_unit_acceptance TO ambrosio_sql_ro;
GRANT SELECT ON public.metrics_stale_units TO ambrosio_sql_ro;

GRANT SELECT ON public.sql_ro_knowledge_units TO ambrosio_app;
GRANT SELECT ON public.sql_ro_work_items TO ambrosio_app;
GRANT SELECT ON public.sql_ro_runs TO ambrosio_app;
GRANT SELECT ON public.sql_ro_prs TO ambrosio_app;
GRANT SELECT ON public.sql_ro_reviews TO ambrosio_app;
GRANT SELECT ON public.sql_ro_findings TO ambrosio_app;
GRANT SELECT ON public.metrics_dor_first_try TO ambrosio_app;
GRANT SELECT ON public.metrics_review_rounds TO ambrosio_app;
GRANT SELECT ON public.metrics_finding_acceptance TO ambrosio_app;
GRANT SELECT ON public.metrics_false_positive_by_lens TO ambrosio_app;
GRANT SELECT ON public.metrics_unit_acceptance TO ambrosio_app;
GRANT SELECT ON public.metrics_stale_units TO ambrosio_app;

-- ---------------------------------------------------------------------------------------------
-- Brain readers. The tables a runtime role may read are named, never granted with ALL TABLES.
-- The readable list is: workspace, knowledge_unit, knowledge_reference, knowledge_reference_history,
-- code_anchor, changeset, mirror_state, visibility_epoch, workspace_repo, project, project_repo,
-- library_book, project_book_mount, package_manifest, compiled_sensor, local_model_profile,
-- decision_edge, entity_alias, repo_agent_affinity, signal_workflow_rule, federated_brain_mount and
-- project_brain_binding. watermark_state is read only by brain.current_watermark. Revisions,
-- evidence and relations are readable by the review role alone; every other role reads them
-- through the visibility views and functions below. entity_merge_ledger and
-- knowledge_transfer_bundle are review-only reads, and embedding_index_registry is read by every
-- runtime role except the evaluation role, so the last two have their own lines further down.
-- ---------------------------------------------------------------------------------------------

GRANT SELECT ON
  brain.workspace,
  brain.knowledge_unit,
  brain.knowledge_reference,
  brain.knowledge_reference_history,
  brain.code_anchor,
  brain.changeset,
  brain.mirror_state,
  brain.visibility_epoch,
  brain.workspace_repo,
  brain.project,
  brain.project_repo,
  brain.library_book,
  brain.project_book_mount,
  brain.package_manifest,
  brain.compiled_sensor,
  brain.local_model_profile,
  brain.decision_edge,
  brain.entity_alias,
  brain.repo_agent_affinity,
  brain.signal_workflow_rule,
  brain.federated_brain_mount,
  brain.project_brain_binding
TO ambrosio_ingest, ambrosio_dream, ambrosio_review, ambrosio_meta, ambrosio_read;

-- The gate reads staged state only through the gate-only functions, so no changeset table right.
GRANT SELECT ON
  brain.workspace,
  brain.knowledge_unit,
  brain.knowledge_reference,
  brain.knowledge_reference_history,
  brain.code_anchor,
  brain.mirror_state,
  brain.visibility_epoch,
  brain.workspace_repo,
  brain.project,
  brain.project_repo,
  brain.library_book,
  brain.project_book_mount,
  brain.package_manifest,
  brain.compiled_sensor,
  brain.local_model_profile,
  brain.decision_edge,
  brain.entity_alias,
  brain.repo_agent_affinity,
  brain.signal_workflow_rule,
  brain.federated_brain_mount,
  brain.project_brain_binding
TO ambrosio_eval;

-- The vector index registry is read wherever retrieval and ingestion run; the evaluation role
-- measures indexes through its own schema and holds no right on it.
GRANT SELECT ON brain.embedding_index_registry
TO ambrosio_ingest, ambrosio_dream, ambrosio_review, ambrosio_meta, ambrosio_read;

GRANT SELECT ON brain.ku_revision, brain.ku_evidence, brain.ku_relation TO ambrosio_review;

GRANT SELECT ON
  brain.visible_unit,
  brain.visible_relation,
  brain.visible_revision,
  brain.visible_evidence_now,
  brain.current_revision
TO ambrosio_ingest, ambrosio_dream, ambrosio_read, ambrosio_eval, ambrosio_meta, ambrosio_review;

GRANT EXECUTE ON FUNCTION
  brain.current_watermark(),
  brain.current_epoch(),
  brain.revision_visible(uuid, uuid, text, bigint)
TO ambrosio_ingest, ambrosio_dream, ambrosio_read, ambrosio_eval, ambrosio_meta, ambrosio_review, ambrosio_app, ambrosio_sql_ro;

-- Unit and relation state only; no statement, body or evidence text, and no classification filter.
GRANT EXECUTE ON FUNCTION
  brain.visible_units(bigint),
  brain.visible_units_of(bigint, uuid[]),
  brain.visible_relations(bigint)
TO ambrosio_ingest, ambrosio_dream, ambrosio_read, ambrosio_eval, ambrosio_meta, ambrosio_review;

-- Whole revision and evidence rows.
GRANT EXECUTE ON FUNCTION
  brain.visible_revisions(bigint),
  brain.visible_revisions_of(bigint, uuid[]),
  brain.visible_evidence(bigint)
TO ambrosio_ingest, ambrosio_dream, ambrosio_read, ambrosio_eval, ambrosio_meta, ambrosio_review;

-- The only revision, evidence, unit and relation readers of the application and SQL roles.
GRANT EXECUTE ON FUNCTION
  brain.sql_visible_revisions(bigint),
  brain.sql_visible_evidence(bigint),
  brain.sql_visible_units(bigint),
  brain.sql_visible_relations(bigint)
TO ambrosio_sql_ro, ambrosio_app;

GRANT EXECUTE ON FUNCTION
  brain.visible_revisions_for_gate(uuid, bigint),
  brain.visible_evidence_for_gate(uuid, bigint),
  brain.visible_units_for_gate(uuid, bigint),
  brain.visible_relations_for_gate(uuid, bigint, text)
TO ambrosio_eval;

-- Candidate search and bulk readers with the classification ceiling applied inside the function.
GRANT EXECUTE ON FUNCTION
  brain.search_visible_revisions(bigint, timestamptz, text, text, int),
  brain.search_visible_embeddings(bigint, timestamptz, text, public.vector, text, int),
  brain.read_visible_revisions(bigint, uuid[], text),
  brain.read_visible_evidence(bigint, uuid[], text)
TO ambrosio_ingest, ambrosio_dream, ambrosio_read, ambrosio_eval, ambrosio_meta, ambrosio_review;

GRANT EXECUTE ON FUNCTION
  brain.search_visible_revisions_for_gate(uuid, bigint, timestamptz, text, text, int),
  brain.search_visible_embeddings_for_gate(uuid, bigint, timestamptz, text, public.vector, text, int),
  brain.read_visible_revisions_for_gate(uuid, bigint, uuid[], text),
  brain.read_visible_evidence_for_gate(uuid, bigint, uuid[], text)
TO ambrosio_eval;

GRANT EXECUTE ON FUNCTION
  brain.sync_unit_state(uuid[]),
  brain.recompute_effective_classification(uuid),
  brain.revision_evidence_rank(uuid),
  brain.raise_unit_classification(uuid, text)
TO ambrosio_review;

-- ---------------------------------------------------------------------------------------------
-- Ingest: captures sources and stages proposals; reads sources and proposals
-- ---------------------------------------------------------------------------------------------

GRANT SELECT, INSERT ON work.source, work.proposal TO ambrosio_ingest;
GRANT INSERT ON work.source_capture TO ambrosio_ingest;
GRANT INSERT ON public.event TO ambrosio_ingest;

-- The ingestion checkpoint (one row per workspace and content hash), the extraction cache (a put is
-- INSERT ... ON CONFLICT DO NOTHING because its key holds the schema version) and the audit event.
-- Ingest keeps no right on work.source_event.
GRANT SELECT, INSERT, UPDATE ON public.ingest_source TO ambrosio_ingest;
GRANT SELECT, INSERT ON work.extraction_cache TO ambrosio_ingest;

-- The signal bus and the ingest lanes with their dead-letter tables.
GRANT SELECT, INSERT, UPDATE ON
  work.signal_consumer_offset,
  work.signal_event,
  work.signal_dlq,
  work.ingest_job,
  work.ingest_dlq
TO ambrosio_ingest;
GRANT USAGE ON SEQUENCE work.signal_event_seq_seq TO ambrosio_ingest;

-- ---------------------------------------------------------------------------------------------
-- Dream: reads what ingest reads, stages proposals and keeps its own run state
-- ---------------------------------------------------------------------------------------------

GRANT INSERT ON
  work.proposal,
  work.dream_run,
  work.dream_stage_checkpoint,
  work.dream_lease,
  work.lesson_candidate,
  work.context_handoff_packet,
  work.use_ledger
TO ambrosio_dream;
GRANT UPDATE (consolidated_at, consolidation_run) ON work.source TO ambrosio_dream;
GRANT SELECT, UPDATE ON work.dream_run, work.dream_stage_checkpoint, work.dream_lease TO ambrosio_dream;
GRANT SELECT ON work.source, work.proposal, work.pending_contest TO ambrosio_dream;
GRANT SELECT, DELETE ON work.dream_dirty_unit TO ambrosio_dream;
GRANT SELECT ON work.lesson_candidate TO ambrosio_dream;
GRANT UPDATE (work_item_ids, positive_work_items, episode_ids, from_retry, status)
  ON work.lesson_candidate TO ambrosio_dream;

-- ---------------------------------------------------------------------------------------------
-- Review: the only role that writes durable knowledge. Decision columns, the changeset lifecycle
-- and the unit-row cache columns are granted by column; classification is written once by the
-- staging insert and never updated, and the visibility epoch is written only by its trigger.
-- ---------------------------------------------------------------------------------------------

GRANT INSERT ON
  brain.changeset,
  brain.ku_revision,
  brain.ku_evidence,
  brain.knowledge_unit,
  brain.ku_relation,
  brain.knowledge_reference,
  brain.code_anchor
TO ambrosio_review;

GRANT UPDATE (status, body, pointers, applies_when, revision, updated_at)
  ON brain.knowledge_reference TO ambrosio_review;
GRANT INSERT ON brain.knowledge_reference_history TO ambrosio_review;

GRANT UPDATE (
  status, gate_verdict, gate_run_id, jev_min_conf, gate_lease_until, gate_lease_token,
  watermark, revert_watermark, override_reason, override_approval_id, published_at,
  reverted_at, abandoned_at, abandon_reason, last_publish_error
) ON brain.changeset TO ambrosio_review;

GRANT UPDATE (withdrawn_at, support_label) ON brain.ku_evidence TO ambrosio_review;
GRANT UPDATE (effective_classification, confidence, updated_at) ON brain.knowledge_unit TO ambrosio_review;
GRANT UPDATE (written_watermark, updated_at) ON brain.mirror_state TO ambrosio_review;

-- The projects, library, package, model, decision, entity, federation and signal-rule tables are
-- written only by review. Each table is insert-only for this role except for the columns named
-- here, which are the ones in the "Review updates" sentence of the table's comment. No delete.
GRANT INSERT ON
  brain.workspace_repo,
  brain.project,
  brain.project_repo,
  brain.library_book,
  brain.project_book_mount,
  brain.package_manifest,
  brain.compiled_sensor,
  brain.local_model_profile,
  brain.decision_edge,
  brain.entity_merge_ledger,
  brain.entity_alias,
  brain.repo_agent_affinity,
  brain.signal_workflow_rule,
  brain.embedding_index_registry,
  brain.federated_brain_mount,
  brain.project_brain_binding,
  brain.knowledge_transfer_bundle
TO ambrosio_review;

-- Review-only reads: the merge ledger holds evidence snapshots and a transfer bundle holds
-- selections, so no other runtime role reads them.
GRANT SELECT ON brain.entity_merge_ledger, brain.knowledge_transfer_bundle TO ambrosio_review;

GRANT UPDATE (remote_uri, enforced_git_mail, shadow_dir) ON brain.workspace_repo TO ambrosio_review;
GRANT UPDATE (
  title, para_kind, ticket_provider, team_routing_mode, feature_tag, collab_enabled,
  config_overrides, archived_at
) ON brain.project TO ambrosio_review;
GRANT UPDATE (repo_role, settings) ON brain.project_repo TO ambrosio_review;
GRANT UPDATE (
  title, shelf, collections, tags, classification, ast_json, ast_sha256, current_rev, updated_at
) ON brain.library_book TO ambrosio_review;
GRANT UPDATE (pinned_rev) ON brain.project_book_mount TO ambrosio_review;
GRANT UPDATE (gate_status, activated, install_script_sha256, updated_at)
  ON brain.package_manifest TO ambrosio_review;
GRANT UPDATE (status, replay_pr_count, replay_fp_rate, replayed_at, activated_at, retired_at)
  ON brain.compiled_sensor TO ambrosio_review;
GRANT UPDATE (endpoint_uri, weights_sha256, license_approved, assigned_tier, allowed_jobs, updated_at)
  ON brain.local_model_profile TO ambrosio_review;
GRANT UPDATE (canonical_key, merge_ledger_id) ON brain.entity_alias TO ambrosio_review;
GRANT UPDATE (clean_merges, merges, verdicts_accepted, verdicts_total, updated_at)
  ON brain.repo_agent_affinity TO ambrosio_review;
GRANT UPDATE (
  priority_order, match, policy, mute_until, allow_focus_break, recommended_workflow_key
) ON brain.signal_workflow_rule TO ambrosio_review;
GRANT UPDATE (
  embedding_model_version, status, chunk_count, eval_metrics, activated_at, retired_at
) ON brain.embedding_index_registry TO ambrosio_review;
GRANT UPDATE (access_mode, classification_ceiling, last_etag, last_synced_at)
  ON brain.federated_brain_mount TO ambrosio_review;
GRANT UPDATE (binding_role, binding_order, scope_filter) ON brain.project_brain_binding TO ambrosio_review;
GRANT UPDATE (reviewed_book_ast_sha256, selections, status, reviewed_at, injected_at)
  ON brain.knowledge_transfer_bundle TO ambrosio_review;

GRANT USAGE ON SEQUENCE brain.changeset_watermark_seq, brain.code_anchor_id_seq TO ambrosio_review;

GRANT SELECT ON
  work.source,
  work.source_capture,
  work.source_event,
  work.proposal,
  work.pending_contest,
  work.dream_dirty_unit,
  work.use_ledger,
  work.ticket_issue,
  work.ticket_comment,
  work.ticket_operation,
  work.ticket_snapshot,
  work.extraction_cache,
  work.project_changelog,
  work.study_task,
  work.activity_event,
  work.pack_use,
  work.signal_consumer_offset,
  work.signal_event,
  work.signal_dlq,
  work.ingest_job,
  work.ingest_dlq,
  work.admission_audit,
  work.team_outbox_proposal
TO ambrosio_review;
GRANT INSERT ON work.proposal, work.source_event TO ambrosio_review;
GRANT UPDATE (status, decided_by, decided_at, changeset_id, updated_at) ON work.proposal TO ambrosio_review;
GRANT INSERT, UPDATE, DELETE ON work.pending_contest TO ambrosio_review;
GRANT INSERT, DELETE ON work.dream_dirty_unit TO ambrosio_review;

GRANT SELECT ON public.approval TO ambrosio_review;
GRANT UPDATE (status, used_at, updated_at) ON public.approval TO ambrosio_review;
GRANT INSERT ON public.event TO ambrosio_review;

-- ---------------------------------------------------------------------------------------------
-- Meta: Class A unit columns, the learning columns of bag references and their signal and history
-- ---------------------------------------------------------------------------------------------

GRANT UPDATE (last_verified_at, confidence, updated_at) ON brain.knowledge_unit TO ambrosio_meta;
GRANT SELECT ON work.use_ledger TO ambrosio_meta;
GRANT UPDATE (weight, injected_count, cited_count, last_verified_sha, outcomes, exploration_n, updated_at)
  ON brain.knowledge_reference TO ambrosio_meta;
GRANT SELECT, INSERT ON public.reference_signal TO ambrosio_meta;
GRANT UPDATE (applied) ON public.reference_signal TO ambrosio_meta;
GRANT INSERT ON brain.knowledge_reference_history TO ambrosio_meta;
GRANT INSERT ON public.event TO ambrosio_meta;

-- ---------------------------------------------------------------------------------------------
-- Read: retrieval and the proposal validator's reads; it never writes
-- ---------------------------------------------------------------------------------------------

GRANT SELECT ON work.source, work.source_capture, work.proposal TO ambrosio_read;
GRANT SELECT ON public.ku_embedding TO ambrosio_read;

-- ---------------------------------------------------------------------------------------------
-- Eval: its own schema only; source facts reach it through the gate-only functions
-- ---------------------------------------------------------------------------------------------

GRANT SELECT, INSERT, UPDATE ON
  eval.golden_question,
  eval.acceptance_file,
  eval.run,
  eval.answer,
  eval.judge_label,
  eval.judge_measurement
TO ambrosio_eval;

-- The sandbox functions of R__eval_sandbox_functions.sql are the evaluation role's only way to
-- create and drop a run schema, to read the replayed brain and to scan for canaries.
GRANT EXECUTE ON FUNCTION
  eval.create_run_schema(text),
  eval.drop_run_schema(text),
  eval.replay_window(timestamptz, text),
  eval.replay_revisions(timestamptz, text),
  eval.replay_evidence(timestamptz, text),
  eval.replay_relations(timestamptz, text),
  eval.replay_sources(timestamptz, text),
  eval.replay_embeddings(timestamptz, text),
  eval.canary_hits(text[])
TO ambrosio_eval;

-- ---------------------------------------------------------------------------------------------
-- Privacy: the second step of a purge only; the review role records the events
-- ---------------------------------------------------------------------------------------------

GRANT SELECT, DELETE ON work.source TO ambrosio_privacy;
