// SPDX-License-Identifier: Apache-2.0
import { useEffect, useId, useState } from 'react';
import { NavLink, useLocation } from 'react-router';

import {
  isNavItemActive,
  NAV_GROUP_LABELS,
  NAV_GROUPS,
  navItemsForGroup,
  type NavGroup,
} from './nav-items.js';

export type SidebarMode = 'wide' | 'mini' | 'off';

export type ItemStatus = 'streaming' | 'running' | 'attention';

export type SidebarProps = {
  mode: SidebarMode;
  itemStatuses?: Readonly<Record<string, ItemStatus>>;
  drawerOpen: boolean;
  onDrawerOpenChange: (open: boolean) => void;
};

function joinClassNames(...parts: (string | undefined)[]): string {
  return parts.filter((part) => part !== undefined && part.length > 0).join(' ');
}

export function Sidebar({
  mode,
  itemStatuses,
  drawerOpen,
  onDrawerOpenChange,
}: SidebarProps): React.JSX.Element {
  const { pathname } = useLocation();
  const [expanded, setExpanded] = useState<Readonly<Record<NavGroup, boolean>>>(
    () => Object.fromEntries(NAV_GROUPS.map((group) => [group, true])) as Record<NavGroup, boolean>,
  );

  useEffect(() => {
    onDrawerOpenChange(false);
  }, [pathname, onDrawerOpenChange]);

  useEffect(() => {
    if (!drawerOpen) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        onDrawerOpenChange(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [drawerOpen, onDrawerOpenChange]);

  return (
    <aside className="sidebar" data-testid="sidebar" data-mode={mode}>
      {NAV_GROUPS.map((group) => (
        <SidebarSection
          key={group}
          group={group}
          expanded={expanded[group] ?? true}
          onExpandedChange={(next) => {
            setExpanded((prev) => ({ ...prev, [group]: next }));
          }}
          pathname={pathname}
          itemStatuses={itemStatuses}
          compact={mode === 'mini'}
        />
      ))}
    </aside>
  );
}

type SidebarSectionProps = {
  group: NavGroup;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  pathname: string;
  itemStatuses?: Readonly<Record<string, ItemStatus>>;
  compact: boolean;
};

function SidebarSection({
  group,
  expanded,
  onExpandedChange,
  pathname,
  itemStatuses,
  compact,
}: SidebarSectionProps): React.JSX.Element {
  const sectionId = useId();
  const label = NAV_GROUP_LABELS[group];
  const items = navItemsForGroup(group);

  return (
    <section className="sidebar-section">
      <button
        type="button"
        className="sidebar-section-label"
        aria-expanded={expanded}
        aria-controls={expanded ? sectionId : undefined}
        onClick={() => {
          onExpandedChange(!expanded);
        }}
      >
        {label}
      </button>
      {expanded ? (
        <nav id={sectionId} aria-label={label}>
          {items.map((item) => {
            const active = isNavItemActive(item, pathname);
            const status = itemStatuses?.[item.id];
            const Icon = item.icon;
            return (
              <NavLink
                key={item.id}
                to={item.path}
                className={joinClassNames('sidebar-nav-item')}
                aria-current={active ? 'page' : undefined}
              >
                {status !== undefined ? (
                  <span className="status-dot" data-status={status} aria-hidden="true" />
                ) : null}
                <Icon aria-hidden="true" focusable="false" />
                {compact ? <span className="sr-only">{item.label}</span> : item.label}
              </NavLink>
            );
          })}
        </nav>
      ) : null}
    </section>
  );
}
