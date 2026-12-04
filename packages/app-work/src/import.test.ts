// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { describe, expect, it } from 'vitest';
import { hashPayload } from '@ambrosio/kernel';

import type { WorkItemPorts } from './ports/work-items';
import {
  FakeTicketReader,
  FakePrLookup,
  FakeReadinessCheck,
  FakeSnapshotClassifier,
  FakeTicketLinkLookup,
  InMemoryTicketSourceSnapshotRepository,
  InMemoryWorkItemRepository,
} from './testing/work-fakes';
import { MAX_IMPORT_ISSUES, WorkItemService } from './work-items';

const ctx: UseCaseContext = {
  actor: 'test.actor',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

function sequentialIds(): AppDeps['ids'] {
  let n = 0;
  return {
    next: () => {
      n += 1;
      return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    },
  };
}

function buildDeps(events: RecordingEventSink): AppDeps {
  return {
    clock: { now: () => new Date('2026-01-01T12:00:00.000Z') },
    ids: sequentialIds(),
    uow: new InMemoryUnitOfWork(),
    events,
    settings: new StaticSettings(),
    toggles: new StaticToggles(),
    logger: newRecordingLogger(),
  };
}

function buildService(
  events: RecordingEventSink,
  overrides: Partial<WorkItemPorts> = {},
): { service: WorkItemService; ports: WorkItemPorts } {
  const ports = {
    workItems: new InMemoryWorkItemRepository(),
    ticketSnapshots: new InMemoryTicketSourceSnapshotRepository(),
    ticketLinks: new FakeTicketLinkLookup(),
    readiness: new FakeReadinessCheck(),
    classifier: new FakeSnapshotClassifier(),
    prLookup: new FakePrLookup(),
    tickets: new FakeTicketReader(),
    ...overrides,
  } satisfies WorkItemPorts;
  return { service: new WorkItemService(buildDeps(events), ports), ports };
}

describe('WorkItemService import origins', () => {
  it('a ticket with a stored ticket link imports with origin studio while others import as imported', async () => {
    const events = new RecordingEventSink();
    const { service, ports } = buildService(events);
    const tickets = ports.tickets as FakeTicketReader;
    tickets.seedIssue('STU-1', { title: 'Studio ticket' });
    tickets.seedIssue('OTH-2', { title: 'Other ticket' });
    (ports.ticketLinks as FakeTicketLinkLookup).link('STU-1');

    const studio = await service.import(ctx, { mode: 'key', key: 'STU-1' });
    const other = await service.import(ctx, { mode: 'key', key: 'OTH-2' });
    expect(studio.ok && other.ok).toBe(true);
    if (!studio.ok || !other.ok) {
      return;
    }
    expect(studio.value.imported[0]?.origin).toBe('studio');
    expect(other.value.imported[0]?.origin).toBe('imported');
  });

  it('a studio-origin key import emits exactly one work.imported event and no work.created event', async () => {
    const events = new RecordingEventSink();
    const { service, ports } = buildService(events);
    const tickets = ports.tickets as FakeTicketReader;
    tickets.seedIssue('STU-7', { title: 'Studio ticket' });
    (ports.ticketLinks as FakeTicketLinkLookup).link('STU-7');

    const outcome = await service.import(ctx, { mode: 'key', key: 'STU-7' });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      return;
    }
    expect(outcome.value.imported[0]?.origin).toBe('studio');
    expect(events.events.filter((event) => event.type === 'work.imported')).toHaveLength(1);
    expect(events.events.filter((event) => event.type === 'work.created')).toHaveLength(0);
  });
});

describe('WorkItemService parent import', () => {
  it('parent import lists the children of the parent key and an item failing Definition of Ready still enters Inbox with its readiness report', async () => {
    const events = new RecordingEventSink();
    const readiness = new FakeReadinessCheck();
    readiness.setReport('EPIC-9', {
      definitionOfReady: 'fails',
      missing: ['acceptance criteria'],
      blocking: ['scope'],
    });
    const { service, ports } = buildService(events, { readiness });
    const tickets = ports.tickets as FakeTicketReader;
    tickets.seedIssue('EPIC-9', { title: 'Child' });
    tickets.seedChildren('EPIC-1', ['EPIC-9']);

    const outcome = await service.import(ctx, { mode: 'parent', parentKey: 'EPIC-1' });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      return;
    }
    const item = outcome.value.imported[0];
    expect(item?.status).toBe('inbox');
    expect(item?.readiness?.definitionOfReady).toBe('fails');
    expect(item?.readiness?.missing).toContain('acceptance criteria');
  });
});

describe('WorkItemService url import', () => {
  it('a URL from an unknown provider host returns validation_failed', async () => {
    const events = new RecordingEventSink();
    const { service } = buildService(events);
    const outcome = await service.import(ctx, {
      mode: 'url',
      url: 'https://other.example.com/DEMO-1',
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('validation_failed');
    }
  });

  it('a URL on the configured host with a different scheme or port returns validation_failed', async () => {
    const events = new RecordingEventSink();
    const { service, ports } = buildService(events);
    (ports.tickets as FakeTicketReader).seedIssue('DEMO-1', { title: 'Same host' });
    for (const url of [
      'http://issues.example.com/DEMO-1',
      'https://issues.example.com:8443/DEMO-1',
    ]) {
      const outcome = await service.import(ctx, { mode: 'url', url });
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error.code).toBe('validation_failed');
      }
    }
    const accepted = await service.import(ctx, {
      mode: 'url',
      url: 'https://issues.example.com/DEMO-1',
    });
    expect(accepted.ok).toBe(true);
  });

  it('key mode rejects a browse URL whose host does not match the configured provider', async () => {
    const events = new RecordingEventSink();
    const { service } = buildService(events);
    const outcome = await service.import(ctx, {
      mode: 'key',
      key: 'https://other.example.com/DEMO-1',
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('validation_failed');
    }
  });
});

describe('WorkItemService search result cap', () => {
  it('a search matching more issues than the cap imports only the cap and reports truncation', async () => {
    const events = new RecordingEventSink();
    const { service, ports } = buildService(events);
    const tickets = ports.tickets as FakeTicketReader;
    const keys = Array.from({ length: MAX_IMPORT_ISSUES + 1 }, (_, i) => `BIG-${String(i + 1)}`);
    for (const key of keys) {
      tickets.seedIssue(key, { title: key });
    }
    tickets.seedSearch({ container: 'BIG' }, keys);

    const outcome = await service.import(ctx, { mode: 'query', query: { container: 'BIG' } });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      return;
    }
    expect(outcome.value.imported).toHaveLength(MAX_IMPORT_ISSUES);
    expect(outcome.value.truncated).toBe(true);
  });

  it('a search of exactly the cap is not reported as truncated', async () => {
    const events = new RecordingEventSink();
    const { service, ports } = buildService(events);
    const tickets = ports.tickets as FakeTicketReader;
    const keys = Array.from({ length: MAX_IMPORT_ISSUES }, (_, i) => `EXACT-${String(i + 1)}`);
    for (const key of keys) {
      tickets.seedIssue(key, { title: key });
    }
    tickets.seedSearch({ container: 'EXACT' }, keys);

    const outcome = await service.import(ctx, { mode: 'query', query: { container: 'EXACT' } });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.value.imported).toHaveLength(MAX_IMPORT_ISSUES);
      expect(outcome.value.truncated).toBe(false);
    }
  });
});

describe('WorkItemService import idempotency', () => {
  it('importing the same key twice returns the existing item and creates no duplicate snapshot or event', async () => {
    const events = new RecordingEventSink();
    const { service, ports } = buildService(events);
    const tickets = ports.tickets as FakeTicketReader;
    tickets.seedIssue('DUP-1', { title: 'Duplicate import' });

    const first = await service.import(ctx, { mode: 'key', key: 'DUP-1' });
    const second = await service.import(ctx, { mode: 'key', key: 'DUP-1' });
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      return;
    }
    expect(first.value.imported).toHaveLength(1);
    expect(second.value.imported).toHaveLength(0);
    expect(second.value.alreadyPresent).toHaveLength(1);
    expect(second.value.alreadyPresent[0]?.id).toBe(first.value.imported[0]?.id);
    expect((ports.workItems as InMemoryWorkItemRepository).all()).toHaveLength(1);
    expect((ports.ticketSnapshots as InMemoryTicketSourceSnapshotRepository).all()).toHaveLength(1);
    const importedEvents = events.events.filter((event) => event.type === 'work.imported');
    expect(importedEvents).toHaveLength(1);
  });

  it('a re-run of a partially failed query import imports only the missing keys', async () => {
    const events = new RecordingEventSink();
    const { service, ports } = buildService(events);
    const tickets = ports.tickets as FakeTicketReader;
    const query = { container: 'TEST' };
    tickets.seedSearch(query, ['OK-1', 'MISS-2']);
    tickets.seedIssue('OK-1', { title: 'Present' });

    const first = await service.import(ctx, { mode: 'query', query });
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }
    expect(first.value.imported).toHaveLength(1);
    expect(first.value.failed).toHaveLength(1);
    expect(first.value.failed[0]?.key).toBe('MISS-2');

    tickets.seedIssue('MISS-2', { title: 'Was missing' });
    const second = await service.import(ctx, { mode: 'query', query });
    expect(second.ok).toBe(true);
    if (!second.ok) {
      return;
    }
    expect(second.value.imported).toHaveLength(1);
    expect(second.value.imported[0]?.externalKey).toBe('MISS-2');
    expect(second.value.alreadyPresent).toHaveLength(1);
    expect(second.value.alreadyPresent[0]?.externalKey).toBe('OK-1');
    expect((ports.workItems as InMemoryWorkItemRepository).all()).toHaveLength(2);
  });
});

describe('WorkItemService import snapshot storage', () => {
  it('persists a classified snapshot with skipped fields recorded and payload hash over stored content', async () => {
    const events = new RecordingEventSink();
    const classifier = new FakeSnapshotClassifier('restricted', ['secretField', 'comments']);
    const { service, ports } = buildService(events, { classifier });
    const tickets = ports.tickets as FakeTicketReader;
    tickets.seedIssue('SNAP-1', {
      title: 'Snapshot test',
      snapshot: {
        providerFields: { summary: 'Snapshot test', secretField: 'restricted-value' },
        comments: [{ body: 'should not persist' }],
        changelog: [{ field: 'status' }],
      },
    });

    const outcome = await service.import(ctx, { mode: 'key', key: 'SNAP-1' });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) {
      return;
    }
    const stored = (ports.ticketSnapshots as InMemoryTicketSourceSnapshotRepository).all()[0];
    expect(stored).toBeDefined();
    expect(stored?.classification).toBe('restricted');
    expect(stored?.skippedFields).toEqual(['secretField', 'comments']);
    expect(stored?.providerFields).toEqual({ summary: 'Snapshot test' });
    expect(stored?.comments).toEqual([]);
    expect(stored?.changelog).toEqual([{ field: 'status' }]);
    const expectedHash = hashPayload({
      issueKey: 'SNAP-1',
      providerFields: stored?.providerFields,
      comments: stored?.comments,
      changelog: stored?.changelog,
      links: stored?.links,
      externalLinks: stored?.externalLinks,
      attachmentsMeta: stored?.attachmentsMeta,
    });
    expect(stored?.payloadHash).toBe(expectedHash);
  });
});

describe('WorkItemService import modes', () => {
  it('a query import passes the canonical query to the reader unchanged', async () => {
    const events = new RecordingEventSink();
    const { service, ports } = buildService(events);
    const tickets = ports.tickets as FakeTicketReader;
    const query = {
      container: 'ENG',
      labels: ['backend', 'api'],
      statusCategories: ['todo' as const],
      text: ' search words ',
      limit: 5,
    };
    tickets.seedSearch(query, ['ENG-1']);
    tickets.seedIssue('ENG-1', { title: 'Found by query' });

    const outcome = await service.import(ctx, { mode: 'query', query });
    expect(outcome.ok && outcome.value.imported.map((item) => item.importedVia)).toEqual(['query']);
    expect(tickets.queries).toEqual([query]);
  });

  it('a parent import records the parent mode on each child item', async () => {
    const events = new RecordingEventSink();
    const { service, ports } = buildService(events);
    const tickets = ports.tickets as FakeTicketReader;
    tickets.seedChildren('acme/app#1', ['acme/app#2']);
    tickets.seedIssue('acme/app#2', { title: 'Child issue' });

    const outcome = await service.import(ctx, { mode: 'parent', parentKey: 'acme/app#1' });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.value.imported[0]?.importedVia).toBe('parent');
      expect(outcome.value.imported[0]?.ticketProvider).toBe('local_md');
      expect(outcome.value.imported[0]?.source).toBe('ticket');
    }
  });

  it('a key and a provider URL both import the same ticket once', async () => {
    const events = new RecordingEventSink();
    const { service, ports } = buildService(events);
    (ports.tickets as FakeTicketReader).seedIssue('ENG-4', { title: 'Same ticket' });

    const byKey = await service.import(ctx, { mode: 'key', key: 'ENG-4' });
    const byUrl = await service.import(ctx, {
      mode: 'url',
      url: 'https://issues.example.com/ENG-4',
    });
    expect(byKey.ok && byKey.value.imported).toHaveLength(1);
    expect(byUrl.ok && byUrl.value.alreadyPresent).toHaveLength(1);
  });

  it('an invalid reference returns validation_failed', async () => {
    const events = new RecordingEventSink();
    const { service } = buildService(events);
    for (const request of [
      { mode: 'key' as const, key: '../escape' },
      { mode: 'key' as const, key: 'not a key!' },
      { mode: 'parent' as const, parentKey: 'a/../b' },
    ]) {
      const outcome = await service.import(ctx, request);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error.code).toBe('validation_failed');
      }
    }
  });
});
