// SPDX-License-Identifier: Apache-2.0
/** Read-only maintenance reports: stale units, retirement candidates, duplicates and index health. */

import { Link } from 'react-router';

import { useMaintenanceReports } from '../../api/hooks/knowledge';
import { EmptyState } from '../../components/ui/empty-state';
import { Skeleton } from '../../components/ui/skeleton';
import { useWorkspacePath } from '../../lib/workspace-path';

type ReportRow = {
  readonly id: string;
  readonly kind: string;
  readonly createdAt: string;
};

type Section = {
  readonly key: string;
  readonly title: string;
  readonly matches: (kind: string) => boolean;
};

const SECTIONS: readonly Section[] = [
  { key: 'stale', title: 'Stale units', matches: (kind) => /stale/i.test(kind) },
  {
    key: 'retirement',
    title: 'Retirement candidates',
    matches: (kind) => /retire|retirement|deprecat/i.test(kind),
  },
  { key: 'duplicates', title: 'Duplicate clusters', matches: (kind) => /dup/i.test(kind) },
  { key: 'index', title: 'Index health', matches: (kind) => /index/i.test(kind) },
];

const OTHER_KEY = 'other';

function sectionKeyFor(kind: string): string {
  return SECTIONS.find((section) => section.matches(kind))?.key ?? OTHER_KEY;
}

export function MaintenancePanel(): React.JSX.Element {
  const workspacePath = useWorkspacePath();
  const query = useMaintenanceReports();
  const rows: readonly ReportRow[] = query.data?.pages.flatMap((page) => page.items) ?? [];

  if (query.isLoading) {
    return (
      <div data-testid="brain-maintenance" aria-label="Loading maintenance reports">
        <Skeleton />
      </div>
    );
  }
  if (query.isError) {
    return (
      <div data-testid="brain-maintenance" role="alert">
        Maintenance reports could not be loaded.
      </div>
    );
  }

  const titled = [...SECTIONS, { key: OTHER_KEY, title: 'Other reports', matches: () => true }];

  return (
    <section
      className="stack"
      data-gap="4"
      data-testid="brain-maintenance"
      aria-label="Maintenance"
    >
      {rows.length === 0 ? (
        <EmptyState
          title="Nothing needs attention"
          description="Maintenance reports appear here."
        />
      ) : (
        titled.map((section) => {
          const items = rows.filter((row) => sectionKeyFor(row.kind) === section.key);
          if (items.length === 0) {
            return null;
          }
          return (
            <div
              key={section.key}
              className="stack"
              data-gap="2"
              data-testid={`maintenance-section-${section.key}`}
            >
              <h3>{section.title}</h3>
              <ul className="work-list stack" data-gap="2">
                {items.map((item) => (
                  <li
                    key={item.id}
                    className="work-row"
                    data-testid={`maintenance-report-${item.id}`}
                  >
                    <span className="mono">{item.kind}</span>{' '}
                    <span className="muted">{item.createdAt}</span>{' '}
                    <Link to={workspacePath('brain/proposals')}>Open proposals</Link>
                  </li>
                ))}
              </ul>
            </div>
          );
        })
      )}
    </section>
  );
}
