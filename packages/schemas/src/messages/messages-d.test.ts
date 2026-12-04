// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { AgentPackageManifest, AgentPackageSourceManifest } from './agent-package';
import { EcosystemManifestEntry } from './ecosystem-entry';
import { ExplainerDocument } from './explainer';
import { ColleagueReview, PostedReviewPayload } from './colleague-review';
import { IntakeDossier } from './intake-dossier';
import { KnowledgeReference } from './knowledge-reference';

const gitSha = 'a'.repeat(40);
const hash = `sha256:${'b'.repeat(64)}`;
const contentHash = `sha256:${'c'.repeat(64)}`;

describe('explainer, ecosystem, dossier, package, reference and colleague review fixtures', () => {
  it('explainer validates and html is rejected when freeform is false', () => {
    const doc = {
      explainerId: 'ex_1',
      subject: { kind: 'pr', ref: 'acme/monolith#12345' },
      blocks: [
        { type: 'summary', text: 'Summary.', cites: ['ku_1'] },
        {
          type: 'diagram',
          format: 'mermaid',
          source: 'flowchart LR; A-->B',
          cites: ['anchor_7'],
        },
        {
          type: 'code',
          repo: 'acme/monolith',
          path: 'src/example.ts',
          sha: gitSha,
          lines: [10, 30],
        },
        {
          type: 'check',
          question: 'What happens when the flag is off?',
          answerCites: ['ku_9'],
        },
      ],
      freeform: false,
    };
    expect(Value.Check(ExplainerDocument, doc)).toBe(true);
    expect(Value.Check(ExplainerDocument, { ...doc, html: '<p>bad</p>' })).toBe(false);
  });

  it("ecosystem entry rejects a 'value' field", () => {
    expect(
      Value.Check(EcosystemManifestEntry, {
        path: '~/.cursor/skills/foo/SKILL.md',
        kind: 'skill',
        tool: 'cursor',
        scope: 'global',
        owner: 'me',
        bytes: 1,
        alwaysOnTokens: 0,
        onDemandTokens: 0,
        duplicateGroup: null,
        mcpWriteTools: null,
        lastModified: '2026-09-30',
        decision: null,
        value: 'secret',
      }),
    ).toBe(false);
  });

  it('dossier validates and a fact with an empty sources array is rejected', () => {
    const dossier = {
      schema: 'ambrosio.intake-dossier@1',
      intakeId: 'in_01',
      workItem: 'DEMO-0000',
      origin: 'imported',
      depth: 'deep',
      depthReasons: ['no acceptance criteria'],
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
          background: { text: 'Background.', sources: ['ticket:DEMO-0000#description'] },
        },
      },
      facts: [
        {
          id: 'f1',
          claim: 'ExampleFlag gates the read path',
          type: 'code-behaviour',
          confidence: 'verified',
          sources: [`gh:acme/monolith@${gitSha}:src/F.scala#L1-L2`],
        },
      ],
      conflicts: [],
      relatedWork: [],
      gaps: [],
      readiness: { definitionOfReady: 'fails', missing: [], blocking: [] },
      questions: [],
      assumptions: [],
      recommendation: { workKind: 'ticket-implementation', profiles: [], repos: [] },
      usage: { toolCalls: 0, minutes: 0 },
      hash,
    };
    expect(Value.Check(IntakeDossier, dossier)).toBe(true);
    expect(
      Value.Check(IntakeDossier, {
        ...dossier,
        facts: [{ ...dossier.facts[0], sources: [] }],
      }),
    ).toBe(false);
  });

  it("package and reference validate; unpinned git source, 'author' field and public merged_code are rejected", () => {
    const manifest = {
      apiVersion: 'ambrosio/v1',
      kind: 'AgentPackage',
      metadata: {
        key: 'reviewer-behaviour-preservation',
        version: '0.4.0',
        description: 'Finds behaviour changes.',
        license: 'Apache-2.0',
        source: { kind: 'git', url: 'https://example.com/repo.git', commit: gitSha },
        contentHash,
      },
      spec: {
        blueprint: 'blueprint.yaml',
        card: {
          whenToUse: ['metrics'],
          notFor: ['docs'],
          inputs: ['review-bundle'],
          outputs: ['findings.json'],
          typicalCost: { minutes: 6, cursorUsage: 'low' },
        },
        permissions: { shell: ['rg'], mcp: [], network: false, scripts: [] },
        knowledgeBag: {
          required: false,
          layers: ['public'],
          tokenBudget: 1500,
        },
        compat: { ambrosio: '>=1.1.0' },
      },
    };
    expect(Value.Check(AgentPackageManifest, manifest)).toBe(true);
    expect(
      Value.Check(AgentPackageSourceManifest, {
        ...manifest,
        metadata: {
          key: manifest.metadata.key,
          version: manifest.metadata.version,
          description: manifest.metadata.description,
          license: manifest.metadata.license,
        },
      }),
    ).toBe(true);
    expect(
      Value.Check(AgentPackageManifest, {
        ...manifest,
        metadata: {
          ...manifest.metadata,
          source: { kind: 'git', url: 'https://example.com/repo.git' },
        },
      }),
    ).toBe(false);

    const reference = {
      key: 'implementer-backend/ref/example@r1',
      agents: ['implementer-backend'],
      layer: 'team',
      kind: 'exemplar',
      body: 'Advisory body text.',
      pointers: [],
      appliesWhen: {},
      origin: 'human',
      source: { kind: 'manual' },
      status: 'active',
      weight: 0.5,
      usage: { injected: 0, cited: 0 },
    };
    expect(Value.Check(KnowledgeReference, reference)).toBe(true);
    expect(Value.Check(KnowledgeReference, { ...reference, author: 'someone' })).toBe(false);
    expect(
      Value.Check(KnowledgeReference, {
        ...reference,
        layer: 'public',
        source: { kind: 'merged_code' },
      }),
    ).toBe(false);
  });

  it('PostedReviewPayload accepts COMMENT and rejects APPROVE and REQUEST_CHANGES', () => {
    const payload = {
      event: 'COMMENT',
      commit_id: gitSha,
      body: 'Review summary.',
      comments: [{ path: 'src/a.ts', line: 1, side: 'RIGHT', body: 'nit' }],
    };
    expect(Value.Check(PostedReviewPayload, payload)).toBe(true);
    expect(Value.Check(PostedReviewPayload, { ...payload, event: 'APPROVE' })).toBe(false);
    expect(Value.Check(PostedReviewPayload, { ...payload, event: 'REQUEST_CHANGES' })).toBe(false);
  });

  it('colleague review validates with concrete inline comments', () => {
    expect(
      Value.Check(ColleagueReview, {
        review: 'xr_07',
        pr: 'acme/monolith#88',
        headSha: gitSha,
        brief: {
          focus: ['flag scope'],
          depth: 'standard',
          tone: 'direct',
          commentBudget: 1,
          execution: 'off',
        },
        drafts: [
          {
            finding: 'f_3',
            decision: 'post',
            kind: 'comment',
            path: 'src/a.ts',
            line: 2,
            side: 'RIGHT',
            body: 'Question about legacy path.',
          },
        ],
        payload: {
          event: 'COMMENT',
          commit_id: gitSha,
          body: 'Summary.',
          comments: [
            { path: 'src/a.ts', line: 2, side: 'RIGHT', body: 'Question about legacy path.' },
          ],
        },
        payloadHash: hash,
        approvalToken: null,
      }),
    ).toBe(true);
  });
});
