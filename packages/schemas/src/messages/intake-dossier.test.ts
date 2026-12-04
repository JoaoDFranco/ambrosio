// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import {
  DossierConflict,
  DossierFact,
  DossierQuestion,
  FACT_TYPES,
  INTAKE_QUESTION_AUDIENCES,
  INTAKE_QUESTION_STATUSES,
  IntakeDossier,
} from './intake-dossier';

const gitSha = 'b'.repeat(40);
const hash = `sha256:${'c'.repeat(64)}`;

const dossier = {
  schema: 'ambrosio.intake-dossier@1',
  intakeId: 'in_01',
  workItem: 'DEMO-0000',
  origin: 'imported',
  depth: 'deep',
  depthReasons: ['not created by Ticket Studio', 'no acceptance criteria'],
  inputs: {
    ticketSnapshot: 'snap_07',
    snapshotHash: hash,
    brainWatermark: 1842,
    repos: { 'acme/monolith': gitSha },
  },
  spec: {
    flavour: 'demo-team/task@1.2.0',
    status: 'reconstructed',
    sections: {
      background: {
        text: 'Background text.',
        sources: ['ticket:DEMO-0000#description', 'ticket:DEMO-0000#comment-12'],
      },
      acceptance_criteria: [{ id: 'ac1', text: 'Done when shipped.', sources: ['answer:q1'] }],
    },
  },
  facts: [
    {
      id: 'f1',
      claim: 'ExampleFlag gates the read path',
      type: 'code-behaviour',
      confidence: 'verified',
      sources: [`gh:acme/monolith@${gitSha}:src/Flag.scala#L40-L58`],
    },
  ],
  conflicts: [
    {
      id: 'c1',
      about: 'default date range',
      between: ['ticket:DEMO-0000#description', 'ticket:DEMO-0000#comment-12'],
      suggested: 'the newer comment, from the reporter',
      status: 'asked:q1',
    },
  ],
  relatedWork: [{ kind: 'open-pr', ref: 'acme/monolith#99', note: 'touches the same files' }],
  gaps: [{ source: 'remote link to a Google Doc', reason: 'not readable with the approved tools' }],
  readiness: {
    definitionOfReady: 'fails',
    missing: ['acceptance criteria', 'estimate'],
    blocking: ['acceptance criteria'],
  },
  questions: [{ id: 'q1', blocking: true, audience: 'me', status: 'answered' }],
  assumptions: [{ id: 'a1', text: 'No backfill is needed', acceptedBy: 'me' }],
  recommendation: {
    workKind: 'ticket-implementation',
    profiles: ['demo-team'],
    repos: ['acme/monolith'],
  },
  usage: { toolCalls: 38, minutes: 22 },
  hash,
};

describe('intake-dossier', () => {
  it('requires the dossier watermark to be a non-negative integer', () => {
    expect(
      Value.Check(IntakeDossier, {
        ...dossier,
        inputs: { ...dossier.inputs, brainWatermark: 'w_1842' },
      }),
    ).toBe(false);
  });

  it('accepts the example dossier and rejects facts without sources', () => {
    expect(Value.Check(IntakeDossier, dossier)).toBe(true);
    expect(
      Value.Check(IntakeDossier, {
        ...dossier,
        facts: [{ ...dossier.facts[0], sources: [] }],
      }),
    ).toBe(false);
  });

  it('validates conflict asked status and question enums', () => {
    expect(Value.Check(DossierConflict, dossier.conflicts[0])).toBe(true);
    expect(Value.Check(DossierQuestion, dossier.questions[0])).toBe(true);
    expect(Value.Check(DossierFact, dossier.facts[0])).toBe(true);
    expect(FACT_TYPES).toContain('code-behaviour');
    expect(INTAKE_QUESTION_AUDIENCES).toContain('me');
    expect(INTAKE_QUESTION_STATUSES).toContain('answered');
  });
});
