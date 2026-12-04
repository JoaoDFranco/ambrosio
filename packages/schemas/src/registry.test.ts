// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { isErr, isOk } from '@ambrosio/kernel';

import {
  SCHEMA_ID_PATTERN,
  SCHEMA_REGISTRY,
  getSchema,
  listSchemaIds,
  validateById,
} from './registry';

describe('registry', () => {
  it('has unique ids that match SCHEMA_ID_PATTERN and registered $id values', () => {
    const ids = listSchemaIds();
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) {
      expect(id).toMatch(SCHEMA_ID_PATTERN);
      expect(SCHEMA_REGISTRY[id]?.$id).toBe(id);
    }
  });

  it('no longer registers a team profile message', () => {
    expect(listSchemaIds()).not.toContain('ambrosio.team-profile@1');
  });

  it('returns sorted schema ids', () => {
    const ids = [...listSchemaIds()];
    const sorted = [...ids].sort((left, right) => left.localeCompare(right));
    expect(ids).toEqual(sorted);
  });

  it('returns not_found for unknown ids', () => {
    const result = getSchema('ambrosio.missing-schema@1');
    expect(isErr(result)).toBe(true);
    if (isErr(result)) {
      expect(result.error.code).toBe('not_found');
    }
  });

  const ticketDocument = {
    schema: 'ambrosio.ticket/spike@1',
    draftId: '018f1234-5678-7890-abcd-ef1234567890',
    origin: 'studio',
    flavour: { key: 'spike', version: '1.0.0' },
    target: { provider: 'local_md', container: 'DEMO', kind: 'Spike' },
    title: 'Title',
    sections: { goal: 'Goal' },
    references: [],
    classification: 'internal',
  };

  const knowledgeUnitDocument = {
    schema: 'ambrosio.ku/business-rule@1',
    key: 'acme/analytics/email/missing-pixel-outcome-uses-legacy-open-rate',
    rev: 3,
    workspace: 'acme',
    flavour: 'business-rule',
    status: 'accepted',
    dok: 1,
    confidence: 'supported',
    humanConfirmed: true,
    classification: 'internal',
    halfLife: 'medium',
    scope: { domains: ['analytics'], concepts: [], repos: [] },
    statement: 'A missing outcome uses the legacy open-rate calculation.',
    body: {
      rule: 'A missing outcome means legacy open-rate semantics.',
      rationale: 'Older events omit the field.',
      enforcementPoints: [],
      exceptions: [],
    },
    tracks: { human: null, machine: null },
    evidence: [],
    validity: {
      observedAt: '2026-01-15',
      validFrom: null,
      validTo: null,
      lastVerifiedAt: '2026-03-01',
    },
    relations: [],
    provenance: {
      createdBy: 'run:018f1234-5678-7890-abcd-ef1234567890',
      acceptedBy: 'jane.doe',
      acceptedAt: '2026-03-28T12:00:00Z',
    },
  };

  it('accepts a flavoured ticket document under the ticket-spec registry id', () => {
    expect(isOk(validateById('ambrosio.ticket-spec@1', ticketDocument))).toBe(true);
  });

  it('accepts a flavoured knowledge unit under the knowledge-unit registry id', () => {
    expect(isOk(validateById('ambrosio.knowledge-unit@1', knowledgeUnitDocument))).toBe(true);
  });

  it('returns schema_mismatch when the document schema names a different family', () => {
    const result = validateById('ambrosio.ticket-spec@1', {
      ...ticketDocument,
      schema: 'ambrosio.ku/business-rule@1',
    });
    expect(isErr(result)).toBe(true);
    if (isErr(result)) {
      expect(result.error.code).toBe('schema_mismatch');
    }
  });

  it('returns schema_mismatch when a ticket document is validated as a knowledge unit', () => {
    const result = validateById('ambrosio.knowledge-unit@1', ticketDocument);
    expect(isErr(result)).toBe(true);
    if (isErr(result)) {
      expect(result.error.code).toBe('schema_mismatch');
    }
  });

  it('does not treat an output contract schema string as a document type id', () => {
    const result = validateById('ambrosio.output-contract@1', {
      path: 'out/findings.json',
      schema: 'ambrosio.review-findings@1',
    });
    expect(isOk(result)).toBe(true);
  });

  it('validates by id when families align', () => {
    const document = {
      schema: 'ambrosio.intake-dossier@1',
      intakeId: 'in_01',
      workItem: 'DEMO-1',
      origin: 'imported',
      depth: 'baseline',
      depthReasons: ['reason'],
      inputs: {
        ticketSnapshot: 'snap',
        snapshotHash: `sha256:${'a'.repeat(64)}`,
        brainWatermark: 1842,
        repos: { 'org/repo': 'b'.repeat(40) },
      },
      spec: {
        flavour: 'spike@1.0.0',
        status: 'confirmed',
        sections: { goal: { text: 'text', sources: ['src'] } },
      },
      facts: [],
      conflicts: [],
      relatedWork: [],
      gaps: [],
      readiness: { definitionOfReady: 'passes', missing: [], blocking: [] },
      questions: [],
      assumptions: [],
      recommendation: { workKind: 'feature', profiles: [], repos: [] },
      usage: { toolCalls: 0, minutes: 0 },
      hash: `sha256:${'c'.repeat(64)}`,
    };
    const result = validateById('ambrosio.intake-dossier@1', document);
    expect(isOk(result)).toBe(true);
  });
});
