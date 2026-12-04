// SPDX-License-Identifier: Apache-2.0
/** Visual catalogue of agent packages: categories, trust and quarantine state, import and export. */

/* eslint-disable react-refresh/only-export-components -- pure helpers are exported for tests */

import { assertNever } from '@ambrosio/kernel';
import {
  EXPORT_AGENT_MODES,
  PACKAGE_CATEGORIES,
  type PackageCard,
  type PackageCategory,
  type PackageTrustState,
  STORAGE_SCOPES,
  type StorageScope,
} from '@ambrosio/schemas';
import {
  Cog,
  Combine,
  GraduationCap,
  Hammer,
  ListChecks,
  MessageSquare,
  Microscope,
  SearchCheck,
  ShieldCheck,
  Swords,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';

import { useExportAgent, useProposeAgent, useTrustAgent } from '../../api/hooks/blueprints';
import { useActivatePackage, useImportPackage, usePackages } from '../../api/hooks/packs';
import { Badge, type BadgeTone } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Card } from '../../components/ui/card';
import { DataTable, type DataTableColumn } from '../../components/ui/data-table';
import { EmptyState } from '../../components/ui/empty-state';
import { Input } from '../../components/ui/input';
import { useWorkspacePath } from '../../lib/workspace-path';
import { useApprovedWrite } from './approved-write';

type CategoryPresentation = {
  readonly slug: string;
  readonly icon: LucideIcon;
};

function presentCategory(category: PackageCategory): CategoryPresentation {
  switch (category) {
    case 'Implementer':
      return { slug: 'implementer', icon: Hammer };
    case 'Reviewer':
      return { slug: 'reviewer', icon: SearchCheck };
    case 'Planner':
      return { slug: 'planner', icon: ListChecks };
    case 'Investigator':
      return { slug: 'investigator', icon: Microscope };
    case 'Fixer':
      return { slug: 'fixer', icon: Wrench };
    case 'Debater/Refuter':
      return { slug: 'debater-refuter', icon: Swords };
    case 'Communicator':
      return { slug: 'communicator', icon: MessageSquare };
    case 'Verifier':
      return { slug: 'verifier', icon: ShieldCheck };
    case 'Teacher/Rubber-Duck':
      return { slug: 'teacher-rubber-duck', icon: GraduationCap };
    case 'Synthesizer/Curator':
      return { slug: 'synthesizer-curator', icon: Combine };
    case 'Automator':
      return { slug: 'automator', icon: Cog };
    default:
      return assertNever(category);
  }
}

export type QuarantineState = 'quarantined' | 'cleared' | 'rejected';

/** Maps the scan pipeline status to the three states shown in the console. */
export function quarantineStateOf(status: PackageCard['quarantineStatus']): QuarantineState {
  switch (status) {
    case 'quarantined':
    case 'scanning':
      return 'quarantined';
    case 'verified':
      return 'cleared';
    case 'blocked':
      return 'rejected';
    default:
      return assertNever(status);
  }
}

function quarantineTone(state: QuarantineState): BadgeTone {
  switch (state) {
    case 'quarantined':
      return 'warning';
    case 'cleared':
      return 'success';
    case 'rejected':
      return 'danger';
    default:
      return assertNever(state);
  }
}

function trustTone(trust: PackageTrustState): BadgeTone {
  switch (trust) {
    case 'trial':
      return 'warning';
    case 'trusted':
      return 'success';
    case 'disabled':
      return 'neutral';
    default:
      return assertNever(trust);
  }
}

const GIT_COMMIT_PATTERN = /^[0-9a-f]{40}$/;

/** True when the text is a full lowercase 40-character commit SHA. */
export function isPinnedCommit(text: string): boolean {
  return GIT_COMMIT_PATTERN.test(text.trim());
}

type ExportMode = (typeof EXPORT_AGENT_MODES)[number];

function exportModeLabel(mode: ExportMode): string {
  switch (mode) {
    case 'skill':
      return 'Skill only';
    case 'skill+team':
      return 'Skill + team bag';
    case 'skill+public':
      return 'Skill + public bag';
    default:
      return assertNever(mode);
  }
}

function exportModesFor(storageScope: StorageScope | undefined): readonly ExportMode[] {
  return storageScope === undefined || storageScope === 'external_sidecar'
    ? ['skill']
    : EXPORT_AGENT_MODES;
}

function blockReason(card: PackageCard): string | null {
  const state = quarantineStateOf(card.quarantineStatus);
  switch (state) {
    case 'cleared':
      return null;
    case 'quarantined':
      return 'Quarantined: the scan must pass before this package can be installed or activated.';
    case 'rejected': {
      const tier = card.scan?.failedTier;
      return tier === null || tier === undefined
        ? 'Rejected by the quarantine scan.'
        : `Rejected by the quarantine scan at tier ${tier}.`;
    }
    default:
      return assertNever(state);
  }
}

type Filters = {
  readonly category: string;
  readonly feature: string;
  readonly repo: string;
  readonly storageScope: string;
  readonly trust: string;
  readonly quarantine: string;
};

const NO_FILTERS: Filters = {
  category: '',
  feature: '',
  repo: '',
  storageScope: '',
  trust: '',
  quarantine: '',
};

function matches(card: PackageCard, filters: Filters): boolean {
  return (
    (filters.category === '' || card.category === filters.category) &&
    (filters.feature === '' || card.featureTags.includes(filters.feature)) &&
    (filters.repo === '' || card.repoTags.includes(filters.repo)) &&
    (filters.storageScope === '' || card.storageScope === filters.storageScope) &&
    (filters.trust === '' || card.trust === filters.trust) &&
    (filters.quarantine === '' || quarantineStateOf(card.quarantineStatus) === filters.quarantine)
  );
}

type FilterSelectProps = {
  readonly label: string;
  readonly testId: string;
  readonly value: string;
  readonly options: readonly string[];
  readonly onChange: (value: string) => void;
};

function FilterSelect({
  label,
  testId,
  value,
  options,
  onChange,
}: FilterSelectProps): React.JSX.Element {
  return (
    <label className="cluster" data-gap="2">
      <span className="field-label">{label}</span>
      <select
        className="input"
        data-testid={testId}
        value={value}
        onChange={(event) => {
          onChange(event.target.value);
        }}
      >
        <option value="">All</option>
        {options.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
    </label>
  );
}

function CategoryBadge({ category }: { readonly category: PackageCategory }): React.JSX.Element {
  const { slug, icon: Icon } = presentCategory(category);
  return (
    <span
      className="category-badge"
      data-category={slug}
      data-testid={`catalogue-category-${slug}`}
    >
      <Icon aria-hidden="true" focusable="false" size={14} />
      {category}
    </span>
  );
}

function ScanTiers({ card }: { readonly card: PackageCard }): React.JSX.Element | null {
  const scan = card.scan;
  if (scan === undefined) {
    return null;
  }
  const failed = scan.failedTier;
  const findings =
    scan.sarifSummary.critical +
    scan.sarifSummary.high +
    scan.sarifSummary.medium +
    scan.sarifSummary.low;
  return (
    <ul className="stack" data-gap="1" data-testid={`catalogue-tiers-${card.key}`}>
      <li data-state={failed === 1 ? 'failed' : 'passed'}>
        Tier 1 rules: {findings} findings ({scan.sarifSummary.critical} critical)
      </li>
      <li data-state={failed === 2 ? 'failed' : 'passed'}>
        Tier 2 token and dedup: {scan.tokenCount === null ? 'not run' : `${scan.tokenCount} tokens`}
        {scan.duplicateSimilarity === null
          ? ''
          : `, similarity ${scan.duplicateSimilarity.toFixed(2)}`}
      </li>
      <li data-state={failed === 3 ? 'failed' : 'passed'}>
        Tier 3 sandbox evaluation: {scan.lift === null ? 'not run' : `lift ${scan.lift}`}
      </li>
    </ul>
  );
}

type PackageActionsProps = {
  readonly card: PackageCard;
  readonly rationale: string;
  readonly onTrust: (card: PackageCard) => void;
  readonly onActivate: (card: PackageCard) => void;
  readonly onPropose: (card: PackageCard) => void;
  readonly onExport: (card: PackageCard, mode: ExportMode) => void;
};

function PackageActions({
  card,
  rationale,
  onTrust,
  onActivate,
  onPropose,
  onExport,
}: PackageActionsProps): React.JSX.Element {
  const reason = blockReason(card);
  const modes = exportModesFor(card.storageScope);
  const [mode, setMode] = useState<ExportMode>('skill');
  return (
    <div className="stack" data-gap="2">
      {reason !== null ? (
        <p className="muted" data-testid={`catalogue-block-reason-${card.key}`}>
          {reason}
        </p>
      ) : null}
      <div className="cluster" data-gap="2" data-wrap="true">
        <Button
          size="sm"
          data-testid={`catalogue-trust-${card.key}`}
          disabled={card.trust === 'trusted' || reason !== null}
          title={reason ?? undefined}
          onClick={() => {
            onTrust(card);
          }}
        >
          Trust
        </Button>
        <Button
          size="sm"
          variant="primary"
          data-testid={`catalogue-activate-${card.key}`}
          disabled={reason !== null}
          title={reason ?? undefined}
          onClick={() => {
            onActivate(card);
          }}
        >
          Activate
        </Button>
        <Button
          size="sm"
          data-testid={`catalogue-propose-${card.key}`}
          disabled={rationale.trim().length === 0}
          onClick={() => {
            onPropose(card);
          }}
        >
          Propose to catalogue
        </Button>
      </div>
      <div className="cluster" data-gap="2">
        <select
          className="input"
          aria-label={`Export mode for ${card.key}`}
          data-testid={`catalogue-export-${card.key}`}
          value={mode}
          onChange={(event) => {
            setMode(event.target.value as ExportMode);
          }}
        >
          {modes.map((option) => (
            <option key={option} value={option}>
              {exportModeLabel(option)}
            </option>
          ))}
        </select>
        <Button
          size="sm"
          data-testid={`catalogue-export-run-${card.key}`}
          onClick={() => {
            onExport(card, mode);
          }}
        >
          Export
        </Button>
      </div>
    </div>
  );
}

type PackageBadgesProps = { readonly card: PackageCard };

function PackageBadges({ card }: PackageBadgesProps): React.JSX.Element {
  const state = quarantineStateOf(card.quarantineStatus);
  return (
    <div className="cluster" data-gap="2" data-wrap="true">
      <CategoryBadge category={card.category} />
      {card.trust !== undefined ? (
        <Badge tone={trustTone(card.trust)} data-testid={`catalogue-trust-state-${card.key}`}>
          {card.trust}
        </Badge>
      ) : null}
      <Badge tone={quarantineTone(state)} data-testid={`catalogue-quarantine-${card.key}`}>
        {state}
      </Badge>
      {card.storageScope === 'external_sidecar' ? (
        <Badge tone="info" data-testid={`catalogue-sidecar-${card.key}`}>
          sidecar
        </Badge>
      ) : null}
    </div>
  );
}

type ImportFormProps = {
  readonly onSubmitted: (message: string) => void;
};

type ImportKind = 'path' | 'archive' | 'git';

function ImportForm({ onSubmitted }: ImportFormProps): React.JSX.Element {
  const importPackage = useImportPackage();
  const [kind, setKind] = useState<ImportKind>('path');
  const [ref, setRef] = useState('');
  const [commit, setCommit] = useState('');
  const [error, setError] = useState<string | null>(null);

  const submit = (): void => {
    setError(null);
    const trimmedRef = ref.trim();
    if (trimmedRef.length === 0) {
      setError('Enter a location to import from.');
      return;
    }
    if (kind === 'git' && !isPinnedCommit(commit)) {
      setError('A git import needs a pinned 40-character commit SHA.');
      return;
    }
    const source =
      kind === 'git' ? { kind, ref: trimmedRef, commit: commit.trim() } : { kind, ref: trimmedRef };
    void importPackage
      .mutateAsync({ source })
      .then((response) => {
        onSubmitted(
          `Staged ${response.staged.length} in quarantine, rejected ${response.rejected.length}.`,
        );
        setRef('');
        setCommit('');
      })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : 'The import failed.');
      });
  };

  return (
    <section className="stack" data-gap="3" data-testid="catalogue-import" aria-label="Import">
      <h2>Import a package</h2>
      <div className="cluster" data-gap="3" data-wrap="true">
        <label className="cluster" data-gap="2">
          <span className="field-label">Source</span>
          <select
            className="input"
            data-testid="catalogue-import-kind"
            value={kind}
            onChange={(event) => {
              setKind(event.target.value as ImportKind);
              setError(null);
            }}
          >
            <option value="path">Folder</option>
            <option value="archive">Archive file</option>
            <option value="git">Git URL</option>
          </select>
        </label>
        <label className="cluster" data-gap="2">
          <span className="field-label">{kind === 'git' ? 'Git URL' : 'Location'}</span>
          <Input
            data-testid="catalogue-import-ref"
            value={ref}
            onChange={(event) => {
              setRef(event.target.value);
            }}
          />
        </label>
        {kind === 'git' ? (
          <label className="cluster" data-gap="2">
            <span className="field-label">Pinned commit SHA</span>
            <Input
              data-testid="catalogue-import-commit"
              value={commit}
              onChange={(event) => {
                setCommit(event.target.value);
              }}
            />
          </label>
        ) : null}
        <Button
          variant="primary"
          size="sm"
          data-testid="catalogue-import-submit"
          loading={importPackage.isPending}
          onClick={submit}
        >
          Import
        </Button>
      </div>
      <p className="muted">Imported packages stay in quarantine until the scan clears them.</p>
      {error !== null ? (
        <p role="alert" data-testid="catalogue-import-error">
          {error}
        </p>
      ) : null}
    </section>
  );
}

export function VisualCataloguePage(): React.JSX.Element {
  const workspacePath = useWorkspacePath();
  const packages = usePackages();
  const trustAgent = useTrustAgent();
  const activate = useActivatePackage();
  const propose = useProposeAgent();
  const exportAgent = useExportAgent();
  const approved = useApprovedWrite();
  const [view, setView] = useState<'grid' | 'table'>('grid');
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [rationale, setRationale] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  const cards = useMemo(
    () => (packages.data?.pages ?? []).flatMap((page) => page.items),
    [packages.data],
  );
  const visible = useMemo(() => cards.filter((card) => matches(card, filters)), [cards, filters]);
  const featureTags = useMemo(
    () => [...new Set(cards.flatMap((card) => card.featureTags))].sort(),
    [cards],
  );
  const repoTags = useMemo(
    () => [...new Set(cards.flatMap((card) => card.repoTags))].sort(),
    [cards],
  );

  const setFilter = (name: keyof Filters, value: string): void => {
    setFilters((previous) => ({ ...previous, [name]: value }));
  };

  const handleTrust = (card: PackageCard): void => {
    approved.request({
      action: 'agent.trust',
      destination: `${card.key}@${card.version}`,
      summary: `Trust ${card.key} at exactly version ${card.version}.`,
      payload: { key: card.key, version: card.version },
      run: (approvalId) =>
        trustAgent.mutateAsync({ key: card.key, version: card.version, approvalId }),
    });
  };

  const handleActivate = (card: PackageCard): void => {
    approved.request({
      action: 'package.activate',
      destination: `${card.key}@${card.version}`,
      summary: `Activate ${card.key} ${card.version}. Install scripts run in the sandbox only if the version is trusted.`,
      payload: { key: card.key, version: card.version },
      run: (approvalId) =>
        activate.mutateAsync({ key: card.key, version: card.version, approvalId }),
    });
  };

  const handlePropose = (card: PackageCard): void => {
    const text = rationale.trim();
    approved.request({
      action: 'catalogue.propose',
      destination: `${card.key}@${card.version}`,
      summary: `Propose ${card.key} ${card.version} to the catalogue.`,
      payload: { agentKey: card.key, rationale: text },
      run: (approvalId) => propose.mutateAsync({ key: card.key, rationale: text, approvalId }),
    });
  };

  const handleExport = (card: PackageCard, mode: ExportMode): void => {
    setNotice(null);
    void exportAgent
      .mutateAsync({ key: card.key, mode })
      .then((response) => {
        setNotice(`Exported ${card.key} to ${response.path}.`);
      })
      .catch((cause: unknown) => {
        setNotice(cause instanceof Error ? cause.message : 'The export failed.');
      });
  };

  const actions = (card: PackageCard): React.JSX.Element => (
    <PackageActions
      card={card}
      rationale={rationale}
      onTrust={handleTrust}
      onActivate={handleActivate}
      onPropose={handlePropose}
      onExport={handleExport}
    />
  );

  const columns: readonly DataTableColumn<PackageCard>[] = [
    {
      id: 'name',
      header: 'Package',
      cell: (card) => (
        <Link to={workspacePath(`agents/${encodeURIComponent(card.key)}`)}>{card.key}</Link>
      ),
      sortValue: (card) => card.key,
    },
    { id: 'version', header: 'Version', cell: (card) => card.version },
    { id: 'state', header: 'State', cell: (card) => <PackageBadges card={card} /> },
    { id: 'actions', header: 'Actions', cell: actions },
  ];

  return (
    <div className="stack" data-gap="6" data-testid="catalogue-page">
      <header className="cluster" data-gap="4" data-wrap="true">
        <h1>Catalogue</h1>
        <div className="cluster" data-gap="2" data-testid="catalogue-view-toggle" role="group">
          <Button
            size="sm"
            data-testid="catalogue-view-grid"
            aria-pressed={view === 'grid'}
            onClick={() => {
              setView('grid');
            }}
          >
            Grid
          </Button>
          <Button
            size="sm"
            data-testid="catalogue-view-table"
            aria-pressed={view === 'table'}
            onClick={() => {
              setView('table');
            }}
          >
            Table
          </Button>
        </div>
      </header>

      <ImportForm onSubmitted={setNotice} />

      <section className="stack" data-gap="3" aria-label="Filters">
        <div className="cluster" data-gap="3" data-wrap="true">
          <FilterSelect
            label="Category"
            testId="catalogue-filter-category"
            value={filters.category}
            options={PACKAGE_CATEGORIES}
            onChange={(value) => {
              setFilter('category', value);
            }}
          />
          <FilterSelect
            label="Feature"
            testId="catalogue-filter-feature"
            value={filters.feature}
            options={featureTags}
            onChange={(value) => {
              setFilter('feature', value);
            }}
          />
          <FilterSelect
            label="Repo"
            testId="catalogue-filter-repo"
            value={filters.repo}
            options={repoTags}
            onChange={(value) => {
              setFilter('repo', value);
            }}
          />
          <FilterSelect
            label="Storage"
            testId="catalogue-filter-storage"
            value={filters.storageScope}
            options={STORAGE_SCOPES}
            onChange={(value) => {
              setFilter('storageScope', value);
            }}
          />
          <FilterSelect
            label="Trust"
            testId="catalogue-filter-trust"
            value={filters.trust}
            options={['trial', 'trusted', 'disabled']}
            onChange={(value) => {
              setFilter('trust', value);
            }}
          />
          <FilterSelect
            label="Quarantine"
            testId="catalogue-filter-quarantine"
            value={filters.quarantine}
            options={['quarantined', 'cleared', 'rejected']}
            onChange={(value) => {
              setFilter('quarantine', value);
            }}
          />
        </div>
        <label className="cluster" data-gap="2">
          <span className="field-label">Rationale for catalogue proposals</span>
          <Input
            data-testid="catalogue-propose-rationale"
            value={rationale}
            onChange={(event) => {
              setRationale(event.target.value);
            }}
          />
        </label>
      </section>

      {notice !== null ? (
        <p role="status" data-testid="catalogue-notice">
          {notice}
        </p>
      ) : null}
      {approved.error !== null ? (
        <p role="alert" data-testid="catalogue-error">
          {approved.error}
        </p>
      ) : null}
      {packages.isError ? (
        <p role="alert" data-testid="catalogue-load-error">
          The catalogue could not be loaded.
        </p>
      ) : null}

      {!packages.isLoading && visible.length === 0 ? (
        <EmptyState
          title="No packages match"
          description="Import a package or clear the filters."
          testId="catalogue-empty"
        />
      ) : null}

      {view === 'grid' ? (
        <div className="catalogue-grid" data-testid="catalogue-grid">
          {visible.map((card) => (
            <Card
              as="article"
              key={`${card.key}@${card.version}`}
              data-testid={`catalogue-card-${card.key}`}
            >
              <div className="stack" data-gap="3">
                <header className="cluster" data-gap="2" data-wrap="true">
                  <Link to={workspacePath(`agents/${encodeURIComponent(card.key)}`)}>
                    <strong>{card.key}</strong>
                  </Link>
                  <span className="muted">v{card.version}</span>
                </header>
                <p>{card.description}</p>
                <PackageBadges card={card} />
                <ScanTiers card={card} />
                {actions(card)}
              </div>
            </Card>
          ))}
        </div>
      ) : (
        <DataTable
          caption="Agent packages"
          testId="catalogue-table"
          columns={columns}
          rows={visible}
          getRowId={(card) => `${card.key}@${card.version}`}
        />
      )}
      {packages.hasNextPage === true ? (
        <Button
          data-testid="catalogue-load-more"
          loading={packages.isFetchingNextPage}
          onClick={() => {
            void packages.fetchNextPage();
          }}
        >
          Load more
        </Button>
      ) : null}
      {approved.dialog}
    </div>
  );
}
