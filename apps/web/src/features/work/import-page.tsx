// SPDX-License-Identifier: Apache-2.0
/** Import existing tickets from the active provider into the work queue. */

import { assertNever } from '@ambrosio/kernel';
import type {
  ImportWorkItemRow,
  ImportWorkItemsRequest,
  WorkOrigin,
  WorkItemReadinessResponse,
  TicketProviderResponse,
} from '@ambrosio/schemas';
import { useCallback, useMemo, useState } from 'react';

import { useTicketProvider } from '../../api/hooks/tickets';
import { useImportWorkItems } from '../../api/hooks/work';
import { isApiError } from '../../api/errors';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { EmptyState } from '../../components/ui/empty-state';
import { Field } from '../../components/ui/field';
import { Input } from '../../components/ui/input';
import { Skeleton } from '../../components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs';
import { Textarea } from '../../components/ui/textarea';
import { COPY } from '../../lib/copy';

const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]+-[0-9]+$/;

export type ImportMode = 'keys' | 'urls' | 'query' | 'parent';

const IMPORT_MODES: readonly ImportMode[] = ['keys', 'urls', 'query', 'parent'];

function modeLabel(mode: ImportMode): string {
  switch (mode) {
    case 'keys':
      return 'Issue key';
    case 'urls':
      return 'Issue URL';
    case 'query':
      return 'Provider query';
    case 'parent':
      return 'Parent item';
    default:
      return assertNever(mode);
  }
}

function fieldLabel(mode: ImportMode): string {
  return modeLabel(mode);
}

function buildImportRequest(mode: ImportMode, raw: string): ImportWorkItemsRequest | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  switch (mode) {
    case 'keys':
      return { keys: [trimmed] };
    case 'urls':
      return { urls: [trimmed] };
    case 'query':
      return { query: { text: trimmed } };
    case 'parent':
      return { parent: trimmed };
    default:
      return assertNever(mode);
  }
}

function queryModeHint(provider: TicketProviderResponse | undefined): string | null {
  if (provider === undefined) {
    return 'Checking whether the ticket provider can search.';
  }
  return provider.capabilities.search
    ? `Searches ${provider.label} with the free text you enter.`
    : `${provider.label} cannot search; import by key, URL or parent item instead.`;
}

function resultKey(row: ImportWorkItemRow): string {
  return row.item.ticketKey ?? row.item.id;
}

function originBadgeTone(origin: WorkOrigin): 'info' | 'accent' | 'neutral' {
  switch (origin) {
    case 'studio':
      return 'accent';
    case 'imported':
      return 'info';
    case 'local':
      return 'neutral';
    default:
      return assertNever(origin);
  }
}

type ReadinessPanelProps = {
  readonly readiness: WorkItemReadinessResponse;
  readonly disposition: ImportWorkItemRow['disposition'];
  readonly itemStatus: ImportWorkItemRow['item']['status'];
};

function failingReadinessNote(
  disposition: ImportWorkItemRow['disposition'],
  itemStatus: ImportWorkItemRow['item']['status'],
): string {
  if (disposition === 'created' || itemStatus === 'inbox') {
    return 'The ticket was added to the Inbox. Intake will make it ready or explain why not.';
  }
  return `This ticket is already in the queue (${itemStatus}). Intake will make it ready or explain why not.`;
}

function ReadinessPanel({
  readiness,
  disposition,
  itemStatus,
}: ReadinessPanelProps): React.JSX.Element {
  const passes = readiness.definitionOfReady === 'passes';
  return (
    <div data-testid="readiness-report" className="stack" data-gap="2">
      <p>
        Definition of Ready: <strong>{passes ? 'pass' : 'fail'}</strong>
      </p>
      {readiness.missing.length > 0 ? (
        <div>
          <p className="muted">Missing</p>
          <ul>
            {readiness.missing.map((entry) => (
              <li key={entry}>{entry}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {readiness.blocking.length > 0 ? (
        <div>
          <p className="muted">Blocking</p>
          <ul>
            {readiness.blocking.map((entry) => (
              <li key={entry}>{entry}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {!passes ? <p className="muted">{failingReadinessNote(disposition, itemStatus)}</p> : null}
    </div>
  );
}

type ImportResultCardProps = {
  readonly row: ImportWorkItemRow;
};

function ImportResultCard({ row }: ImportResultCardProps): React.JSX.Element {
  const { item, disposition, readiness } = row;
  const key = resultKey(row);
  return (
    <article
      data-testid={`import-result-${key}`}
      className="stripe"
      data-tone={readiness.definitionOfReady === 'fails' ? 'warning' : 'neutral'}
    >
      <header className="cluster" data-gap="2">
        <h3>{item.ticketKey ?? item.title}</h3>
        <Badge data-testid="origin-badge" tone={originBadgeTone(item.origin)}>
          {item.origin}
        </Badge>
        {disposition === 'existing' ? <Badge tone="warning">Already in queue</Badge> : null}
        {disposition === 'created' ? <Badge tone="success">New</Badge> : null}
      </header>
      <p>{item.title}</p>
      {item.ticketKey !== undefined ? (
        <p className="muted" data-testid="external-key">
          External key: {item.ticketKey}
        </p>
      ) : null}
      <p className="muted">Status: {item.status}</p>
      <ReadinessPanel readiness={readiness} disposition={disposition} itemStatus={item.status} />
    </article>
  );
}

/** Screen for importing provider issues by key, URL, provider query or parent item. */
export function ImportPage(): React.JSX.Element {
  const [mode, setMode] = useState<ImportMode>('keys');
  const [value, setValue] = useState('');
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [results, setResults] = useState<readonly ImportWorkItemRow[]>([]);
  const [importCompleted, setImportCompleted] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  const importMutation = useImportWorkItems();
  const providerQuery = useTicketProvider();
  const provider = providerQuery.data;
  const searchSupported = provider !== undefined && provider.capabilities.search;
  const queryHint = queryModeHint(provider);

  const keyInvalid = useMemo((): boolean => {
    if (mode !== 'keys' && mode !== 'parent') {
      return false;
    }
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return false;
    }
    return !ISSUE_KEY_PATTERN.test(trimmed);
  }, [mode, value]);

  const keyFormatError = useMemo((): string | undefined => {
    if (!keyInvalid) {
      return undefined;
    }
    return mode === 'parent'
      ? 'Parent key must match PROJECT-123.'
      : 'Issue key must match PROJECT-123.';
  }, [keyInvalid, mode]);

  const fieldError = keyFormatError ?? inlineError ?? undefined;

  const queryBlocked = mode === 'query' && !searchSupported;
  const submitDisabled =
    value.trim().length === 0 || keyInvalid || queryBlocked || importMutation.isPending;

  const handleSubmit = useCallback((): void => {
    setServerError(null);
    if (mode === 'keys' || mode === 'parent') {
      const trimmed = value.trim();
      if (!ISSUE_KEY_PATTERN.test(trimmed)) {
        setInlineError(
          mode === 'keys'
            ? 'Issue key must match PROJECT-123.'
            : 'Parent key must match PROJECT-123.',
        );
        return;
      }
    }
    setInlineError(null);
    const body = buildImportRequest(mode, value);
    if (body === null) {
      return;
    }
    setImportCompleted(false);
    setResults([]);
    importMutation.mutate(body, {
      onSuccess: (response) => {
        setImportCompleted(true);
        setResults(response.items);
      },
      onError: (error) => {
        setImportCompleted(false);
        setResults([]);
        if (isApiError(error)) {
          setServerError(error.detail ?? error.title);
          return;
        }
        setServerError(COPY.error.default);
      },
    });
  }, [importMutation, mode, value]);

  return (
    <div data-testid="import-page" className="stack" data-gap="6">
      <header className="stack" data-gap="2">
        <h1>Import work</h1>
        <p className="muted">
          Add existing tickets to the queue by key, URL, provider query or parent item.
        </p>
      </header>

      <Tabs
        value={mode}
        onValueChange={(next) => {
          const selected = IMPORT_MODES.find((entry) => entry === next);
          if (selected !== undefined) {
            setMode(selected);
            setInlineError(null);
            setServerError(null);
            setValue('');
            setImportCompleted(false);
            setResults([]);
          }
        }}
      >
        <TabsList aria-label="Import mode">
          {IMPORT_MODES.map((entry) => (
            <TabsTrigger key={entry} value={entry} data-testid={`import-mode-${entry}`}>
              {modeLabel(entry)}
            </TabsTrigger>
          ))}
        </TabsList>

        {IMPORT_MODES.map((entry) => (
          <TabsContent key={entry} value={entry}>
            <form
              className="stack"
              data-gap="3"
              onSubmit={(event) => {
                event.preventDefault();
                handleSubmit();
              }}
            >
              <Field label={fieldLabel(entry)} error={fieldError}>
                {entry === 'query' ? (
                  <Textarea
                    data-testid="import-input"
                    value={value}
                    aria-invalid={fieldError !== undefined ? true : undefined}
                    onChange={(event) => {
                      setValue(event.target.value);
                      setInlineError(null);
                    }}
                    rows={4}
                  />
                ) : (
                  <Input
                    data-testid="import-input"
                    value={value}
                    aria-invalid={fieldError !== undefined ? true : undefined}
                    onChange={(event) => {
                      setValue(event.target.value);
                      setInlineError(null);
                    }}
                  />
                )}
              </Field>
              {entry === 'query' && queryHint !== null ? (
                <p className="muted" data-testid="import-query-hint">
                  {queryHint}
                </p>
              ) : null}
              <Button
                type="submit"
                data-testid="import-submit"
                variant="primary"
                disabled={submitDisabled}
              >
                {importMutation.isPending ? 'Importing…' : 'Import'}
              </Button>
            </form>
          </TabsContent>
        ))}
      </Tabs>

      {serverError !== null ? (
        <div role="alert" className="stripe" data-tone="danger" data-testid="import-error">
          <p>{serverError}</p>
        </div>
      ) : null}

      {importMutation.isPending ? <Skeleton lines={4} /> : null}

      {!importMutation.isPending && !importCompleted && results.length === 0 ? (
        <EmptyState
          title="No imports yet"
          description="Submit a key, URL, provider query or parent item to see imported tickets."
        />
      ) : null}

      {!importMutation.isPending && importCompleted && results.length === 0 ? (
        <EmptyState
          title="No matches"
          description="The query matched no tickets."
          testId="import-empty-result"
        />
      ) : null}

      {!importMutation.isPending && results.length > 0 ? (
        <section className="stack" data-gap="4" aria-labelledby="import-results-heading">
          <h2 id="import-results-heading">Import results</h2>
          {results.map((row) => (
            <ImportResultCard key={row.item.id} row={row} />
          ))}
        </section>
      ) : null}
    </div>
  );
}
