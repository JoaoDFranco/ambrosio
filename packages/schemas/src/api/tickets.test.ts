// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import {
  CreateTicketDraftRequest,
  ListTicketBoardsQuery,
  TicketIterationListResponse,
  TICKETS_ROUTES,
  TicketValidationResponse,
  checkPublishTicketDraftRequest,
} from './tickets';

const sha256 = `sha256:${'d'.repeat(64)}`;

describe('tickets API schemas', () => {
  it('registers twelve ticket routes with params on templated paths', () => {
    expect(TICKETS_ROUTES).toHaveLength(12);
    for (const route of TICKETS_ROUTES) {
      const paramsInPath = [...route.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
      if (paramsInPath.length === 0) {
        expect('params' in route).toBe(false);
        continue;
      }
      expect('params' in route && route.params).toBeDefined();
    }
  });

  it('CreateTicketDraftRequest requires flavour, site and project', () => {
    expect(
      Value.Check(CreateTicketDraftRequest, {
        flavourKey: 'core/spike',
        site: 'local',
        project: 'DEMO',
      }),
    ).toBe(true);
    expect(
      Value.Check(CreateTicketDraftRequest, {
        flavourKey: 'core/spike',
        project: 'DEMO',
      }),
    ).toBe(false);
  });

  it('TicketValidationResponse reports each rule independently', () => {
    expect(
      Value.Check(TicketValidationResponse, {
        flavour: 'core/spike',
        specHash: sha256,
        results: [
          { rule: 'title', passed: true, message: 'ok' },
          { rule: 'dod', passed: false, message: 'missing section', section: 'acceptance' },
        ],
        ready: false,
      }),
    ).toBe(true);
  });

  it('TicketIterationListResponse limits iteration state to active, future or closed', () => {
    expect(
      Value.Check(TicketIterationListResponse, {
        items: [{ id: '1', name: 'Iteration 1', state: 'paused' }],
      }),
    ).toBe(false);
    for (const state of ['active', 'future', 'closed']) {
      expect(
        Value.Check(TicketIterationListResponse, {
          items: [{ id: '1', name: 'Iteration 1', state }],
        }),
      ).toBe(true);
    }
  });

  it('ListTicketBoardsQuery requires a container', () => {
    expect(Value.Check(ListTicketBoardsQuery, { container: 'DEMO' })).toBe(true);
    expect(Value.Check(ListTicketBoardsQuery, {})).toBe(false);
  });

  it('checkPublishTicketDraftRequest rejects incomplete per-ticket placement', () => {
    const root = '018f1234-5678-7890-abcd-ef123456788f';
    const childA = '018f1234-5678-7890-abcd-ef1234567890';
    const childB = '018f1234-5678-7890-abcd-ef1234567891';
    const body = {
      payloadHash: sha256,
      childDraftIds: [childA, childB],
      placement: {
        mode: 'per-ticket' as const,
        choices: {
          [root]: { kind: 'backlog' as const, boardId: '1' },
          [childA]: { kind: 'backlog' as const, boardId: '1' },
        },
      },
    };
    expect(checkPublishTicketDraftRequest(body, root, [childA, childB])).toBe(false);
  });

  it('checkPublishTicketDraftRequest rejects per-ticket placement that omits the route draft', () => {
    const root = '018f1234-5678-7890-abcd-ef123456788f';
    const childA = '018f1234-5678-7890-abcd-ef1234567890';
    const childB = '018f1234-5678-7890-abcd-ef1234567891';
    const body = {
      payloadHash: sha256,
      childDraftIds: [childA, childB],
      placement: {
        mode: 'per-ticket' as const,
        choices: {
          [childA]: { kind: 'backlog' as const, boardId: '1' },
          [childB]: { kind: 'kanban' as const, boardId: '2', confirmNoSprint: true as const },
        },
      },
    };
    expect(checkPublishTicketDraftRequest(body, root, [childA, childB])).toBe(false);
  });

  it('checkPublishTicketDraftRequest rejects per-ticket placement with no choices', () => {
    const root = '018f1234-5678-7890-abcd-ef123456788f';
    const body = {
      payloadHash: sha256,
      placement: { mode: 'per-ticket' as const, choices: {} },
    };
    expect(checkPublishTicketDraftRequest(body, root, [])).toBe(false);
  });

  it('checkPublishTicketDraftRequest accepts per-ticket placement covering the route draft and every child', () => {
    const root = '018f1234-5678-7890-abcd-ef123456788f';
    const childA = '018f1234-5678-7890-abcd-ef1234567890';
    const childB = '018f1234-5678-7890-abcd-ef1234567891';
    const body = {
      payloadHash: sha256,
      childDraftIds: [childA, childB],
      placement: {
        mode: 'per-ticket' as const,
        choices: {
          [root]: { kind: 'backlog' as const, boardId: '1' },
          [childA]: { kind: 'backlog' as const, boardId: '1' },
          [childB]: { kind: 'kanban' as const, boardId: '2', confirmNoSprint: true as const },
        },
      },
    };
    expect(checkPublishTicketDraftRequest(body, root, [childA, childB])).toBe(true);
  });

  it('checkPublishTicketDraftRequest accepts one backlog choice for a multi-draft tree', () => {
    const root = '018f1234-5678-7890-abcd-ef123456788f';
    const childA = '018f1234-5678-7890-abcd-ef1234567890';
    const childB = '018f1234-5678-7890-abcd-ef1234567891';
    const body = {
      payloadHash: sha256,
      childDraftIds: [childA, childB],
      placement: { kind: 'backlog' as const, boardId: '1' },
    };
    expect(checkPublishTicketDraftRequest(body, root, [childA, childB])).toBe(true);
  });
});
