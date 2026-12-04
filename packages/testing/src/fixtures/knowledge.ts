// SPDX-License-Identifier: Apache-2.0
import type { KnowledgeUnit } from '@ambrosio/schemas';

import { buildKnowledgeUnit } from '../builders';

function kuBase(overrides: Partial<KnowledgeUnit>): KnowledgeUnit {
  return buildKnowledgeUnit(overrides);
}

export const knowledgeUnitDok1Human: KnowledgeUnit = kuBase({
  dok: 1,
  flavour: 'business-rule',
  tracks: {
    human: {
      statement: 'Human-authored canonical rule text.',
      actor: 'human:demo.user',
      model: 'n/a',
    },
    machine: null,
  },
  humanConfirmed: true,
});

export const knowledgeUnitDok2Machine: KnowledgeUnit = kuBase({
  dok: 2,
  flavour: 'metric-definition',
  status: 'proposed',
  tracks: {
    human: null,
    machine: {
      statement: 'Machine extracted metric definition.',
      actor: 'run:018f1234-5678-7890-abcd-ef1234567890',
      model: 'demo-model',
    },
  },
  humanConfirmed: false,
});

export const knowledgeUnitDok3HumanAuthored: KnowledgeUnit = kuBase({
  dok: 3,
  flavour: 'decision',
  statement: 'We will keep the legacy path until backfill completes.',
  tracks: {
    human: {
      statement: 'Decision recorded by the owner before implementation.',
      actor: 'human:demo.user',
      model: 'n/a',
    },
    machine: null,
  },
  humanConfirmed: true,
});

export const knowledgeUnitDok4HumanAuthored: KnowledgeUnit = kuBase({
  dok: 4,
  flavour: 'pitfall',
  statement: 'Do not treat a missing field as an explicit omit.',
  tracks: {
    human: {
      statement: 'Pitfall written after a production incident review.',
      actor: 'human:demo.user',
      model: 'n/a',
    },
    machine: null,
  },
  humanConfirmed: true,
});

export const knowledgeUnitRestricted: KnowledgeUnit = kuBase({
  classification: 'restricted',
  statement: 'Restricted operational detail for tests.',
});

export const knowledgeUnitStale: KnowledgeUnit = kuBase({
  status: 'accepted',
  halfLife: 'short',
  validity: {
    observedAt: '2025-06-01',
    validFrom: null,
    validTo: null,
    lastVerifiedAt: '2025-06-01',
  },
});

export const knowledgeUnitContradictedClaim: KnowledgeUnit = kuBase({
  statement: 'The read path always uses the new column.',
  evidence: [
    {
      source: 'ticket:DEMO-1',
      locator: { section: 'Description' },
      quote: 'Always use the new column',
      stance: 'supports',
    },
    {
      source: 'ticket:DEMO-1#comment-c2',
      locator: { commentId: 'c2' },
      quote: 'Legacy path must remain when the flag is off',
      stance: 'contradicts',
    },
  ],
  relations: [
    {
      type: 'cites',
      target: 'gh:acme/app@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:src/example.ts#L10-L20',
    },
  ],
});

export const knowledgeFixtures = [
  knowledgeUnitDok1Human,
  knowledgeUnitDok2Machine,
  knowledgeUnitDok3HumanAuthored,
  knowledgeUnitDok4HumanAuthored,
  knowledgeUnitRestricted,
  knowledgeUnitStale,
  knowledgeUnitContradictedClaim,
] as const;
