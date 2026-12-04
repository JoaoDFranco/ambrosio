-- SPDX-License-Identifier: Apache-2.0
-- Repeatable: deny-first row-level security for the collaboration store.
-- The acting user is the transaction-local setting ambrosio.collab_user; without it every
-- collaboration table returns no row and accepts no write. Flyway runs this file after every
-- versioned migration and before R__metrics_views.sql and R__roles_and_grants.sql, which grants
-- execute on the functions below to the application role and nothing else.
--
-- Rights and policies work together: a role needs both the table privilege and a passing policy.
-- Row-level security is forced, so the owner role is bound by the policies as well; it may only
-- read member rows, which the definer functions below need to resolve a role without recursing
-- into the policy of the table they read. The audit ledger has no update or delete policy, so
-- no role can change or remove an entry.

CREATE OR REPLACE FUNCTION collab.current_user_id()
RETURNS text
LANGUAGE sql
STABLE
AS $$ SELECT nullif(current_setting('ambrosio.collab_user', true), '') $$;

-- Role of the current user in project p, or null when the user is not a member. It runs as the
-- owner so that it can read member rows when a policy on those rows calls it.
CREATE OR REPLACE FUNCTION collab.member_role(p uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, collab
AS $$
  SELECT m.role
  FROM collab.project_member m
  WHERE m.project_id = p
    AND m.user_id = collab.current_user_id()
$$;

-- True when project p already has at least one member; used only to let the first member in.
CREATE OR REPLACE FUNCTION collab.project_has_members(p uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, collab
AS $$
  SELECT EXISTS (SELECT 1 FROM collab.project_member m WHERE m.project_id = p)
$$;

-- Glob match for access patterns: both stars and single stars become SQL LIKE percent wildcards.
CREATE OR REPLACE FUNCTION collab.glob_matches(pattern text, candidate text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $fn$
  SELECT candidate LIKE replace(replace(pattern, '**', '%'), '*', '%')
$fn$;

-- Deny first, then allow, then deny by default. A rule applies when its principal is the current
-- user or the current user's role in the project, its kind equals resource_kind, its pattern
-- matches the resource and its permission list holds the requested permission. It runs with the
-- caller's rights, so it sees only the rules the caller's policies show.
CREATE OR REPLACE FUNCTION collab.acl_allows(
  p uuid,
  resource_kind text,
  resource text,
  permission text
)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, collab
AS $fn$
  WITH me AS (
    SELECT collab.current_user_id() AS user_id, collab.member_role($1) AS role
  ),
  matching AS (
    SELECT r.effect
    FROM collab.acl_rule r
    CROSS JOIN me
    WHERE me.user_id IS NOT NULL
      AND me.role IS NOT NULL
      AND r.project_id = $1
      AND r.resource_kind = $2
      AND $4 = ANY (r.permissions)
      AND collab.glob_matches(r.resource, $3)
      AND (r.principal = 'user:' || me.user_id OR r.principal = 'role:' || me.role)
  )
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM matching WHERE effect = 'deny') THEN false
    ELSE EXISTS (SELECT 1 FROM matching WHERE effect = 'allow')
  END
$fn$;

REVOKE EXECUTE ON FUNCTION collab.current_user_id() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION collab.member_role(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION collab.project_has_members(uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION collab.glob_matches(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION collab.acl_allows(uuid, text, text, text) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- Members: visible to members of the project; only an owner changes them. A project with no
-- member accepts its first member only as an owner who is the current user.
-- ---------------------------------------------------------------------------------------------

DROP POLICY IF EXISTS project_member_definer_lookup ON collab.project_member;
CREATE POLICY project_member_definer_lookup ON collab.project_member
  FOR SELECT TO ambrosio_owner
  USING (true);

DROP POLICY IF EXISTS project_member_select ON collab.project_member;
CREATE POLICY project_member_select ON collab.project_member
  FOR SELECT
  USING (collab.member_role(project_id) IS NOT NULL);

DROP POLICY IF EXISTS project_member_insert ON collab.project_member;
CREATE POLICY project_member_insert ON collab.project_member
  FOR INSERT
  WITH CHECK (
    collab.member_role(project_id) = 'owner'
    OR (
      role = 'owner'
      AND user_id = collab.current_user_id()
      AND NOT collab.project_has_members(project_id)
    )
  );

DROP POLICY IF EXISTS project_member_update ON collab.project_member;
CREATE POLICY project_member_update ON collab.project_member
  FOR UPDATE
  USING (collab.member_role(project_id) = 'owner')
  WITH CHECK (collab.member_role(project_id) = 'owner');

DROP POLICY IF EXISTS project_member_delete ON collab.project_member;
CREATE POLICY project_member_delete ON collab.project_member
  FOR DELETE
  USING (collab.member_role(project_id) = 'owner');

-- ---------------------------------------------------------------------------------------------
-- Access rules: visible to members; only an owner changes them
-- ---------------------------------------------------------------------------------------------

DROP POLICY IF EXISTS acl_rule_select ON collab.acl_rule;
CREATE POLICY acl_rule_select ON collab.acl_rule
  FOR SELECT
  USING (collab.member_role(project_id) IS NOT NULL);

DROP POLICY IF EXISTS acl_rule_insert ON collab.acl_rule;
CREATE POLICY acl_rule_insert ON collab.acl_rule
  FOR INSERT
  WITH CHECK (collab.member_role(project_id) = 'owner');

DROP POLICY IF EXISTS acl_rule_update ON collab.acl_rule;
CREATE POLICY acl_rule_update ON collab.acl_rule
  FOR UPDATE
  USING (collab.member_role(project_id) = 'owner')
  WITH CHECK (collab.member_role(project_id) = 'owner');

DROP POLICY IF EXISTS acl_rule_delete ON collab.acl_rule;
CREATE POLICY acl_rule_delete ON collab.acl_rule
  FOR DELETE
  USING (collab.member_role(project_id) = 'owner');

-- ---------------------------------------------------------------------------------------------
-- Intent leases: visible to members; only owners and maintainers manage them
-- ---------------------------------------------------------------------------------------------

DROP POLICY IF EXISTS intent_lease_select ON collab.intent_lease;
CREATE POLICY intent_lease_select ON collab.intent_lease
  FOR SELECT
  USING (collab.member_role(project_id) IS NOT NULL);

DROP POLICY IF EXISTS intent_lease_insert ON collab.intent_lease;
CREATE POLICY intent_lease_insert ON collab.intent_lease
  FOR INSERT
  WITH CHECK (collab.member_role(project_id) IN ('owner', 'maintainer'));

DROP POLICY IF EXISTS intent_lease_update ON collab.intent_lease;
CREATE POLICY intent_lease_update ON collab.intent_lease
  FOR UPDATE
  USING (collab.member_role(project_id) IN ('owner', 'maintainer'))
  WITH CHECK (collab.member_role(project_id) IN ('owner', 'maintainer'));

DROP POLICY IF EXISTS intent_lease_delete ON collab.intent_lease;
CREATE POLICY intent_lease_delete ON collab.intent_lease
  FOR DELETE
  USING (collab.member_role(project_id) IN ('owner', 'maintainer'));

-- ---------------------------------------------------------------------------------------------
-- Audit ledger: visible to members and appended by members; no update or delete policy exists
-- ---------------------------------------------------------------------------------------------

DROP POLICY IF EXISTS audit_ledger_select ON collab.audit_ledger;
CREATE POLICY audit_ledger_select ON collab.audit_ledger
  FOR SELECT
  USING (collab.member_role(project_id) IS NOT NULL);

DROP POLICY IF EXISTS audit_ledger_insert ON collab.audit_ledger;
CREATE POLICY audit_ledger_insert ON collab.audit_ledger
  FOR INSERT
  WITH CHECK (collab.member_role(project_id) IS NOT NULL);
