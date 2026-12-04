// SPDX-License-Identifier: Apache-2.0
import type { ApprovalConsumeRequest, ApprovalGate, ApprovalReceipt, Tx } from '@ambrosio/app-kit';
import { InMemoryUnitOfWork } from '@ambrosio/app-kit/testing';
import {
  appError,
  err,
  hashPayload,
  ok,
  type Clock,
  type IdGenerator,
  type Result,
} from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import {
  BUILT_IN_ARSENAL_KEYS,
  createBuiltInArsenalHandlers,
  type ArsenalLintFn,
  type ArsenalOutboxPort,
  type ArsenalPostedComment,
  type ArsenalSidecarPort,
  type ArsenalTicketRecoveryPort,
  type ArsenalTicketPort,
  type ArsenalTicketWrite,
  type ArsenalWriteJournalPort,
  type ArsenalWriteRecord,
  type ArsenalWriteStart,
  type BuiltInArsenalDeps,
  type OutboxDraft,
  type SidecarEntry,
  type TicketSummaryOutput,
  type TicketSummaryInput,
} from './built-in-arsenal-handlers.js';

const fixedClock: Clock = { now: () => new Date('2026-03-01T10:00:00.000Z') };

function sequentialIds(): IdGenerator {
  let counter = 0;
  return {
    next: () => {
      counter += 1;
      return `id-${String(counter).padStart(4, '0')}`;
    },
  };
}

class PayloadBoundApprovalGate implements ApprovalGate {
  readonly consumed: ApprovalConsumeRequest[] = [];
  private readonly expected = new Map<string, { action: string; hash: string }>();
  private readonly used = new Set<string>();

  register(approvalId: string, action: string, payload: unknown): void {
    this.expected.set(approvalId, { action, hash: hashPayload(payload) });
  }

  consume(tx: Tx, request: ApprovalConsumeRequest): Promise<Result<ApprovalReceipt>> {
    void tx;
    const id = request.approvalId;
    if (id === undefined) {
      return Promise.resolve(err(appError('approval_required', 'approval id is required')));
    }
    if (this.used.has(id)) {
      return Promise.resolve(err(appError('approval_used', 'approval already consumed')));
    }
    const expected = this.expected.get(id);
    if (
      expected === undefined ||
      expected.action !== request.action ||
      expected.hash !== hashPayload(request.payload)
    ) {
      return Promise.resolve(err(appError('approval_invalid', 'approval does not match')));
    }
    this.used.add(id);
    this.consumed.push(request);
    return Promise.resolve(
      ok({ approvalId: id, payloadHash: expected.hash, consumedAt: '2026-03-01T10:00:00.000Z' }),
    );
  }
}

const wordCountLint: ArsenalLintFn = ({ text }) => {
  const wordCount = text.split(/\s+/).filter((word) => word !== '').length;
  return { passed: wordCount <= 90, violations: [], wordCount };
};

class InMemoryJournal implements ArsenalWriteJournalPort {
  readonly records = new Map<string, ArsenalWriteRecord>();

  get(idempotencyKey: string): Promise<Result<ArsenalWriteRecord | undefined>> {
    return Promise.resolve(ok(this.records.get(idempotencyKey)));
  }

  recordInFlight(start: ArsenalWriteStart): Promise<Result<void>> {
    this.records.set(start.idempotencyKey, {
      ...start,
      status: 'in_flight',
      output: undefined,
      failure: undefined,
    });
    return Promise.resolve(ok(undefined));
  }

  markSucceeded(idempotencyKey: string, output: TicketSummaryOutput): Promise<Result<void>> {
    const record = this.records.get(idempotencyKey);
    if (record !== undefined) {
      this.records.set(idempotencyKey, { ...record, status: 'succeeded', output });
    }
    return Promise.resolve(ok(undefined));
  }

  markFailed(idempotencyKey: string, reason: string): Promise<Result<void>> {
    const record = this.records.get(idempotencyKey);
    if (record !== undefined) {
      this.records.set(idempotencyKey, { ...record, status: 'failed', failure: reason });
    }
    return Promise.resolve(ok(undefined));
  }
}

class FakeTicketProvider implements ArsenalTicketPort {
  readonly posts: { key: string; bodyMd: string; write: ArsenalTicketWrite }[] = [];
  failures = 0;
  readonly provider: string;
  constructor(provider: string) {
    this.provider = provider;
  }

  postComment(
    key: string,
    bodyMd: string,
    write: ArsenalTicketWrite,
  ): Promise<Result<ArsenalPostedComment>> {
    this.posts.push({ key, bodyMd, write });
    if (this.failures > 0) {
      this.failures -= 1;
      return Promise.resolve(err(appError('unavailable', 'provider is down')));
    }
    return Promise.resolve(
      ok({ externalId: `comment-${String(this.posts.length)}`, issueKey: key, bodyMd }),
    );
  }
}

class RecordingOutbox implements ArsenalOutboxPort {
  readonly drafts: OutboxDraft[] = [];
  saveDraft(draft: OutboxDraft): Promise<Result<void>> {
    this.drafts.push(draft);
    return Promise.resolve(ok(undefined));
  }
}

class InMemorySidecar implements ArsenalSidecarPort {
  readonly entries: SidecarEntry[] = [];
  append(entry: SidecarEntry): Promise<Result<void>> {
    this.entries.push(entry);
    return Promise.resolve(ok(undefined));
  }
  list(sessionId: string): Promise<Result<readonly SidecarEntry[]>> {
    return Promise.resolve(ok(this.entries.filter((entry) => entry.sessionId === sessionId)));
  }
}

type SetupOptions = {
  readonly provider?: string;
  readonly local?: boolean;
  readonly recovery?: ArsenalTicketRecoveryPort;
};

function setup(providerOrOptions: string | SetupOptions = 'local_md'): {
  handlers: ReturnType<typeof createBuiltInArsenalHandlers>;
  deps: BuiltInArsenalDeps;
  gate: PayloadBoundApprovalGate;
  tickets: FakeTicketProvider;
  outbox: RecordingOutbox;
  sidecar: InMemorySidecar;
  journal: InMemoryJournal;
} {
  const options: SetupOptions =
    typeof providerOrOptions === 'string' ? { provider: providerOrOptions } : providerOrOptions;
  const gate = new PayloadBoundApprovalGate();
  const tickets = new FakeTicketProvider(options.provider ?? 'local_md');
  const outbox = new RecordingOutbox();
  const sidecar = new InMemorySidecar();
  const journal = new InMemoryJournal();
  const deps: BuiltInArsenalDeps = {
    clock: fixedClock,
    ids: sequentialIds(),
    uow: new InMemoryUnitOfWork(),
    approvals: gate,
    tickets,
    outbox,
    sidecar,
    ste100Lint: wordCountLint,
    journal,
    locality: { isLocalRuntime: () => options.local ?? true },
    ...(options.recovery === undefined ? {} : { ticketRecovery: options.recovery }),
  };
  return {
    handlers: createBuiltInArsenalHandlers(deps),
    deps,
    gate,
    tickets,
    outbox,
    sidecar,
    journal,
  };
}

const summaryInput: TicketSummaryInput = {
  ticketKey: 'LOCAL-7',
  items: [{ title: 'Add parser', prUrl: 'https://example.com/pr/1', verification: 'passed' }],
  approvalId: 'approval-1',
  idempotencyKey: 'idem-1',
};

function summaryPayload(provider: string, bodyMd: string): unknown {
  return { provider, ticketKey: 'LOCAL-7', bodyMd };
}

describe('ticket summary pr commenter', () => {
  it('posts one comment after consuming an approval bound to the exact payload', async () => {
    const { handlers, gate, tickets } = setup();
    const body = 'Work summary\n- Add parser (https://example.com/pr/1) - verification: passed';
    gate.register('approval-1', 'ticket.comment.create', summaryPayload('local_md', body));
    const result = await handlers.ticketSummaryPrCommenter(summaryInput);
    expect(result.ok).toBe(true);
    expect(tickets.posts).toHaveLength(1);
    expect(tickets.posts[0]?.write.idempotencyKey).toBe('idem-1');
    expect(tickets.posts[0]?.write.receipt.approvalId).toBe('approval-1');
    expect(gate.consumed[0]?.binding?.destination).toBe('LOCAL-7');
  });

  it('refuses to post without an approval token', async () => {
    const { handlers, tickets } = setup();
    const result = await handlers.ticketSummaryPrCommenter({
      ...summaryInput,
      approvalId: undefined,
    });
    expect(result.ok ? undefined : result.error.code).toBe('approval_required');
    expect(tickets.posts).toHaveLength(0);
  });

  it('refuses to post when the approval was issued for a different payload', async () => {
    const { handlers, gate, tickets } = setup();
    gate.register('approval-1', 'ticket.comment.create', summaryPayload('local_md', 'other body'));
    const result = await handlers.ticketSummaryPrCommenter(summaryInput);
    expect(result.ok ? undefined : result.error.code).toBe('approval_invalid');
    expect(tickets.posts).toHaveLength(0);
  });

  it('posts once for two calls with the same idempotency key', async () => {
    const { handlers, gate, tickets } = setup();
    const body = 'Work summary\n- Add parser (https://example.com/pr/1) - verification: passed';
    gate.register('approval-1', 'ticket.comment.create', summaryPayload('local_md', body));
    const first = await handlers.ticketSummaryPrCommenter(summaryInput);
    const second = await handlers.ticketSummaryPrCommenter(summaryInput);
    expect(first.ok && first.value.replayed).toBe(false);
    expect(second.ok && second.value.replayed).toBe(true);
    expect(tickets.posts).toHaveLength(1);
    expect(gate.consumed).toHaveLength(1);
  });

  it('does not consume the approval again when a retry follows a failed post', async () => {
    const { handlers, gate, tickets } = setup();
    const body = 'Work summary\n- Add parser (https://example.com/pr/1) - verification: passed';
    gate.register('approval-1', 'ticket.comment.create', summaryPayload('local_md', body));
    tickets.failures = 1;
    const first = await handlers.ticketSummaryPrCommenter(summaryInput);
    expect(first.ok ? undefined : first.error.code).toBe('unavailable');
    const second = await handlers.ticketSummaryPrCommenter(summaryInput);
    expect(second.ok).toBe(true);
    expect(gate.consumed).toHaveLength(1);
    expect(tickets.posts).toHaveLength(2);
    expect(tickets.posts[1]?.write.receipt.approvalId).toBe('approval-1');
    expect(tickets.posts[1]?.write.operationId).toBe(tickets.posts[0]?.write.operationId);
  });

  it('replays the stored result for a new handler instance that shares the journal', async () => {
    const { handlers, deps, gate, tickets } = setup();
    const body = 'Work summary\n- Add parser (https://example.com/pr/1) - verification: passed';
    gate.register('approval-1', 'ticket.comment.create', summaryPayload('local_md', body));
    await handlers.ticketSummaryPrCommenter(summaryInput);
    const fresh = createBuiltInArsenalHandlers(deps);
    const again = await fresh.ticketSummaryPrCommenter(summaryInput);
    expect(again.ok && again.value.replayed).toBe(true);
    expect(tickets.posts).toHaveLength(1);
    expect(gate.consumed).toHaveLength(1);
  });

  it('answers conflict when the key is replayed with a different payload', async () => {
    const { handlers, gate, tickets } = setup();
    const body = 'Work summary\n- Add parser (https://example.com/pr/1) - verification: passed';
    gate.register('approval-1', 'ticket.comment.create', summaryPayload('local_md', body));
    await handlers.ticketSummaryPrCommenter(summaryInput);
    const changed = await handlers.ticketSummaryPrCommenter({
      ...summaryInput,
      items: [{ title: 'Other work', prUrl: 'https://example.com/pr/2', verification: 'failed' }],
    });
    expect(changed.ok ? undefined : changed.error.code).toBe('conflict');
    expect(tickets.posts).toHaveLength(1);
  });

  it('recovers an already posted comment instead of posting again', async () => {
    const lookups: string[] = [];
    const recovery: ArsenalTicketRecoveryPort = {
      lookupComment: (key) => {
        lookups.push(key);
        return Promise.resolve(
          ok({ externalId: 'existing-1', issueKey: 'LOCAL-7', bodyMd: 'Work summary' }),
        );
      },
    };
    const { handlers, gate, tickets } = setup({ recovery });
    const body = 'Work summary\n- Add parser (https://example.com/pr/1) - verification: passed';
    gate.register('approval-1', 'ticket.comment.create', summaryPayload('local_md', body));
    tickets.failures = 1;
    await handlers.ticketSummaryPrCommenter(summaryInput);
    const retry = await handlers.ticketSummaryPrCommenter(summaryInput);
    expect(lookups).toEqual(['idem-1']);
    expect(retry.ok && retry.value.comment.externalId).toBe('existing-1');
    expect(retry.ok && retry.value.replayed).toBe(true);
    expect(tickets.posts).toHaveLength(1);
    expect(gate.consumed).toHaveLength(1);
  });

  it('answers unsupported_in_none_mode and makes no provider or approval call for provider none', async () => {
    const { handlers, gate, tickets } = setup('none');
    const result = await handlers.ticketSummaryPrCommenter(summaryInput);
    expect(result.ok ? undefined : result.error.code).toBe('unsupported_in_none_mode');
    expect(tickets.posts).toHaveLength(0);
    expect(gate.consumed).toHaveLength(0);
  });
});

describe('communicator', () => {
  it('saves a slack draft to the outbox and reports that nothing was sent', async () => {
    const { handlers, outbox } = setup();
    const result = await handlers.communicator({
      recipient: 'team-channel',
      channel: 'slack',
      intent: 'Share the release plan',
      points: ['Freeze starts Friday', 'Rollback owner is on call'],
    });
    expect(result.ok && result.value.sent).toBe(false);
    expect(outbox.drafts).toHaveLength(1);
    expect(outbox.drafts[0]?.channel).toBe('slack');
    expect(outbox.drafts[0]?.createdAt).toBe('2026-03-01T10:00:00.000Z');
    expect(outbox.drafts[0]?.bodyMd).toContain('- Freeze starts Friday');
  });

  it('rejects a draft that has no points', async () => {
    const { handlers, outbox } = setup();
    const result = await handlers.communicator({
      recipient: 'a',
      channel: 'email',
      intent: 'Say hello',
      points: [],
    });
    expect(result.ok).toBe(false);
    expect(outbox.drafts).toHaveLength(0);
  });
});

describe('refute debate agent', () => {
  const goodTurn = 'Stale reads break the invariant [cite:cache-notes@r1].';
  const longTurn = `${'Caches hide stale reads. '.repeat(25)}[cite:cache-notes@r1]`;

  it('accepts a short cited turn', () => {
    const { handlers } = setup();
    const result = handlers.refuteDebateAgent({ round: 1, side: 'refuter', text: goodTurn });
    expect(result.ok && result.value.citations).toBe(1);
  });

  it('rejects a turn longer than ninety words', () => {
    const { handlers } = setup();
    const result = handlers.refuteDebateAgent({ round: 1, side: 'refuter', text: longTurn });
    expect(result.ok ? undefined : result.error.code).toBe('invariant_violated');
  });

  it('rejects a turn that has no citation', () => {
    const { handlers } = setup();
    const result = handlers.refuteDebateAgent({
      round: 1,
      side: 'proponent',
      text: 'Caches hide stale reads.',
    });
    expect(result.ok ? undefined : result.error.code).toBe('invariant_violated');
  });

  it('keeps the word cap and citation rule when a witty flavour asks for looser caps', () => {
    const { handlers } = setup();
    const flavour = { tone: 'witty', maxWords: 500, maxRounds: 9, requireCitation: false };
    const tooLong = handlers.refuteDebateAgent({
      round: 1,
      side: 'refuter',
      text: longTurn,
      flavour,
    });
    const uncited = handlers.refuteDebateAgent({
      round: 1,
      side: 'refuter',
      text: 'Caches hide stale reads.',
      flavour,
    });
    const fine = handlers.refuteDebateAgent({ round: 1, side: 'refuter', text: goodTurn, flavour });
    expect(tooLong.ok).toBe(false);
    expect(uncited.ok).toBe(false);
    expect(fine.ok).toBe(true);
  });

  it('stops after three rounds even when a flavour asks for more', () => {
    const { handlers } = setup();
    const third = handlers.refuteDebateAgent({ round: 3, side: 'refuter', text: goodTurn });
    const fourth = handlers.refuteDebateAgent({
      round: 4,
      side: 'proponent',
      text: goodTurn,
      flavour: { tone: 'witty', maxRounds: 10 },
    });
    expect(third.ok && third.value.finalRound).toBe(true);
    expect(fourth.ok ? undefined : fourth.error.code).toBe('invariant_violated');
  });
});

describe('rubber duck coach', () => {
  it('refuses fenced code on the first turn', () => {
    const { handlers } = setup();
    const result = handlers.rubberDuckCoach({
      turn: 1,
      text: 'Why this design?\n```ts\nconst a = 1;\n```',
    });
    expect(result.ok ? undefined : result.error.code).toBe('invariant_violated');
  });

  it('refuses inline code on the first turn', () => {
    const { handlers } = setup();
    const result = handlers.rubberDuckCoach({ turn: 1, text: 'What does `retry` own?' });
    expect(result.ok).toBe(false);
  });

  it('requires design questions on the first turn', () => {
    const { handlers } = setup();
    expect(handlers.rubberDuckCoach({ turn: 1, text: 'Describe the module.' }).ok).toBe(false);
    const asked = handlers.rubberDuckCoach({
      turn: 1,
      text: 'Which part changes most often? Who owns it?',
    });
    expect(asked.ok && asked.value.questions).toBe(2);
  });

  it('allows a code sample after the first turn', () => {
    const { handlers } = setup();
    const result = handlers.rubberDuckCoach({ turn: 2, text: 'Compare with `retry()` here.' });
    expect(result.ok).toBe(true);
  });
});

describe('interview copilot', () => {
  const secretNote = 'Candidate Jordan Rivera solved the queue problem quickly';

  it('stores notes only in the sidecar on a local runtime', async () => {
    const { handlers, sidecar } = setup();
    const stored = await handlers.interviewCopilot({
      action: 'record_note',
      sessionId: 's1',
      section: 'Detailed notes',
      text: secretNote,
    });
    expect(stored.ok && stored.value).toEqual({ action: 'record_note', storedEntries: 1 });
    expect(sidecar.entries[0]?.text).toBe(secretNote);
  });

  it('refuses to record a note on a cloud runtime', async () => {
    const { handlers, sidecar } = setup({ local: false });
    const result = await handlers.interviewCopilot({
      action: 'record_note',
      sessionId: 's1',
      section: 'Pros',
      text: secretNote,
    });
    expect(result.ok ? undefined : result.error.code).toBe('forbidden');
    expect(sidecar.entries).toHaveLength(0);
  });

  it('turns only de-identified lessons into lessons-only proposals', async () => {
    const { handlers } = setup();
    const result = await handlers.interviewCopilot({
      action: 'propose_lessons',
      sessionId: 's1',
      lessons: [{ text: 'Ask about backpressure early.', deIdentified: true }],
      identifiers: ['Jordan Rivera'],
    });
    expect(
      result.ok && result.value.action === 'propose_lessons' && result.value.proposals,
    ).toEqual([
      {
        id: 'id-0001',
        text: 'Ask about backpressure early.',
        ingest: 'lessons_only',
        status: 'proposed',
      },
    ]);
  });

  it('refuses a lesson that names the candidate or is not marked de-identified', async () => {
    const { handlers } = setup();
    const named = await handlers.interviewCopilot({
      action: 'propose_lessons',
      sessionId: 's1',
      lessons: [{ text: 'jordan rivera was strong', deIdentified: true }],
      identifiers: ['Jordan Rivera'],
    });
    const unmarked = await handlers.interviewCopilot({
      action: 'propose_lessons',
      sessionId: 's1',
      lessons: [{ text: 'Ask about queues.', deIdentified: false }],
      identifiers: [],
    });
    expect(named.ok ? undefined : named.error.code).toBe('forbidden');
    expect(unmarked.ok ? undefined : unmarked.error.code).toBe('forbidden');
  });

  it('refuses a lesson copied verbatim from the sidecar even with different spacing or case', async () => {
    const { handlers } = setup();
    await handlers.interviewCopilot({
      action: 'record_note',
      sessionId: 's1',
      section: 'Detailed notes',
      text: 'Solved the queue problem quickly',
    });
    const copied = await handlers.interviewCopilot({
      action: 'propose_lessons',
      sessionId: 's1',
      lessons: [{ text: '  solved the   QUEUE problem quickly ', deIdentified: true }],
      identifiers: [],
    });
    expect(copied.ok ? undefined : copied.error.code).toBe('forbidden');
  });

  it('refuses to propose lessons on a runtime that is not local', async () => {
    const { handlers } = setup({ local: false });
    const result = await handlers.interviewCopilot({
      action: 'propose_lessons',
      sessionId: 's1',
      lessons: [{ text: 'Ask about backpressure early.', deIdentified: true }],
      identifiers: [],
    });
    expect(result.ok ? undefined : result.error.code).toBe('forbidden');
  });

  it('forbids brain egress that carries raw sidecar text and never repeats that text', async () => {
    const { handlers } = setup();
    await handlers.interviewCopilot({
      action: 'record_note',
      sessionId: 's1',
      section: 'Detailed notes',
      text: secretNote,
    });
    const leaked = await handlers.interviewCopilot({
      action: 'check_brain_egress',
      sessionId: 's1',
      outbound: [`summary: ${secretNote}`],
    });
    expect(leaked.ok ? undefined : leaked.error.code).toBe('forbidden');
    expect(JSON.stringify(leaked)).not.toContain('Jordan');
    const clean = await handlers.interviewCopilot({
      action: 'check_brain_egress',
      sessionId: 's1',
      outbound: ['Ask about backpressure early.'],
    });
    expect(clean.ok).toBe(true);
  });
});

describe('agent empathy prompt fixer', () => {
  it('rewrites a loose prompt into exactly six sections in order', () => {
    const { handlers } = setup();
    const result = handlers.agentEmpathyPromptFixer({
      prompt: [
        'The parser drops blank lines.',
        'Update src/parser.ts to keep them.',
        'Never change the public API.',
        'Run pnpm test when done.',
        'For example, input "a\\n\\nb" keeps both breaks.',
      ].join('\n'),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const headings = [...result.value.markdown.matchAll(/^## (.+)$/gm)].map((match) => match[1]);
    expect(headings).toEqual([
      'Problem',
      'Target Files',
      'Hard Constraints',
      'Requested Edits',
      'Deterministic Checks',
      'Minimal Examples',
    ]);
    expect(result.value.sections['Target Files']).toEqual(['src/parser.ts']);
    expect(result.value.sections['Deterministic Checks']).toEqual(['Run pnpm test when done.']);
    expect(result.value.sections['Hard Constraints']).toEqual(['Never change the public API.']);
  });

  it('keeps six sections and fills empty ones when the prompt has explicit headings', () => {
    const { handlers } = setup();
    const result = handlers.agentEmpathyPromptFixer({
      prompt: '## Goal\nShip the fix\n## Checks\nrun pnpm lint',
    });
    expect(result.ok && [...result.value.markdown.matchAll(/^## /gm)].length).toBe(6);
    expect(result.ok && result.value.markdown).toContain('None stated.');
  });

  it('rejects an empty prompt', () => {
    const { handlers } = setup();
    expect(handlers.agentEmpathyPromptFixer({ prompt: '  ' }).ok).toBe(false);
  });
});

describe('roadmap dependency mapper', () => {
  it('orders issues so each one follows what it depends on and merges stack edges', () => {
    const { handlers } = setup();
    const result = handlers.roadmapDependencyMapper({
      issues: [
        { key: 'C', title: 'Third', dependsOn: ['B'] },
        { key: 'B', title: 'Second', dependsOn: ['A'] },
        { key: 'A', title: 'First', dependsOn: [] },
      ],
      stackEdges: [{ dependent: 'D', dependsOn: 'C' }],
    });
    expect(result.ok && result.value.order).toEqual(['A', 'B', 'C', 'D']);
    expect(result.ok && JSON.parse(result.value.edgeListJson)).toHaveLength(3);
    expect(result.ok && result.value.cycles).toEqual([]);
  });

  it('reports a cycle and leaves its members out of the drawing', () => {
    const { handlers } = setup();
    const result = handlers.roadmapDependencyMapper({
      issues: [
        { key: 'X', title: 'X', dependsOn: ['Y'] },
        { key: 'Y', title: 'Y', dependsOn: ['X'] },
        { key: 'Z', title: 'Z', dependsOn: [] },
      ],
      stackEdges: [],
    });
    expect(result.ok && result.value.cycles).toEqual([['X', 'Y']]);
    expect(result.ok && result.value.order).toEqual(['Z']);
    expect(result.ok && result.value.edges).toEqual([]);
    expect(result.ok && result.value.html).toContain('class="cycles"');
  });

  it('drops edges that touch a cycle member from the drawing', () => {
    const { handlers } = setup();
    const result = handlers.roadmapDependencyMapper({
      issues: [
        { key: 'X', title: 'X', dependsOn: ['Y'] },
        { key: 'Y', title: 'Y', dependsOn: ['X'] },
        { key: 'Z', title: 'Z', dependsOn: ['X'] },
      ],
      stackEdges: [],
    });
    expect(result.ok && result.value.edges).toEqual([]);
    expect(result.ok && result.value.order).toEqual(['Z']);
  });

  it('escapes markup in titles so the html carries no script', () => {
    const { handlers } = setup();
    const result = handlers.roadmapDependencyMapper({
      issues: [
        { key: 'A', title: '<script>alert("x")</script><img src=x onerror=y>', dependsOn: [] },
      ],
      stackEdges: [],
    });
    expect(result.ok && result.value.html).not.toContain('<script');
    expect(result.ok && result.value.html).not.toContain('<img');
    expect(result.ok && result.value.html).toContain('&lt;script&gt;');
  });
});

describe('skill opportunity finder', () => {
  const steps = ['Open ticket', 'Run tests', 'Post summary'];

  it('proposes a skill for a pattern that repeats and never installs it', () => {
    const { handlers } = setup();
    const result = handlers.skillOpportunityFinder({
      observations: [
        { workflowId: 'w1', steps },
        { workflowId: 'w2', steps: steps.map((step) => step.toUpperCase()) },
        { workflowId: 'w3', steps },
        { workflowId: 'w4', steps: ['One step only'] },
      ],
    });
    expect(result.ok && result.value.proposals).toHaveLength(1);
    expect(result.ok && result.value.proposals[0]?.status).toBe('proposed');
    expect(result.ok && result.value.proposals[0]?.occurrences).toBe(3);
  });

  it('counts distinct workflows, not repeated observations of one workflow', () => {
    const { handlers } = setup();
    const result = handlers.skillOpportunityFinder({
      observations: [
        { workflowId: 'w1', steps },
        { workflowId: 'w1', steps },
        { workflowId: 'w1', steps },
      ],
    });
    expect(result.ok && result.value.proposals).toEqual([]);
  });

  it('refuses steps that carry credential-like text', () => {
    const { handlers } = setup();
    const secret = ['Export', 'token', ['gh', 'p_'].join('') + 'a'.repeat(36)].join(' ');
    const result = handlers.skillOpportunityFinder({
      observations: [{ workflowId: 'w1', steps: ['Open ticket', secret] }],
    });
    expect(result.ok ? undefined : result.error.code).toBe('forbidden');
  });

  it('proposes nothing below the repeat threshold', () => {
    const { handlers } = setup();
    const result = handlers.skillOpportunityFinder({
      observations: [
        { workflowId: 'w1', steps },
        { workflowId: 'w2', steps },
      ],
    });
    expect(result.ok && result.value.proposals).toEqual([]);
  });
});

describe('dispatch', () => {
  it('routes each package key to its handler', async () => {
    const { handlers } = setup();
    expect(BUILT_IN_ARSENAL_KEYS).toHaveLength(8);
    const duck = await handlers.dispatch({
      key: 'rubber-duck-coach',
      input: { turn: 1, text: 'What is the goal?' },
    });
    expect(duck.ok && duck.value.key).toBe('rubber-duck-coach');
    const fixed = await handlers.dispatch({
      key: 'agent-empathy-prompt-fixer',
      input: { prompt: 'Fix the bug' },
    });
    expect(fixed.ok && fixed.value.key).toBe('agent-empathy-prompt-fixer');
    const refused = await handlers.dispatch({
      key: 'rubber-duck-coach',
      input: { turn: 1, text: 'Use `x`?' },
    });
    expect(refused.ok).toBe(false);
  });
});
