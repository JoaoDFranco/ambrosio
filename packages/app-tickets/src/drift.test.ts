// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { StaticToggles } from '@ambrosio/app-kit/testing';
import { isSpecConfirmedForRun } from '@ambrosio/domain-tickets';

import { TicketDriftService } from './drift';

import { buildTicketHarness } from './testing';

const ROOT = '10000000-0000-4000-8000-000000000001';

describe('TicketDriftService', () => {
  it('reports in sync for an untouched published ticket without emitting an event', async () => {
    const h = buildTicketHarness();
    h.seedDraft(ROOT);
    const key = await h.publishDraft(ROOT);
    const before = h.events.events.length;
    const checked = await h.drift.check(h.ctx, 'local_md', key);
    expect(checked.ok && checked.value.status).toBe('in_sync');
    expect(h.events.events).toHaveLength(before);
  });

  it('emits ticket.drifted only on the transition from in sync to drifted', async () => {
    const h = buildTicketHarness();
    h.seedDraft(ROOT);
    const key = await h.publishDraft(ROOT);
    await h.provider.updateIssue(key, { title: 'Renamed outside Ambrosio' }, h.writeContext());
    const before = h.events.events.length;

    const first = await h.drift.check(h.ctx, 'local_md', key);
    expect(first.ok && first.value.status).toBe('drifted');
    expect(first.ok && first.value.report.fields.filter((f) => f.status === 'drifted').map((f) => f.field)).toEqual(['summary']);
    expect(h.events.events.slice(before).map((event) => event.type)).toEqual(['ticket.drifted']);

    const second = await h.drift.check(h.ctx, 'local_md', key);
    expect(second.ok && second.value.status).toBe('drifted');
    expect(h.events.events.slice(before)).toHaveLength(1);
  });

  it('reads the provider even while ticket writes are off', async () => {
    const h = buildTicketHarness();
    h.seedDraft(ROOT);
    const key = await h.publishDraft(ROOT);
    const readOnly = new TicketDriftService(
      { ...h.deps, toggles: new StaticToggles({ 'tickets.writes.enabled': 'off' }) },
      { provider: h.provider, links: h.links, specVersions: h.specVersions, drafts: h.drafts },
    );
    const checked = await readOnly.check(h.ctx, 'local_md', key);
    expect(checked.ok && checked.value.status).toBe('in_sync');
    expect(h.provider.writeCalls).toHaveLength(2);
  });

  it('answers not_found for an unknown link', async () => {
    const h = buildTicketHarness();
    const checked = await h.drift.check(h.ctx, 'local_md', 'DEMO-404');
    expect(checked.ok).toBe(false);
    if (!checked.ok) {
      expect(checked.error.code).toBe('not_found');
    }
  });

  it('creates an unconfirmed spec version when drift is accepted', async () => {
    const h = buildTicketHarness();
    h.seedDraft(ROOT);
    const key = await h.publishDraft(ROOT);
    await h.provider.updateIssue(key, { title: 'Renamed outside Ambrosio' }, h.writeContext());
    await h.drift.check(h.ctx, 'local_md', key);

    const accepted = await h.drift.acceptDrift(h.ctx, 'local_md', key);
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) {
      throw new Error('accept failed');
    }
    expect(accepted.value.version).toBe(2);
    expect(accepted.value.confirmedAt).toBeUndefined();
    expect(accepted.value.spec.title).toBe('Renamed outside Ambrosio');

    const link = await h.links.getByKey({ __brand: 'Tx' }, 'local_md', key);
    if (!link.ok || link.value === null) {
      throw new Error('link missing');
    }
    expect(link.value.driftStatus).toBe('in_sync');
    expect(
      isSpecConfirmedForRun({
        confirmedSpecVersion: String(link.value.confirmedSpecVersion),
        latestSpecVersion: String(link.value.specVersion),
        driftStatus: link.value.driftStatus,
      }),
    ).toBe(false);
  });
});
