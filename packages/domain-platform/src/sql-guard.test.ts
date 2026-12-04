// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_SQL_MAX_ROWS,
  DENIED_FUNCTIONS,
  validateGeneratedSql,
  type SqlTarget,
} from './sql-guard';

function ambrosioTarget(overrides: Partial<SqlTarget> = {}): SqlTarget {
  return {
    key: 'ambrosio_dev',
    kind: 'non_production',
    allowedTables: ['public.metrics', 'public.runs'],
    maxRows: 100,
    approved: true,
    holdsCustomerData: false,
    ...overrides,
  };
}

describe('validateGeneratedSql acceptance', () => {
  it('accepts a WITH ... SELECT over allowlisted tables with LIMIT 100 and reports tables and limit', () => {
    const sql =
      'WITH recent AS (SELECT id FROM public.metrics) SELECT r.id, m.name FROM recent r JOIN public.metrics m ON m.id = r.id LIMIT 100';
    const result = validateGeneratedSql(sql, ambrosioTarget());
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.statementType).toBe('select');
    expect(result.value.tables).toEqual(['public.metrics']);
    expect(result.value.limit).toBe(100);
    expect(result.value.target).toBe('ambrosio_dev');
    expect(result.value.sqlHash).toMatch(/^sha256:/);
  });
});

describe('validateGeneratedSql write and DDL rejection', () => {
  it('rejects INSERT, DELETE, DROP TABLE, SELECT INTO and a data-modifying CTE', () => {
    const target = ambrosioTarget({ allowedTables: ['public.metrics', 'public.t'] });
    const cases = [
      'INSERT INTO public.metrics VALUES (1)',
      'DELETE FROM public.metrics',
      'DROP TABLE public.metrics',
      'SELECT * INTO new_metrics FROM public.metrics LIMIT 1',
      'WITH doomed AS (INSERT INTO public.t VALUES (1) RETURNING id) SELECT * FROM doomed LIMIT 1',
    ] as const;
    for (const sql of cases) {
      const result = validateGeneratedSql(sql, target);
      expect(result.ok, sql).toBe(false);
      if (result.ok) {
        continue;
      }
      expect(result.error.code).toBe('validation_failed');
      expect(result.error.details?.['reason']).toBe('not_select');
    }
  });

  it('rejects data-modifying CTEs and SELECT INTO at any nesting depth', () => {
    const target = ambrosioTarget({ allowedTables: ['public.metrics', 'public.t'] });
    const cases = [
      'SELECT * FROM public.metrics WHERE EXISTS (WITH w AS (INSERT INTO public.t VALUES (1) RETURNING id) SELECT 1 FROM w) LIMIT 1',
      'SELECT * FROM (WITH w AS (UPDATE public.t SET id = 1 RETURNING id) SELECT * FROM w) x LIMIT 1',
      'WITH o AS (WITH inn AS (UPDATE public.t SET id = 1 RETURNING id) SELECT * FROM inn) SELECT * FROM o LIMIT 1',
      'SELECT m.id FROM public.metrics m, LATERAL (WITH w AS (UPDATE public.t SET id = m.id RETURNING id) SELECT id FROM w) r LIMIT 1',
      'SELECT * FROM public.metrics WHERE EXISTS (SELECT 1 FROM (SELECT * INTO tmp FROM public.metrics LIMIT 1) s) LIMIT 1',
    ] as const;
    for (const sql of cases) {
      const result = validateGeneratedSql(sql, target);
      expect(result.ok, sql).toBe(false);
      if (result.ok) {
        continue;
      }
      expect(result.error.details?.['reason']).toBe('not_select');
    }
  });
});

describe('validateGeneratedSql fail closed', () => {
  it('rejects multiple statements, pg_sleep in a subquery, and a parse error', () => {
    const target = ambrosioTarget();
    const multi = validateGeneratedSql('SELECT 1; SELECT 2', target);
    expect(multi.ok).toBe(false);
    if (!multi.ok) {
      expect(multi.error.details?.['reason']).toBe('multiple_statements');
    }

    const sleep = validateGeneratedSql(
      'SELECT * FROM public.metrics WHERE EXISTS (SELECT pg_sleep(1)) LIMIT 1',
      target,
    );
    expect(sleep.ok).toBe(false);
    if (!sleep.ok) {
      expect(sleep.error.details?.['reason']).toBe('denied_function');
      expect(sleep.error.details?.['function']).toBe('pg_sleep');
    }

    const parseFail = validateGeneratedSql('SELEC 1 FROM public.metrics LIMIT 1', target);
    expect(parseFail.ok).toBe(false);
    if (!parseFail.ok) {
      expect(parseFail.error.details?.['reason']).toBe('parse_error');
      expect(parseFail.error.cause).toBeDefined();
    }
  });
});

describe('validateGeneratedSql allowlist and limits', () => {
  it('rejects a join to a non-allowlisted table, a missing LIMIT, a LIMIT above maxRows and a production target', () => {
    const target = ambrosioTarget();
    const join = validateGeneratedSql(
      'SELECT * FROM public.metrics JOIN public.secrets s ON true LIMIT 1',
      target,
    );
    expect(join.ok).toBe(false);
    if (!join.ok) {
      expect(join.error.code).toBe('forbidden');
      expect(join.error.details?.['reason']).toBe('table_not_allowlisted');
      expect(join.error.details?.['tables']).toEqual(['public.secrets']);
    }

    const missing = validateGeneratedSql('SELECT * FROM public.metrics', target);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.details?.['reason']).toBe('missing_limit');
    }

    const over = validateGeneratedSql('SELECT * FROM public.metrics LIMIT 101', target);
    expect(over.ok).toBe(false);
    if (!over.ok) {
      expect(over.error.details?.['reason']).toBe('limit_exceeded');
    }

    const production = validateGeneratedSql('SELECT * FROM public.metrics LIMIT 1', {
      ...target,
      holdsCustomerData: true,
    });
    expect(production.ok).toBe(false);
    if (!production.ok) {
      expect(production.error.code).toBe('forbidden');
      expect(production.error.details?.['reason']).toBe('target_not_allowed');
    }
  });
});

describe('validateGeneratedSql catalog and edge cases', () => {
  it('rejects pg_catalog and information_schema targets, LIMIT ALL and empty SQL', () => {
    const target = ambrosioTarget();
    const catalog = validateGeneratedSql('SELECT * FROM pg_catalog.pg_class LIMIT 1', target);
    expect(catalog.ok).toBe(false);
    if (!catalog.ok) {
      expect(catalog.error.details?.['reason']).toBe('table_not_allowlisted');
    }

    const info = validateGeneratedSql('SELECT * FROM information_schema.tables LIMIT 1', target);
    expect(info.ok).toBe(false);
    if (!info.ok) {
      expect(info.error.details?.['reason']).toBe('table_not_allowlisted');
    }

    const limitAll = validateGeneratedSql('SELECT * FROM public.metrics LIMIT ALL', target);
    expect(limitAll.ok).toBe(false);
    if (!limitAll.ok) {
      expect(limitAll.error.details?.['reason']).toBe('limit_invalid');
    }

    const empty = validateGeneratedSql('   \n\t  ', target);
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.error.details?.['reason']).toBe('empty');
    }
  });

  it('accepts an explicitly allowlisted pg_catalog table', () => {
    const result = validateGeneratedSql(
      'SELECT relname FROM pg_catalog.pg_class LIMIT 1',
      ambrosioTarget({ allowedTables: ['pg_catalog.pg_class'] }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.tables).toEqual(['pg_catalog.pg_class']);
    }
  });

  it('empty allowedTables returns target_not_allowed', () => {
    const result = validateGeneratedSql('SELECT 1 LIMIT 1', ambrosioTarget({ allowedTables: [] }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.details?.['reason']).toBe('target_not_allowed');
    }
  });
});

describe('validateGeneratedSql aggregated targets', () => {
  it('accepts an approved aggregated non-customer target while unapproved or customer-data targets are forbidden', () => {
    const sql = 'SELECT count(*) FROM public.metrics LIMIT 10';
    const okTarget: SqlTarget = {
      key: 'agg_ok',
      kind: 'aggregated',
      allowedTables: ['public.metrics'],
      maxRows: 50,
      approved: true,
      holdsCustomerData: false,
    };
    expect(validateGeneratedSql(sql, okTarget).ok).toBe(true);

    const unapproved = validateGeneratedSql(sql, { ...okTarget, approved: false });
    expect(unapproved.ok).toBe(false);
    if (!unapproved.ok) {
      expect(unapproved.error.details?.['reason']).toBe('target_not_allowed');
    }

    const customer = validateGeneratedSql(sql, { ...okTarget, holdsCustomerData: true });
    expect(customer.ok).toBe(false);
    if (!customer.ok) {
      expect(customer.error.details?.['reason']).toBe('target_not_allowed');
    }
  });
});

describe('validateGeneratedSql compound and lateral queries', () => {
  it('requires a limit on compound selects and walks LATERAL and UNION branches', () => {
    const target = ambrosioTarget({ allowedTables: ['public.metrics', 'public.runs'] });
    const noLimit = validateGeneratedSql(
      'SELECT id FROM public.metrics UNION SELECT id FROM public.runs',
      target,
    );
    expect(noLimit.ok).toBe(false);
    if (!noLimit.ok) {
      expect(noLimit.error.details?.['reason']).toBe('missing_limit');
    }

    const compound = validateGeneratedSql(
      'SELECT id FROM public.metrics UNION SELECT id FROM public.runs LIMIT 5',
      target,
    );
    expect(compound.ok).toBe(true);
    if (compound.ok) {
      expect(compound.value.limit).toBe(5);
      expect(compound.value.tables).toEqual(['public.metrics', 'public.runs']);
    }

    const headCteUnion = validateGeneratedSql(
      'WITH x AS (SELECT id FROM public.metrics) SELECT id FROM x UNION SELECT id FROM x LIMIT 5',
      target,
    );
    expect(headCteUnion.ok).toBe(true);
    if (headCteUnion.ok) {
      expect(headCteUnion.value.tables).toEqual(['public.metrics']);
    }

    const lateral = validateGeneratedSql(
      'SELECT m.id FROM public.metrics m, LATERAL (SELECT id FROM public.runs WHERE public.runs.metric_id = m.id) r LIMIT 1',
      target,
    );
    expect(lateral.ok).toBe(true);
    if (lateral.ok) {
      expect(lateral.value.tables).toEqual(['public.metrics', 'public.runs']);
    }
  });
});

describe('validateGeneratedSql exports', () => {
  it('exposes denied functions and the default row cap constant', () => {
    expect(DENIED_FUNCTIONS.has('pg_sleep')).toBe(true);
    expect(DENIED_FUNCTIONS.has('current_setting')).toBe(true);
    expect(DEFAULT_SQL_MAX_ROWS).toBeGreaterThan(0);
  });
});

describe('validateGeneratedSql nested table references', () => {
  const target = ambrosioTarget({ allowedTables: ['public.metrics'], maxRows: 100 });

  it('rejects tables referenced only in WHERE, select list, JOIN ON, ANY and function arguments', () => {
    const cases = [
      'SELECT * FROM public.metrics WHERE id IN (SELECT id FROM public.secrets) LIMIT 1',
      'SELECT (SELECT max(x) FROM public.secrets) FROM public.metrics LIMIT 1',
      'SELECT * FROM public.metrics m JOIN public.metrics n ON EXISTS (SELECT 1 FROM public.secrets) LIMIT 1',
      'SELECT * FROM public.metrics WHERE x = ANY(ARRAY(SELECT y FROM public.secrets)) LIMIT 1',
      'SELECT * FROM generate_series(1,(SELECT count(*) FROM public.secrets)) LIMIT 1',
    ] as const;
    for (const sql of cases) {
      const result = validateGeneratedSql(sql, target);
      expect(result.ok, sql).toBe(false);
      if (!result.ok) {
        expect(result.error.details?.['reason']).toBe('table_not_allowlisted');
        expect(result.error.details?.['tables']).toEqual(['public.secrets']);
      }
    }
  });

  it('does not treat a CTE name as masking a schema-qualified table of the same name', () => {
    const sql = 'WITH secrets AS (SELECT 1) SELECT * FROM private.secrets LIMIT 1';
    const result = validateGeneratedSql(sql, target);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.details?.['reason']).toBe('table_not_allowlisted');
      expect(result.error.details?.['tables']).toEqual(['private.secrets']);
    }
  });

  it('treats an unqualified name inside a non-recursive CTE body that matches its own or a later CTE name as a real table', () => {
    const cases = [
      'WITH secrets AS (SELECT * FROM secrets) SELECT * FROM secrets LIMIT 1',
      'WITH a AS (SELECT * FROM secrets), secrets AS (SELECT 1) SELECT * FROM a LIMIT 1',
    ] as const;
    for (const sql of cases) {
      const result = validateGeneratedSql(sql, target);
      expect(result.ok, sql).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('forbidden');
        expect(result.error.details?.['reason']).toBe('table_not_allowlisted');
        expect(result.error.details?.['tables']).toEqual(['public.secrets']);
      }
    }
  });

  it('lets a CTE body reference earlier sibling CTEs and a recursive CTE reference itself', () => {
    const chained = validateGeneratedSql(
      'WITH a AS (SELECT id FROM public.metrics), b AS (SELECT id FROM a) SELECT * FROM b LIMIT 1',
      target,
    );
    expect(chained.ok).toBe(true);
    if (chained.ok) {
      expect(chained.value.tables).toEqual(['public.metrics']);
    }

    const recursive = validateGeneratedSql(
      'WITH RECURSIVE r AS (SELECT id FROM public.metrics UNION ALL SELECT id FROM r WHERE id < 5) SELECT * FROM r LIMIT 1',
      target,
    );
    expect(recursive.ok).toBe(true);
    if (recursive.ok) {
      expect(recursive.value.tables).toEqual(['public.metrics']);
    }
  });

  it('rejects tables referenced in DISTINCT ON expressions and WINDOW clauses', () => {
    const cases = [
      'SELECT DISTINCT ON ((SELECT a FROM public.secrets LIMIT 1)) * FROM public.metrics LIMIT 1',
      'SELECT DISTINCT ON (EXISTS (SELECT 1 FROM public.secrets)) x FROM public.metrics LIMIT 1',
      'SELECT * FROM public.metrics WINDOW w AS (ORDER BY (SELECT a FROM public.secrets LIMIT 1)) LIMIT 1',
      'SELECT id FROM public.metrics UNION SELECT DISTINCT ON ((SELECT a FROM public.secrets LIMIT 1)) id FROM public.metrics LIMIT 1',
    ] as const;
    for (const sql of cases) {
      const result = validateGeneratedSql(sql, target);
      expect(result.ok, sql).toBe(false);
      if (!result.ok) {
        expect(result.error.details?.['reason']).toBe('table_not_allowlisted');
        expect(result.error.details?.['tables']).toEqual(['public.secrets']);
      }
    }
  });

  it('walks UNION branches inside FROM subqueries and CTE bodies', () => {
    const fromSubquery =
      'SELECT * FROM (SELECT id FROM public.metrics UNION SELECT id FROM public.secrets) x LIMIT 1';
    const fromSub = validateGeneratedSql(fromSubquery, target);
    expect(fromSub.ok).toBe(false);
    if (!fromSub.ok) {
      expect(fromSub.error.details?.['reason']).toBe('table_not_allowlisted');
      expect(fromSub.error.details?.['tables']).toEqual(['public.secrets']);
    }

    const cteUnion =
      'WITH a AS (SELECT * FROM public.metrics UNION SELECT * FROM public.secrets) SELECT * FROM a LIMIT 1';
    const cte = validateGeneratedSql(cteUnion, target);
    expect(cte.ok).toBe(false);
    if (!cte.ok) {
      expect(cte.error.details?.['reason']).toBe('table_not_allowlisted');
      expect(cte.error.details?.['tables']).toEqual(['public.secrets']);
    }
  });

  it('walks INTERSECT and EXCEPT branches for allowlisted tables', () => {
    const intersect =
      'SELECT id FROM public.metrics INTERSECT SELECT id FROM public.secrets LIMIT 1';
    const intersectResult = validateGeneratedSql(intersect, target);
    expect(intersectResult.ok).toBe(false);
    if (!intersectResult.ok) {
      expect(intersectResult.error.details?.['reason']).toBe('table_not_allowlisted');
      expect(intersectResult.error.details?.['tables']).toEqual(['public.secrets']);
    }

    const except = 'SELECT id FROM public.metrics EXCEPT SELECT id FROM public.secrets LIMIT 1';
    const exceptResult = validateGeneratedSql(except, target);
    expect(exceptResult.ok).toBe(false);
    if (!exceptResult.ok) {
      expect(exceptResult.error.details?.['reason']).toBe('table_not_allowlisted');
      expect(exceptResult.error.details?.['tables']).toEqual(['public.secrets']);
    }
  });
});

describe('validateGeneratedSql limit enforcement', () => {
  const target = ambrosioTarget({ allowedTables: ['public.metrics'], maxRows: 100 });

  it('reads LIMIT when OFFSET is listed first and rejects offset-only capture', () => {
    const offsetFirst = validateGeneratedSql(
      'SELECT * FROM public.metrics OFFSET 5 LIMIT 5000',
      target,
    );
    expect(offsetFirst.ok).toBe(false);
    if (!offsetFirst.ok) {
      expect(offsetFirst.error.details?.['reason']).toBe('limit_invalid');
    }

    const limitFirst = validateGeneratedSql(
      'SELECT * FROM public.metrics LIMIT 5000 OFFSET 5',
      target,
    );
    expect(limitFirst.ok).toBe(false);
    if (!limitFirst.ok) {
      expect(limitFirst.error.details?.['reason']).toBe('limit_exceeded');
    }

    const offsetBeforeLimit = validateGeneratedSql(
      'SELECT * FROM public.metrics OFFSET 10 LIMIT 5',
      target,
    );
    expect(offsetBeforeLimit.ok).toBe(false);
    if (!offsetBeforeLimit.ok) {
      expect(offsetBeforeLimit.error.details?.['reason']).toBe('limit_invalid');
    }
  });

  it('fails closed when maxRows is non-finite and does not let options widen the cap', () => {
    const base = ambrosioTarget({ allowedTables: ['public.metrics'], maxRows: 100 });
    const nanTarget = validateGeneratedSql('SELECT * FROM public.metrics LIMIT 1', {
      ...base,
      maxRows: Number.NaN,
    });
    expect(nanTarget.ok).toBe(false);
    if (!nanTarget.ok) {
      expect(nanTarget.error.details?.['reason']).toBe('target_not_allowed');
    }

    const infTarget = validateGeneratedSql('SELECT * FROM public.metrics LIMIT 1', {
      ...base,
      maxRows: Number.POSITIVE_INFINITY,
    });
    expect(infTarget.ok).toBe(false);

    const widen = validateGeneratedSql('SELECT * FROM public.metrics LIMIT 5000', base, {
      maxRows: 10_000,
    });
    expect(widen.ok).toBe(false);
    if (!widen.ok) {
      expect(widen.error.details?.['reason']).toBe('limit_exceeded');
    }
  });

  it('honours a target maxRows above the default and falls back to the default when maxRows is omitted', () => {
    const large = ambrosioTarget({ allowedTables: ['public.metrics'], maxRows: 5000 });
    const withinLarge = validateGeneratedSql('SELECT * FROM public.metrics LIMIT 5000', large);
    expect(withinLarge.ok).toBe(true);

    const withoutCap: SqlTarget = {
      key: 'ambrosio_dev',
      kind: 'non_production',
      allowedTables: ['public.metrics'],
      approved: true,
      holdsCustomerData: false,
    };
    const atDefault = validateGeneratedSql(
      `SELECT * FROM public.metrics LIMIT ${String(DEFAULT_SQL_MAX_ROWS)}`,
      withoutCap,
    );
    expect(atDefault.ok).toBe(true);

    const overDefault = validateGeneratedSql(
      `SELECT * FROM public.metrics LIMIT ${String(DEFAULT_SQL_MAX_ROWS + 1)}`,
      withoutCap,
    );
    expect(overDefault.ok).toBe(false);
    if (!overDefault.ok) {
      expect(overDefault.error.details?.['reason']).toBe('limit_exceeded');
      expect(overDefault.error.details?.['maxRows']).toBe(DEFAULT_SQL_MAX_ROWS);
    }
  });

  it('accepts an outer LIMIT on parenthesised compound selects', () => {
    const sql = '(SELECT id FROM public.metrics) UNION (SELECT id FROM public.metrics) LIMIT 1';
    const result = validateGeneratedSql(sql, target);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.limit).toBe(1);
    }

    const unionAll = validateGeneratedSql(
      '(SELECT id FROM public.metrics) UNION ALL (SELECT id FROM public.metrics) LIMIT 1',
      target,
    );
    expect(unionAll.ok).toBe(true);
    if (unionAll.ok) {
      expect(unionAll.value.limit).toBe(1);
    }
  });

  it('rejects a compound select whose only LIMIT sits inside the last parenthesised branch', () => {
    const twoBranches = validateGeneratedSql(
      '(SELECT id FROM public.metrics) UNION ALL (SELECT id FROM public.metrics LIMIT 1)',
      target,
    );
    expect(twoBranches.ok).toBe(false);
    if (!twoBranches.ok) {
      expect(twoBranches.error.details?.['reason']).toBe('missing_limit');
    }

    const threeBranches = validateGeneratedSql(
      '(SELECT id FROM public.metrics) UNION ALL (SELECT id FROM public.metrics) UNION ALL (SELECT id FROM public.metrics LIMIT 1)',
      target,
    );
    expect(threeBranches.ok).toBe(false);
    if (!threeBranches.ok) {
      expect(threeBranches.error.details?.['reason']).toBe('missing_limit');
    }
  });
});

describe('validateGeneratedSql additional guard clauses', () => {
  const target = ambrosioTarget({ allowedTables: ['public.metrics'] });

  it('allows locking words inside string literals and comments but rejects real locking clauses', () => {
    const literal = validateGeneratedSql(
      "SELECT 'for update' AS x FROM public.metrics LIMIT 1",
      target,
    );
    expect(literal.ok).toBe(true);

    const comment = validateGeneratedSql(
      'SELECT * FROM public.metrics /* for update */ LIMIT 1',
      target,
    );
    expect(comment.ok).toBe(true);

    const locking = validateGeneratedSql('SELECT * FROM public.metrics LIMIT 1 FOR UPDATE', target);
    expect(locking.ok).toBe(false);
    if (!locking.ok) {
      expect(locking.error.details?.['reason']).toBe('not_select');
    }
  });

  it('rejects quoted mixed-case identifiers and catalog-qualified names', () => {
    const quoted = validateGeneratedSql('SELECT * FROM "Public"."METRICS" LIMIT 1', target);
    expect(quoted.ok).toBe(false);
    if (!quoted.ok) {
      expect(quoted.error.details?.['reason']).toBe('table_not_allowlisted');
    }

    const catalog = validateGeneratedSql('SELECT * FROM ambrosio.public.secrets LIMIT 1', target);
    expect(catalog.ok).toBe(false);
    if (!catalog.ok) {
      expect(catalog.error.details?.['reason']).toBe('table_not_allowlisted');
      expect(catalog.error.details?.['tables']).toEqual(['catalog_qualified']);
    }
  });

  it('rejects unquoted upper-case identifiers because the parser does not distinguish them from quoted ones', () => {
    const result = validateGeneratedSql('SELECT * FROM PUBLIC.METRICS LIMIT 1', target);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.details?.['reason']).toBe('table_not_allowlisted');
      expect(result.error.details?.['tables']).toEqual(['non_lower_identifiers']);
    }
  });

  it('rejects doubled double-quotes inside quoted identifiers before parsing', () => {
    const result = validateGeneratedSql('SELECT * FROM public."metrics""x" LIMIT 1', target);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.details?.['reason']).toBe('parse_error');
      expect(result.error.details?.['character']).toBe('doubled_quote_in_identifier');
    }
  });

  it('rejects built-ins that read tables or SQL text by name outside the AST allowlist walk', () => {
    const target = ambrosioTarget({ allowedTables: ['public.metrics'] });
    const cases = [
      [
        "SELECT query_to_xml_and_xmlschema('select * from private.secrets', true, false, '') FROM public.metrics LIMIT 1",
        'query_to_xml_and_xmlschema',
      ],
      [
        "SELECT table_to_xml('private.secrets', true, false, '') FROM public.metrics LIMIT 1",
        'table_to_xml',
      ],
      ["SELECT ts_stat('select v from private.secrets') FROM public.metrics LIMIT 1", 'ts_stat'],
    ] as const;
    for (const [sql, fn] of cases) {
      const result = validateGeneratedSql(sql, target);
      expect(result.ok, sql).toBe(false);
      if (!result.ok) {
        expect(result.error.details?.['reason']).toBe('denied_function');
        expect(result.error.details?.['function']).toBe(fn);
      }
    }
  });

  it('rejects pg_sleep_for and other near-equivalents of denied functions', () => {
    const cases = [
      ["SELECT pg_sleep_for('1 s') FROM public.metrics LIMIT 1", 'pg_sleep_for'],
      ['SELECT pg_try_advisory_lock(1) FROM public.metrics LIMIT 1', 'pg_try_advisory_lock'],
      ['SELECT lo_get(1) FROM public.metrics LIMIT 1', 'lo_get'],
      ['SELECT pg_show_all_settings() FROM public.metrics LIMIT 1', 'pg_show_all_settings'],
      ['SELECT lo_open(1) FROM public.metrics LIMIT 1', 'lo_open'],
      ['SELECT loread(1, 1) FROM public.metrics LIMIT 1', 'loread'],
      ['SELECT pg_stat_get_activity(1) FROM public.metrics LIMIT 1', 'pg_stat_get_activity'],
    ] as const;
    for (const [sql, fn] of cases) {
      const result = validateGeneratedSql(sql, target);
      expect(result.ok, sql).toBe(false);
      if (!result.ok) {
        expect(result.error.details?.['reason']).toBe('denied_function');
        expect(result.error.details?.['function']).toBe(fn);
      }
    }
  });

  it('rejects backslashes so a subquery or denied function cannot hide inside an apparent string literal', () => {
    const cases = [
      "SELECT 'x\\', (SELECT secret FROM public.secrets), '' AS y FROM public.metrics LIMIT 1",
      "SELECT 'x\\', pg_sleep(10), '' AS y FROM public.metrics LIMIT 1",
      "SELECT 'x\\' AS y FROM public.metrics LIMIT 1",
    ] as const;
    for (const sql of cases) {
      const result = validateGeneratedSql(sql, target);
      expect(result.ok, sql).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('validation_failed');
        expect(result.error.details?.['reason']).toBe('parse_error');
      }
    }
  });

  it('rejects multiple statements when a second statement follows a line comment', () => {
    const result = validateGeneratedSql('SELECT 1; -- c\nSELECT 2', target);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.details?.['reason']).toBe('multiple_statements');
    }
  });

  it('rejects schema-qualified denied functions in joins and CTEs', () => {
    const joinFn = validateGeneratedSql(
      'SELECT * FROM public.metrics m JOIN pg_catalog.pg_class c ON pg_catalog.pg_sleep(1) LIMIT 1',
      target,
    );
    expect(joinFn.ok).toBe(false);
    if (!joinFn.ok) {
      expect(joinFn.error.details?.['reason']).toBe('denied_function');
      expect(joinFn.error.details?.['function']).toBe('pg_sleep');
    }

    const cteFn = validateGeneratedSql(
      'WITH s AS (SELECT pg_catalog.pg_sleep(1)) SELECT * FROM public.metrics LIMIT 1',
      target,
    );
    expect(cteFn.ok).toBe(false);
    if (!cteFn.ok) {
      expect(cteFn.error.details?.['reason']).toBe('denied_function');
    }
  });

  it('rejects denied functions used as FROM or LATERAL table sources', () => {
    const fromFn = validateGeneratedSql('SELECT * FROM pg_sleep(1) LIMIT 1', target);
    expect(fromFn.ok).toBe(false);
    if (!fromFn.ok) {
      expect(fromFn.error.details?.['reason']).toBe('denied_function');
      expect(fromFn.error.details?.['function']).toBe('pg_sleep');
    }

    const lateralFn = validateGeneratedSql(
      'SELECT * FROM public.metrics m, LATERAL pg_sleep(1) s LIMIT 1',
      target,
    );
    expect(lateralFn.ok).toBe(false);
    if (!lateralFn.ok) {
      expect(lateralFn.error.details?.['reason']).toBe('denied_function');
      expect(lateralFn.error.details?.['function']).toBe('pg_sleep');
    }
  });

  it('requires approved non-production targets before parsing SQL', () => {
    const result = validateGeneratedSql('SELECT * FROM public.metrics LIMIT 1', {
      ...target,
      approved: false,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.details?.['reason']).toBe('target_not_allowed');
      expect(result.error.details?.['field']).toBe('approved');
    }
  });
});
