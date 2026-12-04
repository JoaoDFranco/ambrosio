// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { NAV_GROUPS, NAV_ITEMS, workspaceNavPath } from './nav-items';

const TRACKER_NAMES = ['ji' + 'ra', 'jq' + 'l', 'atlas' + 'sian'] as const;

function findItem(id: string): (typeof NAV_ITEMS)[number] {
  const item = NAV_ITEMS.find((entry) => entry.id === id);
  if (item === undefined) {
    throw new Error(`missing nav item ${id}`);
  }
  return item;
}

describe('workspaceNavPath', () => {
  it('prefixes a nav item path with the workspace route', () => {
    expect(workspaceNavPath('ws-oss-feature', findItem('tickets'))).toBe(
      '/ws/ws-oss-feature/tickets',
    );
    expect(workspaceNavPath('ws-oss-study', findItem('today'))).toBe('/ws/ws-oss-study/');
    expect(workspaceNavPath('ws-oss-feature', findItem('workspace-admin'))).toBe(
      '/ws/ws-oss-feature/admin',
    );
  });
});

describe('NAV_ITEMS', () => {
  it('lists the project, signal, library, federation, eval and admin destinations', () => {
    const paths = new Map(NAV_ITEMS.map((item) => [item.id, item.path]));
    expect(paths.get('projects')).toBe('/projects');
    expect(paths.get('signals')).toBe('/signals');
    expect(paths.get('library')).toBe('/library');
    expect(paths.get('federation')).toBe('/federation');
    expect(paths.get('eval')).toBe('/eval');
    expect(paths.get('workspace-admin')).toBe('/admin');
    expect(findItem('workspace-admin').group).toBe('platform');
  });

  it('gives the import item neutral keywords', () => {
    expect(findItem('import').keywords).toEqual(['tracker', 'import', 'existing']);
  });

  it('keeps ids unique and every item inside a known group', () => {
    expect(new Set(NAV_ITEMS.map((item) => item.id)).size).toBe(NAV_ITEMS.length);
    for (const item of NAV_ITEMS) {
      expect(NAV_GROUPS).toContain(item.group);
    }
  });

  it('mentions no tracker name in any label, keyword, id or path', () => {
    for (const item of NAV_ITEMS) {
      const text = [item.id, item.label, item.path, ...item.keywords].join(' ').toLowerCase();
      for (const name of TRACKER_NAMES) {
        expect(text).not.toContain(name);
      }
    }
  });
});
