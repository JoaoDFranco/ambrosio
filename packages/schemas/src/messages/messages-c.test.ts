// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { DreamProposal, DreamRunReport } from './dream-report';
import { ModelProfiles } from './model-profiles';
import { PolicyRule } from './policy';
import { PrDependency, PrSnapshot } from './pr-snapshot';
import { OUTBOX_STATUSES, SlackOutboxMessage } from './slack-outbox';
import { UnitFlavour } from './unit-flavour';

describe('snapshot, flavour, policy, dream, model profile and outbox message fixtures', () => {
  it('PR snapshot validates; dependency with neither to nor gate is rejected', () => {
    expect(
      Value.Check(PrSnapshot, {
        pr: {
          repo: 'acme/monolith',
          number: 1,
          state: 'OPEN',
          draft: false,
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN',
          reviewDecision: null,
          ci: { state: 'passing', failing: [] },
          unresolvedThreads: 0,
          ticketKeys: [],
          workItemExternalKey: null,
          title: 'Example change',
          createdAt: '2026-03-28T12:00:00.000Z',
          authoredByAgent: false,
        },
        dependencies: [
          {
            kind: 'merge_after',
            source: 'human',
            status: 'open',
          },
        ],
        blockedBy: [],
      }),
    ).toBe(false);
    expect(
      Value.Check(PrDependency, {
        kind: 'deploy_after',
        to: 'acme/data-service#45',
        source: 'body_marker',
        status: 'open',
      }),
    ).toBe(true);
  });

  it('unit flavour and ff-003 rule validate; both-null check rejected', () => {
    expect(
      Value.Check(UnitFlavour, {
        key: 'core/feature-flag',
        memoryType: 'semantic',
        schema: { required: ['flagName'], properties: { flagName: { type: 'string' } } },
        verification: { method: 'code-anchor', anchor: 'FeatureFlag.scala' },
        halfLifeDays: 60,
        authority: { code: 1, tests: 0.9, doc: 0.5, meeting: 0.4, slack: 0.3 },
        dok: [1],
        template: 'book/feature-flag',
        extractors: ['pr-diff'],
      }),
    ).toBe(true);
    expect(
      Value.Check(PolicyRule, {
        id: 'ff-003',
        title: 'Never rename an existing feature flag',
        source: 'brainlift/feature-flags-at-acme',
        appliesWhen: 'diff.touches("**/FeatureFlag.scala")',
        check: { deterministic: 'rule text', agentic: null },
        severity: 'blocker',
        evidenceRequired: ['diff-hunk'],
      }),
    ).toBe(true);
    expect(
      Value.Check(PolicyRule, {
        id: 'bad',
        title: 't',
        source: 's',
        appliesWhen: 'x',
        check: { deterministic: null, agentic: null },
        severity: 'nit',
        evidenceRequired: [],
      }),
    ).toBe(false);
  });

  it('dream report validates; bad proposal confidence or evidence rejected', () => {
    const report = {
      dreamRun: 'dr_test',
      watermark: 0,
      budget: { usd: 0, minutes: 0 },
      spent: { usd: 0, minutes: 0 },
      phases: {
        snapshot: 'done',
        replay: 'done',
        integrate: 'done',
        verify: 'done',
        forget: 'done',
        rehearse: 'done',
      },
      proposals: [
        {
          id: 'p1',
          op: 'MERGE',
          riskClass: 'C',
          units: ['ku_a'],
          evidence: ['e1'],
          confidence: 0.5,
        },
      ],
      deferred: 0,
    };
    expect(Value.Check(DreamRunReport, report)).toBe(true);
    expect(
      Value.Check(DreamProposal, {
        id: 'p1',
        op: 'MERGE',
        riskClass: 'C',
        units: ['ku_a'],
        evidence: [],
        confidence: 0.5,
      }),
    ).toBe(false);
  });

  it('ModelProfiles rejects restricted and non-loopback baseUrl; outbox missing hash rejected', () => {
    expect(
      Value.Check(ModelProfiles, {
        jobs: { decision: { provider: 'cursor' } },
        dataPolicy: {
          allowCode: false,
          allowedClassifications: ['restricted'],
          neverSend: [],
        },
        providers: {},
      }),
    ).toBe(false);
    expect(
      Value.Check(ModelProfiles, {
        jobs: { decision: { provider: 'local' } },
        dataPolicy: {
          allowCode: true,
          allowedClassifications: ['internal'],
          neverSend: ['restricted'],
        },
        providers: { local: { baseUrl: 'http://example.com:11434/v1' } },
      }),
    ).toBe(false);
    expect(
      Value.Check(SlackOutboxMessage, {
        id: 'ob_2',
        destination: { type: 'dm', to: 'self' },
        text: 't',
        blocks: null,
        source: { kind: 'digest', id: 'dg_1' },
        scan: { secrets: 0, pii: 0, customerIds: 0 },
        status: 'draft',
      }),
    ).toBe(false);
  });

  it('UnitFlavour edge shapes and OUTBOX_STATUSES equals slack_outbox CHECK list', () => {
    expect(
      Value.Check(UnitFlavour, {
        key: 'meta/question',
        memoryType: 'meta',
        schema: { required: [], properties: {} },
        verification: { method: 'source-link' },
        halfLifeDays: null,
        authority: { code: 0.3, tests: 0.2, doc: 0.5, meeting: 0.4, slack: 0.3 },
        dok: [2, 3, 4],
        template: 'book/question',
        extractors: [],
        requiresHumanAuthorship: true,
      }),
    ).toBe(true);
    expect(OUTBOX_STATUSES).toEqual([
      'draft',
      'awaiting_approval',
      'approved',
      'sending',
      'sent',
      'failed',
      'unknown',
    ]);
  });
});
