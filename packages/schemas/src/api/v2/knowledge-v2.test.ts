// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { SourceEventSchema } from '../../v2/source-event-v2';
import { UseLedgerEntrySchema } from '../../v2/use-ledger-v2';
import { DreamRunListResponse } from '../learning';
import { toFastifyPath } from '../workspace-prefix';
import {
  DREAM_ROUTES,
  DecisionChainQuery,
  LIBRARY_ROUTES,
  ListLibraryBooksQuery,
  PrivacyPurgeRequest,
  RecordSourceEventRequest,
  ReindexBrainRequest,
  ResolveContestRequest,
  StartDreamStageRunRequest,
  TRUTH_ROUTES,
  UseLedgerListResponse,
} from './knowledge-v2';

const ALL_TABLES = [
  ['truth', TRUTH_ROUTES],
  ['dream', DREAM_ROUTES],
  ['library', LIBRARY_ROUTES],
] as const;

describe('knowledge v2 route tables', () => {
  it('declare each method and path once across the three tables', () => {
    const keys = ALL_TABLES.flatMap(([, table]) =>
      table.map((entry) => `${entry.method} ${toFastifyPath(entry.path)}`),
    );
    expect(new Set(keys).size).toBe(keys.length);
  });

  it.each(ALL_TABLES)('keep every %s path unprefixed with {param} placeholders', (_name, table) => {
    for (const entry of table) {
      expect(entry.path.startsWith('/')).toBe(true);
      expect(entry.path.startsWith('/api')).toBe(false);
      expect(entry.path).not.toMatch(/:[a-zA-Z]/);
    }
  });

  it('reuse the shared DTOs instead of declaring copies', () => {
    const sourceEvent = TRUTH_ROUTES.find((entry) => entry.path === '/sources/{id}/events');
    expect(sourceEvent?.response).toBe(SourceEventSchema);
    const ledger = TRUTH_ROUTES.find((entry) => entry.path === '/use-ledger');
    expect(ledger?.response).toBe(UseLedgerListResponse);
    expect(UseLedgerListResponse.properties.items.items).toBe(UseLedgerEntrySchema);
    const runs = DREAM_ROUTES.find(
      (entry) => entry.method === 'GET' && entry.path === '/dream/runs',
    );
    expect(runs?.response).toBe(DreamRunListResponse);
  });

  it('bind the guarded actions to their approval vocabulary', () => {
    const approvals = Object.fromEntries(
      [...TRUTH_ROUTES, ...DREAM_ROUTES]
        .filter((entry) => 'approvalAction' in entry)
        .map((entry) => [
          `${entry.method} ${entry.path}`,
          'approvalAction' in entry ? entry.approvalAction : null,
        ]),
    );
    expect(approvals).toEqual({
      'POST /changesets/{id}/publish': 'changeset.override_quality',
      'POST /privacy/purge': 'privacy.purge',
      'POST /dream/timers': 'files.write_outside',
    });
  });

  it('mark the event stream as server-sent events', () => {
    const events = DREAM_ROUTES.find((entry) => entry.path === '/dream/events');
    expect(events).toMatchObject({ method: 'GET', sse: true });
  });

  it('accept only a single contest resolution that is not based on recency', () => {
    const resolution = {
      decision: 'supersede' as const,
      basis: 'evidence' as const,
      reason: 'The runbook confirms it.',
    };
    expect(Value.Check(ResolveContestRequest, resolution)).toBe(true);
    expect(Value.Check(ResolveContestRequest, [resolution])).toBe(false);
    expect(Value.Check(ResolveContestRequest, { ...resolution, basis: 'recency' })).toBe(false);
    expect(
      Value.Check(ResolveContestRequest, {
        decision: 'coexist',
        basis: 'scope',
        reason: 'Both apply in different scopes.',
        refiningProposalId: '018f1234-5678-7890-abcd-ef1234567891',
      }),
    ).toBe(true);
  });

  it('limit source events to the four owner-reportable kinds', () => {
    expect(Value.Check(RecordSourceEventRequest, { kind: 'corrected', reason: 'Typo fixed' })).toBe(
      true,
    );
    expect(
      Value.Check(RecordSourceEventRequest, {
        kind: 'reclassified',
        newClassification: 'internal',
        reason: 'Moved out of public space',
      }),
    ).toBe(true);
    expect(Value.Check(RecordSourceEventRequest, { kind: 'purged', reason: 'x' })).toBe(false);
    expect(Value.Check(PrivacyPurgeRequest, { target: 'source-1' })).toBe(true);
    expect(Value.Check(PrivacyPurgeRequest, { target: '' })).toBe(false);
  });

  it('bound a decision chain to ten hops', () => {
    expect(Value.Check(DecisionChainQuery, { direction: 'upstream', maxHops: 10 })).toBe(true);
    expect(Value.Check(DecisionChainQuery, { direction: 'upstream', maxHops: 11 })).toBe(false);
    expect(Value.Check(DecisionChainQuery, { direction: 'sideways' })).toBe(false);
  });

  it('accept the four Dream modes with a stage between one and seven', () => {
    for (const mode of ['wake_catchup', 'quick', 'full', 'stage']) {
      expect(Value.Check(StartDreamStageRunRequest, { mode })).toBe(true);
    }
    expect(Value.Check(StartDreamStageRunRequest, { mode: 'stage', stage: 7 })).toBe(true);
    expect(Value.Check(StartDreamStageRunRequest, { mode: 'stage', stage: 8 })).toBe(false);
    expect(Value.Check(StartDreamStageRunRequest, { mode: 'nightly' })).toBe(false);
  });

  it('accept only the known quantisations and library filters', () => {
    expect(Value.Check(ReindexBrainRequest, { quantisation: 'int8_binary_rescore' })).toBe(true);
    expect(Value.Check(ReindexBrainRequest, { quantisation: 'int4' })).toBe(false);
    expect(
      Value.Check(ListLibraryBooksQuery, { shelf: 'Runbooks & Ops', tag: 'ops:retries' }),
    ).toBe(true);
    expect(Value.Check(ListLibraryBooksQuery, { shelf: 'Gossip' })).toBe(false);
  });
});
