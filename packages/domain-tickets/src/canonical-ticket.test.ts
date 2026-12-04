// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import type { TicketFieldMap, TicketIssue, TicketSpec } from '@ambrosio/schemas';

import {
  DEFAULT_TICKET_QUERY_LIMIT,
  isTerminalCategory,
  issueProjectionFromTicket,
  normaliseTicketQuery,
  ticketCreateDestination,
  ticketDraftFromSpec,
  ticketIssueDestination,
  ticketQueryHash,
} from './canonical-ticket';

const spec: TicketSpec = {
  schema: 'ambrosio.ticket/spike@1',
  draftId: '018f1234-5678-7890-abcd-ef1234567890',
  origin: 'studio',
  flavour: { key: 'core/spike', version: '1.0.0' },
  target: { provider: 'local_md', container: 'DEMO', kind: 'Spike', parentKey: 'DEMO-1' },
  title: '  Validate local streaming  ',
  sections: {
    goal: 'Confirm event streaming.',
    estimate: '3',
    areas: ['SDK wiring', 'Console output'],
  },
  references: [],
  classification: 'internal',
};

const fieldMap: TicketFieldMap = {
  provider: 'local_md',
  container: 'DEMO',
  kind: 'Spike',
  fetchedAt: '2026-01-01T00:00:00Z',
  fields: [
    { id: 'f_title', name: 'Title', required: true, schemaType: 'title' },
    { id: 'f_body', name: 'Body', required: true, schemaType: 'body' },
    { id: 'estimate', name: 'Estimate', required: true, schemaType: 'number' },
    { id: 'areas', name: 'Areas', required: false, schemaType: 'text' },
  ],
};

describe('approval destinations', () => {
  it('binds a create to the provider and container', () => {
    expect(ticketCreateDestination('local_md', 'DEMO')).toBe('local_md:DEMO');
  });

  it('binds a write on an existing issue to the provider and key', () => {
    expect(ticketIssueDestination('local_md', 'DEMO-7')).toBe('local_md:DEMO-7');
  });

  it('keeps destinations of different providers apart for the same key', () => {
    expect(ticketIssueDestination('alpha', 'X-1')).not.toBe(ticketIssueDestination('beta', 'X-1'));
  });
});

describe('normaliseTicketQuery', () => {
  it('sorts and dedupes keys, labels and categories and trims text', () => {
    const result = normaliseTicketQuery({
      keys: ['B-2', 'A-1', 'B-2'],
      labels: ['z', 'a', 'z'],
      statusCategories: ['done', 'todo', 'done'],
      text: '  hello  ',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.keys).toEqual(['A-1', 'B-2']);
    expect(result.value.labels).toEqual(['a', 'z']);
    expect(result.value.statusCategories).toEqual(['done', 'todo']);
    expect(result.value.text).toBe('hello');
    expect(result.value.limit).toBe(DEFAULT_TICKET_QUERY_LIMIT);
  });

  it('keeps an explicit limit and the paging cursor', () => {
    const result = normaliseTicketQuery({ container: 'DEMO', limit: 10, cursor: 'c1' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.limit).toBe(10);
      expect(result.value.cursor).toBe('c1');
    }
  });

  it('rejects a query whose filters are all empty', () => {
    for (const query of [{ text: '   ' }, { keys: [] }, { limit: 5 }]) {
      const result = normaliseTicketQuery(query);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('validation_failed');
      }
    }
  });
});

describe('ticketQueryHash', () => {
  it('is stable when keys and labels are reordered', () => {
    const first = ticketQueryHash({ keys: ['A-1', 'B-2'], labels: ['x', 'y'] });
    const second = ticketQueryHash({ labels: ['y', 'x'], keys: ['B-2', 'A-1', 'A-1'] });
    expect(first).toBe(second);
    expect(first).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('changes when a filter changes and ignores the paging cursor', () => {
    const base = ticketQueryHash({ container: 'DEMO' });
    expect(ticketQueryHash({ container: 'OTHER' })).not.toBe(base);
    expect(ticketQueryHash({ container: 'DEMO', cursor: 'next' })).toBe(base);
  });
});

describe('isTerminalCategory', () => {
  it('treats only done and canceled as terminal', () => {
    expect(isTerminalCategory('done')).toBe(true);
    expect(isTerminalCategory('canceled')).toBe(true);
    expect(isTerminalCategory('todo')).toBe(false);
    expect(isTerminalCategory('in_progress')).toBe(false);
    expect(isTerminalCategory('review')).toBe(false);
  });
});

describe('ticketDraftFromSpec', () => {
  it('maps target, title and body and fills fields from typed and section values', () => {
    const result = ticketDraftFromSpec(spec, 'Rendered body', fieldMap, {
      addAmbrosioLabel: false,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value).toMatchObject({
      provider: 'local_md',
      container: 'DEMO',
      kind: 'Spike',
      title: 'Validate local streaming',
      bodyMd: 'Rendered body',
      parentKey: 'DEMO-1',
      labels: [],
    });
    expect(result.value.fields).toEqual({
      f_title: 'Validate local streaming',
      f_body: 'Rendered body',
      estimate: '3',
      areas: 'SDK wiring\nConsole output',
    });
  });

  it('adds the traceability label only when enabled', () => {
    const on = ticketDraftFromSpec(spec, 'Body', fieldMap, { addAmbrosioLabel: true });
    const off = ticketDraftFromSpec(spec, 'Body', fieldMap, { addAmbrosioLabel: false });
    expect(on.ok && on.value.labels).toEqual(['ambrosio']);
    expect(off.ok && off.value.labels).toEqual([]);
  });

  it('reports every required field that has no value', () => {
    const sections = Object.fromEntries(
      Object.entries(spec.sections).filter(([key]) => key !== 'estimate'),
    );
    const result = ticketDraftFromSpec({ ...spec, sections }, 'Body', fieldMap, {
      addAmbrosioLabel: false,
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
    expect(result.error.details?.['missing']).toEqual(['estimate']);
  });

  it('rejects an empty or over-long title', () => {
    for (const title of ['   ', 'x'.repeat(256)]) {
      const result = ticketDraftFromSpec({ ...spec, title }, 'Body', fieldMap, {
        addAmbrosioLabel: false,
      });
      expect(result.ok).toBe(false);
    }
  });
});

describe('issueProjectionFromTicket', () => {
  const issue: TicketIssue = {
    provider: 'local_md',
    externalId: '1',
    externalKey: 'DEMO-7',
    url: null,
    kind: 'Task',
    title: 'Do it',
    statusCategory: 'todo',
    providerStatus: 'Open',
    parentKey: 'DEMO-1',
    labels: ['b', 'a'],
    assignee: null,
    iteration: null,
    renderedBodyMd: 'Body',
    updatedAt: '2026-01-01T00:00:00Z',
    providerMeta: {},
  };

  it('projects the compared fields with a stable body hash and sorted labels', () => {
    const projection = issueProjectionFromTicket(issue);
    expect(projection).toMatchObject({
      provider: 'local_md',
      summary: 'Do it',
      issueType: 'Task',
      parent: 'DEMO-1',
      labels: ['a', 'b'],
    });
    expect(projection.descriptionHash).toBe(issueProjectionFromTicket(issue).descriptionHash);
    expect(
      issueProjectionFromTicket({ ...issue, renderedBodyMd: 'Other' }).descriptionHash,
    ).not.toBe(projection.descriptionHash);
  });
});
