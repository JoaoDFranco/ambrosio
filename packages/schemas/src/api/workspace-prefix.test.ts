// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { BLUEPRINTS_ROUTES } from './blueprints';
import { KNOWLEDGE_ROUTES } from './knowledge';
import { LEARNING_ROUTES } from './learning';
import { PACKS_ROUTES } from './packs';
import { PLATFORM_ROUTES } from './platform';
import { REVIEWS_ROUTES } from './reviews';
import { SESSION_ROUTES } from './session';
import { TICKETS_ROUTES } from './tickets';
import { WORK_ROUTES } from './work';
import { WORKSPACE_SUPERVISOR_ROUTES } from './v2/workspaces';
import {
  API_V2_SUPERVISOR_PREFIX,
  API_V2_WORKSPACE_PREFIX,
  RUN_READ_ROUTES,
  toFastifyPath,
  workspaceApiPath,
} from './workspace-prefix';

const TABLES: readonly (readonly { readonly path: string }[])[] = [
  BLUEPRINTS_ROUTES,
  KNOWLEDGE_ROUTES,
  LEARNING_ROUTES,
  PACKS_ROUTES,
  PLATFORM_ROUTES,
  REVIEWS_ROUTES,
  SESSION_ROUTES,
  TICKETS_ROUTES,
  WORK_ROUTES,
  WORKSPACE_SUPERVISOR_ROUTES,
];

describe('workspace prefix helpers', () => {
  it('converts brace parameters to router parameters', () => {
    expect(toFastifyPath('/tickets/{id}')).toBe('/tickets/:id');
    expect(toFastifyPath('/intake/{id}/questions/{questionId}/send')).toBe(
      '/intake/:id/questions/:questionId/send',
    );
    expect(toFastifyPath('/health')).toBe('/health');
  });

  it('builds workspace-scoped paths', () => {
    expect(workspaceApiPath('ws-oss', '/tickets/{id}')).toBe('/api/v2/ws/ws-oss/tickets/{id}');
  });

  it('exposes the mount prefixes', () => {
    expect(API_V2_WORKSPACE_PREFIX).toBe('/api/v2/ws/:wsSlug');
    expect(API_V2_SUPERVISOR_PREFIX).toBe('/api/v2');
  });

  it('keeps every route table path unprefixed', () => {
    for (const table of TABLES) {
      for (const route of table) {
        expect(route.path.startsWith('/')).toBe(true);
        expect(route.path.startsWith('/api/')).toBe(false);
      }
    }
  });

  it('lists only the MCP call and toggle routes for run-read credentials', () => {
    expect(RUN_READ_ROUTES).toEqual([
      { method: 'POST', path: '/mcp-calls' },
      { method: 'GET', path: '/toggles' },
    ]);
  });
});
