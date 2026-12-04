// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { FINAL_BLOCK_FENCE } from '@ambrosio/domain-platform';
import { describe, expect, it } from 'vitest';

import { AgentGatewayService } from './agent-gateway';
import {
  FakeCursorTurns,
  InMemoryChatSessions,
  RecordingRunInstructionSink,
  RecordingScratchWorkspace,
  StaticChatContext,
} from './testing/gateway-fakes';

const SESSION = '550e8400-e29b-41d4-a716-446655440000';
const WORKSPACE = '22222222-2222-4222-8222-222222222222';
const REQUEST = '33333333-3333-4333-8333-333333333333';
const ctx: UseCaseContext = { actor: 'test', workspaceId: WORKSPACE, requestId: REQUEST };

function fenced(block: unknown): string {
  return `\`\`\`${FINAL_BLOCK_FENCE}\n${JSON.stringify(block)}\n\`\`\``;
}

function buildDeps(
  toggles: StaticToggles,
  settings: StaticSettings = new StaticSettings(),
): AppDeps {
  return {
    clock: { now: () => new Date('2026-01-01T12:00:00.000Z') },
    ids: { next: () => SESSION },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    settings,
    toggles,
    logger: newRecordingLogger(),
  };
}

function buildGateway(
  deps: AppDeps,
  cursor: FakeCursorTurns,
  sessions: InMemoryChatSessions,
  instructions: RecordingRunInstructionSink = new RecordingRunInstructionSink(),
) {
  return new AgentGatewayService(deps, {
    sessions,
    cursor,
    scratch: new RecordingScratchWorkspace(),
    contexts: new StaticChatContext({
      contextPack: { items: [] },
      skills: ['brain-ask'],
      agentsMd: '# Agents',
      manifestRefs: new Set(['core/analytics/read-path@r2']),
      runId: null,
    }),
    instructions,
  });
}

async function collectEvents(
  iterable: AsyncIterable<{ type: string; [key: string]: unknown }>,
): Promise<Array<{ type: string; [key: string]: unknown }>> {
  const events: Array<{ type: string; [key: string]: unknown }> = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
}

describe('AgentGatewayService interactive lane', () => {
  it('sends an AgentTurnRequest without provider or secret fields', async () => {
    const toggles = new StaticToggles();
    const cursor = new FakeCursorTurns();
    cursor.script(`${SESSION}:Hello`, [
      { type: 'started', cursorChatId: 'cursor-1' },
      {
        type: 'delta',
        text: [
          fenced({ kind: 'answer', markdown: 'Hi' }),
          fenced({ kind: 'citations', refs: ['core/analytics/read-path@r2'] }),
        ].join('\n'),
      },
    ]);

    const sessions = new InMemoryChatSessions();
    sessions.set({
      id: SESSION,
      kind: 'brain',
      cursorChatId: null,
      workspacePath: `scratch/${SESSION}`,
      skillSetHash: 'sha256:brain:brain-ask',
    });

    const gateway = buildGateway(buildDeps(toggles), cursor, sessions);
    const events = await collectEvents(
      gateway.turn(ctx, SESSION, 'Hello', new AbortController().signal),
    );
    expect(events.some((event) => event.type === 'final')).toBe(true);
    expect(cursor.requests).toHaveLength(1);
    const request = cursor.requests[0] ?? {};
    expect(Object.keys(request).sort()).toEqual(
      ['chatKind', 'mode', 'prompt', 'sessionId', 'skill', 'workspacePath'].sort(),
    );
  });

  it('returns forbidden when harness.allowed does not include cursor', async () => {
    const cursor = new FakeCursorTurns();
    const sessions = new InMemoryChatSessions();
    sessions.set({
      id: SESSION,
      kind: 'brain',
      cursorChatId: null,
      workspacePath: `scratch/${SESSION}`,
      skillSetHash: 'sha256:brain:brain-ask',
    });
    const settings = new StaticSettings({ 'harness.allowed': ['claude-code', 'codex'] });
    const gateway = buildGateway(buildDeps(new StaticToggles(), settings), cursor, sessions);
    const events = await collectEvents(
      gateway.turn(ctx, SESSION, 'Hello', new AbortController().signal),
    );
    expect(events).toEqual([
      {
        type: 'error',
        code: 'forbidden',
        message:
          'Interactive chats run on the Cursor harness, which harness.allowed does not permit.',
      },
    ]);
    expect(cursor.requests).toHaveLength(0);
  });

  it('ends with unavailable when Cursor is down and never calls another provider', async () => {
    const toggles = new StaticToggles();
    const cursor = new FakeCursorTurns();
    cursor.setAvailable(false);
    const sessions = new InMemoryChatSessions();
    sessions.set({
      id: SESSION,
      kind: 'brain',
      cursorChatId: null,
      workspacePath: `scratch/${SESSION}`,
      skillSetHash: 'sha256:brain:brain-ask',
    });
    const gateway = buildGateway(buildDeps(toggles), cursor, sessions);
    const events = await collectEvents(
      gateway.turn(ctx, SESSION, 'Hello', new AbortController().signal),
    );
    expect(events.at(-1)).toMatchObject({ type: 'unavailable' });
    expect(cursor.requests).toHaveLength(0);
  });
});

describe('AgentGatewayService final blocks', () => {
  it('emits validation_failed when a citation ref is outside the manifest', async () => {
    const toggles = new StaticToggles();
    const cursor = new FakeCursorTurns();
    cursor.script(`${SESSION}:Bad cite`, [
      {
        type: 'delta',
        text: [
          fenced({ kind: 'answer', markdown: 'Wrong' }),
          fenced({ kind: 'citations', refs: ['outside/manifest@r9'] }),
        ].join('\n'),
      },
    ]);
    const sessions = new InMemoryChatSessions();
    sessions.set({
      id: SESSION,
      kind: 'brain',
      cursorChatId: null,
      workspacePath: `scratch/${SESSION}`,
      skillSetHash: 'sha256:brain:brain-ask',
    });
    const gateway = buildGateway(buildDeps(toggles), cursor, sessions);
    const events = await collectEvents(
      gateway.turn(ctx, SESSION, 'Bad cite', new AbortController().signal),
    );
    expect(events.some((event) => event.type === 'final')).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'validation_failed' });
  });

  it('emits schema_mismatch when final blocks cannot be parsed', async () => {
    const toggles = new StaticToggles();
    const cursor = new FakeCursorTurns();
    cursor.script(`${SESSION}:Broken`, [{ type: 'delta', text: 'not valid final blocks' }]);
    const sessions = new InMemoryChatSessions();
    sessions.set({
      id: SESSION,
      kind: 'brain',
      cursorChatId: null,
      workspacePath: `scratch/${SESSION}`,
      skillSetHash: 'sha256:brain:brain-ask',
    });
    const gateway = buildGateway(buildDeps(toggles), cursor, sessions);
    const events = await collectEvents(
      gateway.turn(ctx, SESSION, 'Broken', new AbortController().signal),
    );
    expect(events.some((event) => event.type === 'final')).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'schema_mismatch' });
  });
});

describe('AgentGatewayService cancellation and Cursor failures', () => {
  it('ends with cancelled when the turn is aborted before the Cursor stream finishes', async () => {
    const toggles = new StaticToggles();
    const cursor = new FakeCursorTurns();
    cursor.script(`${SESSION}:Abort`, [
      { type: 'delta', text: 'partial ' },
      { type: 'delta', text: 'more' },
    ]);
    const sessions = new InMemoryChatSessions();
    sessions.set({
      id: SESSION,
      kind: 'brain',
      cursorChatId: null,
      workspacePath: `scratch/${SESSION}`,
      skillSetHash: 'sha256:brain:brain-ask',
    });
    const gateway = buildGateway(buildDeps(toggles), cursor, sessions);
    const controller = new AbortController();
    const events: Array<{ type: string; [key: string]: unknown }> = [];
    for await (const event of gateway.turn(ctx, SESSION, 'Abort', controller.signal)) {
      events.push(event);
      if (event.type === 'delta') {
        controller.abort();
      }
    }
    expect(events.some((event) => event.type === 'final')).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'cancelled' });
  });

  it('ends with cancelled when the signal is aborted before the Cursor stream yields', async () => {
    const toggles = new StaticToggles();
    const cursor = new FakeCursorTurns();
    cursor.script(`${SESSION}:Early abort`, [{ type: 'delta', text: 'never seen' }]);
    const sessions = new InMemoryChatSessions();
    sessions.set({
      id: SESSION,
      kind: 'brain',
      cursorChatId: null,
      workspacePath: `scratch/${SESSION}`,
      skillSetHash: 'sha256:brain:brain-ask',
    });
    const gateway = buildGateway(buildDeps(toggles), cursor, sessions);
    const controller = new AbortController();
    controller.abort();
    const events = await collectEvents(
      gateway.turn(ctx, SESSION, 'Early abort', controller.signal),
    );
    expect(events.some((event) => event.type === 'final')).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'cancelled' });
  });

  it('stops after a Cursor unavailable event without emitting a final answer', async () => {
    const toggles = new StaticToggles();
    const cursor = new FakeCursorTurns();
    cursor.script(`${SESSION}:Quota`, [
      { type: 'delta', text: 'partial' },
      { type: 'unavailable', reason: 'Cursor quota exhausted.' },
    ]);
    const sessions = new InMemoryChatSessions();
    sessions.set({
      id: SESSION,
      kind: 'brain',
      cursorChatId: null,
      workspacePath: `scratch/${SESSION}`,
      skillSetHash: 'sha256:brain:brain-ask',
    });
    const gateway = buildGateway(buildDeps(toggles), cursor, sessions);
    const events = await collectEvents(
      gateway.turn(ctx, SESSION, 'Quota', new AbortController().signal),
    );
    expect(events.some((event) => event.type === 'final')).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: 'unavailable', reason: 'Cursor quota exhausted.' });
  });

  it('stops after a Cursor error event without parsing a final answer', async () => {
    const toggles = new StaticToggles();
    const cursor = new FakeCursorTurns();
    cursor.script(`${SESSION}:Err`, [
      { type: 'delta', text: 'partial' },
      { type: 'error', code: 'unavailable', message: 'Cursor adapter failed.' },
    ]);
    const sessions = new InMemoryChatSessions();
    sessions.set({
      id: SESSION,
      kind: 'brain',
      cursorChatId: null,
      workspacePath: `scratch/${SESSION}`,
      skillSetHash: 'sha256:brain:brain-ask',
    });
    const gateway = buildGateway(buildDeps(toggles), cursor, sessions);
    const events = await collectEvents(
      gateway.turn(ctx, SESSION, 'Err', new AbortController().signal),
    );
    expect(events.some((event) => event.type === 'final')).toBe(false);
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      code: 'unavailable',
      message: 'Cursor adapter failed.',
    });
  });
});

describe('AgentGatewayService scratch workspace', () => {
  it('prepares the scratch workspace with the validated path before a Cursor turn', async () => {
    const toggles = new StaticToggles();
    const cursor = new FakeCursorTurns();
    const scratch = new RecordingScratchWorkspace();
    cursor.script(`${SESSION}:Prep`, [
      {
        type: 'delta',
        text: [
          fenced({ kind: 'answer', markdown: 'Ready' }),
          fenced({ kind: 'citations', refs: ['core/analytics/read-path@r2'] }),
        ].join('\n'),
      },
    ]);
    const sessions = new InMemoryChatSessions();
    sessions.set({
      id: SESSION,
      kind: 'brain',
      cursorChatId: null,
      workspacePath: `scratch/${SESSION}`,
      skillSetHash: 'sha256:brain:brain-ask',
    });
    const gateway = new AgentGatewayService(buildDeps(toggles), {
      sessions,
      cursor,
      scratch,
      contexts: new StaticChatContext({
        contextPack: { items: [] },
        skills: ['brain-ask'],
        agentsMd: '# Agents',
        manifestRefs: new Set(['core/analytics/read-path@r2']),
        runId: null,
      }),
      instructions: new RecordingRunInstructionSink(),
    });
    await collectEvents(gateway.turn(ctx, SESSION, 'Prep', new AbortController().signal));
    expect(scratch.prepared).toHaveLength(1);
    expect(scratch.prepared[0]?.sessionId).toBe(SESSION);
    expect(cursor.requests[0]?.workspacePath).toBe(`/home/.ambrosio/scratch/${SESSION}`);
  });
});

describe('AgentGatewayService session lifecycle', () => {
  it('stores the Cursor chat id on the first turn and resumes it on the second turn', async () => {
    const toggles = new StaticToggles();
    const cursor = new FakeCursorTurns();
    const finalText = [
      fenced({ kind: 'answer', markdown: 'Answer' }),
      fenced({ kind: 'citations', refs: ['core/analytics/read-path@r2'] }),
    ].join('\n');
    cursor.script(`${SESSION}:One`, [
      { type: 'started', cursorChatId: 'cursor-chat-99' },
      { type: 'delta', text: finalText },
    ]);
    cursor.script(`${SESSION}:Two`, [{ type: 'delta', text: finalText }]);

    const sessions = new InMemoryChatSessions();
    sessions.set({
      id: SESSION,
      kind: 'brain',
      cursorChatId: null,
      workspacePath: `scratch/${SESSION}`,
      skillSetHash: 'sha256:brain:brain-ask',
    });
    const gateway = buildGateway(buildDeps(toggles), cursor, sessions);
    await collectEvents(gateway.turn(ctx, SESSION, 'One', new AbortController().signal));
    await collectEvents(gateway.turn(ctx, SESSION, 'Two', new AbortController().signal));
    expect(cursor.requests[0]?.cursorChatId).toBeUndefined();
    expect(cursor.requests[1]?.cursorChatId).toBe('cursor-chat-99');
  });

  it('queues run instructions instead of starting a Cursor turn', async () => {
    const toggles = new StaticToggles();
    const cursor = new FakeCursorTurns();
    const instructions = new RecordingRunInstructionSink();
    const sessions = new InMemoryChatSessions();
    sessions.set({
      id: SESSION,
      kind: 'run',
      cursorChatId: null,
      workspacePath: '/runs/1/worktree',
      skillSetHash: 'sha256:run:none',
    });
    const gateway = new AgentGatewayService(buildDeps(toggles), {
      sessions,
      cursor,
      scratch: new RecordingScratchWorkspace(),
      contexts: new StaticChatContext({
        contextPack: {},
        skills: [],
        agentsMd: '# Agents',
        manifestRefs: new Set<string>(),
        runId: 'run-123',
      }),
      instructions,
    });
    const events = await collectEvents(
      gateway.turn(ctx, SESSION, 'Implement the next step', new AbortController().signal),
    );
    expect(instructions.queued).toEqual([{ runId: 'run-123', text: 'Implement the next step' }]);
    expect(events.some((event) => event.type === 'final')).toBe(false);
    expect(cursor.requests).toHaveLength(0);
  });
});
