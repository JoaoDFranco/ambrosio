// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import {
  SignalActionCardSchema,
  SignalConsumerOffsetSchema,
  SignalDlqRecordSchema,
  SignalEnvelopeSchema,
  SignalTriageResultSchema,
  SignalWorkflowRuleSchema,
} from './signal-bus-schemas';

const ENVELOPE = {
  connectorId: 'conn-1',
  connectorKind: 'incident-io',
  externalEventId: 'evt-1',
  externalEntityId: 'INC-1001',
  topicOrChannel: 'ops.incidents',
  eventType: 'incident.created',
  severity: 'critical',
  serviceTag: 'checkout',
  senderIsBot: false,
  lane: 'live',
  occurredAt: '2026-01-01T10:00:00Z',
  receivedAt: '2026-01-01T10:00:01Z',
  payload: { title: 'Elevated errors' },
  classification: 'internal',
} as const;

const TRIAGE = {
  classifierTier: 'L0_rule',
  urgency: 'P1_high',
  matchedProjectSlug: 'unassigned',
  summarySte100: 'Error rate is high.',
  recommendedWorkflowKey: 'incident/triage',
  cMin: 0.8,
  uncertain: false,
} as const;

describe('signal bus schemas', () => {
  it('round-trips an envelope and rejects extra properties', () => {
    expect(Value.Check(SignalEnvelopeSchema, ENVELOPE)).toBe(true);
    expect(Value.Check(SignalEnvelopeSchema, { ...ENVELOPE, listenPort: 80 })).toBe(false);
  });

  it('keeps offsets as decimal strings', () => {
    const offset = {
      connectorId: 'conn-1',
      partition: 'conn-1:INC-1001',
      offset: '42',
      committedAt: '2026-01-01T10:00:02Z',
    };
    expect(Value.Check(SignalConsumerOffsetSchema, offset)).toBe(true);
    expect(Value.Check(SignalConsumerOffsetSchema, { ...offset, offset: 42 })).toBe(false);
  });

  it('requires at least three attempts on a dead letter', () => {
    const record = {
      id: 'dlq-1',
      kind: 'signal',
      connectorId: 'conn-1',
      externalEventId: 'evt-1',
      attempts: 3,
      lastError: 'timeout',
      firstFailedAt: '2026-01-01T10:00:00Z',
      lastFailedAt: '2026-01-01T10:00:03Z',
    };
    expect(Value.Check(SignalDlqRecordSchema, record)).toBe(true);
    expect(Value.Check(SignalDlqRecordSchema, { ...record, attempts: 2 })).toBe(false);
  });

  it('bounds the triage summary and confidence', () => {
    expect(Value.Check(SignalTriageResultSchema, TRIAGE)).toBe(true);
    expect(Value.Check(SignalTriageResultSchema, { ...TRIAGE, cMin: 1.2 })).toBe(false);
    expect(
      Value.Check(SignalTriageResultSchema, { ...TRIAGE, summarySte100: 'x'.repeat(281) }),
    ).toBe(false);
  });

  it('accepts only known action strings on a card', () => {
    const card = {
      signalEventId: 'sig-1',
      connectorId: 'conn-1',
      topicOrChannel: 'ops.incidents',
      partitionKey: 'conn-1:INC-1001',
      triage: TRIAGE,
      promptQuestion: 'Run the triage workflow?',
      actions: ['run:incident/triage', 'choose_workflow', 'mute_rule:7d'],
    };
    expect(Value.Check(SignalActionCardSchema, card)).toBe(true);
    expect(Value.Check(SignalActionCardSchema, { ...card, actions: ['mute_rule:1y'] })).toBe(false);
  });

  it('round-trips a workflow rule and rejects unknown policies', () => {
    const rule = {
      id: 'rule-1',
      priorityOrder: 1,
      match: { connectorKind: 'pagerduty', excludeBots: true },
      policy: 'P0_ask_now',
      allowFocusBreak: true,
      createdBy: 'user',
    };
    expect(Value.Check(SignalWorkflowRuleSchema, rule)).toBe(true);
    expect(Value.Check(SignalWorkflowRuleSchema, { ...rule, policy: 'page_everyone' })).toBe(false);
  });
});
