// SPDX-License-Identifier: Apache-2.0
/** SQL: a read-only question becomes generated SQL that executes only after an approval. */

/* eslint-disable react-refresh/only-export-components -- exported helpers are part of the screen contract and are covered by its tests */

import { isToggleModeOn, type SqlQueryResponse, type SqlResultResponse } from '@ambrosio/schemas';
import { useMemo, useState } from 'react';

import { isApiError } from '../../api/errors';
import { useAskSqlQuestion, useExecuteSqlQuery, useToggles } from '../../api/hooks/platform';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { DataTable, type DataTableColumn } from '../../components/ui/data-table';
import { Field } from '../../components/ui/field';
import { Textarea } from '../../components/ui/textarea';
import { useApprovedWrite } from '../catalogue/approved-write';

type AllowlistCheck =
  | {
      readonly kind: 'passed';
      readonly tables: readonly string[];
      readonly limit: number;
      readonly sqlHash: string;
    }
  | { readonly kind: 'failed'; readonly reason: string };

/** Reads the server's allowlist check; anything that is not a complete select validation fails closed. */
export function readAllowlistCheck(validation: string): AllowlistCheck {
  try {
    const parsed: unknown = JSON.parse(validation);
    if (parsed !== null && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>;
      const tables = record['tables'];
      const limit = record['limit'];
      const sqlHash = record['sqlHash'];
      if (
        record['statementType'] === 'select' &&
        Array.isArray(tables) &&
        tables.every((table): table is string => typeof table === 'string') &&
        typeof limit === 'number' &&
        typeof sqlHash === 'string'
      ) {
        return { kind: 'passed', tables, limit, sqlHash };
      }
    }
  } catch {
    return { kind: 'failed', reason: validation };
  }
  return { kind: 'failed', reason: validation };
}

const RESTRICTED_COLUMN = /restricted/i;

type ResultRow = { readonly index: number; readonly cells: readonly unknown[] };

function cellText(value: unknown): string {
  if (value === null || value === undefined) {
    return '—';
  }
  if (typeof value === 'string') {
    return value;
  }
  return JSON.stringify(value);
}

function visibleColumns(result: SqlResultResponse): readonly number[] {
  return result.columns.flatMap((name, index) => (RESTRICTED_COLUMN.test(name) ? [] : [index]));
}

function errorTitle(error: unknown, fallback: string): string {
  return isApiError(error) ? error.title : fallback;
}

/** Asks a question, shows the generated SQL and runs it through an approval. */
export function SqlPage(): React.JSX.Element {
  const toggles = useToggles();
  const ask = useAskSqlQuestion();
  const execute = useExecuteSqlQuery();
  const approved = useApprovedWrite();
  const [question, setQuestion] = useState('');
  const [query, setQuery] = useState<SqlQueryResponse | null>(null);
  const [result, setResult] = useState<SqlResultResponse | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const executeEnabled = (toggles.data?.items ?? []).some(
    (item) => item.key === 'sql.execute' && isToggleModeOn(item.mode),
  );
  const check = useMemo(
    () => (query === null ? null : readAllowlistCheck(query.validation)),
    [query],
  );
  const canExecute =
    executeEnabled &&
    query !== null &&
    !query.executed &&
    check?.kind === 'passed' &&
    result === null;

  const columns = useMemo((): readonly DataTableColumn<ResultRow>[] => {
    if (result === null) {
      return [];
    }
    return visibleColumns(result).map((columnIndex) => ({
      id: `col-${columnIndex}`,
      header: result.columns[columnIndex] ?? '',
      cell: (row: ResultRow) => cellText(row.cells[columnIndex]),
    }));
  }, [result]);

  const rows = useMemo(
    (): readonly ResultRow[] => (result?.rows ?? []).map((cells, index) => ({ index, cells })),
    [result],
  );

  const submitQuestion = (): void => {
    setFailure(null);
    setResult(null);
    ask.mutate(
      { question: question.trim() },
      {
        onSuccess: (response) => {
          setQuery(response);
        },
        onError: (error) => {
          setFailure(errorTitle(error, 'The question could not be turned into SQL.'));
        },
      },
    );
  };

  const requestExecute = (): void => {
    if (query === null || check === null || check.kind !== 'passed') {
      return;
    }
    approved.request({
      action: 'sql.execute',
      destination: query.target,
      summary: `Run the generated read-only SQL on ${query.target}.`,
      payload: { sqlHash: check.sqlHash, target: query.target },
      run: async (approvalId) => {
        const response = await execute.mutateAsync({ id: query.id, approvalId });
        setResult(response);
        return response;
      },
    });
  };

  return (
    <div className="stack" data-gap="6" data-testid="sql-page">
      <h1>SQL</h1>
      <Card heading="Question">
        <div className="stack" data-gap="3">
          <Field label="Ask a read-only question">
            <Textarea
              value={question}
              onChange={(event) => {
                setQuestion(event.target.value);
              }}
              data-testid="sql-question"
            />
          </Field>
          <div>
            <Button
              type="button"
              variant="primary"
              disabled={question.trim().length === 0 || ask.isPending}
              data-testid="sql-ask"
              onClick={submitQuestion}
            >
              Generate SQL
            </Button>
          </div>
          {failure !== null ? <p role="alert">{failure}</p> : null}
        </div>
      </Card>

      {query !== null && check !== null ? (
        <Card heading="Generated SQL" data-testid="sql-generated">
          <pre data-testid="sql-code" tabIndex={0}>
            <code>{query.sql}</code>
          </pre>
          <p className="cluster" data-gap="2" data-testid="sql-check">
            <Badge tone={check.kind === 'passed' ? 'success' : 'danger'}>
              {check.kind === 'passed' ? 'Allowlist check passed' : 'Allowlist check failed'}
            </Badge>
            {check.kind === 'passed' ? (
              <span className="muted">
                Tables {check.tables.join(', ')}; row limit {check.limit}; target {query.target}
              </span>
            ) : (
              <span className="muted">{check.reason}</span>
            )}
          </p>
          {!executeEnabled ? (
            <p className="muted" data-testid="sql-execute-off">
              SQL execution is turned off in settings. The query can be reviewed but not run.
            </p>
          ) : null}
          <div>
            <Button
              type="button"
              variant="primary"
              disabled={!canExecute}
              data-testid="sql-execute"
              onClick={requestExecute}
            >
              Execute
            </Button>
          </div>
          {approved.error !== null ? <p role="alert">{approved.error}</p> : null}
        </Card>
      ) : null}

      {result !== null ? (
        <Card heading="Results" data-testid="sql-results">
          <p className="muted">
            {result.rowCount} rows
            {result.truncated
              ? ` (truncated at the row limit${check?.kind === 'passed' ? ` of ${check.limit}` : ''})`
              : ''}
          </p>
          <DataTable
            caption="SQL results"
            columns={columns}
            rows={rows}
            getRowId={(row) => String(row.index)}
            testId="sql-result-table"
            empty={<p className="muted">The query returned no rows.</p>}
          />
        </Card>
      ) : null}
      {approved.dialog}
    </div>
  );
}
