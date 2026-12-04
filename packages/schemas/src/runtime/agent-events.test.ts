// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { AGENT_MODES, AgentEvent, AgentTurnRequest, CHAT_KINDS } from './agent-events';

describe('agent-events', () => {
  it('exports chat kinds and agent modes', () => {
    expect(CHAT_KINDS).toHaveLength(8);
    expect(AGENT_MODES).toEqual(['ask', 'plan', 'agent']);
  });

  it('validates AgentTurnRequest optional paths', () => {
    expect(
      Value.Check(AgentTurnRequest, {
        sessionId: '00000000-0000-4000-8000-000000000099',
        chatKind: 'ticket',
        skill: 'ticket-studio',
        mode: 'plan',
        workspacePath: '/work/ambrosio',
        prompt: 'Draft AC',
        contextPackPath: '/work/ambrosio/.ambrosio/context/pack.json',
        cursorChatId: 'chat_abc',
      }),
    ).toBe(true);
  });

  it('validates AgentEvent variants including tool status and proposals block', () => {
    expect(Value.Check(AgentEvent, { type: 'started', cursorChatId: 'c1' })).toBe(true);
    expect(Value.Check(AgentEvent, { type: 'delta', text: 'partial' })).toBe(true);
    expect(
      Value.Check(AgentEvent, {
        type: 'tool',
        name: 'grep',
        status: 'denied',
      }),
    ).toBe(true);
    expect(
      Value.Check(AgentEvent, {
        type: 'final',
        blocks: [
          { kind: 'proposals', items: [{ kind: 'skill_delta' }] },
          { kind: 'citations', refs: ['ku_1'] },
        ],
      }),
    ).toBe(true);
    expect(
      Value.Check(AgentEvent, {
        type: 'error',
        code: 'unavailable',
        message: 'Gateway down',
      }),
    ).toBe(true);
  });

  it('rejects AgentEvent final with unknown block kind', () => {
    expect(
      Value.Check(AgentEvent, {
        type: 'final',
        blocks: [{ kind: 'unknown', text: 'nope' }],
      }),
    ).toBe(false);
  });
});
