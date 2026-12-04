// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { PlanPlacementChoice } from '@ambrosio/domain-tickets';
import { appError } from '@ambrosio/kernel';

import type { PreparedPublish } from './publish';
import { buildTicketHarness, type TicketHarness } from './testing';

const ROOT = '10000000-0000-4000-8000-000000000001';
const CHILD = '10000000-0000-4000-8000-000000000002';
const DESTINATION = 'local_md:DEMO';
const ITERATION: PlanPlacementChoice = { kind: 'iteration', iterationId: 'it-1' };

type Ready = Extract<PreparedPublish, { kind: 'ready' }>;

async function prepare(
  h: TicketHarness,
  draftId: string,
  placement: PlanPlacementChoice = ITERATION,
  childDraftIds: readonly string[] = [],
): Promise<Ready> {
  const prepared = await h.publish.preparePublish(h.ctx, draftId, placement, { childDraftIds });
  if (!prepared.ok || prepared.value.kind !== 'ready') {
    throw new Error('expected a ready publish plan');
  }
  return prepared.value;
}

function request(
  h: TicketHarness,
  ready: Ready,
  placement: PlanPlacementChoice = ITERATION,
  childDraftIds: readonly string[] = [],
): { approvalId: string; payloadHash: string; placement: PlanPlacementChoice; childDraftIds: readonly string[] } {
  return {
    approvalId: h.approvals.issue('ticket.issue.create', ready.payload, DESTINATION),
    payloadHash: ready.planPayloadHash,
    placement,
    childDraftIds,
  };
}

describe('TicketPublishService preparePublish', () => {
  it('rejects a draft that is not validated', async () => {
    const h = buildTicketHarness();
    h.seedDraft(ROOT, { status: 'draft' });
    const prepared = await h.publish.preparePublish(h.ctx, ROOT, ITERATION);
    expect(prepared.ok).toBe(false);
    if (!prepared.ok) {
      expect(prepared.error.code).toBe('precondition_failed');
    }
  });

  it('asks for a board when the configured board answers 404', async () => {
    const h = buildTicketHarness({ boardRef: { id: 123 } });
    h.seedDraft(ROOT);
    const prepared = await h.publish.preparePublish(h.ctx, ROOT, ITERATION);
    expect(prepared.ok).toBe(true);
    if (prepared.ok && prepared.value.kind === 'needs_board') {
      expect(prepared.value.mandatory).toBe(true);
      expect(prepared.value.reason).toContain('123');
      expect(prepared.value.suggestions.map((board) => board.id)).toEqual(['b1']);
    } else {
      throw new Error('expected a board question');
    }
  });

  it('asks for a board when the configured board is forbidden', async () => {
    const h = buildTicketHarness({ boardRef: { id: 7 } });
    h.provider.failBoard('7', 'forbidden');
    h.seedDraft(ROOT);
    const prepared = await h.publish.preparePublish(h.ctx, ROOT, ITERATION);
    expect(prepared.ok && prepared.value.kind === 'needs_board').toBe(true);
  });

  it('fails closed when the board filter has a condition that cannot be evaluated', async () => {
    const h = buildTicketHarness();
    h.provider.setBoardFilter('b1', {
      kind: 'scrum',
      conditions: [{ kind: 'unevaluable', description: 'saved query' }],
    });
    h.seedDraft(ROOT);
    const prepared = await h.publish.preparePublish(h.ctx, ROOT, ITERATION);
    expect(prepared.ok).toBe(false);
    if (!prepared.ok) {
      expect(prepared.error.code).toBe('precondition_failed');
    }
  });

  it('returns a plan whose approval payload carries the provider destination binding', async () => {
    const h = buildTicketHarness();
    h.seedDraft(ROOT);
    const ready = await prepare(h, ROOT);
    expect(ready.payload.binding).toEqual({ provider: 'local_md', container: 'DEMO' });
    expect(ready.plan.steps.map((step) => step.step)).toEqual(['create', 'place']);
    expect(ready.iterationQuestion.kind).toBe('choose_iteration');
  });

  it('rejects a placement that is not offered by the board question', async () => {
    const h = buildTicketHarness();
    h.seedDraft(ROOT);
    const prepared = await h.publish.preparePublish(h.ctx, ROOT, {
      kind: 'iteration',
      iterationId: 'closed-9',
    });
    expect(prepared.ok).toBe(false);
    if (!prepared.ok) {
      expect(prepared.error.code).toBe('validation_failed');
    }
  });
});

describe('TicketPublishService publish', () => {
  it('refuses with toggle_off and makes no provider call when ticket writes are off', async () => {
    const h = buildTicketHarness({ toggles: { 'tickets.writes.enabled': 'off' } });
    h.seedDraft(ROOT);
    const ready = await prepare(h, ROOT);
    const result = await h.publish.publish(h.ctx, ROOT, request(h, ready));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('toggle_off');
    }
    expect(h.provider.writeCalls).toHaveLength(0);
    expect(h.approvals.consumed).toHaveLength(0);
  });

  it('answers approval_required without an approval id', async () => {
    const h = buildTicketHarness();
    h.seedDraft(ROOT);
    const ready = await prepare(h, ROOT);
    const result = await h.publish.publish(h.ctx, ROOT, {
      payloadHash: ready.planPayloadHash,
      placement: ITERATION,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('approval_required');
    }
    expect(h.provider.writeCalls).toHaveLength(0);
  });

  it('answers approval_invalid when the request hash differs from the plan', async () => {
    const h = buildTicketHarness();
    h.seedDraft(ROOT);
    const ready = await prepare(h, ROOT);
    const result = await h.publish.publish(h.ctx, ROOT, {
      ...request(h, ready),
      payloadHash: `sha256:${'1'.repeat(64)}`,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('approval_invalid');
    }
    expect(h.provider.writeCalls).toHaveLength(0);
  });

  it('answers approval_invalid when the approval was issued for another destination', async () => {
    const h = buildTicketHarness();
    h.seedDraft(ROOT);
    const ready = await prepare(h, ROOT);
    const approvalId = h.approvals.issue('ticket.issue.create', ready.payload, 'local_md:OTHER');
    const result = await h.publish.publish(h.ctx, ROOT, { ...request(h, ready), approvalId });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('approval_invalid');
    }
    expect(h.provider.writeCalls).toHaveLength(0);
  });

  it('answers approval_used when an approval is replayed', async () => {
    const h = buildTicketHarness();
    h.seedDraft(ROOT);
    const ready = await prepare(h, ROOT);
    const first = request(h, ready);
    const published = await h.publish.publish(h.ctx, ROOT, first);
    expect(published.ok).toBe(true);
    h.drafts.seed({
      ...(await seededRow(h, ROOT)),
      status: 'validated',
    });
    const replay = await h.publish.publish(h.ctx, ROOT, first);
    expect(replay.ok).toBe(false);
    if (!replay.ok) {
      expect(['approval_used', 'conflict']).toContain(replay.error.code);
    }
    expect(h.provider.callsOf('createIssue')).toHaveLength(1);
  });

  it('consumes the approval before any provider write', async () => {
    const h = buildTicketHarness();
    h.seedDraft(ROOT);
    const ready = await prepare(h, ROOT);
    const consumedBefore: number[] = [];
    const original = h.provider.createIssue.bind(h.provider);
    h.provider.createIssue = (draft, write): ReturnType<typeof original> => {
      consumedBefore.push(h.approvals.consumed.length);
      return original(draft, write);
    };
    const result = await h.publish.publish(h.ctx, ROOT, request(h, ready));
    expect(result.ok).toBe(true);
    expect(consumedBefore).toEqual([1]);
    expect(h.approvals.consumed[0]?.action).toBe('ticket.issue.create');
    expect(h.approvals.consumed[0]?.binding?.destination).toBe(DESTINATION);
  });

  it('journals each step as in flight before the provider call', async () => {
    const h = buildTicketHarness();
    h.seedDraft(ROOT);
    const ready = await prepare(h, ROOT);
    const statusesAtCall: string[] = [];
    const originalCreate = h.provider.createIssue.bind(h.provider);
    h.provider.createIssue = (draft, write): ReturnType<typeof originalCreate> => {
      statusesAtCall.push(h.operations.all().find((op) => op.id === write.operationId)?.status ?? '');
      return originalCreate(draft, write);
    };
    const originalUpdate = h.provider.updateIssue.bind(h.provider);
    h.provider.updateIssue = (key, patch, write): ReturnType<typeof originalUpdate> => {
      statusesAtCall.push(h.operations.all().find((op) => op.id === write.operationId)?.status ?? '');
      return originalUpdate(key, patch, write);
    };
    const result = await h.publish.publish(h.ctx, ROOT, request(h, ready));
    expect(result.ok).toBe(true);
    expect(statusesAtCall).toEqual(['in_flight', 'in_flight']);
  });

  it('publishes, places, verifies and stores the link with both events', async () => {
    const h = buildTicketHarness();
    h.seedDraft(ROOT);
    const ready = await prepare(h, ROOT);
    const result = await h.publish.publish(h.ctx, ROOT, request(h, ready));
    expect(result.ok).toBe(true);
    if (!result.ok || result.value.kind !== 'published') {
      throw new Error('expected a published outcome');
    }
    expect(result.value.issueKeysByDraftId[ROOT]).toBe('DEMO-1');
    expect(h.provider.peek('DEMO-1')?.iteration?.id).toBe('it-1');
    const link = await h.links.getByDraft({ __brand: 'Tx' }, ROOT);
    expect(link.ok && link.value?.externalKey).toBe('DEMO-1');
    expect(link.ok && link.value?.driftStatus).toBe('in_sync');
    expect(h.events.events.map((event) => event.type)).toEqual(['ticket.published', 'ticket.placed']);
    const stored = await h.drafts.get({ __brand: 'Tx' }, h.ctx.workspaceId, ROOT);
    expect(stored.ok && stored.value?.status).toBe('published');
    expect(h.operations.all().every((op) => op.status === 'succeeded')).toBe(true);
  });

  it('places with the same receipt that created the issue', async () => {
    const h = buildTicketHarness();
    h.seedDraft(ROOT);
    const ready = await prepare(h, ROOT);
    await h.publish.publish(h.ctx, ROOT, request(h, ready));
    const [create] = h.provider.callsOf('createIssue');
    const [place] = h.provider.callsOf('updateIssue');
    expect(place?.write.receipt.approvalId).toBe(create?.write.receipt.approvalId);
    expect(place?.patch).toEqual({ placement: ITERATION });
    expect(h.approvals.consumed).toHaveLength(1);
  });

  it('records an unknown outcome after a timeout and never sends a second create', async () => {
    const h = buildTicketHarness();
    h.seedDraft(ROOT);
    const ready = await prepare(h, ROOT);
    h.provider.timeoutAfterSend();
    const result = await h.publish.publish(h.ctx, ROOT, request(h, ready));
    expect(result.ok).toBe(true);
    if (!result.ok || result.value.kind !== 'unknown_outcome') {
      throw new Error('expected an unknown outcome');
    }
    expect(h.provider.callsOf('createIssue')).toHaveLength(1);
    expect(h.provider.issueCount()).toBe(1);
    const unknown = h.operations.all().filter((row) => row.status === 'unknown');
    expect(unknown).toHaveLength(1);
    expect(h.provider.callsOf('updateIssue')).toHaveLength(0);
  });

  it('stops at the first failed step and summarises the partial result', async () => {
    const h = buildTicketHarness();
    h.seedDraft(ROOT);
    const ready = await prepare(h, ROOT);
    h.provider.updateIssue = (key, patch, write) => {
      void key;
      void patch;
      void write;
      return Promise.resolve({
        ok: false as const,
        error: appError('external_failed', 'iteration rejected'),
      });
    };
    const result = await h.publish.publish(h.ctx, ROOT, request(h, ready));
    expect(result.ok).toBe(true);
    if (!result.ok || result.value.kind !== 'failed') {
      throw new Error('expected a failed outcome');
    }
    expect(result.value.summary.existingIssueKeys).toEqual(['DEMO-1']);
    expect(result.value.summary.failedSteps.map((step) => step.step)).toEqual(['place']);
    expect(h.provider.writeCalls.map((call) => call.method)).toEqual(['createIssue']);
    const stored = await h.drafts.get({ __brand: 'Tx' }, h.ctx.workspaceId, ROOT);
    expect(stored.ok && stored.value?.status).toBe('failed');
  });

  it('creates a child only after its parent and links it to the parent key', async () => {
    const h = buildTicketHarness();
    h.seedDraft(ROOT);
    h.seedDraft(CHILD, { parentDraftId: ROOT });
    const ready = await prepare(h, ROOT, ITERATION, [CHILD]);
    expect(ready.plan.steps.map((step) => step.stepId)).toEqual([
      `${ROOT}:create`,
      `${ROOT}:place`,
      `${CHILD}:create`,
      `${CHILD}:link_parent`,
      `${CHILD}:place`,
    ]);
    const result = await h.publish.publish(h.ctx, ROOT, request(h, ready, ITERATION, [CHILD]));
    expect(result.ok && result.value.kind).toBe('published');
    const creates = h.provider.callsOf('createIssue');
    expect(creates.map((call) => call.draft.parentKey)).toEqual([undefined, 'DEMO-1']);
    expect(h.provider.peek('DEMO-2')?.parentKey).toBe('DEMO-1');
    expect(h.approvals.consumed).toHaveLength(1);
  });

  it('does not publish a child whose draft is not validated', async () => {
    const h = buildTicketHarness();
    h.seedDraft(ROOT);
    h.seedDraft(CHILD, { parentDraftId: ROOT, status: 'draft' });
    const prepared = await h.publish.preparePublish(h.ctx, ROOT, ITERATION, {
      childDraftIds: [CHILD],
    });
    expect(prepared.ok).toBe(false);
  });

  it('proposes the board as a default only after a successful publish when asked', async () => {
    const h = buildTicketHarness();
    h.seedDraft(ROOT);
    const prepared = await h.publish.preparePublish(h.ctx, ROOT, ITERATION, {
      saveBoardAsDefault: true,
    });
    if (!prepared.ok || prepared.value.kind !== 'ready') {
      throw new Error('expected a ready plan');
    }
    const result = await h.publish.publish(h.ctx, ROOT, {
      approvalId: h.approvals.issue('ticket.issue.create', prepared.value.payload, DESTINATION),
      payloadHash: prepared.value.planPayloadHash,
      placement: ITERATION,
      saveBoardAsDefault: true,
    });
    expect(result.ok).toBe(true);
    expect(h.boardDefaults.proposals).toEqual([{ boardId: 'b1', container: 'DEMO' }]);
  });
});

describe('TicketPublishService resolveUnknown', () => {
  async function unknownCreate(h: TicketHarness): Promise<string> {
    h.seedDraft(ROOT);
    const ready = await prepare(h, ROOT);
    h.provider.timeoutAfterSend();
    const result = await h.publish.publish(h.ctx, ROOT, request(h, ready));
    if (!result.ok || result.value.kind !== 'unknown_outcome') {
      throw new Error('expected an unknown outcome');
    }
    return result.value.operationId;
  }

  it('lists candidates and waits for a decision', async () => {
    const h = buildTicketHarness();
    const operationId = await unknownCreate(h);
    const resolved = await h.publish.resolveUnknown(h.ctx, operationId, null);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok || resolved.value.kind !== 'unknown_outcome') {
      throw new Error('expected candidates');
    }
    expect(resolved.value.candidates.map((candidate) => candidate.issueKey)).toEqual(['DEMO-1']);
    expect(resolved.value.allowedConfirmations).toEqual(['confirm_match', 'confirm_absent_then_retry']);
    expect(h.provider.callsOf('createIssue')).toHaveLength(1);
  });

  it('stores the confirmed key and marks the operation succeeded', async () => {
    const h = buildTicketHarness();
    const operationId = await unknownCreate(h);
    const resolved = await h.publish.resolveUnknown(h.ctx, operationId, {
      kind: 'confirm_match',
      issueKey: 'DEMO-1',
    });
    expect(resolved.ok && resolved.value).toEqual({
      kind: 'resolved',
      operationId,
      issueKey: 'DEMO-1',
    });
    const row = h.operations.all().find((op) => op.id === operationId);
    expect(row?.status).toBe('succeeded');
    expect(row?.targetKey).toBe('DEMO-1');
    expect(h.provider.callsOf('createIssue')).toHaveLength(1);
  });

  it('rejects a confirmed key that is not a candidate', async () => {
    const h = buildTicketHarness();
    const operationId = await unknownCreate(h);
    const resolved = await h.publish.resolveUnknown(h.ctx, operationId, {
      kind: 'confirm_match',
      issueKey: 'DEMO-99',
    });
    expect(resolved.ok).toBe(false);
  });

  it('retries with the same idempotency key, one more attempt and no second approval', async () => {
    const h = buildTicketHarness();
    const operationId = await unknownCreate(h);
    const before = h.operations.all().find((op) => op.id === operationId);
    const resolved = await h.publish.resolveUnknown(h.ctx, operationId, {
      kind: 'confirm_absent_then_retry',
    });
    expect(resolved.ok && resolved.value.kind).toBe('resolved');
    const creates = h.provider.callsOf('createIssue');
    expect(creates).toHaveLength(2);
    expect(creates[1]?.write.idempotencyKey).toBe(creates[0]?.write.idempotencyKey);
    expect(creates[1]?.write.receipt.approvalId).toBe(creates[0]?.write.receipt.approvalId);
    const after = h.operations.all().find((op) => op.id === operationId);
    expect(after?.attempts).toBe((before?.attempts ?? 0) + 1);
    expect(h.approvals.consumed).toHaveLength(1);
  });

  it('refuses to resolve an operation that is not unknown', async () => {
    const h = buildTicketHarness();
    h.seedDraft(ROOT);
    const ready = await prepare(h, ROOT);
    await h.publish.publish(h.ctx, ROOT, request(h, ready));
    const op = h.operations.all()[0];
    const resolved = await h.publish.resolveUnknown(h.ctx, op?.id ?? '', null);
    expect(resolved.ok).toBe(false);
  });

  it('lists the journalled operations of a plan', async () => {
    const h = buildTicketHarness();
    h.seedDraft(ROOT);
    const ready = await prepare(h, ROOT);
    await h.publish.publish(h.ctx, ROOT, request(h, ready));
    const plan = await h.publish.getPlan(h.ctx, ready.plan.planId);
    expect(plan.ok && plan.value.map((op) => op.step)).toEqual(['create', 'place']);
  });
});

async function seededRow(h: TicketHarness, id: string): Promise<Parameters<TicketHarness['drafts']['seed']>[0]> {
  const row = await h.drafts.get({ __brand: 'Tx' }, h.ctx.workspaceId, id);
  if (!row.ok || row.value === null) {
    throw new Error('draft missing');
  }
  return row.value;
}
