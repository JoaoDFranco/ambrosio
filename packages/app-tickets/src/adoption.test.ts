// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import type { IntakeDossier, TicketFlavour } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { TicketStudioService } from './studio';
import type { ConfirmedIntakeDossier } from './ports/adoption';
import {
  FakeIntakeDossierLookup,
  InMemoryTicketDraftRepository,
  StaticFieldMapLookup,
  StaticFlavourSource,
  FakeTicketRenderer,
  StaticUnitClassificationLookup,
} from './testing/tickets-fakes';

const ctx: UseCaseContext = {
  actor: 'test.actor',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

const taskFlavour: TicketFlavour = {
  apiVersion: 'ambrosio/v1',
  kind: 'TicketFlavour',
  metadata: { key: 'demo-apps/task', version: '1.0.0' },
  spec: {
    target: { kind: 'Task', requiredFields: ['components'] },
    title: { style: 'imperative' },
    sections: [
      { key: 'background', heading: 'Background', required: true, format: 'paragraph' },
      { key: 'goal', heading: 'Goal', required: true, format: 'paragraph' },
      {
        key: 'acceptance_criteria',
        heading: 'Acceptance criteria',
        required: true,
        format: 'checklist',
      },
    ],
    rules: [
      'title-is-imperative',
      'acceptance-criteria-are-checklist',
      'one-testable-item-per-line',
    ],
    writer: { blueprint: 'ticket-writer' },
    workflow: 'task',
  },
};

function buildDeps(events: RecordingEventSink): AppDeps {
  return {
    clock: { now: () => new Date('2026-01-01T12:00:00.000Z') },
    ids: {
      next: (() => {
        let n = 0;
        return () => {
          n += 1;
          return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
        };
      })(),
    },
    uow: new InMemoryUnitOfWork(),
    events,
    settings: new StaticSettings(),
    toggles: new StaticToggles(),
    logger: newRecordingLogger(),
  };
}

function minimalDossier(intakeId: string, status: 'confirmed' | 'reconstructed'): IntakeDossier {
  return {
    schema: 'ambrosio.intake-dossier@1',
    intakeId,
    workItem: '018f1234-5678-7890-abcd-ef1234567890',
    origin: 'imported',
    depth: 'standard',
    depthReasons: ['imported'],
    inputs: {
      ticketSnapshot: 'snap-1',
      snapshotHash: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      brainWatermark: 1,
      repos: {},
    },
    spec: {
      flavour: 'demo-apps/task@1.0.0',
      status,
      sections: {
        background: { text: 'Imported background text.', sources: ['ticket:DEMO-1#description'] },
        goal: { text: 'Imported goal.', sources: ['ticket:DEMO-1#summary'] },
        acceptance_criteria: [
          { id: 'ac1', text: 'Criterion from the ticket.', sources: ['ticket:DEMO-1#ac'] },
        ],
      },
    },
    facts: [],
    conflicts: [],
    relatedWork: [],
    gaps: [],
    readiness: { definitionOfReady: 'passes', missing: [], blocking: [] },
    questions: [],
    assumptions: [],
    recommendation: { workKind: 'task', profiles: ['demo-apps'], repos: [] },
    usage: { toolCalls: 0, minutes: 0 },
    hash: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  };
}

function confirmedPackage(intakeId: string): ConfirmedIntakeDossier {
  const dossier = minimalDossier(intakeId, 'confirmed');
  return {
    dossier,
    issueKey: 'DEMO-1',
    snapshotId: dossier.inputs.ticketSnapshot,
    flavourKey: 'demo-apps/task',
    flavourVersion: '1.0.0',
    site: 'acme',
    project: 'DEMO',
    issueType: 'Task',
    title: 'Adopt confirmed task from intake',
    classification: 'internal',
    references: [],
    sections: {
      background: {
        value: 'Imported background text.',
        sources: [{ kind: 'field', ref: 'description' }],
      },
      goal: {
        value: 'Imported goal.',
        sources: [{ kind: 'field', ref: 'summary' }],
      },
      acceptance_criteria: {
        value: [{ id: 'ac1', text: 'Criterion from the ticket.' }],
        sources: [{ kind: 'comment', ref: 'comment-1' }],
      },
    },
  };
}

describe('TicketStudioService adoptFromIntake', () => {
  it('requires a confirmed dossier, preserves sources and issue link, validates and emits ticket.validated', async () => {
    const events = new RecordingEventSink();
    const intake = new FakeIntakeDossierLookup();
    const intakeId = 'intake-confirmed-1';
    intake.set(intakeId, confirmedPackage(intakeId));
    const drafts = new InMemoryTicketDraftRepository();
    const fieldMaps = new StaticFieldMapLookup();
    fieldMaps.set({
      provider: 'local_md',
      container: 'DEMO',
      kind: 'Task',
      fields: [{ id: 'components', name: 'Components', required: true, schemaType: 'array' }],
      fetchedAt: '2026-01-01T12:00:00.000Z',
    });
    const service = new TicketStudioService(
      buildDeps(events),
      {
        drafts,
        flavours: new StaticFlavourSource([taskFlavour]),
        fieldMaps,
        renderer: new FakeTicketRenderer(),
        units: new StaticUnitClassificationLookup(),
      },
      intake,
    );
    const adopted = await service.adoptFromIntake(ctx, { intakeId });
    expect(adopted.ok).toBe(true);
    if (!adopted.ok) {
      return;
    }
    expect(adopted.value.spec.origin).toBe('imported');
    if (adopted.value.spec.origin === 'imported') {
      expect(adopted.value.spec.source.issue).toBe('DEMO-1');
      const background = adopted.value.spec.sections.background;
      expect(typeof background).toBe('object');
    }
    const link = await drafts.getTicketLink({} as never, ctx.workspaceId, adopted.value.id);
    expect(link.ok).toBe(true);
    if (link.ok) {
      expect(link.value?.issueKey).toBe('DEMO-1');
    }
    expect(events.events.some((event) => event.type === 'ticket.validated')).toBe(true);
  });

  it('updates an adopted draft title without losing imported origin', async () => {
    const events = new RecordingEventSink();
    const intake = new FakeIntakeDossierLookup();
    const intakeId = 'intake-adopted-edit';
    intake.set(intakeId, confirmedPackage(intakeId));
    const drafts = new InMemoryTicketDraftRepository();
    const fieldMaps = new StaticFieldMapLookup();
    fieldMaps.set({
      provider: 'local_md',
      container: 'DEMO',
      kind: 'Task',
      fields: [{ id: 'components', name: 'Components', required: true, schemaType: 'array' }],
      fetchedAt: '2026-01-01T12:00:00.000Z',
    });
    const service = new TicketStudioService(
      buildDeps(events),
      {
        drafts,
        flavours: new StaticFlavourSource([taskFlavour]),
        fieldMaps,
        renderer: new FakeTicketRenderer(),
        units: new StaticUnitClassificationLookup(),
      },
      intake,
    );
    const adopted = await service.adoptFromIntake(ctx, { intakeId });
    expect(adopted.ok).toBe(true);
    if (!adopted.ok) {
      return;
    }
    const updated = await service.updateDraft(ctx, adopted.value.id, {
      title: 'Adopted title edit',
    });
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.value.spec.origin).toBe('imported');
      expect(updated.value.spec.title).toBe('Adopted title edit');
    }
  });

  it('rejects unconfirmed dossiers', async () => {
    const events = new RecordingEventSink();
    const intake = new FakeIntakeDossierLookup();
    const intakeId = 'intake-open-1';
    const dossier = minimalDossier(intakeId, 'reconstructed');
    intake.set(intakeId, {
      ...confirmedPackage(intakeId),
      dossier,
    });
    const service = new TicketStudioService(
      buildDeps(events),
      {
        drafts: new InMemoryTicketDraftRepository(),
        flavours: new StaticFlavourSource([taskFlavour]),
        fieldMaps: new StaticFieldMapLookup(),
        renderer: new FakeTicketRenderer(),
        units: new StaticUnitClassificationLookup(),
      },
      intake,
    );
    const adopted = await service.adoptFromIntake(ctx, { intakeId });
    expect(adopted.ok).toBe(false);
    if (!adopted.ok) {
      expect(adopted.error.code).toBe('precondition_failed');
    }
  });
});
