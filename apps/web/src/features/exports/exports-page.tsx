// SPDX-License-Identifier: Apache-2.0
/** Exports: classification-capped exports with approval-gated confidential content, plus backups. */

import { assertNever } from '@ambrosio/kernel';
import {
  BAG_LAYERS,
  CLASSIFICATIONS,
  isToggleModeOn,
  type BagLayer,
  type Classification,
} from '@ambrosio/schemas';
import { useState } from 'react';

import { isApiError } from '../../api/errors';
import {
  useBackups,
  useCreateBackup,
  useCreateExport,
  useExports,
  useToggles,
} from '../../api/hooks/platform';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { Field } from '../../components/ui/field';
import { Input } from '../../components/ui/input';
import { Select } from '../../components/ui/select';
import { copyTextToClipboard } from '../../lib/clipboard';
import { useApprovedWrite } from '../catalogue/approved-write';

type ExportableClassification = Exclude<Classification, 'restricted'>;

/** Restricted content is never exportable, so it is not an option. */
export const EXPORT_CEILINGS: readonly ExportableClassification[] = CLASSIFICATIONS.filter(
  (value): value is ExportableClassification => value !== 'restricted',
);

function isCeiling(value: string): value is ExportableClassification {
  return (EXPORT_CEILINGS as readonly string[]).includes(value);
}

function isLayer(value: string): value is BagLayer {
  return (BAG_LAYERS as readonly string[]).includes(value);
}

function ceilingLabel(ceiling: ExportableClassification): string {
  switch (ceiling) {
    case 'public':
      return 'Public only';
    case 'internal':
      return 'Up to internal';
    case 'confidential':
      return 'Up to confidential (needs approval)';
    default:
      return assertNever(ceiling);
  }
}

function problemTitle(error: unknown, fallback: string): string {
  return isApiError(error) ? error.title : fallback;
}

/** Creates exports and workspace backups. */
export function ExportsPage(): React.JSX.Element {
  const toggles = useToggles();
  const createExport = useCreateExport();
  const exportsList = useExports();
  const backups = useBackups();
  const createBackup = useCreateBackup();
  const approved = useApprovedWrite();
  const [kind, setKind] = useState('knowledge');
  const [ceiling, setCeiling] = useState<ExportableClassification>('public');
  const [visibility, setVisibility] = useState<BagLayer>('public');
  const [notice, setNotice] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const confidentialAllowed = (toggles.data?.items ?? []).some(
    (item) => item.key === 'export.allowConfidential' && isToggleModeOn(item.mode),
  );
  const needsApproval = ceiling === 'confidential';
  const blocked = needsApproval && !confidentialAllowed;

  const request = { kind: kind.trim(), targetVisibility: visibility } as const;
  const filter = { classificationCeiling: ceiling };

  const submit = (): void => {
    setNotice(null);
    if (needsApproval) {
      approved.request({
        action: 'export.confidential',
        destination: 'export',
        summary: `Export ${request.kind} content up to confidential for ${visibility} visibility.`,
        payload: { ...request, classificationCeiling: ceiling },
        run: async (approvalId) => {
          const response = await createExport.mutateAsync({ ...request, filter, approvalId });
          setNotice(`Export ${response.id} is ${response.status}.`);
          return response;
        },
      });
      return;
    }
    createExport.mutate(
      { ...request, filter },
      {
        onSuccess: (response) => {
          setNotice(`Export ${response.id} is ${response.status}.`);
        },
        onError: (error) => {
          setNotice(problemTitle(error, 'The export could not be created.'));
        },
      },
    );
  };

  const exportRows = (exportsList.data?.pages ?? []).flatMap((page) => page.items);
  const backupRows = (backups.data?.pages ?? []).flatMap((page) => page.items);

  return (
    <div className="stack" data-gap="6" data-testid="exports-page">
      <h1>Exports</h1>
      <Card heading="New export" data-testid="export-form">
        <div className="stack" data-gap="3">
          <Field label="Kind">
            <Input
              value={kind}
              onChange={(event) => {
                setKind(event.target.value);
              }}
              data-testid="export-kind"
            />
          </Field>
          <Select
            label="Classification ceiling"
            value={ceiling}
            options={EXPORT_CEILINGS.map((value) => ({ value, label: ceilingLabel(value) }))}
            onValueChange={(value) => {
              if (isCeiling(value)) {
                setCeiling(value);
              }
            }}
            data-testid="export-ceiling"
          />
          <Select
            label="Target visibility"
            value={visibility}
            options={BAG_LAYERS.map((value) => ({ value, label: value }))}
            onValueChange={(value) => {
              if (isLayer(value)) {
                setVisibility(value);
              }
            }}
            data-testid="export-visibility"
          />
          {blocked ? (
            <p role="status" data-testid="export-confidential-off">
              Confidential exports are turned off. Enable export.allowConfidential in settings
              first.
            </p>
          ) : null}
          <p className="muted">Restricted content is never exported.</p>
          <div>
            <Button
              type="button"
              variant="primary"
              disabled={blocked || kind.trim().length === 0 || createExport.isPending}
              data-testid="export-create"
              onClick={submit}
            >
              {needsApproval ? 'Review and export' : 'Export'}
            </Button>
          </div>
          {notice !== null ? <p role="status">{notice}</p> : null}
          {approved.error !== null ? <p role="alert">{approved.error}</p> : null}
        </div>
      </Card>

      <Card heading="Recent exports" data-testid="export-list">
        {exportRows.length === 0 ? (
          <p className="muted">No exports yet.</p>
        ) : (
          <ul className="stack" data-gap="2">
            {exportRows.map((row) => (
              <li key={row.id} className="cluster" data-gap="3">
                <span>{row.kind}</span>
                <Badge tone="neutral">{row.status}</Badge>
                <span className="muted">{row.createdAt}</span>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card heading="Workspace backups" data-testid="backup-list">
        <div>
          <Button
            type="button"
            variant="secondary"
            disabled={createBackup.isPending}
            data-testid="backup-create"
            onClick={() => {
              createBackup.mutate({});
            }}
          >
            Create backup
          </Button>
        </div>
        {createBackup.isError ? (
          <p role="alert">{problemTitle(createBackup.error, 'The backup failed.')}</p>
        ) : null}
        {backupRows.length === 0 ? (
          <p className="muted">No backups yet.</p>
        ) : (
          <ul className="stack" data-gap="2">
            {backupRows.map((row) => (
              <li key={row.id} className="cluster" data-gap="3" data-wrap="true">
                <code>{row.path}</code>
                <span className="muted">{row.sizeBytes} bytes</span>
                <span className="muted">{row.createdAt}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid={`backup-copy-path-${row.id}`}
                  onClick={() => {
                    void copyTextToClipboard(row.path).then((ok) => {
                      setCopied(ok ? row.id : null);
                    });
                  }}
                >
                  Copy path
                </Button>
                {copied === row.id ? <span role="status">Copied</span> : null}
              </li>
            ))}
          </ul>
        )}
        <p className="muted">Backups are written to this machine; copy the path to retrieve one.</p>
      </Card>
      {approved.dialog}
    </div>
  );
}
