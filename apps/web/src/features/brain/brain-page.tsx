// SPDX-License-Identifier: Apache-2.0
/** Brain search: units with tier, classification and provenance badges. */

import type { KnowledgeUnit, KuStatus } from '@ambrosio/schemas';
import { KU_STATUSES } from '@ambrosio/schemas';
import { useState } from 'react';
import { Link } from 'react-router';

import { useUnits } from '../../api/hooks/knowledge';
import { Badge } from '../../components/ui/badge';
import { EmptyState } from '../../components/ui/empty-state';
import { Input } from '../../components/ui/input';
import { Skeleton } from '../../components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../components/ui/tabs';
import { useWorkspacePath } from '../../lib/workspace-path';
import { DreamRunnerBar } from './dream-runner-bar';
import { UNIT_TIERS, readUnitMeta, type UnitTier } from './knowledge-fields';
import { MaintenancePanel } from './maintenance-panel';

type TierFilter = UnitTier | 'any';

function ResultRow({ unit }: { readonly unit: KnowledgeUnit }): React.JSX.Element {
  const workspacePath = useWorkspacePath();
  const meta = readUnitMeta(unit);
  const restricted = meta.restricted;
  return (
    <li className="work-row stack" data-gap="2" data-testid={`brain-result-${unit.key}`}>
      <div className="cluster" data-gap="2">
        {meta.tier !== undefined ? <Badge tone="accent">{meta.tier}</Badge> : null}
        <Badge tone={restricted ? 'danger' : 'neutral'}>{meta.classification}</Badge>
        {meta.mountScope !== undefined ? (
          <Badge tone="info" data-testid={`brain-provenance-${unit.key}`}>
            {`[BRAIN: ${meta.mountScope}]`}
          </Badge>
        ) : null}
        <Link to={workspacePath(`brain/units/${encodeURIComponent(unit.key)}`)} className="mono">
          {unit.key}
        </Link>
      </div>
      {restricted ? (
        <p className="muted">restricted</p>
      ) : (
        <p data-testid={`brain-result-statement-${unit.key}`}>{unit.statement}</p>
      )}
    </li>
  );
}

export function BrainPage(): React.JSX.Element {
  const workspacePath = useWorkspacePath();
  const [text, setText] = useState('');
  const [status, setStatus] = useState<KuStatus | 'any'>('any');
  const [scope, setScope] = useState('');
  const [flavour, setFlavour] = useState('');
  const [tier, setTier] = useState<TierFilter>('any');

  const query = useUnits({
    limit: 50,
    ...(text.trim().length > 0 ? { q: text.trim() } : {}),
    ...(status !== 'any' ? { status } : {}),
    ...(scope.trim().length > 0 ? { scope: scope.trim() } : {}),
    ...(flavour.trim().length > 0 ? { flavour: flavour.trim() } : {}),
  });
  const units = (query.data?.pages.flatMap((page) => page.items) ?? []).filter(
    (unit) => tier === 'any' || readUnitMeta(unit).tier === tier,
  );

  return (
    <div className="stack" data-gap="6" data-testid="brain-page">
      <DreamRunnerBar />
      <Tabs defaultValue="search">
        <TabsList>
          <TabsTrigger value="search" testId="brain-tab-search">
            Search
          </TabsTrigger>
          <TabsTrigger value="maintenance" testId="brain-tab-maintenance">
            Maintenance
          </TabsTrigger>
          <Link
            className="btn"
            data-variant="ghost"
            data-size="sm"
            data-testid="brain-tab-proposals"
            to={workspacePath('brain/proposals')}
          >
            Proposals
          </Link>
        </TabsList>
        <TabsContent value="search">
          <div className="cluster" data-gap="3">
            <Input
              type="search"
              aria-label="Search the brain"
              placeholder="Search units"
              data-testid="brain-search"
              value={text}
              onChange={(event) => {
                setText(event.target.value);
              }}
            />
            <label className="cluster" data-gap="2">
              <span className="field-label">Tier</span>
              <select
                className="input"
                data-testid="brain-facet-tier"
                value={tier}
                onChange={(event) => {
                  setTier(event.target.value as TierFilter);
                }}
              >
                <option value="any">Any</option>
                {UNIT_TIERS.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
            <label className="cluster" data-gap="2">
              <span className="field-label">Status</span>
              <select
                className="input"
                data-testid="brain-facet-status"
                value={status}
                onChange={(event) => {
                  setStatus(event.target.value as KuStatus | 'any');
                }}
              >
                <option value="any">Any</option>
                {KU_STATUSES.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
            <Input
              aria-label="Scope"
              placeholder="Scope"
              data-testid="brain-facet-scope"
              value={scope}
              onChange={(event) => {
                setScope(event.target.value);
              }}
            />
            <Input
              aria-label="Kind"
              placeholder="Flavour"
              data-testid="brain-facet-flavour"
              value={flavour}
              onChange={(event) => {
                setFlavour(event.target.value);
              }}
            />
          </div>
          {query.isLoading ? (
            <Skeleton />
          ) : query.isError ? (
            <p role="alert">Units could not be loaded.</p>
          ) : units.length === 0 ? (
            <EmptyState title="No results" description="Try a different search or facet." />
          ) : (
            <ul className="work-list stack" data-gap="2" data-testid="brain-results">
              {units.map((unit) => (
                <ResultRow key={unit.key} unit={unit} />
              ))}
            </ul>
          )}
        </TabsContent>
        <TabsContent value="maintenance">
          <MaintenancePanel />
        </TabsContent>
      </Tabs>
    </div>
  );
}
