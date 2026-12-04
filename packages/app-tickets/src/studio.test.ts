// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import type { ToggleMode } from '@ambrosio/schemas';
import { FlavourRegistry, resolveFlavour } from '@ambrosio/domain-tickets';
import { hashPayload } from '@ambrosio/kernel';
import type { TicketFlavour, TicketSpec } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { FakeIntakeDossierLookup } from './testing/tickets-fakes';
import {
  FakeTicketRenderer,
  InMemoryTicketDraftRepository,
  StaticFieldMapLookup,
  StaticFlavourSource,
  StaticUnitClassificationLookup,
} from './testing/tickets-fakes';
import { TicketInterviewService } from './interview';
import { ScriptedAgentTurns } from './testing/tickets-fakes';
import { TicketStudioService } from './studio';

const ctx: UseCaseContext = {
  actor: 'test.actor',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

const spikeFlavour: TicketFlavour = {
  apiVersion: 'ambrosio/v1',
  kind: 'TicketFlavour',
  metadata: {
    key: 'core/spike',
    version: '1.0.0',
    description: 'Spike flavour',
  },
  spec: {
    target: { kind: 'Spike', requiredFields: ['components', 'estimate'] },
    title: { style: 'imperative', prefix: '[Spike] ', maxLength: 120 },
    sections: [
      { key: 'goal', heading: 'Goal', required: true, format: 'paragraph' },
      { key: 'background', heading: 'Background', required: true, format: 'paragraph' },
      {
        key: 'investigation_areas',
        heading: 'Investigation areas',
        required: true,
        format: 'bullets',
      },
      { key: 'deliverables', heading: 'Deliverables', required: true, format: 'bullets' },
      {
        key: 'acceptance_criteria',
        heading: 'Acceptance criteria',
        required: true,
        format: 'checklist',
      },
      { key: 'timebox', heading: 'Timebox', required: true, format: 'short' },
    ],
    rules: [
      'title-is-imperative',
      'acceptance-criteria-are-checklist',
      'one-testable-item-per-line',
      'deliverables-include-written-summary',
      'no-placeholder-text',
      'has-estimate',
    ],
    writer: { blueprint: 'ticket-writer', exemplars: ['exemplars/spike-01.json'] },
    workflow: 'spike',
  },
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

function buildDeps(
  events: RecordingEventSink,
  toggleOverrides: Partial<
    Record<'tickets.writes.enabled' | 'github.posting.enabled', ToggleMode>
  > = {},
): AppDeps {
  return {
    clock: { now: () => new Date('2026-01-01T12:00:00.000Z') },
    ids: sequentialIds(),
    uow: new InMemoryUnitOfWork(),
    events,
    settings: new StaticSettings(),
    toggles: new StaticToggles(toggleOverrides),
    logger: newRecordingLogger(),
  };
}

function buildService(
  events: RecordingEventSink,
  options: {
    fieldMap?: boolean;
    renderer?: FakeTicketRenderer;
    intake?: FakeIntakeDossierLookup;
    toggleOverrides?: Partial<
      Record<'tickets.writes.enabled' | 'github.posting.enabled', ToggleMode>
    >;
    flavours?: readonly TicketFlavour[];
  } = {},
): {
  service: TicketStudioService;
  drafts: InMemoryTicketDraftRepository;
  renderer: FakeTicketRenderer;
  units: StaticUnitClassificationLookup;
} {
  const drafts = new InMemoryTicketDraftRepository();
  const flavours = new StaticFlavourSource(options.flavours ?? [spikeFlavour]);
  const fieldMaps = new StaticFieldMapLookup();
  if (options.fieldMap ?? true) {
    fieldMaps.set({
      provider: 'local_md',
      container: 'DEMO',
      kind: 'Spike',
      fields: [
        { id: 'components', name: 'Components', required: true, schemaType: 'array' },
        { id: 'estimate', name: 'Estimate', required: true, schemaType: 'string' },
      ],
      fetchedAt: '2026-01-01T12:00:00.000Z',
    });
  }
  const renderer = options.renderer ?? new FakeTicketRenderer();
  const intake = options.intake ?? new FakeIntakeDossierLookup();
  const units = new StaticUnitClassificationLookup();
  const service = new TicketStudioService(
    buildDeps(events, options.toggleOverrides),
    { drafts, flavours, fieldMaps, renderer, units },
    intake,
  );
  return { service, drafts, renderer, units };
}

function validSpikeSpec(draftId: string): TicketSpec {
  return {
    schema: 'ambrosio.ticket/spike@1',
    draftId,
    origin: 'studio',
    flavour: { key: 'core/spike', version: '1.0.0' },
    target: { provider: 'local_md', container: 'DEMO', kind: 'Spike' },
    title: '[Spike] Validate streaming locally',
    sections: {
      goal: 'Confirm streaming works.',
      background: 'We need console events.',
      investigation_areas: ['SDK path'],
      deliverables: ['Written summary of code paths'],
      acceptance_criteria: [{ id: 'ac1', text: 'Events appear in the console.' }],
      timebox: '2 days',
    },
    references: [{ kind: 'ku', ref: 'feature-flags@r1' }],
    classification: 'internal',
  };
}

describe('TicketStudioService createDraft', () => {
  it('normalises the flavour key and stores flavour_version', async () => {
    const events = new RecordingEventSink();
    const { service, drafts } = buildService(events);
    const created = await service.createDraft(ctx, {
      flavourKey: 'spike',
      site: 'acme',
      project: 'DEMO',
      intent: 'Check streaming',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    expect(created.value.flavourKey).toBe('core/spike');
    expect(created.value.flavourVersion).toBe('1.0.0');
    const stored = await drafts.get({} as never, ctx.workspaceId, created.value.id);
    expect(stored.ok).toBe(true);
    if (stored.ok && stored.value) {
      expect(stored.value.flavourKey).toBe('core/spike');
    }
  });

  it('returns not_found for an unknown flavour', async () => {
    const events = new RecordingEventSink();
    const { service } = buildService(events);
    const created = await service.createDraft(ctx, {
      flavourKey: 'core/missing',
      site: 'acme',
      project: 'DEMO',
    });
    expect(created.ok).toBe(false);
    if (!created.ok) {
      expect(created.error.code).toBe('not_found');
    }
  });
});

describe('TicketStudioService validate', () => {
  it('stores the report, emits ticket.validated and sets validated only when ready', async () => {
    const events = new RecordingEventSink();
    const { service, drafts } = buildService(events, { fieldMap: true });
    const created = await service.createDraft(ctx, {
      flavourKey: 'core/spike',
      site: 'acme',
      project: 'DEMO',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    const draftId = created.value.id;
    const spec = validSpikeSpec(draftId);
    drafts.seed({
      id: draftId,
      workspaceId: ctx.workspaceId,
      flavourKey: 'core/spike',
      flavourVersion: '1.0.0',
      parentDraftId: null,
      status: 'draft',
      createdBy: ctx.actor,
      createdAt: new Date('2026-01-01T12:00:00.000Z'),
      updatedAt: new Date('2026-01-01T12:00:00.000Z'),
      spec,
      bodyMd: null,
      providerBody: null,
      validation: null,
      intent: null,
      links: [],
      unitRefs: [],
      codePointers: [],
      classification: 'internal',
      estimate: '2d',
      agentSessionId: 'sess-1',
      parentEpicKey: null,
      ticketSite: 'acme',
    });
    const report = await service.validate(ctx, draftId);
    expect(report.ok).toBe(true);
    if (report.ok) {
      expect(report.value.ready).toBe(true);
    }
    const stored = await drafts.get({} as never, ctx.workspaceId, draftId);
    expect(stored.ok).toBe(true);
    if (stored.ok && stored.value) {
      expect(stored.value.status).toBe('validated');
      expect(stored.value.validation?.ready).toBe(true);
    }
    expect(events.events.some((event) => event.type === 'ticket.validated')).toBe(true);
  });

  it('marks the draft not ready when the ticket field map is missing', async () => {
    const events = new RecordingEventSink();
    const { service, drafts } = buildService(events, { fieldMap: false });
    const created = await service.createDraft(ctx, {
      flavourKey: 'core/spike',
      site: 'acme',
      project: 'DEMO',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    const draftId = created.value.id;
    drafts.seed({
      id: draftId,
      workspaceId: ctx.workspaceId,
      flavourKey: 'core/spike',
      flavourVersion: '1.0.0',
      parentDraftId: null,
      status: 'draft',
      createdBy: ctx.actor,
      createdAt: new Date('2026-01-01T12:00:00.000Z'),
      updatedAt: new Date('2026-01-01T12:00:00.000Z'),
      spec: validSpikeSpec(draftId),
      bodyMd: null,
      providerBody: null,
      validation: null,
      intent: null,
      links: [],
      unitRefs: [],
      codePointers: [],
      classification: 'internal',
      estimate: '2d',
      agentSessionId: 'sess-1',
      parentEpicKey: null,
      ticketSite: 'acme',
    });
    const report = await service.validate(ctx, draftId);
    expect(report.ok).toBe(true);
    if (report.ok) {
      expect(report.value.ready).toBe(false);
      expect(report.value.results.some((row) => row.rule === 'ticket-field-map-unavailable')).toBe(
        true,
      );
    }
  });
});

describe('TicketStudioService preview', () => {
  it('renders sections in flavour order, omits the footer by default and returns hashPayload of the payload', async () => {
    const events = new RecordingEventSink();
    const renderer = new FakeTicketRenderer();
    const { service, drafts } = buildService(events, { renderer });
    const created = await service.createDraft(ctx, {
      flavourKey: 'core/spike',
      site: 'acme',
      project: 'DEMO',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    const draftId = created.value.id;
    const spec = validSpikeSpec(draftId);
    renderer.script(draftId, '# Title\n\n## Goal\n\nGoal text\n\n## Background\n\nBg');
    drafts.seed({
      id: draftId,
      workspaceId: ctx.workspaceId,
      flavourKey: 'core/spike',
      flavourVersion: '1.0.0',
      parentDraftId: null,
      status: 'draft',
      createdBy: ctx.actor,
      createdAt: new Date('2026-01-01T12:00:00.000Z'),
      updatedAt: new Date('2026-01-01T12:00:00.000Z'),
      spec,
      bodyMd: null,
      providerBody: null,
      validation: null,
      intent: null,
      links: [],
      unitRefs: [],
      codePointers: [],
      classification: 'internal',
      estimate: '2d',
      agentSessionId: 'sess-1',
      parentEpicKey: null,
      ticketSite: 'acme',
    });
    const preview = await service.preview(ctx, draftId);
    expect(preview.ok).toBe(true);
    if (preview.ok) {
      expect(preview.value.markdown.includes('Goal')).toBe(true);
      expect(renderer.calls[0]?.options?.includeTraceabilityFooter).toBe(false);
      expect(preview.value.payloadHash).toBe(hashPayload(preview.value.payload));
    }
    const registry = FlavourRegistry.build([spikeFlavour]);
    expect(registry.ok).toBe(true);
    if (registry.ok && preview.ok) {
      const resolved = resolveFlavour(registry.value, 'core/spike');
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        const keys = resolved.value.spec.sections.map((section) =>
          'key' in section ? section.key : section.id,
        );
        expect(preview.value.markdown.indexOf('Goal')).toBeLessThan(
          preview.value.markdown.indexOf('Background'),
        );
        expect(keys[0]).toBe('goal');
      }
    }
  });
});

describe('TicketStudioService updateDraft', () => {
  it('returns a validated draft to draft and clears validation when spec content changes', async () => {
    const events = new RecordingEventSink();
    const { service, drafts } = buildService(events);
    const created = await service.createDraft(ctx, {
      flavourKey: 'core/spike',
      site: 'acme',
      project: 'DEMO',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    const draftId = created.value.id;
    const storedBefore = await drafts.get({} as never, ctx.workspaceId, draftId);
    if (!storedBefore.ok || storedBefore.value === null) {
      return;
    }
    drafts.seed({
      ...storedBefore.value,
      status: 'validated',
      validation: {
        flavour: 'core/spike',
        specHash: 'sha256:00',
        results: [],
        ready: true,
      },
      spec: validSpikeSpec(draftId),
      estimate: '2d',
    });
    const updated = await service.updateDraft(ctx, draftId, {
      title: '[Spike] Updated title',
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) {
      return;
    }
    expect(updated.value.status).toBe('draft');
    const stored = await drafts.get({} as never, ctx.workspaceId, draftId);
    expect(stored.ok && stored.value?.validation).toBeNull();
  });

  it('returns conflict when editing a published draft', async () => {
    const events = new RecordingEventSink();
    const { service, drafts } = buildService(events);
    const created = await service.createDraft(ctx, {
      flavourKey: 'core/spike',
      site: 'acme',
      project: 'DEMO',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    const draftId = created.value.id;
    const row = await drafts.get({} as never, ctx.workspaceId, draftId);
    if (!row.ok || row.value === null) {
      return;
    }
    drafts.seed({ ...row.value, status: 'published', spec: validSpikeSpec(draftId) });
    const updated = await service.updateDraft(ctx, draftId, { title: '[Spike] Nope' });
    expect(updated.ok).toBe(false);
    if (!updated.ok) {
      expect(updated.error.code).toBe('conflict');
    }
  });

  it('edits the title of a freshly created draft without requiring every section', async () => {
    const events = new RecordingEventSink();
    const { service } = buildService(events);
    const created = await service.createDraft(ctx, {
      flavourKey: 'core/spike',
      site: 'acme',
      project: 'DEMO',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    const updated = await service.updateDraft(ctx, created.value.id, {
      title: '[Spike] Check streaming',
    });
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.value.spec.title).toBe('[Spike] Check streaming');
      expect(updated.value.spec.sections).toEqual({});
    }
  });

  it('adds sections one at a time and keeps earlier sections', async () => {
    const events = new RecordingEventSink();
    const { service } = buildService(events);
    const created = await service.createDraft(ctx, {
      flavourKey: 'core/spike',
      site: 'acme',
      project: 'DEMO',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    const first = await service.updateDraft(ctx, created.value.id, {
      sections: { goal: 'Confirm streaming works.' },
    });
    expect(first.ok).toBe(true);
    const second = await service.updateDraft(ctx, created.value.id, {
      sections: { timebox: '2 days' },
    });
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.value.spec.sections).toEqual({
        goal: 'Confirm streaming works.',
        timebox: '2 days',
      });
    }
  });

  it('still rejects unknown section keys on edit', async () => {
    const events = new RecordingEventSink();
    const { service } = buildService(events);
    const created = await service.createDraft(ctx, {
      flavourKey: 'core/spike',
      site: 'acme',
      project: 'DEMO',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    const updated = await service.updateDraft(ctx, created.value.id, {
      sections: { not_a_section: 'text' },
    });
    expect(updated.ok).toBe(false);
    if (!updated.ok) {
      expect(updated.error.code).toBe('validation_failed');
    }
  });

  it('reports missing required sections from validate on a partly filled draft', async () => {
    const events = new RecordingEventSink();
    const { service } = buildService(events);
    const created = await service.createDraft(ctx, {
      flavourKey: 'core/spike',
      site: 'acme',
      project: 'DEMO',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    const updated = await service.updateDraft(ctx, created.value.id, {
      sections: { goal: 'Confirm streaming works.' },
    });
    expect(updated.ok).toBe(true);
    const report = await service.validate(ctx, created.value.id);
    expect(report.ok).toBe(true);
    if (report.ok) {
      expect(report.value.ready).toBe(false);
    }
  });

  it('clears validation when the estimate changes and allows clearing the estimate', async () => {
    const events = new RecordingEventSink();
    const { service, drafts } = buildService(events);
    const created = await service.createDraft(ctx, {
      flavourKey: 'core/spike',
      site: 'acme',
      project: 'DEMO',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    const draftId = created.value.id;
    const row = await drafts.get({} as never, ctx.workspaceId, draftId);
    if (!row.ok || row.value === null) {
      return;
    }
    const validation = {
      flavour: 'core/spike',
      specHash: 'sha256:00',
      results: [],
      ready: true,
    };
    drafts.seed({
      ...row.value,
      status: 'validated',
      validation,
      spec: validSpikeSpec(draftId),
      estimate: '1d',
    });
    const updated = await service.updateDraft(ctx, draftId, { estimate: '3d' });
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.value.status).toBe('draft');
    }
    const afterEdit = await drafts.get({} as never, ctx.workspaceId, draftId);
    expect(afterEdit.ok && afterEdit.value?.validation).toBeNull();
    const cleared = await service.updateDraft(ctx, draftId, { estimate: null });
    expect(cleared.ok).toBe(true);
    const afterClear = await drafts.get({} as never, ctx.workspaceId, draftId);
    expect(afterClear.ok && afterClear.value?.estimate).toBeNull();
  });
});

describe('TicketStudioService validate guards', () => {
  it('returns conflict for published drafts', async () => {
    const events = new RecordingEventSink();
    const { service, drafts } = buildService(events);
    const created = await service.createDraft(ctx, {
      flavourKey: 'core/spike',
      site: 'acme',
      project: 'DEMO',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    const draftId = created.value.id;
    const row = await drafts.get({} as never, ctx.workspaceId, draftId);
    if (!row.ok || row.value === null) {
      return;
    }
    drafts.seed({ ...row.value, status: 'published', spec: validSpikeSpec(draftId) });
    const report = await service.validate(ctx, draftId);
    expect(report.ok).toBe(false);
    if (!report.ok) {
      expect(report.error.code).toBe('conflict');
    }
  });
});

describe('TicketStudioService createDraft tree', () => {
  it('returns not_found when parent_draft_id is in another workspace', async () => {
    const events = new RecordingEventSink();
    const { service, drafts } = buildService(events);
    const parentId = '00000000-0000-4000-8000-000000009901';
    drafts.seed({
      id: parentId,
      workspaceId: '11111111-1111-4111-8111-111111111111',
      flavourKey: 'core/spike',
      flavourVersion: '1.0.0',
      parentDraftId: null,
      status: 'draft',
      createdBy: ctx.actor,
      createdAt: new Date('2026-01-01T12:00:00.000Z'),
      updatedAt: new Date('2026-01-01T12:00:00.000Z'),
      spec: validSpikeSpec(parentId),
      bodyMd: null,
      providerBody: null,
      validation: null,
      intent: null,
      links: [],
      unitRefs: [],
      codePointers: [],
      classification: 'internal',
      estimate: null,
      agentSessionId: 'sess-parent',
      parentEpicKey: null,
      ticketSite: 'acme',
    });
    const created = await service.createDraft(ctx, {
      flavourKey: 'core/spike',
      site: 'acme',
      project: 'DEMO',
      parentDraftId: parentId,
    });
    expect(created.ok).toBe(false);
    if (!created.ok) {
      expect(created.error.code).toBe('not_found');
    }
  });

  it('returns validation_failed for cyclic flavour extends', async () => {
    const events = new RecordingEventSink();
    const cycleA: TicketFlavour = {
      apiVersion: 'ambrosio/v1',
      kind: 'TicketFlavour',
      metadata: { key: 'core/cycle-a', version: '1.0.0', extends: 'core/cycle-b' },
      spec: spikeFlavour.spec,
    };
    const cycleB: TicketFlavour = {
      apiVersion: 'ambrosio/v1',
      kind: 'TicketFlavour',
      metadata: { key: 'core/cycle-b', version: '1.0.0', extends: 'core/cycle-a' },
      spec: spikeFlavour.spec,
    };
    const { service } = buildService(events, { flavours: [cycleA, cycleB] });
    const created = await service.createDraft(ctx, {
      flavourKey: 'core/cycle-a',
      site: 'acme',
      project: 'DEMO',
    });
    expect(created.ok).toBe(false);
    if (!created.ok) {
      expect(created.error.code).toBe('validation_failed');
    }
  });
});

describe('TicketStudioService getDraft and listDrafts', () => {
  it('returns child draft ids on getDraft and listDrafts', async () => {
    const events = new RecordingEventSink();
    const { service, drafts } = buildService(events);
    const parentId = '00000000-0000-4000-8000-000000009801';
    const childId = '00000000-0000-4000-8000-000000009802';
    drafts.seed({
      id: parentId,
      workspaceId: ctx.workspaceId,
      flavourKey: 'core/spike',
      flavourVersion: '1.0.0',
      parentDraftId: null,
      status: 'draft',
      createdBy: ctx.actor,
      createdAt: new Date('2026-01-01T12:00:00.000Z'),
      updatedAt: new Date('2026-01-01T12:00:00.000Z'),
      spec: validSpikeSpec(parentId),
      bodyMd: null,
      providerBody: null,
      validation: null,
      intent: null,
      links: [],
      unitRefs: [],
      codePointers: [],
      classification: 'internal',
      estimate: null,
      agentSessionId: 'sess-parent',
      parentEpicKey: null,
      ticketSite: 'acme',
    });
    drafts.seed({
      id: childId,
      workspaceId: ctx.workspaceId,
      flavourKey: 'core/spike',
      flavourVersion: '1.0.0',
      parentDraftId: parentId,
      status: 'draft',
      createdBy: ctx.actor,
      createdAt: new Date('2026-01-01T12:00:00.000Z'),
      updatedAt: new Date('2026-01-01T12:00:00.000Z'),
      spec: validSpikeSpec(childId),
      bodyMd: null,
      providerBody: null,
      validation: null,
      intent: null,
      links: [],
      unitRefs: [],
      codePointers: [],
      classification: 'internal',
      estimate: null,
      agentSessionId: 'sess-child',
      parentEpicKey: null,
      ticketSite: 'acme',
    });
    const parent = await service.getDraft(ctx, parentId);
    expect(parent.ok).toBe(true);
    if (parent.ok) {
      expect(parent.value.childDraftIds).toContain(childId);
    }
    const listed = await service.listDrafts(ctx, { limit: 10 });
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      const parentRow = listed.value.find((row) => row.id === parentId);
      expect(parentRow?.childDraftIds).toContain(childId);
    }
  });
});

describe('TicketStudioService listFlavours', () => {
  it('groups flavours by profile with the active profile first', async () => {
    const events = new RecordingEventSink();
    const demoTask: TicketFlavour = {
      ...spikeFlavour,
      metadata: { key: 'demo-apps/task', version: '1.0.0', description: 'Demo task' },
    };
    const { service } = buildService(events, { flavours: [spikeFlavour, demoTask] });
    const listed = await service.listFlavours(ctx, 'demo-apps');
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.value.items[0]?.profile).toBe('demo-apps');
      expect(listed.value.items[0]?.active).toBe(true);
    }
  });
});

describe('TicketStudioService preview export-only', () => {
  it('previews when tickets.writes.enabled is off', async () => {
    const events = new RecordingEventSink();
    const { service, drafts } = buildService(events, {
      toggleOverrides: { 'tickets.writes.enabled': 'off' },
    });
    const created = await service.createDraft(ctx, {
      flavourKey: 'core/spike',
      site: 'acme',
      project: 'DEMO',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    const draftId = created.value.id;
    const row = await drafts.get({} as never, ctx.workspaceId, draftId);
    if (!row.ok || row.value === null) {
      return;
    }
    drafts.seed({ ...row.value, spec: validSpikeSpec(draftId) });
    const preview = await service.preview(ctx, draftId);
    expect(preview.ok).toBe(true);
  });
});

describe('TicketStudioService preview traceability footer', () => {
  it('omits the footer by default and includes it when github.posting.enabled is on', async () => {
    const eventsDisabled = new RecordingEventSink();
    const eventsEnabled = new RecordingEventSink();
    const disabled = buildService(eventsDisabled);
    const enabled = buildService(eventsEnabled, {
      toggleOverrides: { 'github.posting.enabled': 'on' },
    });
    const disabledPreview = await (async () => {
      const created = await disabled.service.createDraft(ctx, {
        flavourKey: 'core/spike',
        site: 'acme',
        project: 'DEMO',
      });
      if (!created.ok) {
        return null;
      }
      const draftId = created.value.id;
      const row = await disabled.drafts.get({} as never, ctx.workspaceId, draftId);
      if (!row.ok || row.value === null) {
        return null;
      }
      disabled.drafts.seed({ ...row.value, spec: validSpikeSpec(draftId) });
      return disabled.service.preview(ctx, draftId);
    })();
    expect(disabledPreview?.ok).toBe(true);
    expect(disabled.renderer.calls[0]?.options?.includeTraceabilityFooter).toBe(false);

    const enabledPreview = await (async () => {
      const created = await enabled.service.createDraft(ctx, {
        flavourKey: 'core/spike',
        site: 'acme',
        project: 'DEMO',
      });
      if (!created.ok) {
        return null;
      }
      const draftId = created.value.id;
      const row = await enabled.drafts.get({} as never, ctx.workspaceId, draftId);
      if (!row.ok || row.value === null) {
        return null;
      }
      enabled.drafts.seed({ ...row.value, spec: validSpikeSpec(draftId) });
      return enabled.service.preview(ctx, draftId);
    })();
    expect(enabledPreview?.ok).toBe(true);
    expect(enabled.renderer.calls[0]?.options?.includeTraceabilityFooter).toBe(true);
    expect(enabled.renderer.calls[0]?.options?.reviewer).toBe(ctx.actor);
  });
});

describe('TicketStudioService createDraft interview path', () => {
  it('lists all required sections missing after createDraft', async () => {
    const events = new RecordingEventSink();
    const { service, drafts, units } = buildService(events);
    const turns = new ScriptedAgentTurns();
    const created = await service.createDraft(ctx, {
      flavourKey: 'core/spike',
      site: 'acme',
      project: 'DEMO',
      intent: 'New spike',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    const draftId = created.value.id;
    expect(created.value.spec.sections).toEqual({});
    const interview = new TicketInterviewService(buildDeps(events), {
      drafts,
      flavours: new StaticFlavourSource([spikeFlavour]),
      units,
      turns,
    });
    const stream = await interview.interview(ctx, draftId, 'Start writing');
    expect(stream.ok).toBe(true);
    if (!stream.ok) {
      return;
    }
    for await (const _event of stream.value) {
      void _event;
    }
    const prompt = turns.requests[0]?.prompt ?? '';
    expect(prompt).toContain('goal');
    expect(prompt).toContain('background');
    expect(prompt).toContain('timebox');
  });
});
