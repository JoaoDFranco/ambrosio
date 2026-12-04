// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { BlueprintManifest } from './blueprint-manifest';
import { ContextManifest } from './context-manifest';
import { KnowledgeUnit } from './knowledge-unit';
import { TicketFlavour } from './ticket-flavour';
import { ImportedTicketSpec, StudioTicketSpec } from './ticket-spec';
import { WorkflowDefinition } from './workflow';

const digest = `sha256:${'b'.repeat(64)}`;

describe('knowledge, ticket, blueprint, workflow and context message fixtures', () => {
  it('business-rule unit validates; dok 5, unknown status and stance neutral are rejected', () => {
    const unit = {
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
      scope: {
        domains: ['analytics', 'email'],
        concepts: ['acme/analytics/email/pixel-injection-outcome'],
        repos: [],
      },
      statement:
        'When an emailSend event has no pixelInjectionOutcome, use the legacy open-rate calculation.',
      body: { rule: 'Legacy semantics apply.' },
      tracks: { human: null, machine: null },
      evidence: [
        {
          source: 'ticket:DEMO-5818',
          locator: { section: 'Background' },
          quote: 'legacy',
          stance: 'supports',
        },
      ],
      validity: {
        observedAt: '2026-01-01',
        validFrom: null,
        validTo: null,
        lastVerifiedAt: '2026-02-01',
      },
      relations: [],
      provenance: {
        createdBy: 'run:018f1234-5678-7890-abcd-ef1234567890',
        acceptedBy: 'jane.doe',
        acceptedAt: '2026-03-28T12:00:00Z',
      },
    };
    expect(Value.Check(KnowledgeUnit, unit)).toBe(true);
    expect(Value.Check(KnowledgeUnit, { ...unit, dok: 5 })).toBe(false);
    expect(Value.Check(KnowledgeUnit, { ...unit, status: 'unknown' })).toBe(false);
    expect(
      Value.Check(KnowledgeUnit, {
        ...unit,
        evidence: [{ ...unit.evidence[0], stance: 'neutral' }],
      }),
    ).toBe(false);
  });

  it('spike flavour and a task featureFlagPlan validate as TicketFlavour', () => {
    const spike = {
      apiVersion: 'ambrosio/v1',
      kind: 'TicketFlavour',
      metadata: {
        key: 'spike',
        version: '1.0.0',
        extends: 'base-ticket',
        description: 'Spike flavour',
      },
      spec: {
        target: { kind: 'Spike', requiredFields: ['components', 'estimate'] },
        title: { style: 'imperative', prefix: '[Spike] ', maxLength: 120 },
        sections: [{ key: 'goal', heading: 'Goal', required: true, format: 'paragraph' }],
        rules: ['title-is-imperative'],
        writer: { blueprint: 'ticket-writer' },
        workflow: 'spike',
      },
    };
    expect(Value.Check(TicketFlavour, spike)).toBe(true);

    expect(
      Value.Check(TicketFlavour, {
        apiVersion: 'ambrosio/v1',
        kind: 'TicketFlavour',
        metadata: { key: 'demo-team/task', version: '1.0.0', extends: 'core/task' },
        spec: {
          target: { kind: 'Task', board: { id: null }, iteration: { allowBacklog: false } },
          title: { style: 'imperative' },
          sections: [
            {
              id: 'featureFlagPlan',
              requiredWhen: 'changesUserVisibleBehaviour',
              fields: ['flagName', 'type', 'scope', 'default', 'rolloutSteps', 'cleanupTicket'],
            },
          ],
          rules: [],
          writer: { blueprint: 'ticket-writer' },
          workflow: 'feature-task',
          policyBundles: ['good-code'],
        },
      }),
    ).toBe(true);
  });

  it('TicketSpec imported requires source and rejects draftId; studio requires draftId', () => {
    const studio = {
      schema: 'ambrosio.ticket/spike@1',
      draftId: '018f1234-5678-7890-abcd-ef1234567890',
      origin: 'studio',
      flavour: { key: 'spike', version: '1.0.0' },
      target: { provider: 'local_md', container: 'DEMO', kind: 'Spike' },
      title: 'Title',
      sections: { goal: 'text' },
      references: [],
      classification: 'internal',
    };
    expect(Value.Check(StudioTicketSpec, studio)).toBe(true);
    expect(Value.Check(StudioTicketSpec, { ...studio, draftId: undefined })).toBe(false);

    const imported = {
      schema: studio.schema,
      origin: 'imported',
      flavour: studio.flavour,
      target: studio.target,
      title: studio.title,
      source: { issue: 'DEMO-1', snapshot: 'snap-1' },
      sections: {
        goal: { value: 'text', sources: [{ kind: 'field', ref: 'summary' }] },
      },
      references: [],
      classification: 'internal',
    };
    expect(Value.Check(ImportedTicketSpec, imported)).toBe(true);
    expect(Value.Check(ImportedTicketSpec, { ...imported, draftId: studio.draftId })).toBe(false);
  });

  it('blueprint, workflow and context validate; script kind and placeholder hash fail', () => {
    expect(
      Value.Check(BlueprintManifest, {
        apiVersion: 'ambrosio/v1',
        kind: 'Blueprint',
        metadata: {
          key: 'reviewer-behaviour-preservation',
          version: '0.3.0',
          role: 'reviewer',
          description: 'Reviewer blueprint',
        },
        spec: {
          lane: 'interactive',
          modelClass: 'reviewer',
          thinking: 'medium',
          runtime: ['cursor-sdk-local'],
          instructions: 'instructions.md',
          skills: [],
          rubrics: [],
          context: { knowledgeFlavours: ['business-rule'], scope: 'from-diff', maxTokens: 1 },
          tools: { shell: { allow: ['rg'], deny: [] }, mcp: [], network: false },
          inputs: { schema: 'in.json' },
          outputs: [{ path: 'out.json', schema: 'out.json' }],
          budgets: { timeoutSec: 60 },
          evals: 'evals/',
        },
      }),
    ).toBe(true);

    expect(
      Value.Check(WorkflowDefinition, {
        apiVersion: 'ambrosio/v1',
        kind: 'Workflow',
        metadata: { key: 'feature-task', version: '1.0.0' },
        spec: { steps: [{ id: 'x', kind: 'script' }] },
      }),
    ).toBe(false);

    expect(
      Value.Check(ContextManifest, {
        stepId: 'step-1',
        budgetTokens: 1,
        usedTokens: 0,
        items: [{ type: 'ku', ref: 'x@r1', tokens: 1 }],
        hash: 'sha256:<hash>',
      }),
    ).toBe(false);
  });

  it('question dok null, paths/services scope, board name, workflow null, and agent exclusivity', () => {
    const baseKu = {
      schema: 'ambrosio.ku/question@1',
      key: 'acme/question/sdk',
      rev: 1,
      workspace: 'acme',
      flavour: 'question',
      status: 'accepted',
      dok: null,
      confidence: 'supported',
      humanConfirmed: true,
      classification: 'internal',
      halfLife: 'short',
      scope: {
        domains: ['platform'],
        concepts: [],
        repos: [],
        paths: ['apps/'],
        services: ['api'],
      },
      statement: 'Question?',
      body: {},
      tracks: { human: null, machine: null },
      evidence: [],
      validity: {
        observedAt: '2026-01-01',
        validFrom: null,
        validTo: null,
        lastVerifiedAt: '2026-01-02',
      },
      relations: [],
      provenance: {
        createdBy: 'human:jane',
        acceptedBy: 'jane.doe',
        acceptedAt: '2026-03-28T12:00:00Z',
      },
    };
    expect(Value.Check(KnowledgeUnit, baseKu)).toBe(true);
    expect(Value.Check(KnowledgeUnit, { ...baseKu, flavour: 'business-rule' })).toBe(false);

    expect(
      Value.Check(TicketFlavour, {
        apiVersion: 'ambrosio/v1',
        kind: 'TicketFlavour',
        metadata: { key: 'doc', version: '1.0.0' },
        spec: {
          target: { kind: 'Task', board: { name: 'Platform' } },
          title: { style: 'imperative' },
          sections: [{ key: 'goal', heading: 'Goal', required: true }],
          rules: [],
          writer: { blueprint: 'writer' },
          workflow: null,
        },
      }),
    ).toBe(true);

    expect(
      Value.Check(WorkflowDefinition, {
        apiVersion: 'ambrosio/v1',
        kind: 'Workflow',
        metadata: { key: 't', version: '1.0.0' },
        spec: {
          steps: [
            {
              id: 'plan-gate',
              kind: 'gate',
              mandatory: true,
              readOnly: false,
              approvalAction: 'plan.approve',
            },
            { id: 'bad-agent', kind: 'agent', blueprint: 'a', uses: 'b' },
          ],
        },
      }),
    ).toBe(false);

    expect(
      Value.Check(ContextManifest, {
        stepId: 's1',
        budgetTokens: 100,
        usedTokens: 10,
        items: [{ type: 'artifact', ref: 'run:1', tokens: 10 }],
        hash: digest,
        policyBundleHash: digest,
        bagSnapshotHash: digest,
      }),
    ).toBe(true);
  });
});
