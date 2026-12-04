-- SPDX-License-Identifier: Apache-2.0
-- Repeatable: read-only SQL allowlist views and learning metrics. Views exclude restricted content
-- and person-level columns; ambrosio_sql_ro may read only these views.
-- Every name is schema-qualified. Knowledge units, revisions, evidence and relations are read only
-- through the narrow brain.sql_visible_* functions at the current watermark, which omit restricted
-- units and never expose statements, bodies or quotes.
-- Allowlist enforced by the SQL service guard (exact names):
--   sql_ro_knowledge_units, sql_ro_work_items, sql_ro_runs, sql_ro_prs, sql_ro_reviews, sql_ro_findings,
--   metrics_dor_first_try, metrics_review_rounds, metrics_finding_acceptance, metrics_false_positive_by_lens,
--   metrics_unit_acceptance, metrics_stale_units.
-- Flyway runs this file before R__roles_and_grants (alphabetical); trailer re-applies view grants after CREATE OR REPLACE.

DROP VIEW IF EXISTS public.sql_ro_knowledge_units;
CREATE VIEW public.sql_ro_knowledge_units WITH (security_barrier) AS
SELECT
  u.id,
  u.workspace_id,
  u.key,
  u.flavour,
  u.unit_status AS status,
  u.dok_level,
  u.confidence,
  u.human_confirmed,
  u.classification,
  u.half_life,
  u.valid_from,
  u.valid_to,
  u.last_verified_at,
  u.created_at,
  u.updated_at
FROM brain.sql_visible_units(brain.current_watermark()) u
WHERE u.classification <> 'restricted';

DROP VIEW IF EXISTS public.sql_ro_work_items;
CREATE VIEW public.sql_ro_work_items WITH (security_barrier) AS
SELECT
  id,
  workspace_id,
  source,
  origin,
  imported_via,
  external_key,
  flavour,
  status,
  intake_substate,
  repo,
  priority,
  created_at,
  updated_at
FROM public.work_item;

DROP VIEW IF EXISTS public.sql_ro_runs;
CREATE VIEW public.sql_ro_runs WITH (security_barrier) AS
SELECT
  id,
  work_item_id,
  workflow_key,
  workflow_version,
  status,
  runner,
  started_at,
  finished_at,
  cost,
  created_at,
  updated_at
FROM public.run;

DROP VIEW IF EXISTS public.sql_ro_prs;
CREATE VIEW public.sql_ro_prs WITH (security_barrier) AS
SELECT
  pr.id,
  wi.workspace_id, -- Default chosen: workspace derived via pr.run_id → run → work_item
  pr.repo,
  pr.number,
  pr.state,
  pr.ci_state,
  pr.review_decision,
  pr.merged_at,
  pr.synced_at
FROM public.pr
LEFT JOIN public.run r ON r.id = pr.run_id
LEFT JOIN public.work_item wi ON wi.id = r.work_item_id;

DROP VIEW IF EXISTS public.sql_ro_reviews;
CREATE VIEW public.sql_ro_reviews WITH (security_barrier) AS
SELECT
  id,
  pr_id,
  round,
  head_sha,
  policy_version,
  risk_tier,
  status,
  created_at,
  updated_at
FROM public.review;

DROP VIEW IF EXISTS public.sql_ro_findings;
CREATE VIEW public.sql_ro_findings WITH (security_barrier) AS
SELECT
  id,
  review_id,
  dimension,
  severity,
  path,
  status,
  human_verdict,
  head_sha,
  policy_version,
  created_at,
  updated_at
FROM public.finding;

DROP VIEW IF EXISTS public.metrics_dor_first_try;
CREATE VIEW public.metrics_dor_first_try WITH (security_barrier) AS
WITH first_validation AS (
  SELECT DISTINCT ON (e.aggregate_id)
    e.workspace_id,
    (e.payload ->> 'passed') = 'true' AS passed_first
  FROM public.event e
  WHERE e.type = 'ticket.validated'
  -- payload key 'passed' must match the ticket.validated event payload schema
  -- Default chosen: the first validation is the earliest by occurred_at, ties broken by seq
  ORDER BY e.aggregate_id, e.occurred_at, e.seq
)
SELECT
  workspace_id,
  count(*) FILTER (WHERE passed_first) AS numerator,
  count(*)::bigint AS denominator,
  count(*) FILTER (WHERE passed_first)::numeric / NULLIF(count(*)::bigint, 0) AS ratio
FROM first_validation
GROUP BY workspace_id;

DROP VIEW IF EXISTS public.metrics_review_rounds;
CREATE VIEW public.metrics_review_rounds WITH (security_barrier) AS
SELECT
  wi.workspace_id,
  rev.pr_id,
  max(rev.round)::int AS rounds
FROM public.review rev
JOIN public.pr ON pr.id = rev.pr_id
LEFT JOIN public.run r ON r.id = pr.run_id
LEFT JOIN public.work_item wi ON wi.id = r.work_item_id
GROUP BY wi.workspace_id, rev.pr_id;

DROP VIEW IF EXISTS public.metrics_finding_acceptance;
CREATE VIEW public.metrics_finding_acceptance WITH (security_barrier) AS
SELECT
  wi.workspace_id,
  count(*) FILTER (WHERE f.human_verdict = 'accepted') AS numerator,
  count(*) FILTER (WHERE f.human_verdict IS NOT NULL) AS denominator,
  count(*) FILTER (WHERE f.human_verdict = 'accepted')::numeric
    / NULLIF(count(*) FILTER (WHERE f.human_verdict IS NOT NULL), 0) AS ratio
FROM public.finding f
JOIN public.review rev ON rev.id = f.review_id
JOIN public.pr ON pr.id = rev.pr_id
LEFT JOIN public.run r ON r.id = pr.run_id
LEFT JOIN public.work_item wi ON wi.id = r.work_item_id
GROUP BY wi.workspace_id;

DROP VIEW IF EXISTS public.metrics_false_positive_by_lens;
CREATE VIEW public.metrics_false_positive_by_lens WITH (security_barrier) AS
SELECT
  wi.workspace_id,
  f.dimension,
  count(*) FILTER (WHERE f.human_verdict = 'false_positive') AS numerator,
  count(*) FILTER (WHERE f.human_verdict IS NOT NULL) AS denominator,
  count(*) FILTER (WHERE f.human_verdict = 'false_positive')::numeric
    / NULLIF(count(*) FILTER (WHERE f.human_verdict IS NOT NULL), 0) AS ratio
FROM public.finding f
JOIN public.review rev ON rev.id = f.review_id
JOIN public.pr ON pr.id = rev.pr_id
LEFT JOIN public.run r ON r.id = pr.run_id
LEFT JOIN public.work_item wi ON wi.id = r.work_item_id
GROUP BY wi.workspace_id, f.dimension;

DROP VIEW IF EXISTS public.metrics_unit_acceptance;
CREATE VIEW public.metrics_unit_acceptance WITH (security_barrier) AS
SELECT
  p.workspace_id,
  count(*) FILTER (WHERE p.status = 'accepted') AS numerator,
  count(*) FILTER (WHERE p.status IN ('accepted', 'rejected')) AS denominator,
  count(*) FILTER (WHERE p.status = 'accepted')::numeric
    / NULLIF(count(*) FILTER (WHERE p.status IN ('accepted', 'rejected')), 0) AS ratio
FROM work.proposal p
WHERE p.kind = 'ku_create'
GROUP BY p.workspace_id;

DROP VIEW IF EXISTS public.metrics_stale_units;
CREATE VIEW public.metrics_stale_units WITH (security_barrier) AS
SELECT
  workspace_id,
  flavour,
  count(*)::bigint AS stale_count
FROM brain.sql_visible_units(brain.current_watermark())
WHERE unit_status = 'accepted'
  AND confidence = 'stale'
GROUP BY workspace_id, flavour;

GRANT SELECT ON public.sql_ro_knowledge_units TO ambrosio_app, ambrosio_sql_ro;
GRANT SELECT ON public.sql_ro_work_items TO ambrosio_app, ambrosio_sql_ro;
GRANT SELECT ON public.sql_ro_runs TO ambrosio_app, ambrosio_sql_ro;
GRANT SELECT ON public.sql_ro_prs TO ambrosio_app, ambrosio_sql_ro;
GRANT SELECT ON public.sql_ro_reviews TO ambrosio_app, ambrosio_sql_ro;
GRANT SELECT ON public.sql_ro_findings TO ambrosio_app, ambrosio_sql_ro;
GRANT SELECT ON public.metrics_dor_first_try TO ambrosio_app, ambrosio_sql_ro;
GRANT SELECT ON public.metrics_review_rounds TO ambrosio_app, ambrosio_sql_ro;
GRANT SELECT ON public.metrics_finding_acceptance TO ambrosio_app, ambrosio_sql_ro;
GRANT SELECT ON public.metrics_false_positive_by_lens TO ambrosio_app, ambrosio_sql_ro;
GRANT SELECT ON public.metrics_unit_acceptance TO ambrosio_app, ambrosio_sql_ro;
GRANT SELECT ON public.metrics_stale_units TO ambrosio_app, ambrosio_sql_ro;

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
