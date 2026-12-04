// SPDX-License-Identifier: Apache-2.0
/** Federation: mounted brains, promotion outbox with the four gate results and approval-bound promotion. */

/* eslint-disable react-refresh/only-export-components -- exported helpers are part of the screen contract and are covered by its tests */

import type { TeamOutboxItem } from '@ambrosio/schemas';
import { useState } from 'react';

import { useBrainMounts, useBrainOutbox, useSyncBrainMount } from '../../api/hooks/federation-v2';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { EmptyState } from '../../components/ui/empty-state';
import { Input } from '../../components/ui/input';
import { Skeleton } from '../../components/ui/skeleton';
import { TeamOutboxAndAdmissionDrawer } from './team-outbox-and-admission-drawer';
import { usePromoteWrite } from './use-promote-write';

/** Gates in the order the promotion pipeline runs them. */
export const PROMOTION_GATES = [
  'restricted lineage',
  'secrets',
  'personal data',
  'local paths',
] as const;

export type GateState = 'passed' | 'failed' | 'not run';

export type GateResult = {
  readonly gate: (typeof PROMOTION_GATES)[number];
  readonly state: GateState;
};

/**
 * A blocked item failed the gate of its blocked stage; earlier gates passed and later ones did not
 * run. A promoted item passed every gate; a pending item has not been through any.
 */
export function gateResults(item: TeamOutboxItem): readonly GateResult[] {
  if (item.status === 'promoted') {
    return PROMOTION_GATES.map((gate) => ({ gate, state: 'passed' }));
  }
  if (item.status === 'blocked' && item.blockedStage !== null) {
    const failedIndex = Math.min(Math.max(item.blockedStage - 1, 0), PROMOTION_GATES.length - 1);
    return PROMOTION_GATES.map((gate, index) => ({
      gate,
      state: index < failedIndex ? 'passed' : index === failedIndex ? 'failed' : 'not run',
    }));
  }
  return PROMOTION_GATES.map((gate) => ({ gate, state: 'not run' }));
}

export function canPromote(item: TeamOutboxItem): boolean {
  return (
    item.status === 'pending' && item.payloadHash !== undefined && item.sourceScope !== undefined
  );
}

const CONFLICT_PATTERN = /conflict/i;

export function FederationPage(): React.JSX.Element {
  const mounts = useBrainMounts({ limit: 50 });
  const outbox = useBrainOutbox({ limit: 50 });
  const sync = useSyncBrainMount();
  const promote = usePromoteWrite();
  const [baseRev, setBaseRev] = useState('0');
  const [drawerOpen, setDrawerOpen] = useState(false);

  const parsedRev = Number(baseRev);
  const revValid = Number.isInteger(parsedRev) && parsedRev >= 0;
  const conflict = promote.blocked.some((entry) => CONFLICT_PATTERN.test(entry.reason));
  const items = outbox.data?.items ?? [];

  return (
    <div className="stack" data-gap="4" data-testid="federation-page">
      <div className="cluster" data-gap="3">
        <h1>Federation</h1>
        <Button
          data-testid="federation-open-drawer"
          onClick={() => {
            setDrawerOpen(true);
          }}
        >
          Team outbox and admission
        </Button>
      </div>
      {conflict ? (
        <div role="alert" className="banner" data-testid="federation-conflict">
          Another brain changed the same knowledge. Sync the mount and review before promoting
          again.
        </div>
      ) : null}
      {promote.error !== null ? (
        <p role="alert" data-testid="federation-error">
          {promote.error}
        </p>
      ) : null}
      <Card heading="Mounted brains" data-testid="federation-mounts">
        {mounts.isLoading ? <Skeleton /> : null}
        {mounts.isError ? <p role="alert">Mounts could not be loaded.</p> : null}
        {!mounts.isLoading && (mounts.data?.items.length ?? 0) === 0 ? (
          <EmptyState title="No brains mounted" />
        ) : null}
        <ul className="stack" data-gap="2">
          {(mounts.data?.items ?? []).map((mount) => (
            <li
              key={mount.id}
              className="cluster"
              data-gap="2"
              data-testid={`federation-mount-${mount.id}`}
            >
              <strong>{mount.scope}</strong>
              <Badge>{mount.mode}</Badge>
              <span data-testid={`federation-sync-${mount.id}`}>
                {mount.lastSyncAt === null ? 'Never synced' : `Last sync ${mount.lastSyncAt}`}
              </span>
              <Button
                size="sm"
                data-testid={`federation-sync-button-${mount.id}`}
                loading={sync.isPending && sync.variables === mount.id}
                onClick={() => {
                  sync.mutate(mount.id);
                }}
              >
                Sync now
              </Button>
            </li>
          ))}
        </ul>
      </Card>
      <Card heading="Promotion outbox" data-testid="federation-outbox">
        <label className="cluster" data-gap="2">
          <span className="field-label">Target brain revision</span>
          <Input
            type="number"
            min={0}
            data-testid="federation-base-rev"
            value={baseRev}
            onChange={(event) => {
              setBaseRev(event.target.value);
            }}
          />
        </label>
        {outbox.isLoading ? <Skeleton /> : null}
        {!outbox.isLoading && items.length === 0 ? <EmptyState title="Nothing staged" /> : null}
        {items.map((item) => {
          const gates = gateResults(item);
          const allowed = canPromote(item) && revValid;
          return (
            <Card
              key={item.id}
              as="article"
              heading={item.unitKey}
              data-testid={`federation-promotion-${item.id}`}
            >
              <div className="cluster" data-gap="2">
                <Badge>{item.scope}</Badge>
                <Badge tone={item.status === 'blocked' ? 'danger' : 'info'}>{item.status}</Badge>
                {item.blockedStage !== null ? (
                  <Badge tone="danger">Blocked at stage {item.blockedStage}</Badge>
                ) : null}
              </div>
              <ul className="cluster" data-gap="2" aria-label="Promotion gates">
                {gates.map((result) => (
                  <li
                    key={result.gate}
                    data-testid={`federation-gate-${item.id}-${result.gate.replace(' ', '-')}`}
                  >
                    <Badge
                      tone={
                        result.state === 'passed'
                          ? 'success'
                          : result.state === 'failed'
                            ? 'danger'
                            : 'info'
                      }
                    >
                      {result.gate}: {result.state}
                    </Badge>
                  </li>
                ))}
              </ul>
              <Button
                variant="primary"
                size="sm"
                data-testid={`federation-promote-${item.id}`}
                disabled={!allowed}
                onClick={() => {
                  promote.requestPromote(item.scope, [item], parsedRev);
                }}
              >
                Promote
              </Button>
            </Card>
          );
        })}
        {promote.blocked.length > 0 ? (
          <ul data-testid="federation-blocked">
            {promote.blocked.map((entry) => (
              <li key={`${entry.item}-${entry.stage}`}>
                {entry.item} blocked at stage {entry.stage}: {entry.reason}
              </li>
            ))}
          </ul>
        ) : null}
      </Card>
      <TeamOutboxAndAdmissionDrawer
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        baseRev={revValid ? parsedRev : 0}
      />
      {promote.dialog}
    </div>
  );
}
