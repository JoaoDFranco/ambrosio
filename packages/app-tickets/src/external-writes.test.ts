// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { newSpecVersion } from '@ambrosio/domain-tickets';
import { buildTicketIssueUpdateApprovalPayload, type TicketSpec } from '@ambrosio/schemas';

import { buildTicketHarness, type TicketHarness } from './testing';

const ROOT = '10000000-0000-4000-8000-000000000001';
const ADOPTED = '10000000-0000-4000-8000-000000000009';
const TX = { __brand: 'Tx' } as const;

async function withPublishedTicket(h: TicketHarness): Promise<string> {
  h.seedDraft(ROOT);
  return h.publishDraft(ROOT);
}

function importedSpec(): TicketSpec {
  return {
    schema: 'ambrosio.ticket/task@1',
    origin: 'imported',
    source: { issue: 'DEMO-1', snapshot: 'snapshot-1' },
    flavour: { key: 'core/task', version: '1.0.0' },
    target: { provider: 'local_md', container: 'DEMO', kind: 'Task' },
    title: 'Adopted ticket',
    sections: {},
    references: [],
    classification: 'internal',
  };
}

describe('TicketExternalWriteService comments', () => {
  it('needs tickets.writes.enabled for a question comment', async () => {
    const h = buildTicketHarness({
      toggles: { 'tickets.writes.enabled': 'off', 'intake.externalQuestions': 'on' },
    });
    const result = await h.externalWrites.postQuestionComment(h.ctx, {
      subjectId: 'q1',
      provider: 'local_md',
      externalKey: 'DEMO-1',
      bodyMd: 'Which environment?',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('toggle_off');
    }
    expect(h.provider.writeCalls).toHaveLength(0);
  });

  it('needs intake.externalQuestions for a question comment', async () => {
    const h = buildTicketHarness({ toggles: { 'intake.externalQuestions': 'off' } });
    const key = await withPublishedTicket(h);
    const result = await h.externalWrites.postQuestionComment(h.ctx, {
      subjectId: 'q1',
      provider: 'local_md',
      externalKey: key,
      bodyMd: 'Which environment?',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('toggle_off');
      expect(result.error.details?.['toggle']).toBe('intake.externalQuestions');
    }
    expect(h.provider.callsOf('postComment')).toHaveLength(0);
  });

  it('needs intake.writeBack for a clarification', async () => {
    const h = buildTicketHarness({ toggles: { 'intake.writeBack': 'off' } });
    const key = await withPublishedTicket(h);
    const result = await h.externalWrites.postClarification(h.ctx, {
      subjectId: 'c1',
      provider: 'local_md',
      externalKey: key,
      bodyMd: 'Agreed: use staging.',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.details?.['toggle']).toBe('intake.writeBack');
    }
  });

  it('posts an approved question comment and journals it', async () => {
    const h = buildTicketHarness({ toggles: { 'intake.externalQuestions': 'on' } });
    const key = await withPublishedTicket(h);
    const body = 'Which environment?';
    const approvalId = h.approvals.issue(
      'ticket.comment.create',
      {
        provider: 'local_md',
        externalKey: key,
        bodyMarkdown: body,
        purpose: 'question',
        subjectId: 'q1',
      },
      `local_md:${key}`,
    );
    const result = await h.externalWrites.postQuestionComment(h.ctx, {
      subjectId: 'q1',
      provider: 'local_md',
      externalKey: key,
      bodyMd: body,
      approvalId,
    });
    expect(result.ok && result.value.kind).toBe('succeeded');
    const posted = h.provider.callsOf('postComment');
    expect(posted).toHaveLength(1);
    expect(posted[0]?.write.receipt.approvalId).toBe(approvalId);
    const journalled = h.operations.all().find((op) => op.opKind === 'comment');
    expect(journalled?.status).toBe('succeeded');
    expect(journalled?.targetKey).toBe(key);
  });

  it('does not send a second comment when the same question is submitted again', async () => {
    const h = buildTicketHarness({ toggles: { 'intake.externalQuestions': 'on' } });
    const key = await withPublishedTicket(h);
    const payload = {
      provider: 'local_md',
      externalKey: key,
      bodyMarkdown: 'Which environment?',
      purpose: 'question',
      subjectId: 'q1',
    };
    const input = {
      subjectId: 'q1',
      provider: 'local_md',
      externalKey: key,
      bodyMd: 'Which environment?',
    };
    const first = await h.externalWrites.postQuestionComment(h.ctx, {
      ...input,
      approvalId: h.approvals.issue('ticket.comment.create', payload, `local_md:${key}`),
    });
    const second = await h.externalWrites.postQuestionComment(h.ctx, {
      ...input,
      approvalId: h.approvals.issue('ticket.comment.create', payload, `local_md:${key}`),
    });
    expect(first.ok && second.ok && second.value.kind).toBe('succeeded');
    expect(h.provider.callsOf('postComment')).toHaveLength(1);
    expect(h.approvals.consumed.filter((c) => c.action === 'ticket.comment.create')).toHaveLength(1);
  });

  it('answers approval_invalid when the approval was bound to another issue', async () => {
    const h = buildTicketHarness({ toggles: { 'intake.externalQuestions': 'on' } });
    const key = await withPublishedTicket(h);
    const payload = {
      provider: 'local_md',
      externalKey: key,
      bodyMarkdown: 'Which environment?',
      purpose: 'question',
      subjectId: 'q1',
    };
    const result = await h.externalWrites.postQuestionComment(h.ctx, {
      subjectId: 'q1',
      provider: 'local_md',
      externalKey: key,
      bodyMd: 'Which environment?',
      approvalId: h.approvals.issue('ticket.comment.create', payload, 'local_md:DEMO-77'),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('approval_invalid');
    }
    expect(h.provider.callsOf('postComment')).toHaveLength(0);
  });

  it('answers approval_required without an approval id', async () => {
    const h = buildTicketHarness({ toggles: { 'intake.externalQuestions': 'on' } });
    const key = await withPublishedTicket(h);
    const result = await h.externalWrites.postQuestionComment(h.ctx, {
      subjectId: 'q1',
      provider: 'local_md',
      externalKey: key,
      bodyMd: 'Which environment?',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('approval_required');
    }
  });
});

describe('TicketExternalWriteService unknown outcomes', () => {
  async function unknownComment(
    h: TicketHarness,
    key: string,
    lost: boolean,
  ): Promise<{ operationId: string; body: string }> {
    const body = 'Agreed: use staging.';
    const payload = {
      provider: 'local_md',
      externalKey: key,
      bodyMarkdown: body,
      purpose: 'clarification',
      subjectId: 'c1',
    };
    if (lost) {
      h.provider.timeoutBeforeSend();
    } else {
      h.provider.timeoutAfterSend();
    }
    const result = await h.externalWrites.postClarification(h.ctx, {
      subjectId: 'c1',
      provider: 'local_md',
      externalKey: key,
      bodyMd: body,
      approvalId: h.approvals.issue('ticket.comment.create', payload, `local_md:${key}`),
    });
    if (!result.ok || result.value.kind !== 'unknown_outcome') {
      throw new Error('expected an unknown outcome');
    }
    return { operationId: result.value.operationId, body };
  }

  it('reports a sent write as already applied and settles on confirmation', async () => {
    const h = buildTicketHarness({ toggles: { 'intake.writeBack': 'on' } });
    const key = await withPublishedTicket(h);
    const { operationId, body } = await unknownComment(h, key, false);
    const inspected = await h.externalWrites.resolveUnknown(h.ctx, {
      operationId,
      decision: { kind: 'inspect' },
      bodyMd: body,
    });
    expect(inspected.ok && inspected.value).toEqual({
      kind: 'unknown_outcome',
      operationId,
      alreadyApplied: true,
    });
    const refused = await h.externalWrites.resolveUnknown(h.ctx, {
      operationId,
      decision: { kind: 'confirm_absent_then_retry' },
      bodyMd: body,
    });
    expect(refused.ok).toBe(false);
    const confirmed = await h.externalWrites.resolveUnknown(h.ctx, {
      operationId,
      decision: { kind: 'confirm_applied' },
      bodyMd: body,
    });
    expect(confirmed.ok && confirmed.value.kind).toBe('succeeded');
    expect(h.provider.callsOf('postComment')).toHaveLength(1);
  });

  it('retries a lost write with the same key and receipt and no second approval', async () => {
    const h = buildTicketHarness({ toggles: { 'intake.writeBack': 'on' } });
    const key = await withPublishedTicket(h);
    const consumedBefore = h.approvals.consumed.length;
    const { operationId, body } = await unknownComment(h, key, true);
    const retried = await h.externalWrites.resolveUnknown(h.ctx, {
      operationId,
      decision: { kind: 'confirm_absent_then_retry' },
      bodyMd: body,
    });
    expect(retried.ok && retried.value.kind).toBe('succeeded');
    const posts = h.provider.callsOf('postComment');
    expect(posts).toHaveLength(2);
    expect(posts[1]?.write.idempotencyKey).toBe(posts[0]?.write.idempotencyKey);
    expect(posts[1]?.write.receipt.approvalId).toBe(posts[0]?.write.receipt.approvalId);
    expect(h.approvals.consumed.length).toBe(consumedBefore + 1);
    expect(h.provider.peek(key)).not.toBeNull();
  });

  it('rejects a body that differs from the journalled payload', async () => {
    const h = buildTicketHarness({ toggles: { 'intake.writeBack': 'on' } });
    const key = await withPublishedTicket(h);
    const { operationId } = await unknownComment(h, key, true);
    const result = await h.externalWrites.resolveUnknown(h.ctx, {
      operationId,
      decision: { kind: 'confirm_absent_then_retry' },
      bodyMd: 'A different body',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('approval_invalid');
    }
  });
});

describe('TicketExternalWriteService updateDescription', () => {
  async function adoptedDraft(h: TicketHarness, confirmed: boolean): Promise<void> {
    await withPublishedTicket(h);
    h.seedDraft(ADOPTED, { spec: importedSpec() });
    const version = newSpecVersion(undefined, importedSpec());
    await h.specVersions.append(TX, ADOPTED, confirmed ? { ...version, confirmedAt: '2026-01-15T12:00:00.000Z', confirmedBy: 'test.actor' } : version);
  }

  function updatePayload(): unknown {
    return buildTicketIssueUpdateApprovalPayload({
      bodyMarkdown: '# Adopted ticket\n\n(rendered)',
      externalKey: 'DEMO-1',
      provider: 'local_md',
    });
  }

  it('refuses a draft that was not adopted from a ticket', async () => {
    const h = buildTicketHarness();
    await withPublishedTicket(h);
    const result = await h.externalWrites.updateDescription(h.ctx, { draftId: ROOT });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('precondition_failed');
    }
  });

  it('refuses an adopted draft whose spec is not confirmed', async () => {
    const h = buildTicketHarness();
    await adoptedDraft(h, false);
    const updatesBefore = h.provider.callsOf('updateIssue').length;
    const result = await h.externalWrites.updateDescription(h.ctx, { draftId: ADOPTED });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('precondition_failed');
    }
    expect(h.provider.callsOf('updateIssue')).toHaveLength(updatesBefore);
  });

  it('rewrites the description of a confirmed adopted draft under an exact approval', async () => {
    const h = buildTicketHarness();
    await adoptedDraft(h, true);
    const approvalId = h.approvals.issue('ticket.issue.update', updatePayload(), 'local_md:DEMO-1');
    const result = await h.externalWrites.updateDescription(h.ctx, { draftId: ADOPTED, approvalId });
    expect(result.ok && result.value.kind).toBe('succeeded');
    expect(h.provider.peek('DEMO-1')?.renderedBodyMd).toBe('# Adopted ticket\n\n(rendered)');
    expect(h.operations.all().find((op) => op.opKind === 'update' && op.step === 'update')?.status).toBe('succeeded');
  });

  it('answers approval_invalid when the approved payload differs from the rewrite', async () => {
    const h = buildTicketHarness();
    await adoptedDraft(h, true);
    const other = buildTicketIssueUpdateApprovalPayload({
      bodyMarkdown: 'something else',
      externalKey: 'DEMO-1',
      provider: 'local_md',
    });
    const approvalId = h.approvals.issue('ticket.issue.update', other, 'local_md:DEMO-1');
    const result = await h.externalWrites.updateDescription(h.ctx, { draftId: ADOPTED, approvalId });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('approval_invalid');
    }
  });
});
