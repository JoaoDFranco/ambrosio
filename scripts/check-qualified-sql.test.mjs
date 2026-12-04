// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  main,
  scanFile,
  scannerFor,
  scanSql,
  scanTypeScript,
  stripSqlNoise,
} from './check-qualified-sql.mjs';

function captureConsole(run) {
  const lines = { log: [], error: [] };
  const original = { log: console.log, error: console.error };
  console.log = (...args) => lines.log.push(args.join(' '));
  console.error = (...args) => lines.error.push(args.join(' '));
  try {
    return { code: run(), ...lines };
  } finally {
    console.log = original.log;
    console.error = original.error;
  }
}

function names(sql) {
  return scanSql(sql).map((finding) => finding.name);
}

describe('scanSql accepts statements that name no unqualified table', () => {
  it.each([
    [
      'IS DISTINCT FROM comparison',
      'SELECT 1 FROM brain.knowledge_unit WHERE a IS DISTINCT FROM b;',
    ],
    [
      'IS NOT DISTINCT FROM comparison',
      'SELECT 1 FROM brain.knowledge_unit WHERE a IS NOT DISTINCT FROM b;',
    ],
    ['schema revoke from PUBLIC', 'REVOKE ALL ON SCHEMA work FROM PUBLIC;'],
    [
      'trigger on an UPDATE OF column list',
      'CREATE TRIGGER t AFTER UPDATE OF status ON brain.knowledge_unit FOR EACH ROW EXECUTE FUNCTION brain.f();',
    ],
    [
      'trigger on INSERT OR UPDATE OF',
      'CREATE TRIGGER t AFTER INSERT OR UPDATE OF watermark ON brain.changeset FOR EACH ROW EXECUTE FUNCTION brain.f();',
    ],
    [
      'function execute grant',
      'GRANT EXECUTE ON FUNCTION brain.current_watermark() TO ambrosio_read;',
    ],
    [
      'sequence usage grant',
      'GRANT USAGE ON SEQUENCE brain.changeset_watermark_seq TO ambrosio_review;',
    ],
    [
      'grant on all tables of a schema',
      'GRANT SELECT ON ALL TABLES IN SCHEMA work TO ambrosio_review;',
    ],
    ['EXTRACT with a FROM keyword', 'SELECT EXTRACT(EPOCH FROM now()) AS seconds;'],
    [
      'privilege list that names UPDATE',
      'GRANT SELECT, UPDATE ON brain.changeset TO ambrosio_review;',
    ],
    [
      'column-level update grant',
      'GRANT UPDATE (status, body) ON brain.knowledge_reference TO ambrosio_meta;',
    ],
    [
      'revoke of a privilege list from several roles',
      'REVOKE UPDATE, DELETE, TRUNCATE ON work.source FROM ambrosio_app, ambrosio_read;',
    ],
    [
      'grant on an explicit TABLE keyword with two tables',
      'GRANT SELECT ON TABLE work.source, work.proposal TO ambrosio_read;',
    ],
    [
      'default privileges in a schema',
      'ALTER DEFAULT PRIVILEGES FOR ROLE ambrosio_owner IN SCHEMA work REVOKE ALL ON TABLES FROM ambrosio_app;',
    ],
    ['role membership grant', 'GRANT ambrosio_review TO ws_acme_review;'],
    [
      'row lock with SKIP LOCKED',
      "SELECT id FROM public.job WHERE state = 'queued' ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED;",
    ],
    [
      'row lock naming a table with NOWAIT',
      'SELECT id FROM public.job j FOR NO KEY UPDATE OF j NOWAIT;',
    ],
    [
      'upsert with DO UPDATE SET',
      'INSERT INTO brain.mirror_state (singleton, epoch) VALUES (true, 1) ON CONFLICT (singleton) DO UPDATE SET epoch = EXCLUDED.epoch;',
    ],
    [
      'foreign key referential actions',
      'ALTER TABLE brain.ku_evidence ADD FOREIGN KEY (unit_id) REFERENCES brain.knowledge_unit (id) ON UPDATE CASCADE ON DELETE SET NULL;',
    ],
    [
      'PL/pgSQL SELECT INTO a variable',
      'SELECT watermark INTO v_watermark FROM brain.watermark_state;',
    ],
    [
      'schema-qualified index target',
      'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ku_idx ON ONLY brain.knowledge_unit (id);',
    ],
    ['quoted schema-qualified names', 'SELECT 1 FROM "brain"."knowledge_unit";'],
    [
      'catalog tables without a schema',
      'SELECT 1 FROM pg_roles r JOIN pg_class c ON c.relowner = r.oid;',
    ],
    ['information schema tables', 'SELECT 1 FROM information_schema.tables;'],
    ['set-returning function in FROM', 'SELECT g FROM generate_series(1, 3) AS g;'],
    [
      'trailing function arguments on a qualified function',
      'SELECT * FROM brain.sql_visible_units(0);',
    ],
    [
      'trigger function body reading NEW and OLD',
      'CREATE FUNCTION brain.f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.a IS DISTINCT FROM OLD.a THEN RETURN NEW; END IF; RETURN OLD; END $$;',
    ],
    [
      'table-valued function result type',
      'CREATE FUNCTION brain.f() RETURNS TABLE (id uuid, body text) LANGUAGE sql AS $$ SELECT id, body FROM brain.knowledge_unit $$;',
    ],
    [
      'comments that mention bare tables',
      '-- SELECT * FROM events\n/* UPDATE events SET a = 1 */ SELECT 1;',
    ],
    [
      'string literals that mention bare tables',
      "SELECT 'SELECT * FROM events' AS text, E'it\\'s FROM events' AS other;",
    ],
    [
      'SET search_path from the current setting',
      'ALTER FUNCTION brain.f() SET search_path FROM CURRENT;',
    ],
    [
      'SUBSTRING and TRIM with FROM',
      "SELECT SUBSTRING(name FROM 2), TRIM(BOTH ' ' FROM name) FROM brain.workspace;",
    ],
  ])('%s', (_title, sql) => {
    expect(names(sql)).toEqual([]);
  });
});

describe('scanSql reports unqualified tables with their line', () => {
  it.each([
    ['FROM', 'SELECT * FROM events;', 'events'],
    ['JOIN', 'SELECT * FROM brain.a a JOIN events e ON e.id = a.id;', 'events'],
    ['UPDATE', 'UPDATE proposal SET status = 1;', 'proposal'],
    ['DELETE FROM', 'DELETE FROM proposal;', 'proposal'],
    ['INSERT INTO', 'INSERT INTO event (kind) VALUES (1);', 'event'],
    [
      'INSERT INTO without a space before the column list',
      'INSERT INTO event(kind) VALUES (1);',
      'event',
    ],
    ['MERGE INTO', 'MERGE INTO event USING brain.x ON true WHEN MATCHED THEN DO NOTHING;', 'event'],
    ['ALTER TABLE', 'ALTER TABLE knowledge_unit ADD COLUMN a int;', 'knowledge_unit'],
    [
      'CREATE TABLE IF NOT EXISTS',
      'CREATE TABLE IF NOT EXISTS knowledge_unit (id uuid);',
      'knowledge_unit',
    ],
    ['REFERENCES', 'ALTER TABLE brain.a ADD FOREIGN KEY (b) REFERENCES b (id);', 'b'],
    ['CREATE INDEX target', 'CREATE INDEX a_idx ON knowledge_unit (id);', 'knowledge_unit'],
    [
      'CREATE TRIGGER target',
      'CREATE TRIGGER t AFTER UPDATE OF a ON knowledge_unit FOR EACH ROW EXECUTE FUNCTION brain.f();',
      'knowledge_unit',
    ],
    ['CREATE POLICY target', 'CREATE POLICY p ON acl_rule FOR ALL USING (true);', 'acl_rule'],
    ['GRANT table list', 'GRANT SELECT ON changeset TO ambrosio_review;', 'changeset'],
    [
      'second table of a GRANT list',
      'GRANT SELECT ON brain.changeset, source TO ambrosio_review;',
      'source',
    ],
    ['REVOKE table list', 'REVOKE ALL ON work.source, proposal FROM ambrosio_app;', 'proposal'],
    ['table behind IF EXISTS', 'DROP TABLE IF EXISTS knowledge_unit;', 'knowledge_unit'],
    ['table behind ONLY', 'DELETE FROM ONLY knowledge_unit;', 'knowledge_unit'],
    ['quoted table without a schema', 'SELECT 1 FROM "knowledge_unit";', '"knowledge_unit"'],
    [
      'table inside a function body',
      'CREATE FUNCTION brain.f() RETURNS void LANGUAGE plpgsql AS $$ BEGIN DELETE FROM event WHERE true; END $$;',
      'event',
    ],
    [
      'table inside a tagged dollar body',
      'CREATE FUNCTION brain.f() RETURNS void LANGUAGE plpgsql AS $body$ BEGIN UPDATE event SET a = 1; END $body$;',
      'event',
    ],
    ['table inside a subquery', 'SELECT * FROM brain.a WHERE id IN (SELECT id FROM b);', 'b'],
    [
      'table inside a policy EXISTS',
      'CREATE POLICY p ON collab.x USING (EXISTS (SELECT 1 FROM member m WHERE m.id = 1));',
      'member',
    ],
  ])('%s', (_title, sql, name) => {
    expect(names(sql)).toEqual([name]);
  });

  it('reports the line of each unqualified table', () => {
    const sql = [
      'SELECT 1;',
      '',
      'SELECT * FROM events;',
      'DELETE FROM brain.ok;',
      'UPDATE proposal SET a = 1;',
    ].join('\n');

    expect(scanSql(sql)).toEqual([
      { line: 3, name: 'events' },
      { line: 5, name: 'proposal' },
    ]);
  });

  it('reports the line inside a dollar-quoted body', () => {
    const sql = [
      'CREATE FUNCTION brain.f() RETURNS void LANGUAGE plpgsql AS $$',
      'BEGIN',
      '  DELETE FROM event;',
      'END',
      '$$;',
    ].join('\n');

    expect(scanSql(sql)).toEqual([{ line: 3, name: 'event' }]);
  });

  it('reports a GRANT table list on the line where the table is written', () => {
    const sql = ['GRANT SELECT ON', '  brain.changeset,', '  source', 'TO ambrosio_review;'].join(
      '\n',
    );

    expect(scanSql(sql)).toEqual([{ line: 3, name: 'source' }]);
  });
});

describe('scanSql exemptions', () => {
  it('allows a CTE name introduced by WITH and by a later comma', () => {
    const sql = `
      WITH moved AS (DELETE FROM brain.a RETURNING id),
           counts (n) AS MATERIALIZED (SELECT count(*) FROM moved)
      INSERT INTO brain.b SELECT id FROM moved JOIN counts ON true;`;

    expect(names(sql)).toEqual([]);
  });

  it('still reports a table that only shares a prefix with a CTE name', () => {
    expect(names('WITH moved AS (SELECT 1) SELECT * FROM moved_rows;')).toEqual(['moved_rows']);
  });

  it('allows generate_series and other unqualified function calls after FROM and JOIN', () => {
    expect(names('SELECT * FROM generate_series(1, 3) g JOIN unnest(ARRAY[1]) u ON true;')).toEqual(
      [],
    );
  });

  it('does not treat a column list after INSERT INTO as a function call', () => {
    expect(names('INSERT INTO event(kind) VALUES (1);')).toEqual(['event']);
  });

  it('allows subqueries and VALUES lists after FROM and JOIN', () => {
    expect(names('SELECT * FROM (VALUES (1)) v JOIN LATERAL (SELECT 1) l ON true;')).toEqual([]);
  });

  it('allows the trigger row aliases and EXCLUDED', () => {
    expect(names('UPDATE brain.a SET b = 1 FROM NEW WHERE NEW.id = brain.a.id;')).toEqual([]);
    expect(names('UPDATE brain.a SET b = 1 FROM OLD WHERE OLD.id = brain.a.id;')).toEqual([]);
  });

  it('ignores a template interpolation standing in for a table name', () => {
    expect(names('SELECT 1 FROM __interp__ JOIN __interp__.__interp__ ON true;')).toEqual([]);
  });
});

describe('stripSqlNoise', () => {
  it('keeps the length and the line breaks of the original text', () => {
    const sql = 'SELECT \'a\nb\' -- note\nFROM /* x\ny */ "t" $$ body $$;';

    const stripped = stripSqlNoise(sql);

    expect(stripped).toHaveLength(sql.length);
    expect(stripped.split('\n')).toHaveLength(sql.split('\n').length);
  });

  it('keeps the text between dollar-quote delimiters', () => {
    expect(stripSqlNoise('AS $tag$ SELECT 1 FROM x $tag$')).toContain('FROM x');
  });

  it('does not mistake a numbered parameter for a dollar-quote delimiter', () => {
    expect(stripSqlNoise('SELECT $1, $2')).toBe('SELECT $1, $2');
  });
});

describe('scanTypeScript', () => {
  it.each([
    ['selectFrom', "db.selectFrom('events').selectAll()"],
    ['insertInto', "db.insertInto('events').values(row)"],
    ['updateTable', "db.updateTable('events').set(row)"],
    ['deleteFrom', "db.deleteFrom('events')"],
    ['replaceInto', "db.replaceInto('events').values(row)"],
    ['mergeInto', "db.mergeInto('events').using('brain.x', 'a', 'b')"],
    ['innerJoin', "db.selectFrom('brain.a').innerJoin('events', 'a', 'b')"],
  ])('reports an unqualified table passed to %s', (_title, code) => {
    expect(scanTypeScript(code).map((finding) => finding.name)).toEqual(['events']);
  });

  it('accepts schema-qualified tables with and without an alias', () => {
    const code = `
      db.selectFrom('brain.knowledge_unit as u').selectAll();
      db.selectFrom("public.job j").selectAll();
      db.insertInto(\`public.event\`).values(row);
    `;

    expect(scanTypeScript(code)).toEqual([]);
  });

  it('checks every literal of an array argument', () => {
    expect(scanTypeScript("db.selectFrom(['brain.a', 'b', 'c as x'])").map((f) => f.name)).toEqual([
      'b',
      'c',
    ]);
  });

  it('ignores table arguments that are not string literals', () => {
    const code =
      'db.selectFrom(tableName).selectAll(); db.selectFrom((eb) => eb.selectFrom("brain.a").as("a"));';

    expect(scanTypeScript(code)).toEqual([]);
  });

  it('allows a table name that a with clause defines', () => {
    const code = `
      db.with('recent', (qb) => qb.selectFrom('brain.a').select('id'))
        .selectFrom('recent')
        .selectAll();
    `;

    expect(scanTypeScript(code)).toEqual([]);
  });

  it('reports the line of the literal', () => {
    const code = ['const a = 1;', 'const q = db', "  .selectFrom('events');"].join('\n');

    expect(scanTypeScript(code)).toEqual([{ line: 3, name: 'events' }]);
  });

  it('ignores calls that only appear in comments', () => {
    const code = [
      "// db.selectFrom('events')",
      "/* db.deleteFrom('events') */",
      'const ok = 1;',
    ].join('\n');

    expect(scanTypeScript(code)).toEqual([]);
  });

  it('applies the SQL scanner to sql templates', () => {
    const code = ['const row = await sql`', '  SELECT 1 FROM events', '`.execute(db);'].join('\n');

    expect(scanTypeScript(code)).toEqual([{ line: 2, name: 'events' }]);
  });

  it('accepts qualified tables in sql templates with a type argument', () => {
    const code =
      'const row = await sql<{ n: number }>`SELECT count(*) AS n FROM brain.knowledge_unit`.execute(db);';

    expect(scanTypeScript(code)).toEqual([]);
  });

  it('ignores template interpolation inside sql templates', () => {
    const code =
      'await sql`SELECT ${value}::jsonb, ${sql.table(name)} FROM brain.a WHERE id = ${id}`.execute(db);';

    expect(scanTypeScript(code)).toEqual([]);
  });

  it('ignores an interpolation that stands in for a table name', () => {
    const code = 'await sql`SELECT 1 FROM ${sql.table(`${schema}.${table}`)}`.execute(db);';

    expect(scanTypeScript(code)).toEqual([]);
  });

  it('allows catalog reads without a schema in sql templates', () => {
    const code =
      'await sql`SELECT r.rolsuper FROM pg_roles r WHERE r.rolname = current_user`.execute(db);';

    expect(scanTypeScript(code)).toEqual([]);
  });

  it('does not treat a plain identifier named sql as a template tag', () => {
    const code = 'const sqlText = `SELECT * FROM events`; const sql2 = `FROM events`;';

    expect(scanTypeScript(code)).toEqual([]);
  });
});

describe('scannerFor', () => {
  it.each([
    ['packages/adapters/src/postgres/job-queue.ts', 'typescript'],
    ['packages/adapters/src/secrets/keychain.ts', 'typescript'],
    ['db/migrations/V010__brain_work_schemas.sql', 'sql'],
    ['db/migrations/V016__learning_card_revision_binding.sql', 'sql'],
    ['db/migrations/R__roles_and_grants.sql', 'sql'],
  ])('checks %s', (path, scanner) => {
    expect(scannerFor(path)).toBe(scanner);
  });

  it.each([
    'packages/adapters/src/postgres/job-queue.test.ts',
    'packages/adapters/src/postgres/role-matrix.integration.test.ts',
    'packages/domain-platform/src/index.ts',
    'db/migrations/V001__platform.sql',
    'db/migrations/V005__blueprints.sql',
    'db/migrations/V009__study_item_dismissed.sql',
    'db/migrations/V011__truth_columns_and_work_store.test.ts',
    'docs/architecture.md',
  ])('ignores %s', (path) => {
    expect(scannerFor(path)).toBeNull();
  });

  it('leaves a released early migration unscanned even when it holds unqualified tables', () => {
    expect(scanFile('db/migrations/V005__blueprints.sql', 'SELECT * FROM blueprint;')).toEqual([]);
  });
});

describe('scanFile', () => {
  it('attaches the path to each finding', () => {
    expect(scanFile('db/migrations/R__views.sql', 'SELECT * FROM events;')).toEqual([
      { path: 'db/migrations/R__views.sql', line: 1, name: 'events' },
    ]);
  });
});

describe('main', () => {
  const files = [
    'db/migrations/V010__a.sql',
    'db/migrations/V004__old.sql',
    'packages/adapters/src/x.ts',
  ];
  const contents = {
    'db/migrations/V010__a.sql': 'SELECT 1;\nSELECT * FROM events;\n',
    'db/migrations/V004__old.sql': 'SELECT * FROM legacy;\n',
    'packages/adapters/src/x.ts': "db.selectFrom('brain.a');\n",
  };
  const readFile = (file) => contents[file];

  it('prints path:line: unqualified table and exits 1 when a table is unqualified', () => {
    const result = captureConsole(() => main([], { files, readFile }));

    expect(result.code).toBe(1);
    expect(result.error).toEqual(['db/migrations/V010__a.sql:2: unqualified table "events"']);
  });

  it('exits 0 when every checked file is qualified', () => {
    const result = captureConsole(() => main([], { files: [files[1], files[2]], readFile }));

    expect(result.code).toBe(0);
    expect(result.log).toEqual(['All table references are schema-qualified.']);
    expect(result.error).toEqual([]);
  });

  it('prints findings as JSON with --json', () => {
    const result = captureConsole(() => main(['--json'], { files, readFile }));

    expect(result.code).toBe(1);
    expect(JSON.parse(result.log.join(''))).toEqual({
      findings: [{ path: 'db/migrations/V010__a.sql', line: 2, name: 'events' }],
    });
  });

  it('prints an empty findings list as JSON with --json when everything is qualified', () => {
    const result = captureConsole(() => main(['--json'], { files: [files[2]], readFile }));

    expect(result.code).toBe(0);
    expect(JSON.parse(result.log.join(''))).toEqual({ findings: [] });
  });

  it('exits 2 when a listed file cannot be read', () => {
    const result = captureConsole(() =>
      main([], {
        files,
        readFile: () => {
          throw new Error('permission denied');
        },
      }),
    );

    expect(result.code).toBe(2);
    expect(result.error.join('\n')).toContain('cannot read db/migrations/V010__a.sql');
  });

  it('exits 2 for an unknown argument', () => {
    const result = captureConsole(() => main(['--fix'], { files, readFile }));

    expect(result.code).toBe(2);
    expect(result.error.join('\n')).toContain('unknown argument --fix');
  });
});
