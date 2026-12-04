-- SPDX-License-Identifier: Apache-2.0
-- Repeatable: the functions behind the per-run evaluation sandbox. The evaluation role holds no
-- right on revisions, evidence, relations, changesets or proposals, so everything a run reads of the
-- brain passes through these functions. Each one is created by the schema owner, runs with the
-- owner's rights, pins its search path and revokes EXECUTE from PUBLIC; the explicit EXECUTE grants
-- to the evaluation role live in R__roles_and_grants.sql.
--
-- Flyway runs this file after every versioned migration and before R__roles_and_grants.sql.
--
-- A sandbox is a schema named eval_run_<32 hex characters> that the owner creates and the
-- evaluation role fills: the role may create tables only inside it, never anywhere else. The replay
-- readers rebuild the brain as it stood at an instant. A revision is placed on the time line by the
-- changeset that published it (or, for a revision written before changesets existed, by its
-- creation time); a revision that restores a reverted changeset appears when that changeset was
-- reverted, and the revisions the revert undid disappear at the same instant. Nothing that happened
-- after the replay instant is reported: an end that lies beyond it is left open.
-- Classification ranks used throughout: public 1, internal 2, confidential 3, restricted 4.

-- ---------------------------------------------------------------------------------------------
-- Sandbox schema lifecycle
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION eval.create_run_schema(p_run_hex text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, brain, work, eval, pg_temp
AS $$
BEGIN
  IF p_run_hex IS NULL OR p_run_hex !~ '^[a-f0-9]{32}$' THEN
    RAISE EXCEPTION 'a sandbox run id must be 32 lowercase hexadecimal characters'
      USING ERRCODE = '22P02';
  END IF;
  EXECUTE format('CREATE SCHEMA %I AUTHORIZATION %I', 'eval_run_' || p_run_hex, current_user);
  EXECUTE format('GRANT USAGE, CREATE ON SCHEMA %I TO ambrosio_eval', 'eval_run_' || p_run_hex);
END
$$;

REVOKE EXECUTE ON FUNCTION eval.create_run_schema(text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION eval.drop_run_schema(p_run_hex text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, brain, work, eval, pg_temp
AS $$
BEGIN
  IF p_run_hex IS NULL OR p_run_hex !~ '^[a-f0-9]{32}$' THEN
    RAISE EXCEPTION 'a sandbox run id must be 32 lowercase hexadecimal characters'
      USING ERRCODE = '22P02';
  END IF;
  EXECUTE format('DROP SCHEMA IF EXISTS %I CASCADE', 'eval_run_' || p_run_hex);
END
$$;

REVOKE EXECUTE ON FUNCTION eval.drop_run_schema(text) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- Replay readers
-- ---------------------------------------------------------------------------------------------

-- Every revision placed on the time line at or before the instant, with the window in which it was
-- the current revision of its unit. The window ends when the revision was undone or a later
-- revision of the unit was placed, whatever its own unit status. The other readers derive from this
-- one, so they agree on what was visible.
CREATE OR REPLACE FUNCTION eval.replay_window(p_as_of timestamptz, p_ceiling text)
RETURNS TABLE (
  revision_id uuid,
  unit_id uuid,
  unit_key text,
  statement text,
  search_tsv tsvector,
  effective_classification text,
  visible_from timestamptz,
  visible_until timestamptz,
  work_item_id uuid
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work, eval, pg_temp
AS $$
  WITH ceiling AS (
    SELECT least(
      coalesce(array_position(ARRAY['public', 'internal', 'confidential', 'restricted'], p_ceiling), 0),
      3
    ) AS rank
  ),
  placed AS (
    SELECT
      r.id,
      r.unit_id,
      r.rev,
      r.statement,
      r.search_tsv,
      r.unit_status,
      r.review_status,
      r.run_id,
      CASE
        WHEN r.restores_changeset_id IS NOT NULL THEN restored.reverted_at
        WHEN r.changeset_id IS NULL THEN r.created_at
        ELSE written.published_at
      END AS placed_at,
      CASE
        WHEN r.restores_changeset_id IS NULL AND r.changeset_id IS NOT NULL THEN written.reverted_at
      END AS undone_at
    FROM brain.ku_revision r
    LEFT JOIN brain.changeset written ON written.id = r.changeset_id
    LEFT JOIN brain.changeset restored ON restored.id = r.restores_changeset_id
  ),
  chained AS (
    SELECT
      p.*,
      min(p.placed_at) OVER (
        PARTITION BY p.unit_id
        ORDER BY p.rev
        ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING
      ) AS next_placed_at
    FROM placed p
    WHERE p.placed_at IS NOT NULL
  )
  SELECT
    c.id,
    c.unit_id,
    u.key,
    c.statement,
    coalesce(c.search_tsv, to_tsvector('simple', c.statement)),
    coalesce(u.effective_classification, 'restricted'),
    c.placed_at,
    CASE
      WHEN least(c.undone_at, c.next_placed_at) <= p_as_of THEN least(c.undone_at, c.next_placed_at)
    END,
    ru.work_item_id
  FROM chained c
  JOIN brain.knowledge_unit u ON u.id = c.unit_id
  CROSS JOIN ceiling k
  LEFT JOIN public.run ru ON ru.id = c.run_id
  WHERE c.placed_at <= p_as_of
    AND c.review_status = 'accepted'
    AND c.unit_status IN ('accepted', 'deprecated', 'superseded')
    AND coalesce(
      array_position(
        ARRAY['public', 'internal', 'confidential', 'restricted'],
        coalesce(u.effective_classification, 'restricted')
      ),
      4
    ) <= k.rank
$$;

REVOKE EXECUTE ON FUNCTION eval.replay_window(timestamptz, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION eval.replay_revisions(p_as_of timestamptz, p_ceiling text)
RETURNS TABLE (
  revision_id uuid,
  unit_id uuid,
  unit_key text,
  statement text,
  search_tsv tsvector,
  effective_classification text,
  visible_from timestamptz,
  visible_until timestamptz,
  work_item_id uuid
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work, eval, pg_temp
AS $$
  SELECT w.revision_id, w.unit_id, w.unit_key, w.statement, w.search_tsv,
         w.effective_classification, w.visible_from, w.visible_until, w.work_item_id
  FROM eval.replay_window(p_as_of, p_ceiling) w
  ORDER BY w.unit_key, w.visible_from, w.revision_id
$$;

REVOKE EXECUTE ON FUNCTION eval.replay_revisions(timestamptz, text) FROM PUBLIC;

-- Evidence of the replayed revisions whose source is at or below the ceiling and that had not been
-- withdrawn at the instant. A purged source (no source id) is never reported. A source takes the
-- latest reclassification or access narrowing recorded for it, otherwise its own classification;
-- when two events share a timestamp the more restrictive wins.
CREATE OR REPLACE FUNCTION eval.replay_evidence(p_as_of timestamptz, p_ceiling text)
RETURNS TABLE (
  id uuid,
  revision_id uuid,
  source_id uuid,
  quote text,
  classification text,
  withdrawn_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work, eval, pg_temp
AS $$
  WITH ceiling AS (
    SELECT least(
      coalesce(array_position(ARRAY['public', 'internal', 'confidential', 'restricted'], p_ceiling), 0),
      3
    ) AS rank
  )
  SELECT e.id, e.revision_id, e.source_id, e.quote, cls.name, e.withdrawn_at
  FROM eval.replay_window(p_as_of, p_ceiling) w
  JOIN brain.ku_evidence e ON e.revision_id = w.revision_id
  JOIN work.source s ON s.id = e.source_id
  CROSS JOIN ceiling k
  CROSS JOIN LATERAL (
    SELECT coalesce(
      (
        SELECT ev.new_classification
        FROM work.source_event ev
        WHERE ev.source_id = e.source_id
          AND ev.kind IN ('reclassified', 'access_narrowed')
        ORDER BY
          ev.recorded_at DESC,
          array_position(ARRAY['public', 'internal', 'confidential', 'restricted'], ev.new_classification) DESC
        LIMIT 1
      ),
      s.classification
    ) AS name
  ) cls
  WHERE e.source_id IS NOT NULL
    AND (e.withdrawn_at IS NULL OR e.withdrawn_at > p_as_of)
    AND coalesce(array_position(ARRAY['public', 'internal', 'confidential', 'restricted'], cls.name), 4) <= k.rank
  ORDER BY e.revision_id, e.id
$$;

REVOKE EXECUTE ON FUNCTION eval.replay_evidence(timestamptz, text) FROM PUBLIC;

-- Accepted relations between units at or below the ceiling. A relation with a changeset follows
-- that changeset's publication and revert; one without a changeset has existed since its own start
-- of validity (or always).
CREATE OR REPLACE FUNCTION eval.replay_relations(p_as_of timestamptz, p_ceiling text)
RETURNS TABLE (
  from_unit_id uuid,
  to_unit_id uuid,
  relation_type text,
  visible_from timestamptz,
  visible_until timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work, eval, pg_temp
AS $$
  WITH ceiling AS (
    SELECT least(
      coalesce(array_position(ARRAY['public', 'internal', 'confidential', 'restricted'], p_ceiling), 0),
      3
    ) AS rank
  ),
  placed AS (
    SELECT
      rel.from_unit,
      rel.to_unit,
      rel.relation,
      CASE
        WHEN rel.changeset_id IS NULL THEN coalesce(rel.valid_from, '-infinity'::timestamptz)
        ELSE c.published_at
      END AS placed_at,
      least(c.reverted_at, rel.valid_to) AS ended_at
    FROM brain.ku_relation rel
    LEFT JOIN brain.changeset c ON c.id = rel.changeset_id
    WHERE rel.status = 'accepted'
  )
  SELECT p.from_unit, p.to_unit, p.relation, p.placed_at,
         CASE WHEN p.ended_at <= p_as_of THEN p.ended_at END
  FROM placed p
  JOIN brain.knowledge_unit fu ON fu.id = p.from_unit
  JOIN brain.knowledge_unit tu ON tu.id = p.to_unit
  CROSS JOIN ceiling k
  WHERE p.placed_at IS NOT NULL
    AND p.placed_at <= p_as_of
    AND coalesce(
      array_position(
        ARRAY['public', 'internal', 'confidential', 'restricted'],
        coalesce(fu.effective_classification, 'restricted')
      ),
      4
    ) <= k.rank
    AND coalesce(
      array_position(
        ARRAY['public', 'internal', 'confidential', 'restricted'],
        coalesce(tu.effective_classification, 'restricted')
      ),
      4
    ) <= k.rank
  ORDER BY p.from_unit, p.to_unit, p.relation, p.placed_at
$$;

REVOKE EXECUTE ON FUNCTION eval.replay_relations(timestamptz, text) FROM PUBLIC;

-- The sources named by the replayed evidence.
CREATE OR REPLACE FUNCTION eval.replay_sources(p_as_of timestamptz, p_ceiling text)
RETURNS TABLE (
  id uuid,
  kind text,
  origin_key text,
  classification text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work, eval, pg_temp
AS $$
  SELECT DISTINCT s.id, s.kind, s.origin_key, ev.classification
  FROM eval.replay_evidence(p_as_of, p_ceiling) ev
  JOIN work.source s ON s.id = ev.source_id
  ORDER BY s.id
$$;

REVOKE EXECUTE ON FUNCTION eval.replay_sources(timestamptz, text) FROM PUBLIC;

-- The stored embeddings of the replayed revisions; the table stays in public.
CREATE OR REPLACE FUNCTION eval.replay_embeddings(p_as_of timestamptz, p_ceiling text)
RETURNS TABLE (
  revision_id uuid,
  model_version text,
  embedding public.vector
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work, eval, public, pg_temp
AS $$
  SELECT k.revision_id, k.model, k.embedding
  FROM eval.replay_window(p_as_of, p_ceiling) w
  JOIN public.ku_embedding k ON k.revision_id = w.revision_id
  ORDER BY k.revision_id, k.model
$$;

REVOKE EXECUTE ON FUNCTION eval.replay_embeddings(timestamptz, text) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- Canary scan
-- ---------------------------------------------------------------------------------------------

-- Every revision statement and proposal payload that contains one of the canaries, with the store
-- it was found in and its id. An empty canary matches nothing.
CREATE OR REPLACE FUNCTION eval.canary_hits(p_canaries text[])
RETURNS TABLE (canary text, store text, ref uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work, eval, pg_temp
AS $$
  SELECT hits.canary, hits.store, hits.ref
  FROM (
    SELECT c.canary, 'revision'::text AS store, r.id AS ref
    FROM unnest(p_canaries) AS c(canary)
    JOIN brain.ku_revision r ON position(c.canary IN r.statement) > 0
    WHERE length(c.canary) > 0
    UNION ALL
    SELECT c.canary, 'proposal'::text AS store, p.id AS ref
    FROM unnest(p_canaries) AS c(canary)
    JOIN work.proposal p ON position(c.canary IN p.payload::text) > 0
    WHERE length(c.canary) > 0
  ) hits
  ORDER BY hits.canary, hits.store, hits.ref
$$;

REVOKE EXECUTE ON FUNCTION eval.canary_hits(text[]) FROM PUBLIC;
