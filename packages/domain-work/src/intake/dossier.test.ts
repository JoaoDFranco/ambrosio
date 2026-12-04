// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { assembleDossier, citationBaseRef, computeDossierHash, resolvesCitation } from './dossier';
import type { IntakeSource } from './sources';

const gitSha = 'a'.repeat(40);
const placeholderHash = `sha256:${'b'.repeat(64)}`;

const sampleFact = {
  id: 'f1',
  claim: 'ExampleFlag gates reads',
  type: 'code-behaviour' as const,
  confidence: 'verified' as const,
  sources: [`gh:acme/app@${gitSha}:src/example.ts#L1-L2`],
};

function baseBody() {
  return {
    intakeId: 'in_1',
    workItem: 'DEMO-1',
    origin: 'imported' as const,
    depth: 'deep' as const,
    depthReasons: ['not created by Ticket Studio'],
    inputs: {
      ticketSnapshot: 'snap_1',
      snapshotHash: placeholderHash,
      brainWatermark: 1,
      repos: { 'acme/app': gitSha },
    },
    spec: {
      flavour: 'demo-apps/task@1.0.0',
      status: 'reconstructed' as const,
      sections: {
        background: {
          text: 'Background.',
          sources: ['ticket:DEMO-1#description'],
        },
      },
    },
    facts: [sampleFact],
    conflicts: [],
    relatedWork: [],
    gaps: [],
    readiness: {
      definitionOfReady: 'passes' as const,
      missing: [],
      blocking: [],
    },
    questions: [
      { id: 'q1', blocking: false, audience: 'me' as const, status: 'answered' as const },
    ],
    assumptions: [],
    recommendation: {
      workKind: 'ticket-implementation',
      profiles: ['demo-apps'],
      repos: ['acme/app'],
    },
    usage: { toolCalls: 0, minutes: 0 },
  };
}

function readSources(): IntakeSource[] {
  const ticketSource: IntakeSource = {
    intakeRunId: 'run-1',
    kind: 'ticket',
    ref: 'ticket:DEMO-1',
    tool: null,
    query: null,
    resultHash: null,
    classification: 'internal',
    status: 'read',
    fetchedAt: '2026-02-01T00:00:00.000Z',
  };
  const gitSource: IntakeSource = {
    intakeRunId: 'run-1',
    kind: 'git',
    ref: `gh:acme/app@${gitSha}:src/example.ts`,
    tool: 'read_file',
    query: null,
    resultHash: 'sha256:file',
    classification: 'public',
    status: 'read',
    fetchedAt: '2026-02-01T00:00:00.000Z',
  };
  return [ticketSource, gitSource];
}

describe('assembleDossier', () => {
  it('fails when a fact has no sources', () => {
    const body = baseBody();
    const result = assembleDossier({
      body: {
        ...body,
        facts: [{ ...sampleFact, sources: [] }],
      },
      sources: readSources(),
      questions: [{ id: 'q1', status: 'answered' }],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
      expect(result.error.details?.['uncited']).toBeDefined();
    }
  });

  it('fails when a fact cites a skipped source and resolves answer citations only when answered', () => {
    const sources = readSources();
    const ticketSource = sources[0];
    const gitSource = sources[1];
    if (ticketSource === undefined || gitSource === undefined) {
      throw new Error('expected read sources');
    }
    const skipped: IntakeSource = {
      intakeRunId: ticketSource.intakeRunId,
      kind: ticketSource.kind,
      ref: 'ticket:SKIPPED',
      tool: ticketSource.tool,
      query: ticketSource.query,
      resultHash: ticketSource.resultHash,
      classification: ticketSource.classification,
      status: 'skipped',
      fetchedAt: ticketSource.fetchedAt,
    };
    const body = baseBody();
    const skippedResult = assembleDossier({
      body: {
        ...body,
        facts: [{ ...sampleFact, sources: ['ticket:SKIPPED'] }],
      },
      sources: [skipped, gitSource],
      questions: [{ id: 'q1', status: 'answered' }],
    });
    expect(skippedResult.ok).toBe(false);

    const answerOpen = assembleDossier({
      body: {
        ...body,
        spec: {
          ...body.spec,
          sections: {
            background: {
              text: 'Background.',
              sources: ['answer:q-open'],
            },
          },
        },
      },
      sources: readSources(),
      questions: [{ id: 'q-open', status: 'open' }],
    });
    expect(answerOpen.ok).toBe(false);

    const answerResolved = assembleDossier({
      body: {
        ...body,
        spec: {
          ...body.spec,
          sections: {
            background: {
              text: 'Background.',
              sources: ['answer:q1'],
            },
          },
        },
      },
      sources: readSources(),
      questions: [{ id: 'q1', status: 'answered' }],
    });
    expect(answerResolved.ok).toBe(true);
  });

  it('resolves fragment citations when the base ref matches a read source', () => {
    const ref = `gh:acme/app@${gitSha}:src/example.ts#L40-L58`;
    expect(citationBaseRef(ref)).toBe(`gh:acme/app@${gitSha}:src/example.ts`);
    expect(
      resolvesCitation(ref, {
        sources: readSources(),
        questions: [],
      }),
    ).toBe(true);
  });
});

describe('computeDossierHash', () => {
  it('is stable across key and source ordering and changes when a fact changes', () => {
    const assembled = assembleDossier({
      body: baseBody(),
      sources: readSources(),
      questions: [{ id: 'q1', status: 'answered' }],
    });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) {
      return;
    }
    const dossier = assembled.value;
    const firstFact = dossier.facts[0];
    if (firstFact === undefined) {
      throw new Error('expected a fact');
    }
    const reordered = {
      ...dossier,
      facts: [
        {
          ...firstFact,
          sources: [...firstFact.sources].reverse(),
        },
      ],
      inputs: {
        ...dossier.inputs,
        repos: { 'acme/app': gitSha },
      },
    };
    expect(computeDossierHash(reordered)).toBe(computeDossierHash(dossier));

    const shuffledRepos = {
      ...dossier,
      inputs: {
        ...dossier.inputs,
        repos: Object.fromEntries(Object.entries(dossier.inputs.repos).reverse()),
      },
    };
    expect(computeDossierHash(shuffledRepos)).toBe(computeDossierHash(dossier));

    const changedFact = {
      ...dossier,
      facts: [{ ...firstFact, claim: 'Different claim' }],
    };
    expect(computeDossierHash(changedFact)).not.toBe(computeDossierHash(dossier));
    expect(dossier.hash).toBe(computeDossierHash(dossier));
  });
});
