// SPDX-License-Identifier: Apache-2.0
import { appError, err, hashPayload, ok } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import type { IntakeRunView } from './intake';
import {
  buildIntakeHarness,
  defaultResearchOutput,
  type IntakeHarness,
} from './testing/intake-fakes';

const KEY = 'ABC-1';
const TICKET_REF = `ticket:${KEY}`;

function question(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    text: 'Which environments are in scope?',
    why: 'The ticket does not name them.',
    checkedRefs: [TICKET_REF],
    options: ['staging only', 'staging and production'],
    assumption: 'staging only',
    blocking: true,
    audience: 'me',
    topic: 'scope',
    impact: 5,
    ...overrides,
  };
}

function researcherReturns(h: IntakeHarness, questions: readonly Record<string, unknown>[]): void {
  h.turns.respond('intake-researcher', () =>
    ok({
      output: { ...defaultResearchOutput(KEY), questions },
      toolCalls: [],
      minutes: 1,
    }),
  );
}

function eventTypes(h: IntakeHarness): readonly string[] {
  return h.events.events.map((event) => event.type);
}

async function started(h: IntakeHarness): Promise<IntakeRunView> {
  const item = await h.seedItem();
  const result = await h.intakeService.start(h.ctx, item.id, {});
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

function confirmToken(h: IntakeHarness, view: IntakeRunView): string {
  if (view.dossier === null) {
    throw new Error('dossier missing');
  }
  return h.approvals.issue('intake.confirm', {
    specHash: hashPayload(view.dossier.spec),
    dossierHash: view.dossier.hash,
  });
}

describe('IntakeService.start', () => {
  it('starts an imported ticket at deep depth with its reasons and the deep budget', async () => {
    const h = buildIntakeHarness();
    const view = await started(h);

    expect(view.run.depth).toBe('deep');
    expect(view.run.depthReasons).toContain('not created by Ticket Studio');
    expect(view.run.budget.minutes).toBe(45);
    expect(view.run.budget.researchers).toBe(4);
    expect(view.run.status).toBe('ready');
    expect(eventTypes(h)).toContain('intake.started');
  });

  it('moves the work item into intake gathering and records every source it read', async () => {
    const h = buildIntakeHarness();
    const view = await started(h);
    const item = await h.uow.read((tx) =>
      h.workItems.get(tx, h.ctx.workspaceId, view.run.workItemId),
    );

    expect(item.ok && item.value?.status).toBe('intake');
    expect(view.sources.map((source) => source.ref)).toContain(TICKET_REF);
    expect(eventTypes(h)).toContain('intake.source_read');
  });

  it('caps a deep intake at four researchers even when settings ask for more', async () => {
    const h = buildIntakeHarness({
      settings: {
        'intake.budgets': {
          baseline: { minutes: 5, researchers: 1 },
          standard: { minutes: 15, researchers: 2 },
          deep: { minutes: 45, researchers: 9 },
        },
      },
    });
    await started(h);

    expect(h.turns.maxConcurrent).toBe(4);
  });

  it('returns the running intake instead of starting a second one', async () => {
    const h = buildIntakeHarness();
    const first = await started(h);
    const again = await h.intakeService.start(h.ctx, first.run.workItemId, {});

    expect(again.ok && again.value.run.id).toBe(first.run.id);
  });

  it('refuses to start from an unknown work item', async () => {
    const h = buildIntakeHarness();
    const result = await h.intakeService.start(h.ctx, 'missing', {});

    expect(!result.ok && result.error.code).toBe('not_found');
  });

  it('marks the dossier invalid when a fact cites an unknown source and blocks confirmation', async () => {
    const h = buildIntakeHarness();
    h.turns.respond('intake-researcher', () =>
      ok({
        output: {
          ...defaultResearchOutput(KEY),
          facts: [
            {
              id: 'fact-x',
              claim: 'Unsupported claim',
              type: 'opinion',
              confidence: 'inferred',
              sources: ['unknown:ref'],
            },
          ],
        },
        toolCalls: [],
        minutes: 1,
      }),
    );
    const view = await started(h);

    expect(view.run.status).toBe('validation_failed');
    expect(view.dossier).toBeNull();
    expect(view.run.validationIssues).toContain('unknown:ref');
    const confirmed = await h.intakeService.confirm(h.ctx, view.run.id, { approvalId: 'any' });
    expect(!confirmed.ok && confirmed.error.code).toBe('precondition_failed');
  });

  it('rejects research output that does not match the expected shape', async () => {
    const h = buildIntakeHarness();
    h.turns.respond('intake-researcher', () =>
      ok({ output: { nope: true }, toolCalls: [], minutes: 1 }),
    );
    const item = await h.seedItem();
    const result = await h.intakeService.start(h.ctx, item.id, {});

    expect(!result.ok && result.error.code).toBe('schema_mismatch');
  });
});

describe('IntakeService research tools', () => {
  it('records a call to an unapproved tool as forbidden and keeps it out of the dossier sources', async () => {
    const h = buildIntakeHarness();
    h.turns.respond('intake-researcher', () =>
      ok({
        output: defaultResearchOutput(KEY),
        toolCalls: [
          {
            server: 'docs',
            tool: 'search',
            args: { q: 'x' },
            ref: 'docs:page-1',
            resultHash: hashPayload('page'),
            classification: 'internal',
            failed: false,
            foundNew: true,
          },
        ],
        minutes: 1,
      }),
    );
    const view = await started(h);
    const source = view.sources.find((row) => row.ref === 'docs:page-1');

    expect(source?.forbidden).toBe(true);
    expect(source?.status).toBe('skipped');
  });

  it('reads a call to a tool the project approved', async () => {
    const h = buildIntakeHarness();
    h.tools.seed({
      id: 'tool-1',
      projectId: 'ABC',
      server: 'docs',
      tool: 'search',
      capability: 'read',
      status: 'approved',
      description: null,
      lastSeenAt: '2026-03-01T09:00:00.000Z',
    });
    h.turns.respond('intake-researcher', () =>
      ok({
        output: defaultResearchOutput(KEY),
        toolCalls: [
          {
            server: 'docs',
            tool: 'search',
            args: {},
            ref: 'docs:page-1',
            resultHash: hashPayload('page'),
            classification: 'internal',
            failed: false,
            foundNew: true,
          },
        ],
        minutes: 1,
      }),
    );
    const view = await started(h);

    expect(view.sources.find((row) => row.ref === 'docs:page-1')?.status).toBe('read');
    const policy = h.turns.calls[0]?.policy;
    expect(policy?.mcp.allow).toEqual([{ server: 'docs', tool: 'search' }]);
  });

  it('drops a restricted tool result and records only a skipped row', async () => {
    const h = buildIntakeHarness();
    h.tools.seed({
      id: 'tool-1',
      projectId: 'ABC',
      server: 'docs',
      tool: 'search',
      capability: 'read',
      status: 'approved',
      description: null,
      lastSeenAt: '2026-03-01T09:00:00.000Z',
    });
    h.turns.respond('intake-researcher', () =>
      ok({
        output: defaultResearchOutput(KEY),
        toolCalls: [
          {
            server: 'docs',
            tool: 'search',
            args: {},
            ref: 'docs:secret',
            resultHash: hashPayload('secret'),
            classification: 'restricted',
            failed: false,
            foundNew: true,
          },
        ],
        minutes: 1,
      }),
    );
    const view = await started(h);

    expect(view.sources.find((row) => row.ref === 'docs:secret')?.status).toBe('skipped');
  });
});

describe('IntakeService attachments', () => {
  const attachments = [
    { id: 'a1', name: 'design.pdf', classification: 'restricted', content: 'top secret body' },
    { id: 'a2', name: 'notes.txt', classification: 'internal', content: 'plain notes' },
  ];

  it('skips restricted attachment content and never stores it', async () => {
    const h = buildIntakeHarness({ toggles: { 'intake.attachments.content': 'on' } });
    const item = await h.seedItem({ snapshot: { attachmentsMeta: attachments } });
    const result = await h.intakeService.start(h.ctx, item.id, {});

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const restricted = result.value.sources.find((row) => row.ref === 'attachment:a1');
    const internal = result.value.sources.find((row) => row.ref === 'attachment:a2');
    expect(restricted?.status).toBe('skipped');
    expect(internal?.status).toBe('read');
    expect(internal?.resultHash).toBe(hashPayload('plain notes'));
    expect(JSON.stringify(result.value)).not.toContain('top secret body');
  });

  it('reads only attachment metadata while the content toggle is off', async () => {
    const h = buildIntakeHarness();
    const item = await h.seedItem({ snapshot: { attachmentsMeta: attachments } });
    const result = await h.intakeService.start(h.ctx, item.id, {});

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const internal = result.value.sources.find((row) => row.ref === 'attachment:a2');
    expect(internal?.resultHash).toBe(hashPayload({ id: 'a2', name: 'notes.txt' }));
    expect(JSON.stringify(result.value)).not.toContain('plain notes');
  });
});

describe('IntakeService questions', () => {
  it('defers the eighth question and keeps the round at seven', async () => {
    const h = buildIntakeHarness();
    researcherReturns(
      h,
      Array.from({ length: 8 }, (_, index) =>
        question({
          text: `Question ${String(index)}?`,
          blocking: false,
          topic: 'hygiene',
          impact: index,
        }),
      ),
    );
    const view = await started(h);

    expect(view.questions).toHaveLength(7);
    expect(view.run.deferredQuestions).toBe(1);
  });

  it('suggests a spike instead of opening a third question round', async () => {
    const h = buildIntakeHarness();
    researcherReturns(h, [question()]);
    let clarifierCalls = 0;
    h.turns.respond('intake-clarifier', () => {
      clarifierCalls += 1;
      return ok({
        output: {
          facts: [],
          conflicts: [],
          escalations: [],
          questions: [question({ text: `Follow-up ${String(clarifierCalls)}?` })],
        },
        toolCalls: [],
        minutes: 1,
      });
    });
    const first = await started(h);
    const firstQuestion = first.questions[0];
    if (firstQuestion === undefined) {
      throw new Error('missing question');
    }
    const second = await h.intakeService.answer(h.ctx, first.run.id, {
      kind: 'answer',
      questionId: firstQuestion.id,
      text: 'staging only',
    });
    expect(second.ok && second.value.run.round).toBe(2);
    if (!second.ok) {
      return;
    }
    const secondQuestion = second.value.questions.find((entry) => entry.round === 2);
    if (secondQuestion === undefined) {
      throw new Error('missing round two question');
    }
    const third = await h.intakeService.answer(h.ctx, first.run.id, {
      kind: 'answer',
      questionId: secondQuestion.id,
      text: 'yes',
    });

    expect(third.ok && third.value.suggestion).toEqual({ kind: 'spike' });
    expect(third.ok && third.value.questions.filter((entry) => entry.round === 3)).toHaveLength(0);
  });

  it('turns definition-of-ready gaps into non-blocking hygiene suggestions', async () => {
    const h = buildIntakeHarness();
    const item = await h.seedItem({
      readiness: { definitionOfReady: 'fails', missing: ['acceptance criteria'], blocking: [] },
    });
    const result = await h.intakeService.start(h.ctx, item.id, {});

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.hygieneSuggestions).toHaveLength(1);
    expect(result.value.questions.every((entry) => !entry.blocking)).toBe(true);
    expect(result.value.run.status).toBe('ready');
  });

  it('drafts external questions only when the toggle is on and never sends them', async () => {
    const off = buildIntakeHarness();
    researcherReturns(off, [question({ audience: 'owner' })]);
    await started(off);
    expect(off.outbox.drafts).toHaveLength(0);

    const on = buildIntakeHarness({ toggles: { 'intake.externalQuestions': 'on' } });
    researcherReturns(on, [question({ audience: 'owner' })]);
    const view = await started(on);

    expect(on.outbox.drafts).toHaveLength(1);
    expect(on.outbox.drafts[0]?.channel).toBe('ticket_comment');
    expect(view.questions[0]?.status).toBe('open');
    expect(view.questions[0]?.channel).toBe('ticket_comment');
  });

  it('waits for the owner while a blocking question is open and returns to gathering once answered', async () => {
    const h = buildIntakeHarness();
    researcherReturns(h, [question()]);
    const view = await started(h);
    const open = view.questions[0];
    if (open === undefined) {
      throw new Error('missing question');
    }
    const waiting = await h.uow.read((tx) =>
      h.workItems.get(tx, h.ctx.workspaceId, view.run.workItemId),
    );
    expect(waiting.ok && waiting.value?.intakeSubstate).toBe('waiting_for_me');

    const answered = await h.intakeService.answer(h.ctx, view.run.id, {
      kind: 'accept_assumption',
      questionId: open.id,
    });
    expect(answered.ok && answered.value.run.status).toBe('ready');
    const gathering = await h.uow.read((tx) =>
      h.workItems.get(tx, h.ctx.workspaceId, view.run.workItemId),
    );
    expect(gathering.ok && gathering.value?.intakeSubstate).toBe('gathering');
  });
});

describe('IntakeService.answer', () => {
  it('recomputes the dossier hash, emits the answer and proposes the settled decision', async () => {
    const h = buildIntakeHarness();
    researcherReturns(h, [question()]);
    const view = await started(h);
    const open = view.questions[0];
    if (open === undefined || view.dossier === null) {
      throw new Error('missing question or dossier');
    }
    const answered = await h.intakeService.answer(h.ctx, view.run.id, {
      kind: 'answer',
      questionId: open.id,
      text: 'staging only',
    });

    expect(answered.ok && answered.value.dossier?.hash).not.toBe(view.dossier.hash);
    expect(answered.ok && answered.value.run.dossierHash).toBe(
      answered.ok ? answered.value.dossier?.hash : null,
    );
    expect(eventTypes(h)).toContain('intake.answered');
    expect(h.knowledge.decisions).toEqual([
      { intakeRunId: view.run.id, question: open.text, answer: 'staging only' },
    ]);
  });

  it('proposes a clarifier eval case when a question is marked unnecessary', async () => {
    const h = buildIntakeHarness();
    researcherReturns(h, [question({ blocking: false, topic: 'hygiene' })]);
    const view = await started(h);
    const open = view.questions[0];
    if (open === undefined) {
      throw new Error('missing question');
    }
    await h.intakeService.answer(h.ctx, view.run.id, {
      kind: 'answer',
      questionId: open.id,
      text: 'obvious',
      unnecessary: true,
    });

    expect(h.evalCases.proposals).toEqual([{ intakeRunId: view.run.id, questionId: open.id }]);
  });

  it('marks a confirmed dossier stale when an answer changes afterwards', async () => {
    const h = buildIntakeHarness();
    researcherReturns(h, [question({ blocking: false, topic: 'hygiene' })]);
    const view = await started(h);
    const open = view.questions[0];
    if (open === undefined) {
      throw new Error('missing question');
    }
    const confirmed = await h.intakeService.confirm(h.ctx, view.run.id, {
      approvalId: confirmToken(h, view),
    });
    expect(confirmed.ok).toBe(true);

    const changed = await h.intakeService.answer(h.ctx, view.run.id, {
      kind: 'answer',
      questionId: open.id,
      text: 'changed my mind',
    });

    expect(changed.ok && changed.value.run.status).toBe('stale');
    expect(eventTypes(h)).toContain('dossier.stale');
  });
});

describe('IntakeService.changeDepth', () => {
  it('refuses to lower an imported intake without a reason', async () => {
    const h = buildIntakeHarness();
    const view = await started(h);
    const result = await h.intakeService.changeDepth(h.ctx, view.run.id, { depth: 'standard' });

    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('refuses to let an agent lower depth', async () => {
    const h = buildIntakeHarness();
    const view = await started(h);
    const result = await h.intakeService.changeDepth(
      { ...h.ctx, actor: 'agent:orchestrator' },
      view.run.id,
      { depth: 'standard', reason: 'looks small' },
    );

    expect(!result.ok && result.error.code).toBe('forbidden');
  });

  it('lets a person lower an imported intake to standard with a reason but never below it', async () => {
    const h = buildIntakeHarness();
    const view = await started(h);
    const lowered = await h.intakeService.changeDepth(h.ctx, view.run.id, {
      depth: 'standard',
      reason: 'small, well understood change',
    });
    expect(lowered.ok && lowered.value.run.depth).toBe('standard');
    expect(lowered.ok && lowered.value.run.budget.minutes).toBe(15);

    const tooLow = await h.intakeService.changeDepth(h.ctx, view.run.id, {
      depth: 'baseline',
      reason: 'even smaller',
    });
    expect(!tooLow.ok && tooLow.error.code).toBe('validation_failed');
  });

  it('raises depth freely', async () => {
    const h = buildIntakeHarness();
    const item = await h.seedItem({ origin: 'studio' });
    const result = await h.intakeService.start(h.ctx, item.id, {});
    expect(result.ok && result.value.run.depth).toBe('baseline');
    if (!result.ok) {
      return;
    }
    const raised = await h.intakeService.changeDepth(h.ctx, result.value.run.id, { depth: 'deep' });

    expect(raised.ok && raised.value.run.depth).toBe('deep');
    expect(raised.ok && raised.value.run.budget.researchers).toBe(4);
  });
});

describe('IntakeService.confirm', () => {
  it('refuses to confirm while a blocking question is open', async () => {
    const h = buildIntakeHarness();
    researcherReturns(h, [question()]);
    const view = await started(h);
    const result = await h.intakeService.confirm(h.ctx, view.run.id, {
      approvalId: confirmToken(h, view),
    });

    expect(!result.ok && result.error.code).toBe('precondition_failed');
  });

  it('consumes an approval bound to the spec and dossier hashes and refuses a reused token', async () => {
    const h = buildIntakeHarness();
    const view = await started(h);
    const token = confirmToken(h, view);
    const confirmed = await h.intakeService.confirm(h.ctx, view.run.id, { approvalId: token });

    expect(confirmed.ok && confirmed.value.run.status).toBe('confirmed');
    expect(confirmed.ok && confirmed.value.run.confirmedByToken).toBe(token);
    expect(confirmed.ok && confirmed.value.run.confirmationPath).toBe('approval');
    expect(eventTypes(h)).toContain('intake.confirmed');
    const item = await h.uow.read((tx) =>
      h.workItems.get(tx, h.ctx.workspaceId, view.run.workItemId),
    );
    expect(item.ok && item.value?.intakeSubstate).toBe('confirmed');

    const second = await h.seedItem({ key: 'ABC-2' });
    const secondView = await h.intakeService.start(h.ctx, second.id, {});
    expect(secondView.ok).toBe(true);
    if (!secondView.ok) {
      return;
    }
    const reused = await h.intakeService.confirm(h.ctx, secondView.value.run.id, {
      approvalId: token,
    });
    expect(!reused.ok && reused.error.code).toBe('approval_used');
  });

  it('rejects an approval that is bound to a different dossier', async () => {
    const h = buildIntakeHarness();
    const view = await started(h);
    const wrong = h.approvals.issue('intake.confirm', { specHash: 'x', dossierHash: 'y' });
    const result = await h.intakeService.confirm(h.ctx, view.run.id, { approvalId: wrong });

    expect(!result.ok && result.error.code).toBe('approval_invalid');
  });

  it('reuses the publish-time approval for an unchanged baseline studio intake', async () => {
    const h = buildIntakeHarness();
    const item = await h.seedItem({ origin: 'studio' });
    const view = await h.intakeService.start(h.ctx, item.id, {});
    expect(view.ok && view.value.run.depth).toBe('baseline');
    if (!view.ok) {
      return;
    }
    h.ticketLookup.confirmation = {
      approvalId: 'publish-approval',
      specHash: view.value.run.specHash ?? '',
    };
    const confirmed = await h.intakeService.confirm(h.ctx, view.value.run.id, {
      approvalId: 'unused',
    });

    expect(confirmed.ok && confirmed.value.run.confirmationPath).toBe('publish_time');
    expect(confirmed.ok && confirmed.value.run.confirmedByToken).toBe('publish-approval');
  });

  it('falls back to a normal approval when no publish-time approval exists', async () => {
    const h = buildIntakeHarness();
    const item = await h.seedItem({ origin: 'studio' });
    const view = await h.intakeService.start(h.ctx, item.id, {});
    if (!view.ok) {
      throw new Error(view.error.message);
    }
    const confirmed = await h.intakeService.confirm(h.ctx, view.value.run.id, {
      approvalId: confirmToken(h, view.value),
    });

    expect(confirmed.ok && confirmed.value.run.confirmationPath).toBe('approval');
  });

  it('falls back to a normal approval when the publish-time spec no longer matches', async () => {
    const h = buildIntakeHarness();
    const item = await h.seedItem({ origin: 'studio' });
    const view = await h.intakeService.start(h.ctx, item.id, {});
    if (!view.ok) {
      throw new Error(view.error.message);
    }
    h.ticketLookup.confirmation = { approvalId: 'publish-approval', specHash: 'sha256:other' };
    const confirmed = await h.intakeService.confirm(h.ctx, view.value.run.id, {
      approvalId: confirmToken(h, view.value),
    });

    expect(confirmed.ok && confirmed.value.run.confirmationPath).toBe('approval');
  });
});

describe('IntakeService.checkStaleness', () => {
  it('emits dossier.stale when the ticket was edited after the snapshot', async () => {
    const h = buildIntakeHarness();
    const view = await started(h);
    h.tickets.seedIssue(KEY, {
      title: 'Add the thing',
      snapshot: { providerFields: { summary: 'Add the thing, but different' } },
    });
    h.clock.advanceMinutes(20);
    const result = await h.intakeService.checkStaleness(h.ctx, view.run.id, { trigger: 'timer' });

    expect(result.ok && result.value.stale).toBe(true);
    expect(result.ok && result.value.reasons).toContain('ticket_changed');
    expect(eventTypes(h)).toContain('dossier.stale');
    const after = await h.intakeService.get(h.ctx, view.run.id);
    expect(after.ok && after.value.run.status).toBe('stale');
  });

  it('skips the re-read until the staleness interval has passed unless it is a step boundary', async () => {
    const h = buildIntakeHarness();
    const view = await started(h);
    h.tickets.seedIssue(KEY, {
      title: 'Add the thing',
      snapshot: { providerFields: { summary: 'changed' } },
    });
    h.clock.advanceMinutes(5);
    const early = await h.intakeService.checkStaleness(h.ctx, view.run.id, { trigger: 'timer' });
    expect(early.ok && early.value.stale).toBe(false);

    const boundary = await h.intakeService.checkStaleness(h.ctx, view.run.id, {
      trigger: 'step_boundary',
    });
    expect(boundary.ok && boundary.value.stale).toBe(true);
  });

  it('reports a current dossier as not stale', async () => {
    const h = buildIntakeHarness();
    const view = await started(h);
    h.clock.advanceMinutes(30);
    const result = await h.intakeService.checkStaleness(h.ctx, view.run.id, { trigger: 'timer' });

    expect(result.ok && result.value).toEqual({ stale: false, reasons: [] });
    expect(eventTypes(h)).not.toContain('dossier.stale');
  });

  it('notices a moved brain watermark and repository head', async () => {
    const h = buildIntakeHarness();
    const view = await started(h);
    h.knowledge.watermarkValue = 2;
    h.code.repoShas = { 'acme/app': 'b'.repeat(40) };
    const result = await h.intakeService.checkStaleness(h.ctx, view.run.id, {
      trigger: 'step_boundary',
    });

    expect(result.ok && result.value.reasons).toEqual([
      'brain_watermark_changed',
      'repository_sha_changed',
    ]);
  });
});

describe('IntakeService.addSource', () => {
  it('records a manual source and refreshes the sources fingerprint', async () => {
    const h = buildIntakeHarness();
    const view = await started(h);
    const added = await h.intakeService.addSource(h.ctx, view.run.id, {
      kind: 'document',
      ref: 'doc:design',
      content: 'design notes',
      classification: 'internal',
    });

    expect(added.ok && added.value.sources.some((row) => row.ref === 'doc:design')).toBe(true);
    expect(added.ok && added.value.run.inputs.sourcesHash).not.toBe(view.run.inputs.sourcesHash);
  });

  it('drops restricted manual content and records only a skipped row', async () => {
    const h = buildIntakeHarness();
    const view = await started(h);
    const added = await h.intakeService.addSource(h.ctx, view.run.id, {
      kind: 'document',
      ref: 'doc:secret',
      content: 'confidential payroll data',
      classification: 'restricted',
    });

    expect(added.ok && added.value.sources.find((row) => row.ref === 'doc:secret')?.status).toBe(
      'skipped',
    );
    expect(JSON.stringify(added.ok ? added.value : null)).not.toContain('payroll');
  });
});

describe('IntakeService snapshot sanitising', () => {
  const attachments = [
    { id: 'a1', name: 'design.pdf', classification: 'restricted', content: 'top secret body' },
    { id: 'a2', name: 'notes.txt', classification: 'internal', content: 'plain notes' },
  ];

  it('keeps attachment content out of prompts and the stored snapshot while the toggle is off', async () => {
    const h = buildIntakeHarness();
    const item = await h.seedItem({ snapshot: { attachmentsMeta: attachments } });
    const result = await h.intakeService.start(h.ctx, item.id, {});
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const stored = await h.uow.read((tx) => h.intake.getSnapshot(tx, result.value.run.id));

    expect(JSON.stringify(h.turns.calls)).not.toContain('plain notes');
    expect(JSON.stringify(h.turns.calls)).not.toContain('top secret body');
    expect(JSON.stringify(stored)).not.toContain('plain notes');
    expect(JSON.stringify(stored)).not.toContain('top secret body');
  });

  it('keeps restricted attachment bodies out of prompts and the stored snapshot even when the toggle is on', async () => {
    const h = buildIntakeHarness({ toggles: { 'intake.attachments.content': 'on' } });
    const item = await h.seedItem({ snapshot: { attachmentsMeta: attachments } });
    const result = await h.intakeService.start(h.ctx, item.id, {});
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const stored = await h.uow.read((tx) => h.intake.getSnapshot(tx, result.value.run.id));

    expect(JSON.stringify(h.turns.calls)).not.toContain('top secret body');
    expect(JSON.stringify(stored)).not.toContain('top secret body');
    expect(JSON.stringify(stored)).toContain('plain notes');
  });
});

describe('IntakeService escalation and failure handling', () => {
  it('runs more research under the escalated budget after a finding raises the depth', async () => {
    const h = buildIntakeHarness();
    const item = await h.seedItem({ origin: 'studio' });
    let researcherTurns = 0;
    h.turns.respond('intake-researcher', () => {
      researcherTurns += 1;
      return ok({
        output: {
          ...defaultResearchOutput(KEY),
          escalations: researcherTurns === 1 ? ['conflict'] : [],
        },
        toolCalls: [],
        minutes: 1,
      });
    });
    const result = await h.intakeService.start(h.ctx, item.id, {});

    expect(result.ok).toBe(true);
    const depths = h.turns.calls.map((call) => (call.prompt.context as { depth: string }).depth);
    expect(depths[0]).toBe('baseline');
    expect(depths[depths.length - 1]).not.toBe('baseline');
    expect(result.ok && result.value.run.depth).toBe(depths[depths.length - 1]);
  });

  it('returns validation_failed instead of throwing when no researcher is configured', async () => {
    const h = buildIntakeHarness({
      settings: {
        'intake.budgets': {
          baseline: { minutes: 5, researchers: 0 },
          standard: { minutes: 15, researchers: 0 },
          deep: { minutes: 45, researchers: 0 },
        },
      },
    });
    const item = await h.seedItem();
    const result = await h.intakeService.start(h.ctx, item.id, {});

    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('marks the run stale when a source is added after confirmation', async () => {
    const h = buildIntakeHarness();
    const view = await started(h);
    const confirmed = await h.intakeService.confirm(h.ctx, view.run.id, {
      approvalId: confirmToken(h, view),
    });
    expect(confirmed.ok).toBe(true);
    const added = await h.intakeService.addSource(h.ctx, view.run.id, {
      kind: 'document',
      ref: 'doc:late',
      content: 'late notes',
      classification: 'internal',
    });

    expect(added.ok && added.value.run.status).toBe('stale');
    expect(eventTypes(h)).toContain('dossier.stale');
  });

  it('keeps the approval usable when confirmation fails on a concurrent change', async () => {
    const h = buildIntakeHarness();
    const view = await started(h);
    const token = confirmToken(h, view);
    const original = h.intake.updateRun.bind(h.intake);
    let failNext = true;
    h.intake.updateRun = (tx, row, expectedVersion) => {
      if (failNext) {
        failNext = false;
        return Promise.resolve(err(appError('conflict', 'intake run changed concurrently')));
      }
      return original(tx, row, expectedVersion);
    };
    const first = await h.intakeService.confirm(h.ctx, view.run.id, { approvalId: token });
    const second = await h.intakeService.confirm(h.ctx, view.run.id, { approvalId: token });

    expect(!first.ok && first.error.code).toBe('conflict');
    expect(second.ok && second.value.run.status).toBe('confirmed');
  });

  it('records clarifier tool calls as sources', async () => {
    const h = buildIntakeHarness();
    researcherReturns(h, [question()]);
    const view = await started(h);
    h.tools.seed({
      id: 'tool-1',
      projectId: 'ABC',
      server: 'docs',
      tool: 'search',
      capability: 'read',
      status: 'approved',
      description: null,
      lastSeenAt: '2026-03-01T09:00:00.000Z',
    });
    h.turns.respond('intake-clarifier', () =>
      ok({
        output: { facts: [], conflicts: [], questions: [], escalations: [] },
        toolCalls: [
          {
            server: 'docs',
            tool: 'search',
            args: {},
            resultHash: 'sha256:abc',
            ref: 'tool:docs-search',
            classification: 'internal',
            foundNew: true,
            failed: false,
          },
        ],
        minutes: 1,
      }),
    );
    const first = view.questions[0];
    const answered = await h.intakeService.answer(h.ctx, view.run.id, {
      kind: 'answer',
      questionId: first?.id ?? '',
      text: 'staging only',
    });

    expect(
      answered.ok && answered.value.sources.some((row) => row.ref === 'tool:docs-search'),
    ).toBe(true);
  });
});
