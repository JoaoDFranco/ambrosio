// SPDX-License-Identifier: Apache-2.0
import { PanelLeft } from 'lucide-react';
import { NavLink, useLocation } from 'react-router';

import {
  firstNavItemInGroup,
  iconForNavGroup,
  isNavGroupActive,
  NAV_GROUP_LABELS,
  NAV_GROUPS,
  type NavGroup,
} from './nav-items.js';
import { Button } from '../ui/button.js';
import { TooltipProvider, Tooltip } from '../ui/tooltip.js';

export type IconRailProps = {
  onToggleSidebar: () => void;
};

function joinClassNames(...parts: (string | undefined)[]): string {
  return parts.filter((part) => part !== undefined && part.length > 0).join(' ');
}

export function IconRail({ onToggleSidebar }: IconRailProps): React.JSX.Element {
  const { pathname } = useLocation();

  return (
    <TooltipProvider>
      <nav className="icon-rail" aria-label="Primary" data-testid="icon-rail">
        {NAV_GROUPS.map((group: NavGroup) => {
          const target = firstNavItemInGroup(group);
          const Icon = iconForNavGroup(group);
          const label = NAV_GROUP_LABELS[group];
          const active = isNavGroupActive(group, pathname);
          return (
            <Tooltip key={group} content={label}>
              <NavLink
                to={target.path}
                className="icon-rail-item"
                aria-current={active ? 'page' : undefined}
                aria-label={label}
              >
                <Icon aria-hidden="true" focusable="false" />
                <span className="sr-only">{label}</span>
              </NavLink>
            </Tooltip>
          );
        })}
        <Tooltip content="Toggle sidebar">
          <Button
            type="button"
            variant="ghost"
            className={joinClassNames('icon-rail-item')}
            aria-label="Toggle sidebar"
            onClick={onToggleSidebar}
          >
            <PanelLeft aria-hidden="true" focusable="false" />
            <span className="sr-only">Toggle sidebar</span>
          </Button>
        </Tooltip>
      </nav>
    </TooltipProvider>
  );
}
