// SPDX-License-Identifier: Apache-2.0
/** Drawer with staged team outbox cards and the admission audit: hashes, verdicts and scores only. */

import type { TeamOutboxItem } from '@ambrosio/schemas';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import {
  useAdmissionDecisions,
  useTeamOutbox,
  useWithdrawTeamOutboxItem,
} from '../../api/hooks/federation-v2';
import { queryKeys } from '../../api/query-keys';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent } from '../../components/ui/dialog';
import { EmptyState } from '../../components/ui/empty-state';
import { Skeleton } from '../../components/ui/skeleton';
import { Switch } from '../../components/ui/switch';
import { usePromoteWrite } from './use-promote-write';

export type TeamOutboxAndAdmissionDrawerProps = {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** Revision of the target brain the sign-off is checked against. */
  readonly baseRev: number;
};

function groupByScope(
  items: readonly TeamOutboxItem[],
): readonly (readonly [string, readonly TeamOutboxItem[]])[] {
  const groups = new Map<string, TeamOutboxItem[]>();
  for (const item of items) {
    groups.set(item.scope, [...(groups.get(item.scope) ?? []), item]);
  }
  return [...groups.entries()];
}

export function TeamOutboxAndAdmissionDrawer({
  open,
  onOpenChange,
  baseRev,
}: TeamOutboxAndAdmissionDrawerProps): React.JSX.Element {
  const queryClient = useQueryClient();
  const outbox = useTeamOutbox({ status: 'pending', limit: 50 });
  const decisions = useAdmissionDecisions({ limit: 50 });
  const withdraw = useWithdrawTeamOutboxItem();
  const promote = usePromoteWrite();
  const [ephemeral, setEphemeral] = useState(false);

  const close = (next: boolean): void => {
    if (!next && ephemeral) {
      void queryClient.removeQueries({ queryKey: queryKeys.federation.all });
    }
    onOpenChange(next);
  };

  const groups = groupByScope(outbox.data?.items ?? []);
  const rows = decisions.data?.items ?? [];

  return (
    <>
      <Dialog open={open} onOpenChange={close}>
        <DialogContent
          title="Team outbox and admission"
          description="Staged items wait for your sign-off. Admission rows show hashes and verdicts only."
          testId="admission-drawer"
        >
          <div className="stack" data-gap="4">
            <Switch
              label="Ephemeral session"
              checked={ephemeral}
              onCheckedChange={setEphemeral}
              data-testid="admission-ephemeral"
            />
            {ephemeral ? (
              <p className="muted" data-testid="admission-ephemeral-note">
                Nothing from this view is kept in the browser after you close it.
              </p>
            ) : null}
            <section aria-label="Staged outbox" className="stack" data-gap="2">
              <h2>Staged outbox</h2>
              {outbox.isLoading ? <Skeleton /> : null}
              {!outbox.isLoading && groups.length === 0 ? (
                <EmptyState title="Nothing staged" />
              ) : null}
              {groups.map(([scope, items]) => (
                <div
                  key={scope}
                  className="stack"
                  data-gap="2"
                  data-testid={`outbox-team-${scope}`}
                >
                  <h3>{scope}</h3>
                  {items.map((item) => {
                    return (
                      <article
                        key={item.id}
                        className="stack"
                        data-gap="1"
                        data-testid={`outbox-card-${item.id}`}
                      >
                        <strong>{item.unitKey}</strong>
                        <code data-testid={`outbox-hash-${item.id}`}>
                          {item.payloadHash ?? 'Payload hash not available'}
                        </code>
                        <div className="cluster" data-gap="2">
                          <Button
                            variant="primary"
                            size="sm"
                            data-testid={`outbox-signoff-${item.id}`}
                            disabled={item.payloadHash === undefined}
                            onClick={() => {
                              promote.requestPromote(item.scope, [item], baseRev);
                            }}
                          >
                            Sign off hash
                          </Button>
                          <Button
                            size="sm"
                            data-testid={`outbox-withdraw-${item.id}`}
                            onClick={() => {
                              withdraw.mutate(item.id);
                            }}
                          >
                            Withdraw
                          </Button>
                        </div>
                      </article>
                    );
                  })}
                </div>
              ))}
              {promote.error !== null ? <p role="alert">{promote.error}</p> : null}
            </section>
            <section aria-label="Admission audit" className="stack" data-gap="2">
              <h2>Admission audit</h2>
              {decisions.isLoading ? <Skeleton /> : null}
              <table data-testid="admission-table">
                <thead>
                  <tr>
                    <th scope="col">Candidate hash</th>
                    <th scope="col">Horizon</th>
                    <th scope="col">Stage 0</th>
                    <th scope="col">Category</th>
                    <th scope="col">Score</th>
                    <th scope="col">Decision</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.id} data-testid={`admission-row-${row.id}`}>
                      <td>
                        <code>{row.candidateSha256}</code>
                      </td>
                      <td>{row.horizon}</td>
                      <td>{row.stage0Verdict}</td>
                      <td>{row.contentCategory}</td>
                      <td>{row.score.toFixed(2)}</td>
                      <td>
                        <Badge tone={row.admitted ? 'success' : 'danger'}>
                          {row.admitted
                            ? 'admitted'
                            : `rejected${row.blockingStage === null ? '' : ` at stage ${row.blockingStage}`}`}
                        </Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          </div>
          {promote.dialog}
        </DialogContent>
      </Dialog>
    </>
  );
}
