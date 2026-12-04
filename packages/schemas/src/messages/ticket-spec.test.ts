// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { ImportedTicketSpec, StudioTicketSpec, TicketSpec } from './ticket-spec';

const studioSpec = {
  schema: 'ambrosio.ticket/spike@1',
  draftId: '018f1234-5678-7890-abcd-ef1234567890',
  origin: 'studio',
  flavour: { key: 'spike', version: '1.0.0' },
  target: {
    provider: 'local_md',
    container: 'DEMO',
    kind: 'Spike',
    parentKey: 'DEMO-100',
    boardId: '42',
    iterationId: 'Sprint 12',
  },
  title: '[Spike] Validate the Cursor TypeScript SDK for local Ambrosio runs',
  sections: {
    goal: 'Confirm local SDK streaming.',
    investigation_areas: ['apps/server wiring'],
    acceptance_criteria: [
      {
        id: 'ac1',
        text: 'A local run starts in a test worktree and streams events to the console.',
      },
    ],
  },
  references: [{ kind: 'ku', ref: 'feature-flag@r1' }],
  classification: 'internal',
};

describe('ticket-spec', () => {
  it('validates studio specs with draftId and rejects draftId on imported specs', () => {
    expect(Value.Check(StudioTicketSpec, studioSpec)).toBe(true);
    expect(Value.Check(TicketSpec, studioSpec)).toBe(true);

    const imported = {
      schema: studioSpec.schema,
      origin: 'imported',
      flavour: studioSpec.flavour,
      target: studioSpec.target,
      title: studioSpec.title,
      source: { issue: 'DEMO-0000', snapshot: 'snap-1' },
      sections: {
        goal: {
          value: 'Imported goal text',
          sources: [{ kind: 'field', ref: 'description' }],
        },
      },
      references: studioSpec.references,
      classification: 'internal',
    };
    expect(Value.Check(ImportedTicketSpec, imported)).toBe(true);
    expect(
      Value.Check(TicketSpec, { ...studioSpec, origin: 'imported', draftId: studioSpec.draftId }),
    ).toBe(false);
    expect(Value.Check(ImportedTicketSpec, { ...imported, draftId: studioSpec.draftId })).toBe(
      false,
    );
  });

  it('rejects imported sections without non-empty per-section sources', () => {
    expect(
      Value.Check(ImportedTicketSpec, {
        schema: studioSpec.schema,
        origin: 'imported',
        flavour: studioSpec.flavour,
        target: studioSpec.target,
        title: studioSpec.title,
        source: { issue: 'DEMO-1', snapshot: 'snap' },
        sections: { goal: { value: 'text', sources: [] } },
        references: [],
        classification: 'internal',
      }),
    ).toBe(false);
  });
});
