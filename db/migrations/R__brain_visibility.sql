-- SPDX-License-Identifier: Apache-2.0
-- Repeatable: visibility rules for durable knowledge. Readers never see a revision directly; they
-- call these functions with a watermark and see only the revisions of published, unreverted
-- changesets (plus revisions that restore a reverted changeset). Every function is created by the
-- schema owner, runs with the owner's rights where it is SECURITY DEFINER, pins its search path and
-- revokes EXECUTE from PUBLIC. Explicit EXECUTE and SELECT grants live in R__roles_and_grants.sql.
--
-- Nothing in this file drops a view or a function. CREATE OR REPLACE refuses a changed result type,
-- so a column change of a brain.sql_visible_* function ships a new function name together with an
-- edit of R__metrics_views.sql, and a body-only edit of this file leaves every dependent view
-- intact. Classification ranks used throughout: public 1, internal 2, confidential 3, restricted 4.
-- The candidate-search readers live in R__brain_visibility_search.sql, which runs after this file.

-- ---------------------------------------------------------------------------------------------
-- Singleton state rows
-- ---------------------------------------------------------------------------------------------

-- The watermark, epoch and mirror counters are updated in place and never inserted at runtime, so
-- each table must hold its one row before any changeset is published. Existing rows are kept.
INSERT INTO brain.watermark_state (singleton) VALUES (true) ON CONFLICT (singleton) DO NOTHING;
INSERT INTO brain.visibility_epoch (singleton) VALUES (true) ON CONFLICT (singleton) DO NOTHING;
INSERT INTO brain.mirror_state (singleton) VALUES (true) ON CONFLICT (singleton) DO NOTHING;

-- ---------------------------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION brain.current_watermark()
RETURNS bigint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work
AS $$
  SELECT w.watermark FROM brain.watermark_state w WHERE w.singleton
$$;

REVOKE EXECUTE ON FUNCTION brain.current_watermark() FROM PUBLIC;

CREATE OR REPLACE FUNCTION brain.current_epoch()
RETURNS bigint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work
AS $$
  SELECT e.epoch FROM brain.visibility_epoch e WHERE e.singleton
$$;

REVOKE EXECUTE ON FUNCTION brain.current_epoch() FROM PUBLIC;

-- A revision is visible when it is accepted and either carries no changeset, or its changeset was
-- published at or before the watermark and not reverted at or before it, or it restores a changeset
-- whose revert happened at or before the watermark.
CREATE OR REPLACE FUNCTION brain.revision_visible(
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
  SELECT CASE
    WHEN p_review_status IS DISTINCT FROM 'accepted' THEN false
    WHEN p_restores IS NOT NULL THEN EXISTS (
      SELECT 1
      FROM brain.changeset c
      WHERE c.id = p_restores AND c.revert_watermark <= p_watermark
    )
    WHEN p_changeset IS NULL THEN true
    ELSE EXISTS (
      SELECT 1
      FROM brain.changeset c
      WHERE c.id = p_changeset
        AND c.watermark <= p_watermark
        AND (c.revert_watermark IS NULL OR c.revert_watermark > p_watermark)
    )
  END
$$;

REVOKE EXECUTE ON FUNCTION brain.revision_visible(uuid, uuid, text, bigint) FROM PUBLIC;

-- Most restrictive rank over the non-withdrawn evidence of a revision; 0 when it has none. An
-- evidence row takes the current classification of its source: the latest reclassification or
-- access narrowing recorded for that source, otherwise the source's own classification. When two
-- events share a timestamp the more restrictive one wins. A purged source (null source id) is
-- restricted.
CREATE OR REPLACE FUNCTION brain.revision_evidence_rank(p_revision_id uuid)
RETURNS int
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work
AS $$
  SELECT coalesce(max(
    CASE
      WHEN e.source_id IS NULL THEN 4
      ELSE coalesce(
        array_position(
          ARRAY['public', 'internal', 'confidential', 'restricted'],
          coalesce(
            (
              SELECT ev.new_classification
              FROM work.source_event ev
              WHERE ev.source_id = e.source_id
                AND ev.kind IN ('reclassified', 'access_narrowed')
              ORDER BY
                ev.recorded_at DESC,
                array_position(
                  ARRAY['public', 'internal', 'confidential', 'restricted'],
                  ev.new_classification
                ) DESC
              LIMIT 1
            ),
            s.classification
          )
        ),
        4
      )
    END
  ), 0)
  FROM brain.ku_evidence e
  LEFT JOIN work.source s ON s.id = e.source_id
  WHERE e.revision_id = p_revision_id AND e.withdrawn_at IS NULL
$$;

REVOKE EXECUTE ON FUNCTION brain.revision_evidence_rank(uuid) FROM PUBLIC;

-- The more restrictive of the unit's own classification and the evidence rank of its latest visible
-- revision at the current watermark. Never null: a missing unit is reported as restricted.
CREATE OR REPLACE FUNCTION brain.recompute_effective_classification(p_unit_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work
AS $$
  SELECT coalesce(
    (
      SELECT (ARRAY['public', 'internal', 'confidential', 'restricted'])[
        greatest(
          coalesce(
            array_position(ARRAY['public', 'internal', 'confidential', 'restricted'], u.classification),
            4
          ),
          coalesce(
            (
              SELECT brain.revision_evidence_rank(r.id)
              FROM brain.ku_revision r
              WHERE r.unit_id = u.id
                AND brain.revision_visible(
                  r.changeset_id, r.restores_changeset_id, r.review_status, brain.current_watermark()
                )
              ORDER BY r.rev DESC
              LIMIT 1
            ),
            0
          ),
          1
        )
      ]
      FROM brain.knowledge_unit u
      WHERE u.id = p_unit_id
    ),
    'restricted'
  )
$$;

REVOKE EXECUTE ON FUNCTION brain.recompute_effective_classification(uuid) FROM PUBLIC;

-- The only writer of knowledge_unit.effective_classification. It locks the listed units in
-- ascending id order, changes a row only when the recomputed value differs, and writes no other
-- column, so an unchanged value never fires the epoch trigger.
CREATE OR REPLACE FUNCTION brain.sync_unit_state(p_unit_ids uuid[])
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, brain, work
AS $$
BEGIN
  IF p_unit_ids IS NULL OR cardinality(p_unit_ids) = 0 THEN
    RETURN;
  END IF;

  PERFORM 1
  FROM brain.knowledge_unit u
  WHERE u.id = ANY (p_unit_ids)
  ORDER BY u.id
  FOR NO KEY UPDATE;

  UPDATE brain.knowledge_unit u
  SET effective_classification = c.value
  FROM (
    SELECT x.unit_id, brain.recompute_effective_classification(x.unit_id) AS value
    FROM unnest(p_unit_ids) AS x (unit_id)
  ) c
  WHERE u.id = c.unit_id
    AND u.effective_classification IS DISTINCT FROM c.value;
END;
$$;

REVOKE EXECUTE ON FUNCTION brain.sync_unit_state(uuid[]) FROM PUBLIC;

-- The owner's fast path to hide or tighten a unit without a changeset. It raises the unit's own
-- classification to a strictly more restrictive value and recomputes the effective classification
-- in the same transaction. A raise is permanent: nothing lowers the stored classification.
CREATE OR REPLACE FUNCTION brain.raise_unit_classification(p_unit_id uuid, p_classification text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, brain, work
AS $$
DECLARE
  ranks constant text[] := ARRAY['public', 'internal', 'confidential', 'restricted'];
  current_rank int;
  target_rank int;
  current_value text;
BEGIN
  target_rank := array_position(ranks, p_classification);
  IF target_rank IS NULL THEN
    RAISE EXCEPTION 'unknown classification %', p_classification
      USING ERRCODE = '23514';
  END IF;

  SELECT u.classification INTO current_value
  FROM brain.knowledge_unit u
  WHERE u.id = p_unit_id
  FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'knowledge unit % does not exist', p_unit_id
      USING ERRCODE = 'P0002';
  END IF;

  current_rank := array_position(ranks, current_value);
  IF current_rank IS NOT NULL AND target_rank <= current_rank THEN
    RAISE EXCEPTION 'classification % does not raise unit % above %', p_classification, p_unit_id, current_value
      USING ERRCODE = '23514';
  END IF;

  UPDATE brain.knowledge_unit SET classification = p_classification WHERE id = p_unit_id;
  PERFORM brain.sync_unit_state(ARRAY[p_unit_id]);
END;
$$;

REVOKE EXECUTE ON FUNCTION brain.raise_unit_classification(uuid, text) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- Whole-row readers: no classification filtering; callers are granted by exact function name
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION brain.visible_revisions(p_watermark bigint)
RETURNS SETOF brain.ku_revision
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work
AS $$
  SELECT r.*
  FROM brain.ku_revision r
  WHERE brain.revision_visible(r.changeset_id, r.restores_changeset_id, r.review_status, p_watermark)
$$;

REVOKE EXECUTE ON FUNCTION brain.visible_revisions(bigint) FROM PUBLIC;

-- Filters by unit before the visibility test so the (unit_id, rev) index serves the lookup.
CREATE OR REPLACE FUNCTION brain.visible_revisions_of(p_watermark bigint, p_unit_ids uuid[])
RETURNS SETOF brain.ku_revision
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work
AS $$
  SELECT r.*
  FROM brain.ku_revision r
  WHERE r.unit_id = ANY (p_unit_ids)
    AND brain.revision_visible(r.changeset_id, r.restores_changeset_id, r.review_status, p_watermark)
$$;

REVOKE EXECUTE ON FUNCTION brain.visible_revisions_of(bigint, uuid[]) FROM PUBLIC;

-- Evidence of visible revisions only; withdrawn evidence disappears for every pinned watermark.
CREATE OR REPLACE FUNCTION brain.visible_evidence(p_watermark bigint)
RETURNS SETOF brain.ku_evidence
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work
AS $$
  SELECT e.*
  FROM brain.ku_evidence e
  JOIN brain.ku_revision r ON r.id = e.revision_id
  WHERE e.withdrawn_at IS NULL
    AND brain.revision_visible(r.changeset_id, r.restores_changeset_id, r.review_status, p_watermark)
$$;

REVOKE EXECUTE ON FUNCTION brain.visible_evidence(bigint) FROM PUBLIC;

-- Unit state at a watermark: the state carried by the latest visible revision of each unit. Units
-- with no visible revision, such as a staged unit, are absent.
CREATE OR REPLACE FUNCTION brain.visible_units(p_watermark bigint)
RETURNS TABLE (
  unit_id uuid,
  workspace_id uuid,
  key text,
  revision_id uuid,
  rev int,
  unit_status text,
  superseded_by uuid,
  human_confirmed boolean,
  valid_from timestamptz,
  valid_to timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work
AS $$
  SELECT DISTINCT ON (r.unit_id)
    r.unit_id,
    u.workspace_id,
    u.key,
    r.id,
    r.rev,
    r.unit_status,
    r.superseded_by,
    r.human_confirmed,
    r.valid_from,
    r.valid_to
  FROM brain.ku_revision r
  JOIN brain.knowledge_unit u ON u.id = r.unit_id
  WHERE brain.revision_visible(r.changeset_id, r.restores_changeset_id, r.review_status, p_watermark)
  ORDER BY r.unit_id, r.rev DESC
$$;

REVOKE EXECUTE ON FUNCTION brain.visible_units(bigint) FROM PUBLIC;

CREATE OR REPLACE FUNCTION brain.visible_units_of(p_watermark bigint, p_unit_ids uuid[])
RETURNS TABLE (
  unit_id uuid,
  workspace_id uuid,
  key text,
  revision_id uuid,
  rev int,
  unit_status text,
  superseded_by uuid,
  human_confirmed boolean,
  valid_from timestamptz,
  valid_to timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work
AS $$
  SELECT DISTINCT ON (r.unit_id)
    r.unit_id,
    u.workspace_id,
    u.key,
    r.id,
    r.rev,
    r.unit_status,
    r.superseded_by,
    r.human_confirmed,
    r.valid_from,
    r.valid_to
  FROM brain.ku_revision r
  JOIN brain.knowledge_unit u ON u.id = r.unit_id
  WHERE r.unit_id = ANY (p_unit_ids)
    AND brain.revision_visible(r.changeset_id, r.restores_changeset_id, r.review_status, p_watermark)
  ORDER BY r.unit_id, r.rev DESC
$$;

REVOKE EXECUTE ON FUNCTION brain.visible_units_of(bigint, uuid[]) FROM PUBLIC;

-- A relation without a changeset predates changesets and is always visible; otherwise it is visible
-- while its changeset is published and not reverted at the watermark.
CREATE OR REPLACE FUNCTION brain.visible_relations(p_watermark bigint)
RETURNS SETOF brain.ku_relation
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work
AS $$
  SELECT rel.*
  FROM brain.ku_relation rel
  WHERE rel.changeset_id IS NULL
    OR EXISTS (
      SELECT 1
      FROM brain.changeset c
      WHERE c.id = rel.changeset_id
        AND c.watermark <= p_watermark
        AND (c.revert_watermark IS NULL OR c.revert_watermark > p_watermark)
    )
$$;

REVOKE EXECUTE ON FUNCTION brain.visible_relations(bigint) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- Gate-only readers: the plain visible set plus the content of the one staged changeset, so the
-- regression gate measures the brain as it would be after publish. Granted to the evaluation role
-- only; they read the source tables themselves because that role holds no right on them.
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION brain.visible_revisions_for_gate(p_changeset uuid, p_watermark bigint)
RETURNS SETOF brain.ku_revision
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work
AS $$
  SELECT r.*
  FROM brain.ku_revision r
  WHERE brain.revision_visible(r.changeset_id, r.restores_changeset_id, r.review_status, p_watermark)
    OR (
      r.changeset_id = p_changeset
      AND r.restores_changeset_id IS NULL
      AND r.review_status = 'accepted'
      AND EXISTS (SELECT 1 FROM brain.changeset c WHERE c.id = p_changeset AND c.status = 'staged')
    )
$$;

REVOKE EXECUTE ON FUNCTION brain.visible_revisions_for_gate(uuid, bigint) FROM PUBLIC;

-- Reports withdrawn evidence with its withdrawn_at value so the gate can ignore it explicitly; a
-- purged source (null source id) is reported as restricted.
CREATE OR REPLACE FUNCTION brain.visible_evidence_for_gate(p_changeset uuid, p_watermark bigint)
RETURNS TABLE (
  evidence_id uuid,
  revision_id uuid,
  source_key text,
  source_classification text,
  withdrawn_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work
AS $$
  SELECT
    e.id,
    e.revision_id,
    e.source_key,
    CASE
      WHEN e.source_id IS NULL THEN 'restricted'
      ELSE coalesce(
        (
          SELECT ev.new_classification
          FROM work.source_event ev
          WHERE ev.source_id = e.source_id
            AND ev.kind IN ('reclassified', 'access_narrowed')
          ORDER BY
            ev.recorded_at DESC,
            array_position(
              ARRAY['public', 'internal', 'confidential', 'restricted'],
              ev.new_classification
            ) DESC
          LIMIT 1
        ),
        s.classification
      )
    END,
    e.withdrawn_at
  FROM brain.ku_evidence e
  JOIN brain.ku_revision r ON r.id = e.revision_id
  LEFT JOIN work.source s ON s.id = e.source_id
  WHERE brain.revision_visible(r.changeset_id, r.restores_changeset_id, r.review_status, p_watermark)
    OR (
      r.changeset_id = p_changeset
      AND r.restores_changeset_id IS NULL
      AND r.review_status = 'accepted'
      AND EXISTS (SELECT 1 FROM brain.changeset c WHERE c.id = p_changeset AND c.status = 'staged')
    )
$$;

REVOKE EXECUTE ON FUNCTION brain.visible_evidence_for_gate(uuid, bigint) FROM PUBLIC;

-- would_be_classification is the most restrictive of the unit's own classification and the evidence
-- rank of its latest gate-visible revision, staged content included. The stored effective
-- classification never reflects staged content until publish. locked is the locked-principle marker
-- of the unit row, not the human-confirmation flag.
CREATE OR REPLACE FUNCTION brain.visible_units_for_gate(p_changeset uuid, p_watermark bigint)
RETURNS TABLE (
  unit_id uuid,
  unit_key text,
  classification text,
  effective_classification text,
  would_be_classification text,
  locked boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work
AS $$
  SELECT
    u.id,
    u.key,
    u.classification,
    u.effective_classification,
    (ARRAY['public', 'internal', 'confidential', 'restricted'])[
      greatest(
        coalesce(
          array_position(ARRAY['public', 'internal', 'confidential', 'restricted'], u.classification),
          4
        ),
        brain.revision_evidence_rank(latest.revision_id),
        1
      )
    ],
    u.locked
  FROM (
    SELECT DISTINCT ON (r.unit_id) r.unit_id, r.id AS revision_id
    FROM brain.ku_revision r
    WHERE brain.revision_visible(r.changeset_id, r.restores_changeset_id, r.review_status, p_watermark)
      OR (
        r.changeset_id = p_changeset
        AND r.restores_changeset_id IS NULL
        AND r.review_status = 'accepted'
        AND EXISTS (SELECT 1 FROM brain.changeset c WHERE c.id = p_changeset AND c.status = 'staged')
      )
    ORDER BY r.unit_id, r.rev DESC
  ) latest
  JOIN brain.knowledge_unit u ON u.id = latest.unit_id
$$;

REVOKE EXECUTE ON FUNCTION brain.visible_units_for_gate(uuid, bigint) FROM PUBLIC;

-- Drops relations either of whose units has an effective classification above the ceiling. An
-- unknown ceiling matches nothing.
CREATE OR REPLACE FUNCTION brain.visible_relations_for_gate(
  p_changeset uuid,
  p_watermark bigint,
  p_ceiling text
)
RETURNS SETOF brain.ku_relation
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work
AS $$
  SELECT rel.*
  FROM brain.ku_relation rel
  JOIN brain.knowledge_unit fu ON fu.id = rel.from_unit
  JOIN brain.knowledge_unit tu ON tu.id = rel.to_unit
  WHERE (
      rel.changeset_id IS NULL
      OR EXISTS (
        SELECT 1
        FROM brain.changeset c
        WHERE c.id = rel.changeset_id
          AND (
            (c.watermark <= p_watermark AND (c.revert_watermark IS NULL OR c.revert_watermark > p_watermark))
            OR (c.id = p_changeset AND c.status = 'staged')
          )
      )
    )
    AND coalesce(
      array_position(
        ARRAY['public', 'internal', 'confidential', 'restricted'],
        coalesce(fu.effective_classification, fu.classification)
      ),
      4
    ) <= array_position(ARRAY['public', 'internal', 'confidential', 'restricted'], p_ceiling)
    AND coalesce(
      array_position(
        ARRAY['public', 'internal', 'confidential', 'restricted'],
        coalesce(tu.effective_classification, tu.classification)
      ),
      4
    ) <= array_position(ARRAY['public', 'internal', 'confidential', 'restricted'], p_ceiling)
$$;

REVOKE EXECUTE ON FUNCTION brain.visible_relations_for_gate(uuid, bigint, text) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- Narrow readers for text-to-SQL: only the columns the allowlisted views expose (never the body,
-- the statement or the quote) and no row of a unit whose effective classification is restricted.
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION brain.sql_visible_revisions(p_watermark bigint)
RETURNS TABLE (
  revision_id uuid,
  unit_id uuid,
  rev int,
  origin text,
  change_kind text,
  review_status text,
  reviewed_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work
AS $$
  SELECT r.id, r.unit_id, r.rev, r.origin, r.change_kind, r.review_status, r.reviewed_at
  FROM brain.visible_revisions(p_watermark) r
  JOIN brain.knowledge_unit u ON u.id = r.unit_id
  WHERE coalesce(u.effective_classification, u.classification) <> 'restricted'
$$;

REVOKE EXECUTE ON FUNCTION brain.sql_visible_revisions(bigint) FROM PUBLIC;

CREATE OR REPLACE FUNCTION brain.sql_visible_evidence(p_watermark bigint)
RETURNS TABLE (
  evidence_id uuid,
  revision_id uuid,
  source_key text,
  locator jsonb,
  stance text,
  support_label text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work
AS $$
  SELECT e.id, e.revision_id, e.source_key, e.locator, e.stance, e.support_label
  FROM brain.visible_evidence(p_watermark) e
  JOIN brain.ku_revision r ON r.id = e.revision_id
  JOIN brain.knowledge_unit u ON u.id = r.unit_id
  WHERE coalesce(u.effective_classification, u.classification) <> 'restricted'
$$;

REVOKE EXECUTE ON FUNCTION brain.sql_visible_evidence(bigint) FROM PUBLIC;

-- The columns, their order and their types are those of the allowlisted knowledge-unit view; the
-- lifecycle column is unit_status, which the view exposes as status. The reported classification is
-- the effective one, falling back to the unit's own value for a row not yet recomputed.
CREATE OR REPLACE FUNCTION brain.sql_visible_units(p_watermark bigint)
RETURNS TABLE (
  id uuid,
  workspace_id uuid,
  key text,
  flavour text,
  unit_status text,
  dok_level smallint,
  confidence text,
  human_confirmed boolean,
  classification text,
  half_life text,
  valid_from timestamptz,
  valid_to timestamptz,
  last_verified_at timestamptz,
  created_at timestamptz,
  updated_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work
AS $$
  SELECT
    u.id,
    u.workspace_id,
    u.key,
    u.flavour,
    v.unit_status,
    u.dok_level,
    u.confidence,
    v.human_confirmed,
    coalesce(u.effective_classification, u.classification),
    u.half_life,
    v.valid_from,
    v.valid_to,
    u.last_verified_at,
    u.created_at,
    u.updated_at
  FROM brain.visible_units(p_watermark) v
  JOIN brain.knowledge_unit u ON u.id = v.unit_id
  WHERE coalesce(u.effective_classification, u.classification) <> 'restricted'
$$;

REVOKE EXECUTE ON FUNCTION brain.sql_visible_units(bigint) FROM PUBLIC;

CREATE OR REPLACE FUNCTION brain.sql_visible_relations(p_watermark bigint)
RETURNS TABLE (
  from_unit uuid,
  to_unit uuid,
  relation text,
  valid_from timestamptz,
  valid_to timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, brain, work
AS $$
  SELECT rel.from_unit, rel.to_unit, rel.relation, rel.valid_from, rel.valid_to
  FROM brain.visible_relations(p_watermark) rel
  JOIN brain.knowledge_unit fu ON fu.id = rel.from_unit
  JOIN brain.knowledge_unit tu ON tu.id = rel.to_unit
  WHERE coalesce(fu.effective_classification, fu.classification) <> 'restricted'
    AND coalesce(tu.effective_classification, tu.classification) <> 'restricted'
$$;

REVOKE EXECUTE ON FUNCTION brain.sql_visible_relations(bigint) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- Views at the current watermark. The views are owned by the schema owner, so a reader needs
-- SELECT on the view and EXECUTE on the function behind it, and no right on the base tables.
-- CREATE OR REPLACE keeps the grants of an existing view.
-- ---------------------------------------------------------------------------------------------

CREATE OR REPLACE VIEW brain.visible_revision AS
SELECT * FROM brain.visible_revisions(brain.current_watermark());

CREATE OR REPLACE VIEW brain.visible_evidence_now AS
SELECT * FROM brain.visible_evidence(brain.current_watermark());

CREATE OR REPLACE VIEW brain.visible_unit AS
SELECT * FROM brain.visible_units(brain.current_watermark());

CREATE OR REPLACE VIEW brain.visible_relation AS
SELECT * FROM brain.visible_relations(brain.current_watermark());

CREATE OR REPLACE VIEW brain.current_revision AS
SELECT DISTINCT ON (r.unit_id) r.*
FROM brain.visible_revisions(brain.current_watermark()) r
ORDER BY r.unit_id, r.rev DESC;
