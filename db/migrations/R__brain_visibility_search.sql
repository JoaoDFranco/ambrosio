-- SPDX-License-Identifier: Apache-2.0
-- Repeatable: candidate-search and bulk readers over the visibility rules in R__brain_visibility.sql.
-- Every function serves the latest visible revision of a unit at a pinned watermark, never reads a
-- staged or reverted revision (the gate variants add the one staged changeset they are given),
-- applies the stricter of the unit's cached effective classification and the evidence rank of the
-- served revision against the caller's ceiling, and returns nothing when the ceiling is null,
-- unknown or restricted, since restricted material is never served. The cached classification is the cheap pre-filter; the evidence rank is recomputed for
-- the revision actually served so a pinned run across a revert never sees stronger evidence than
-- its ceiling allows. Candidate lists are bounded at twenty times the requested limit after the
-- cheap filters, so deprecated, superseded and out-of-window revisions never use up the bound.
--
-- Lexical matching uses the simple text-search configuration, matching the stored search vector,
-- or a trigram match on the statement at similarity 0.3 (set for the call and restored after it). Vector search is an exact cosine scan
-- restricted to one model and one vector size before any distance is computed; the nearest vectors
-- are examined first and the scan stops once the bounded candidate list is complete.
--
-- Every function is created by the schema owner, runs with the owner's rights, pins its search
-- path and revokes EXECUTE from PUBLIC. Explicit EXECUTE grants live in R__roles_and_grants.sql.

CREATE OR REPLACE FUNCTION brain.revision_visible_for_gate(
  p_gate_changeset uuid,
  p_changeset uuid,
  p_restores uuid,
  p_review_status text,
  p_watermark bigint
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work
AS $$
  SELECT brain.revision_visible(p_changeset, p_restores, p_review_status, p_watermark)
    OR (
      p_gate_changeset IS NOT NULL
      AND p_changeset = p_gate_changeset
      AND p_restores IS NULL
      AND p_review_status = 'accepted'
      AND EXISTS (
        SELECT 1 FROM brain.changeset c WHERE c.id = p_gate_changeset AND c.status = 'staged'
      )
    )
$$;

REVOKE EXECUTE ON FUNCTION brain.revision_visible_for_gate(uuid, uuid, uuid, text, bigint) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- Readers over the published view at a pinned watermark
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION brain.search_visible_revisions(
  p_watermark bigint,
  p_as_of timestamptz,
  p_query text,
  p_ceiling text,
  p_limit int
)
RETURNS TABLE (
  unit_id uuid,
  revision_id uuid,
  rev int,
  lexical_rank real,
  trigram_similarity real
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work, public
AS $$
DECLARE
  v_previous text := current_setting('pg_trgm.similarity_threshold', true);
BEGIN
  PERFORM set_config('pg_trgm.similarity_threshold', '0.3', true);
  RETURN QUERY
    WITH ceiling AS (
      SELECT array_position(ARRAY['public', 'internal', 'confidential'], p_ceiling) AS rank
    ),
    candidates AS (
      SELECT
        r.unit_id,
        r.id AS revision_id,
        r.rev,
        coalesce(ts_rank_cd(r.search_tsv, websearch_to_tsquery('simple', p_query)), 0)::real AS lexical_rank,
        coalesce(similarity(r.statement, p_query), 0)::real AS trigram_similarity
      FROM brain.ku_revision r
      JOIN brain.knowledge_unit u ON u.id = r.unit_id
      CROSS JOIN ceiling c
      WHERE c.rank IS NOT NULL
        AND (
          r.search_tsv @@ websearch_to_tsquery('simple', p_query)
          OR r.statement % p_query
        )
        AND brain.revision_visible(r.changeset_id, r.restores_changeset_id, r.review_status, p_watermark)
        AND r.unit_status = 'accepted'
        AND (r.valid_from IS NULL OR r.valid_from <= p_as_of)
        AND (r.valid_to IS NULL OR r.valid_to > p_as_of)
        AND coalesce(array_position(ARRAY['public', 'internal', 'confidential', 'restricted'], u.effective_classification), 4) <= c.rank
        AND NOT EXISTS (
          SELECT 1
          FROM brain.ku_revision later
          WHERE later.unit_id = r.unit_id
            AND later.rev > r.rev
            AND brain.revision_visible(later.changeset_id, later.restores_changeset_id, later.review_status, p_watermark)
        )
      ORDER BY
        greatest(
          coalesce(ts_rank_cd(r.search_tsv, websearch_to_tsquery('simple', p_query)), 0),
          coalesce(similarity(r.statement, p_query), 0)
        ) DESC,
        r.unit_id
      LIMIT 20 * coalesce(greatest(p_limit, 0), 0)
    )
    SELECT k.unit_id, k.revision_id, k.rev, k.lexical_rank, k.trigram_similarity
    FROM candidates k
    WHERE brain.revision_evidence_rank(k.revision_id) <= (SELECT rank FROM ceiling)
    ORDER BY greatest(k.lexical_rank, k.trigram_similarity) DESC, k.unit_id
    LIMIT coalesce(greatest(p_limit, 0), 0);
  PERFORM set_config('pg_trgm.similarity_threshold', coalesce(v_previous, '0.3'), true);
END
$$;

REVOKE EXECUTE ON FUNCTION brain.search_visible_revisions(bigint, timestamptz, text, text, int) FROM PUBLIC;

CREATE OR REPLACE FUNCTION brain.search_visible_embeddings(
  p_watermark bigint,
  p_as_of timestamptz,
  p_model text,
  p_query public.vector,
  p_ceiling text,
  p_limit int
)
RETURNS TABLE (
  unit_id uuid,
  revision_id uuid,
  rev int,
  distance double precision
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work, public
AS $$
DECLARE
  v_rank int := array_position(ARRAY['public', 'internal', 'confidential'], p_ceiling);
  v_limit int := coalesce(greatest(p_limit, 0), 0);
  v_bound int := 20 * coalesce(greatest(p_limit, 0), 0);
  v_seen int := 0;
  v_returned int := 0;
  v_candidate record;
  v_served record;
BEGIN
  IF v_rank IS NULL OR v_limit = 0 THEN
    RETURN;
  END IF;

  -- Nearest vectors first; only the first bound-many eligible revisions are examined, so a scan of
  -- a large model stops as soon as the answer is complete.
  FOR v_candidate IN
    SELECT e.revision_id AS candidate_revision, (e.embedding <=> p_query)::double precision AS candidate_distance
    FROM public.ku_embedding e
    WHERE e.model = p_model
      AND vector_dims(e.embedding) = vector_dims(p_query)
    ORDER BY e.embedding <=> p_query, e.revision_id
  LOOP
    SELECT r.unit_id AS served_unit, r.id AS served_revision, r.rev AS served_rev
    INTO v_served
    FROM brain.ku_revision r
    JOIN brain.knowledge_unit u ON u.id = r.unit_id
    WHERE r.id = v_candidate.candidate_revision
      AND brain.revision_visible(r.changeset_id, r.restores_changeset_id, r.review_status, p_watermark)
      AND r.unit_status = 'accepted'
      AND (r.valid_from IS NULL OR r.valid_from <= p_as_of)
      AND (r.valid_to IS NULL OR r.valid_to > p_as_of)
      AND coalesce(array_position(ARRAY['public', 'internal', 'confidential', 'restricted'], u.effective_classification), 4) <= v_rank
      AND NOT EXISTS (
        SELECT 1
        FROM brain.ku_revision later
        WHERE later.unit_id = r.unit_id
          AND later.rev > r.rev
          AND brain.revision_visible(later.changeset_id, later.restores_changeset_id, later.review_status, p_watermark)
      );
    CONTINUE WHEN NOT FOUND;

    v_seen := v_seen + 1;
    IF brain.revision_evidence_rank(v_served.served_revision) <= v_rank THEN
      unit_id := v_served.served_unit;
      revision_id := v_served.served_revision;
      rev := v_served.served_rev;
      distance := v_candidate.candidate_distance;
      RETURN NEXT;
      v_returned := v_returned + 1;
    END IF;
    EXIT WHEN v_returned >= v_limit OR v_seen >= v_bound;
  END LOOP;
END
$$;

REVOKE EXECUTE ON FUNCTION brain.search_visible_embeddings(bigint, timestamptz, text, public.vector, text, int) FROM PUBLIC;

-- Visible revisions of the listed units, filtered by unit before the visibility test so the
-- (unit_id, rev) index serves the lookup.
CREATE OR REPLACE FUNCTION brain.read_visible_revisions(
  p_watermark bigint,
  p_unit_ids uuid[],
  p_ceiling text
)
RETURNS SETOF brain.ku_revision
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work, public
AS $$
  WITH ceiling AS (
    SELECT array_position(ARRAY['public', 'internal', 'confidential'], p_ceiling) AS rank
  )
  SELECT r.*
  FROM brain.ku_revision r
  JOIN brain.knowledge_unit u ON u.id = r.unit_id
  CROSS JOIN ceiling c
  WHERE c.rank IS NOT NULL
    AND r.unit_id = ANY (p_unit_ids)
    AND brain.revision_visible(r.changeset_id, r.restores_changeset_id, r.review_status, p_watermark)
    AND coalesce(array_position(ARRAY['public', 'internal', 'confidential', 'restricted'], u.effective_classification), 4) <= c.rank
    AND brain.revision_evidence_rank(r.id) <= c.rank
$$;

REVOKE EXECUTE ON FUNCTION brain.read_visible_revisions(bigint, uuid[], text) FROM PUBLIC;

-- Non-withdrawn evidence of the visible revisions of the listed units, under the same ceiling.
CREATE OR REPLACE FUNCTION brain.read_visible_evidence(
  p_watermark bigint,
  p_unit_ids uuid[],
  p_ceiling text
)
RETURNS SETOF brain.ku_evidence
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work, public
AS $$
  WITH ceiling AS (
    SELECT array_position(ARRAY['public', 'internal', 'confidential'], p_ceiling) AS rank
  )
  SELECT e.*
  FROM brain.ku_revision r
  JOIN brain.knowledge_unit u ON u.id = r.unit_id
  JOIN brain.ku_evidence e ON e.revision_id = r.id
  CROSS JOIN ceiling c
  WHERE c.rank IS NOT NULL
    AND r.unit_id = ANY (p_unit_ids)
    AND e.withdrawn_at IS NULL
    AND brain.revision_visible(r.changeset_id, r.restores_changeset_id, r.review_status, p_watermark)
    AND coalesce(array_position(ARRAY['public', 'internal', 'confidential', 'restricted'], u.effective_classification), 4) <= c.rank
    AND brain.revision_evidence_rank(r.id) <= c.rank
$$;

REVOKE EXECUTE ON FUNCTION brain.read_visible_evidence(bigint, uuid[], text) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- Gate variants: published view plus the staged changeset given (published only when it is null)
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION brain.search_visible_revisions_for_gate(
  p_changeset uuid,
  p_watermark bigint,
  p_as_of timestamptz,
  p_query text,
  p_ceiling text,
  p_limit int
)
RETURNS TABLE (
  unit_id uuid,
  revision_id uuid,
  rev int,
  lexical_rank real,
  trigram_similarity real
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work, public
AS $$
DECLARE
  v_previous text := current_setting('pg_trgm.similarity_threshold', true);
BEGIN
  PERFORM set_config('pg_trgm.similarity_threshold', '0.3', true);
  RETURN QUERY
    WITH ceiling AS (
      SELECT array_position(ARRAY['public', 'internal', 'confidential'], p_ceiling) AS rank
    ),
    candidates AS (
      SELECT
        r.unit_id,
        r.id AS revision_id,
        r.rev,
        coalesce(ts_rank_cd(r.search_tsv, websearch_to_tsquery('simple', p_query)), 0)::real AS lexical_rank,
        coalesce(similarity(r.statement, p_query), 0)::real AS trigram_similarity
      FROM brain.ku_revision r
      JOIN brain.knowledge_unit u ON u.id = r.unit_id
      CROSS JOIN ceiling c
      WHERE c.rank IS NOT NULL
        AND (
          r.search_tsv @@ websearch_to_tsquery('simple', p_query)
          OR r.statement % p_query
        )
        AND brain.revision_visible_for_gate(p_changeset, r.changeset_id, r.restores_changeset_id, r.review_status, p_watermark)
        AND r.unit_status = 'accepted'
        AND (r.valid_from IS NULL OR r.valid_from <= p_as_of)
        AND (r.valid_to IS NULL OR r.valid_to > p_as_of)
        AND coalesce(array_position(ARRAY['public', 'internal', 'confidential', 'restricted'], u.effective_classification), 4) <= c.rank
        AND NOT EXISTS (
          SELECT 1
          FROM brain.ku_revision later
          WHERE later.unit_id = r.unit_id
            AND later.rev > r.rev
            AND brain.revision_visible_for_gate(p_changeset, later.changeset_id, later.restores_changeset_id, later.review_status, p_watermark)
        )
      ORDER BY
        greatest(
          coalesce(ts_rank_cd(r.search_tsv, websearch_to_tsquery('simple', p_query)), 0),
          coalesce(similarity(r.statement, p_query), 0)
        ) DESC,
        r.unit_id
      LIMIT 20 * coalesce(greatest(p_limit, 0), 0)
    )
    SELECT k.unit_id, k.revision_id, k.rev, k.lexical_rank, k.trigram_similarity
    FROM candidates k
    WHERE brain.revision_evidence_rank(k.revision_id) <= (SELECT rank FROM ceiling)
    ORDER BY greatest(k.lexical_rank, k.trigram_similarity) DESC, k.unit_id
    LIMIT coalesce(greatest(p_limit, 0), 0);
  PERFORM set_config('pg_trgm.similarity_threshold', coalesce(v_previous, '0.3'), true);
END
$$;

REVOKE EXECUTE ON FUNCTION brain.search_visible_revisions_for_gate(uuid, bigint, timestamptz, text, text, int) FROM PUBLIC;

CREATE OR REPLACE FUNCTION brain.search_visible_embeddings_for_gate(
  p_changeset uuid,
  p_watermark bigint,
  p_as_of timestamptz,
  p_model text,
  p_query public.vector,
  p_ceiling text,
  p_limit int
)
RETURNS TABLE (
  unit_id uuid,
  revision_id uuid,
  rev int,
  distance double precision
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work, public
AS $$
DECLARE
  v_rank int := array_position(ARRAY['public', 'internal', 'confidential'], p_ceiling);
  v_limit int := coalesce(greatest(p_limit, 0), 0);
  v_bound int := 20 * coalesce(greatest(p_limit, 0), 0);
  v_seen int := 0;
  v_returned int := 0;
  v_candidate record;
  v_served record;
BEGIN
  IF v_rank IS NULL OR v_limit = 0 THEN
    RETURN;
  END IF;

  -- Nearest vectors first; only the first bound-many eligible revisions are examined, so a scan of
  -- a large model stops as soon as the answer is complete.
  FOR v_candidate IN
    SELECT e.revision_id AS candidate_revision, (e.embedding <=> p_query)::double precision AS candidate_distance
    FROM public.ku_embedding e
    WHERE e.model = p_model
      AND vector_dims(e.embedding) = vector_dims(p_query)
    ORDER BY e.embedding <=> p_query, e.revision_id
  LOOP
    SELECT r.unit_id AS served_unit, r.id AS served_revision, r.rev AS served_rev
    INTO v_served
    FROM brain.ku_revision r
    JOIN brain.knowledge_unit u ON u.id = r.unit_id
    WHERE r.id = v_candidate.candidate_revision
      AND brain.revision_visible_for_gate(p_changeset, r.changeset_id, r.restores_changeset_id, r.review_status, p_watermark)
      AND r.unit_status = 'accepted'
      AND (r.valid_from IS NULL OR r.valid_from <= p_as_of)
      AND (r.valid_to IS NULL OR r.valid_to > p_as_of)
      AND coalesce(array_position(ARRAY['public', 'internal', 'confidential', 'restricted'], u.effective_classification), 4) <= v_rank
      AND NOT EXISTS (
        SELECT 1
        FROM brain.ku_revision later
        WHERE later.unit_id = r.unit_id
          AND later.rev > r.rev
          AND brain.revision_visible_for_gate(p_changeset, later.changeset_id, later.restores_changeset_id, later.review_status, p_watermark)
      );
    CONTINUE WHEN NOT FOUND;

    v_seen := v_seen + 1;
    IF brain.revision_evidence_rank(v_served.served_revision) <= v_rank THEN
      unit_id := v_served.served_unit;
      revision_id := v_served.served_revision;
      rev := v_served.served_rev;
      distance := v_candidate.candidate_distance;
      RETURN NEXT;
      v_returned := v_returned + 1;
    END IF;
    EXIT WHEN v_returned >= v_limit OR v_seen >= v_bound;
  END LOOP;
END
$$;

REVOKE EXECUTE ON FUNCTION brain.search_visible_embeddings_for_gate(uuid, bigint, timestamptz, text, public.vector, text, int) FROM PUBLIC;

-- Visible revisions of the listed units, filtered by unit before the visibility test so the
-- (unit_id, rev) index serves the lookup.
CREATE OR REPLACE FUNCTION brain.read_visible_revisions_for_gate(
  p_changeset uuid,
  p_watermark bigint,
  p_unit_ids uuid[],
  p_ceiling text
)
RETURNS SETOF brain.ku_revision
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work, public
AS $$
  WITH ceiling AS (
    SELECT array_position(ARRAY['public', 'internal', 'confidential'], p_ceiling) AS rank
  )
  SELECT r.*
  FROM brain.ku_revision r
  JOIN brain.knowledge_unit u ON u.id = r.unit_id
  CROSS JOIN ceiling c
  WHERE c.rank IS NOT NULL
    AND r.unit_id = ANY (p_unit_ids)
    AND brain.revision_visible_for_gate(p_changeset, r.changeset_id, r.restores_changeset_id, r.review_status, p_watermark)
    AND coalesce(array_position(ARRAY['public', 'internal', 'confidential', 'restricted'], u.effective_classification), 4) <= c.rank
    AND brain.revision_evidence_rank(r.id) <= c.rank
$$;

REVOKE EXECUTE ON FUNCTION brain.read_visible_revisions_for_gate(uuid, bigint, uuid[], text) FROM PUBLIC;

-- Non-withdrawn evidence of the visible revisions of the listed units, under the same ceiling.
CREATE OR REPLACE FUNCTION brain.read_visible_evidence_for_gate(
  p_changeset uuid,
  p_watermark bigint,
  p_unit_ids uuid[],
  p_ceiling text
)
RETURNS SETOF brain.ku_evidence
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work, public
AS $$
  WITH ceiling AS (
    SELECT array_position(ARRAY['public', 'internal', 'confidential'], p_ceiling) AS rank
  )
  SELECT e.*
  FROM brain.ku_revision r
  JOIN brain.knowledge_unit u ON u.id = r.unit_id
  JOIN brain.ku_evidence e ON e.revision_id = r.id
  CROSS JOIN ceiling c
  WHERE c.rank IS NOT NULL
    AND r.unit_id = ANY (p_unit_ids)
    AND e.withdrawn_at IS NULL
    AND brain.revision_visible_for_gate(p_changeset, r.changeset_id, r.restores_changeset_id, r.review_status, p_watermark)
    AND coalesce(array_position(ARRAY['public', 'internal', 'confidential', 'restricted'], u.effective_classification), 4) <= c.rank
    AND brain.revision_evidence_rank(r.id) <= c.rank
$$;

REVOKE EXECUTE ON FUNCTION brain.read_visible_evidence_for_gate(uuid, bigint, uuid[], text) FROM PUBLIC;
