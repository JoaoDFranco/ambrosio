// SPDX-License-Identifier: Apache-2.0
/** Ecosystem: scan the tooling footprint, record decisions, apply with approval, restore with audit. */

import { isToggleModeOn, ECOSYSTEM_DECISIONS, type EcosystemDecision } from '@ambrosio/schemas';
import type { EcosystemManifestEntry } from '@ambrosio/schemas';
import { useState } from 'react';

import { isApiError } from '../../api/errors';
import {
  useApplyEcosystem,
  useDecideEcosystemItems,
  useEcosystemScan,
  useRestoreEcosystem,
  useStartEcosystemScan,
  useToggles,
} from '../../api/hooks/platform';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { DataTable, type DataTableColumn } from '../../components/ui/data-table';
import { Dialog, DialogContent, DialogFooter } from '../../components/ui/dialog';
import { Field } from '../../components/ui/field';
import { Input } from '../../components/ui/input';
import { Select } from '../../components/ui/select';
import { useApprovedWrite } from '../catalogue/approved-write';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isDecision(value: string): value is EcosystemDecision {
  return (ECOSYSTEM_DECISIONS as readonly string[]).includes(value);
}

function problemTitle(error: unknown, fallback: string): string {
  return isApiError(error) ? error.title : fallback;
}

/** Scans, records decisions, applies them through an approval and restores archives. */
export function EcosystemPage(): React.JSX.Element {
  const toggles = useToggles();
  const startScan = useStartEcosystemScan();
  const [scanId, setScanId] = useState<string | undefined>(undefined);
  const scan = useEcosystemScan(scanId);
  const decide = useDecideEcosystemItems();
  const apply = useApplyEcosystem();
  const restore = useRestoreEcosystem();
  const approved = useApprovedWrite();
  const [archives, setArchives] = useState<readonly string[]>([]);
  const [restoreDate, setRestoreDate] = useState<string | null>(null);
  const [manualDate, setManualDate] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  const applyEnabled = (toggles.data?.items ?? []).some(
    (item) => item.key === 'ecosystem.apply' && isToggleModeOn(item.mode),
  );
  const entries = scan.data?.entries ?? [];
  const decided = entries.flatMap((entry) =>
    entry.decision === null ? [] : [{ path: entry.path, decision: entry.decision }],
  );

  const columns: readonly DataTableColumn<EcosystemManifestEntry>[] = [
    { id: 'path', header: 'Path', cell: (row) => row.path, sortValue: (row) => row.path },
    { id: 'kind', header: 'Kind', cell: (row) => row.kind, sortValue: (row) => row.kind },
    { id: 'tool', header: 'Tool', cell: (row) => row.tool, sortValue: (row) => row.tool },
    {
      id: 'tokens',
      header: 'Always-on tokens',
      cell: (row) => row.alwaysOnTokens,
      sortValue: (row) => row.alwaysOnTokens,
    },
    {
      id: 'duplicate',
      header: 'Duplicate group',
      cell: (row) => row.duplicateGroup ?? '—',
      sortValue: (row) => row.duplicateGroup ?? '',
    },
    {
      id: 'decision',
      header: 'Decision',
      cell: (row) => (
        <Select
          label={`Decision for ${row.path}`}
          value={row.decision ?? ''}
          placeholder="Undecided"
          options={ECOSYSTEM_DECISIONS.map((value) => ({ value, label: value }))}
          onValueChange={(value) => {
            if (scanId !== undefined && isDecision(value)) {
              decide.mutate({ scanId, decisions: [{ path: row.path, decision: value }] });
            }
          }}
          data-testid={`ecosystem-decision-${row.path}`}
        />
      ),
    },
  ];

  const runScan = (): void => {
    setNotice(null);
    startScan.mutate(
      {},
      {
        onSuccess: (response) => {
          setScanId(response.id);
        },
        onError: (error) => {
          setNotice(problemTitle(error, 'The scan could not be started.'));
        },
      },
    );
  };

  const requestApply = (): void => {
    if (scanId === undefined) {
      return;
    }
    approved.request({
      action: 'ecosystem.apply',
      destination: 'ecosystem',
      summary: `Apply ${decided.length} recorded decisions; moved files go to the archive.`,
      payload: { scanId, decisions: decided },
      run: async (approvalId) => {
        const response = await apply.mutateAsync({ approvalId });
        setArchives((previous) =>
          previous.includes(response.archiveDate) ? previous : [...previous, response.archiveDate],
        );
        setNotice(`Applied ${response.applied} changes; archived on ${response.archiveDate}.`);
        return response;
      },
    });
  };

  const confirmRestore = (): void => {
    if (restoreDate === null) {
      return;
    }
    const date = restoreDate;
    restore.mutate(
      { date },
      {
        onSuccess: (response) => {
          setNotice(`Restored ${response.applied} files from the ${date} archive.`);
          setRestoreDate(null);
        },
        onError: (error) => {
          setNotice(problemTitle(error, 'The archive could not be restored.'));
          setRestoreDate(null);
        },
      },
    );
  };

  return (
    <div className="stack" data-gap="6" data-testid="ecosystem-page">
      <h1>Ecosystem</h1>
      <Card heading="Scan">
        <div className="cluster" data-gap="3" data-wrap="true">
          <Button
            type="button"
            variant="primary"
            disabled={startScan.isPending}
            data-testid="ecosystem-scan"
            onClick={runScan}
          >
            Scan
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={!applyEnabled || decided.length === 0}
            data-testid="ecosystem-apply"
            onClick={requestApply}
          >
            Apply decisions
          </Button>
          {!applyEnabled ? <Badge tone="neutral">Apply is turned off in settings</Badge> : null}
        </div>
        {notice !== null ? <p role="status">{notice}</p> : null}
        {approved.error !== null ? <p role="alert">{approved.error}</p> : null}
      </Card>

      {scan.data !== undefined ? (
        <Card heading="Findings" data-testid="ecosystem-findings">
          <DataTable
            caption="Ecosystem findings"
            columns={columns}
            rows={entries}
            getRowId={(row) => row.path}
            testId="ecosystem-findings-table"
            empty={<p className="muted">Nothing found.</p>}
          />
        </Card>
      ) : null}

      <Card heading="Restore an archive" data-testid="ecosystem-restore">
        <p className="muted">
          Restoring needs no approval. It moves archived files back and is recorded in the audit
          log.
        </p>
        <ul className="stack" data-gap="2">
          {archives.map((date) => (
            <li key={date} className="cluster" data-gap="3">
              <span>{date}</span>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid={`ecosystem-restore-${date}`}
                onClick={() => {
                  setRestoreDate(date);
                }}
              >
                Restore
              </Button>
            </li>
          ))}
        </ul>
        <div className="cluster" data-gap="3" data-wrap="true">
          <Field label="Archive date" hint="YYYY-MM-DD">
            <Input
              value={manualDate}
              onChange={(event) => {
                setManualDate(event.target.value);
              }}
              data-testid="ecosystem-restore-date"
            />
          </Field>
          <Button
            type="button"
            variant="secondary"
            disabled={!ISO_DATE.test(manualDate)}
            data-testid="ecosystem-restore-manual"
            onClick={() => {
              setRestoreDate(manualDate);
            }}
          >
            Restore date
          </Button>
        </div>
      </Card>

      <Dialog
        open={restoreDate !== null}
        onOpenChange={(open) => {
          if (!open) {
            setRestoreDate(null);
          }
        }}
      >
        <DialogContent
          title="Restore archive"
          description={`Restore the archive from ${restoreDate ?? ''}. The restore is recorded in the audit log.`}
          testId="ecosystem-restore-dialog"
        >
          <DialogFooter>
            <Button
              type="button"
              onClick={() => {
                setRestoreDate(null);
              }}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="primary"
              disabled={restore.isPending}
              data-testid="ecosystem-restore-confirm"
              onClick={confirmRestore}
            >
              Restore
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {approved.dialog}
    </div>
  );
}
