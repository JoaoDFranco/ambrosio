// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { settingDefault } from './settings';
import {
  type ApprovalAction,
  APPROVAL_ACTIONS,
  APPROVAL_STATUSES,
  APPROVAL_TTL_MINUTES,
  ApprovalActionSchema,
  ApprovalBindingSchema,
  ApprovalViewSchema,
  requiredBinding,
} from './approvals';

const APPROVAL_ACTION_LIST = [
  'ticket.issue.create',
  'ticket.issue.update',
  'ticket.issue.transition',
  'ticket.comment.create',
  'github.pr.create',
  'github.review.own',
  'github.review.colleague',
  'github.comment.blockers',
  'slack.post',
  'catalogue.propose',
  'files.write_outside',
  'ecosystem.apply',
  'export.confidential',
  'sql.execute',
  'intake.confirm',
  'plan.approve',
  'agent.trust',
  'privacy.purge',
  'knowledge.accept',
  'changeset.override_quality',
  'brain.promote',
  'package.activate',
  'shell.export',
  'collab.acl.update',
] as const;

const REQUIRED_BINDING_BY_ACTION: Record<ApprovalAction, 'destination' | 'headSha' | null> = {
  'ticket.issue.create': 'destination',
  'ticket.issue.update': 'destination',
  'ticket.issue.transition': 'destination',
  'ticket.comment.create': 'destination',
  'github.pr.create': null,
  'github.review.own': 'headSha',
  'github.review.colleague': 'headSha',
  'github.comment.blockers': null,
  'slack.post': 'destination',
  'catalogue.propose': null,
  'files.write_outside': null,
  'ecosystem.apply': null,
  'export.confidential': null,
  'sql.execute': null,
  'intake.confirm': null,
  'plan.approve': null,
  'agent.trust': null,
  'privacy.purge': 'destination',
  'knowledge.accept': null,
  'changeset.override_quality': null,
  'brain.promote': null,
  'package.activate': null,
  'shell.export': null,
  'collab.acl.update': null,
};

describe('approvals vocabulary', () => {
  it('APPROVAL_ACTIONS lists exactly the 24 approval actions in order, without duplicates', () => {
    expect(APPROVAL_ACTIONS).toHaveLength(24);
    expect([...APPROVAL_ACTIONS]).toEqual([...APPROVAL_ACTION_LIST]);
    expect(new Set(APPROVAL_ACTIONS).size).toBe(24);
  });

  it('requiredBinding returns the expected binding field for all 24 actions', () => {
    for (const action of APPROVAL_ACTIONS) {
      expect(requiredBinding(action)).toBe(REQUIRED_BINDING_BY_ACTION[action]);
    }
  });

  it('requiredBinding is null for the knowledge, changeset and brain actions whose exactness the payload hash carries', () => {
    expect(requiredBinding('knowledge.accept')).toBeNull();
    expect(requiredBinding('changeset.override_quality')).toBeNull();
    expect(requiredBinding('brain.promote')).toBeNull();
  });

  it('ApprovalActionSchema accepts every action and rejects the legacy ticket-vendor names', () => {
    for (const action of APPROVAL_ACTIONS) {
      expect(Value.Check(ApprovalActionSchema, action)).toBe(true);
    }
    for (const legacy of [
      'legacy.issue.create',
      'legacy.issue.place',
      'legacy.comment.create',
      'legacy.issue.update',
    ]) {
      expect(Value.Check(ApprovalActionSchema, legacy)).toBe(false);
    }
  });

  it('ApprovalBinding rejects keys other than destination and headSha', () => {
    expect(Value.Check(ApprovalBindingSchema, { destination: 'tracker:PROJ-1' })).toBe(true);
    expect(Value.Check(ApprovalBindingSchema, { headSha: 'a'.repeat(40) })).toBe(true);
    expect(Value.Check(ApprovalBindingSchema, { baseRev: 3 })).toBe(false);
    expect(Value.Check(ApprovalBindingSchema, { destination: 'x', groundTruthSha: 'y' })).toBe(
      false,
    );
  });

  it('APPROVAL_TTL_MINUTES is 15 and equals settingDefault(approvals.ttlMinutes)', () => {
    expect(APPROVAL_TTL_MINUTES).toBe(15);
    expect(settingDefault('approvals.ttlMinutes')).toBe(15);
  });

  it('requiredBinding(slack.post) is destination and requiredBinding(github.review.colleague) is headSha', () => {
    expect(requiredBinding('slack.post')).toBe('destination');
    expect(requiredBinding('github.review.colleague')).toBe('headSha');
  });

  it('ApprovalView rejects an extra token property', () => {
    const valid = {
      id: '018f1234-5678-7890-abcd-ef1234567890',
      action: 'slack.post',
      payloadHash: 'sha256:' + 'a'.repeat(64),
      preview: { text: 'hello' },
      binding: { destination: 'C123' },
      status: 'issued',
      issuedAt: '2026-03-28T12:00:00Z',
      expiresAt: '2026-03-28T12:15:00Z',
      consumedAt: null,
    };
    expect(Value.Check(ApprovalViewSchema, valid)).toBe(true);
    expect(Value.Check(ApprovalViewSchema, { ...valid, token: 'secret' })).toBe(false);
  });

  it('ticket write actions require a destination binding and the four statuses are canonical', () => {
    expect(requiredBinding('ticket.comment.create')).toBe('destination');
    expect(requiredBinding('ticket.issue.update')).toBe('destination');
    expect(requiredBinding('ticket.issue.transition')).toBe('destination');
    expect([...APPROVAL_STATUSES]).toEqual(['issued', 'consumed', 'expired', 'revoked']);
  });

  it('requiredBinding returns destination for Slack, ticket and purge actions, headSha for both GitHub review actions, and null otherwise', () => {
    const destinationActions = [
      'ticket.issue.create',
      'ticket.issue.update',
      'ticket.issue.transition',
      'ticket.comment.create',
      'slack.post',
      'privacy.purge',
    ] as const;
    for (const action of destinationActions) {
      expect(requiredBinding(action)).toBe('destination');
    }
    expect(requiredBinding('github.review.own')).toBe('headSha');
    expect(requiredBinding('github.review.colleague')).toBe('headSha');
    expect(requiredBinding('sql.execute')).toBe(null);
  });

  it('APPROVAL_STATUSES equals issued, consumed, expired and revoked', () => {
    expect([...APPROVAL_STATUSES]).toEqual(['issued', 'consumed', 'expired', 'revoked']);
  });
});
