// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  CHAT_KIND_CONFIG,
  CHAT_KINDS,
  planChatTurn,
  scratchWorkspaceRelPath,
  type ChatSession,
} from './chat';

const baseSession = (
  kind: ChatSession['kind'],
  overrides: Partial<ChatSession> = {},
): ChatSession => ({
  id: '550e8400-e29b-41d4-a716-446655440000',
  kind,
  cursorChatId: null,
  workspacePath: '/tmp/workspace',
  skillSetHash: 'sha256:abc',
  ...overrides,
});

const permittingGateway = {
  allowedHarnesses: ['cursor', 'claude-code'] as const,
  cursorAvailable: true,
};

describe('chat kind configuration', () => {
  it('maps each chat kind to skill, workspace kinds and mode', () => {
    expect(CHAT_KINDS).toHaveLength(8);

    expect(CHAT_KIND_CONFIG.brain).toMatchObject({
      skill: 'brain-ask',
      mode: 'ask',
      workspaceKinds: ['scratch'],
    });
    expect(CHAT_KIND_CONFIG.ticket).toMatchObject({
      skill: 'ticket-writer',
      mode: 'ask',
      workspaceKinds: ['scratch'],
    });
    expect(CHAT_KIND_CONFIG.intake).toMatchObject({
      skill: 'orchestrator',
      mode: 'ask',
      workspaceKinds: ['scratch', 'readonly_worktrees'],
      orchestratorMode: 'intake',
    });
    expect(CHAT_KIND_CONFIG.plan).toMatchObject({
      skill: 'orchestrator',
      mode: 'plan',
      workspaceKinds: ['scratch', 'readonly_worktrees'],
      orchestratorMode: 'replan',
    });
    expect(CHAT_KIND_CONFIG.run).toMatchObject({
      skill: null,
      mode: null,
      workspaceKinds: ['run_worktree'],
    });
    expect(CHAT_KIND_CONFIG.review).toMatchObject({
      skill: 'review-explain',
      mode: 'ask',
      workspaceKinds: ['pr_head_readonly'],
    });
    expect(CHAT_KIND_CONFIG.sql).toMatchObject({
      skill: 'sql-analyst',
      mode: 'ask',
      workspaceKinds: ['scratch'],
    });
    expect(CHAT_KIND_CONFIG.slack).toMatchObject({
      skill: 'slack-writer',
      mode: 'ask',
      workspaceKinds: ['scratch'],
    });

    for (const kind of CHAT_KINDS) {
      const config = CHAT_KIND_CONFIG[kind];
      if (config.skill === null) {
        expect(config.mode).toBeNull();
      } else {
        expect(config.mode === 'ask' || config.mode === 'plan').toBe(true);
      }
    }
  });
});

describe('planChatTurn allowed harnesses', () => {
  it('returns forbidden when harness.allowed does not include cursor', () => {
    const result = planChatTurn(
      baseSession('brain'),
      { prompt: 'Hello' },
      { allowedHarnesses: ['claude-code', 'codex'], cursorAvailable: true },
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('forbidden');
  });

  it('plans the turn when cursor is one of several allowed harnesses', () => {
    const result = planChatTurn(
      baseSession('brain'),
      { prompt: 'Hello' },
      { allowedHarnesses: ['codex', 'cursor'], cursorAvailable: true },
    );
    expect(result.ok).toBe(true);
  });

  it('plans contain no provider or API key fields', () => {
    const result = planChatTurn(baseSession('brain'), { prompt: 'Hello' }, permittingGateway);
    expect(result.ok).toBe(true);
    if (!result.ok || 'kind' in result.value) {
      return;
    }
    expect(Object.keys(result.value).sort()).toEqual(
      ['lane', 'mode', 'prompt', 'runner', 'skill', 'workspaceKinds', 'workspacePath'].sort(),
    );
    expect(result.value.lane).toBe('interactive');
    expect(result.value.runner).toBe('cursor');
    expect(result.value.workspaceKinds).toEqual(['scratch']);
  });
});

describe('planChatTurn availability', () => {
  it('returns unavailable when Cursor is not available and never another runner', () => {
    const result = planChatTurn(
      baseSession('brain'),
      { prompt: 'Hello' },
      { allowedHarnesses: ['cursor'], cursorAvailable: false },
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('unavailable');
    expect(result.error.message.toLowerCase()).toContain('cursor');
    expect(result.error.message.toLowerCase()).not.toContain('api key');
  });

  it('queues run instructions when Cursor is unavailable', () => {
    const result = planChatTurn(
      baseSession('run', { workspacePath: '/runs/1/worktree' }),
      { prompt: 'Implement step 2' },
      { allowedHarnesses: ['cursor'], cursorAvailable: false },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value).toEqual({ kind: 'queued_instruction', prompt: 'Implement step 2' });
  });
});

describe('planChatTurn validation', () => {
  it('rejects review chat without headSha', () => {
    const result = planChatTurn(
      baseSession('review'),
      { prompt: 'Explain finding 1' },
      permittingGateway,
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
  });

  it('plans review chat with headSha and pr_head_readonly workspace kinds', () => {
    const result = planChatTurn(
      baseSession('review', { workspacePath: '/worktrees/pr-head' }),
      { prompt: 'Explain finding 1', headSha: 'abc123def456' },
      permittingGateway,
    );
    expect(result.ok).toBe(true);
    if (!result.ok || 'kind' in result.value) {
      return;
    }
    expect(result.value.headSha).toBe('abc123def456');
    expect(result.value.workspaceKinds).toEqual(['pr_head_readonly']);
    expect(result.value.skill).toBe('review-explain');
  });

  it('rejects scratch session ids that contain path segments or unsafe slugs', () => {
    const bad = scratchWorkspaceRelPath('../escape');
    expect(bad.ok).toBe(false);
    if (bad.ok) {
      return;
    }
    expect(bad.error.code).toBe('validation_failed');

    for (const id of ['', '/', '\\', 'bad id', '.']) {
      const rejected = scratchWorkspaceRelPath(id);
      expect(rejected.ok).toBe(false);
    }
  });

  it('returns scratch/<id> for a valid session id', () => {
    const path = scratchWorkspaceRelPath('550e8400-e29b-41d4-a716-446655440000');
    expect(path.ok).toBe(true);
    if (!path.ok) {
      return;
    }
    expect(path.value).toBe('scratch/550e8400-e29b-41d4-a716-446655440000');
  });

  it('queues run instructions instead of planning a Cursor turn', () => {
    const result = planChatTurn(
      baseSession('run', { workspacePath: '/runs/1/worktree' }),
      { prompt: 'Implement step 2' },
      permittingGateway,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value).toEqual({ kind: 'queued_instruction', prompt: 'Implement step 2' });
  });
});
