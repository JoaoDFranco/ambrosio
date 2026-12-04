// SPDX-License-Identifier: Apache-2.0
// Agent Gateway chat kinds: skill, workspace and Cursor mode mapping for interactive turns.

import { appError, assertNever, err, ok, type Result } from '@ambrosio/kernel';
import { CHAT_KINDS, type ChatKind, type HarnessKind } from '@ambrosio/schemas';

export { CHAT_KINDS, type ChatKind };

export type ChatMode = 'ask' | 'plan';

export type ChatWorkspaceKind =
  'scratch' | 'readonly_worktrees' | 'run_worktree' | 'pr_head_readonly';

export type OrchestratorChatMode = 'intake' | 'replan';

export type ChatKindConfig =
  | {
      readonly skill: string;
      readonly mode: ChatMode;
      readonly workspaceKinds: readonly [ChatWorkspaceKind, ...ChatWorkspaceKind[]];
      readonly orchestratorMode?: OrchestratorChatMode;
    }
  | {
      readonly skill: null;
      readonly mode: null;
      readonly workspaceKinds: readonly [ChatWorkspaceKind, ...ChatWorkspaceKind[]];
    };

export const CHAT_KIND_CONFIG: Readonly<Record<ChatKind, ChatKindConfig>> = {
  brain: {
    skill: 'brain-ask',
    mode: 'ask',
    workspaceKinds: ['scratch'],
  },
  ticket: {
    skill: 'ticket-writer',
    mode: 'ask',
    workspaceKinds: ['scratch'],
  },
  intake: {
    skill: 'orchestrator',
    mode: 'ask',
    workspaceKinds: ['scratch', 'readonly_worktrees'],
    orchestratorMode: 'intake',
  },
  plan: {
    skill: 'orchestrator',
    mode: 'plan',
    workspaceKinds: ['scratch', 'readonly_worktrees'],
    orchestratorMode: 'replan',
  },
  run: {
    skill: null,
    mode: null,
    workspaceKinds: ['run_worktree'],
  },
  review: {
    skill: 'review-explain',
    mode: 'ask',
    workspaceKinds: ['pr_head_readonly'],
  },
  sql: {
    skill: 'sql-analyst',
    mode: 'ask',
    workspaceKinds: ['scratch'],
  },
  slack: {
    skill: 'slack-writer',
    mode: 'ask',
    workspaceKinds: ['scratch'],
  },
};

export type ChatSession = {
  readonly id: string;
  readonly kind: ChatKind;
  readonly cursorChatId: string | null;
  readonly workspacePath: string;
  readonly skillSetHash: string;
};

export type ChatTurnPlan = {
  readonly lane: 'interactive';
  readonly runner: 'cursor';
  readonly skill: string;
  readonly mode: ChatMode;
  readonly workspacePath: string;
  readonly workspaceKinds: readonly [ChatWorkspaceKind, ...ChatWorkspaceKind[]];
  readonly prompt: string;
  readonly headSha?: string;
};

export type QueuedInstruction = {
  readonly kind: 'queued_instruction';
  readonly prompt: string;
};

export type PlanChatTurnInput = {
  readonly prompt: string;
  readonly headSha?: string;
};

export type ChatGatewayState = {
  /** Harnesses permitted by the `harness.allowed` setting after pack locks are applied. */
  readonly allowedHarnesses: readonly HarnessKind[];
  readonly cursorAvailable: boolean;
};

const SAFE_SESSION_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

/** Relative scratch path under the Ambrosio home directory for one chat session. */
export function scratchWorkspaceRelPath(sessionId: string): Result<string> {
  if (
    sessionId.length === 0 ||
    sessionId.includes('/') ||
    sessionId.includes('\\') ||
    sessionId.includes('..') ||
    !SAFE_SESSION_ID.test(sessionId)
  ) {
    return err(
      appError('validation_failed', 'Session id must be a safe slug without path segments.'),
    );
  }
  return ok(`scratch/${sessionId}`);
}

export type PlanChatTurnOutcome = ChatTurnPlan | QueuedInstruction;

export function planChatTurn(
  session: ChatSession,
  input: PlanChatTurnInput,
  gateway: ChatGatewayState,
): Result<PlanChatTurnOutcome> {
  if (!gateway.allowedHarnesses.includes('cursor')) {
    return err(
      appError(
        'forbidden',
        'Interactive chats run on the Cursor harness, which harness.allowed does not permit.',
      ),
    );
  }

  const config = CHAT_KIND_CONFIG[session.kind];

  if (session.kind === 'run') {
    if (input.prompt.trim().length === 0) {
      return err(appError('validation_failed', 'Run chat instructions must not be empty.'));
    }
    return ok({ kind: 'queued_instruction', prompt: input.prompt });
  }

  if (!gateway.cursorAvailable) {
    return err(
      appError(
        'unavailable',
        'Cursor is unavailable or out of quota. Retry when Cursor is available; Ambrosio does not fall back to another provider.',
      ),
    );
  }

  if (config.skill === null || config.mode === null) {
    return err(appError('validation_failed', 'Chat kind cannot start an interactive turn.'));
  }

  if (session.kind === 'review' && (input.headSha === undefined || input.headSha.length === 0)) {
    return err(
      appError('validation_failed', 'Review chat turns require the pull request head SHA.'),
    );
  }

  const skill = config.skill;
  const mode = config.mode;

  switch (session.kind) {
    case 'brain':
    case 'ticket':
    case 'intake':
    case 'plan':
    case 'review':
    case 'sql':
    case 'slack':
      return ok({
        lane: 'interactive',
        runner: 'cursor',
        skill,
        mode,
        workspacePath: session.workspacePath,
        workspaceKinds: config.workspaceKinds,
        prompt: input.prompt,
        ...(session.kind === 'review' ? { headSha: input.headSha } : {}),
      });
    default:
      return assertNever(session.kind);
  }
}
