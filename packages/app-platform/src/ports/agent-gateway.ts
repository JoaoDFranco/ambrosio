// SPDX-License-Identifier: Apache-2.0
import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { Result } from '@ambrosio/kernel';
import type { AgentEvent, AgentTurnRequest, ChatKind } from '@ambrosio/schemas';

import type { ChatSession } from '@ambrosio/domain-platform';

export type ScratchPrepareInput = {
  readonly contextPack: unknown;
  readonly skills: readonly string[];
  readonly agentsMd: string;
};

export type ChatContextBundle = {
  readonly contextPack: unknown;
  readonly skills: readonly string[];
  readonly agentsMd: string;
  readonly manifestRefs: ReadonlySet<string>;
  readonly runId: string | null;
  readonly headSha?: string;
};

export interface ChatSessionRepository {
  create(
    tx: Tx,
    session: Omit<ChatSession, 'cursorChatId'> & { readonly cursorChatId?: null },
  ): Promise<Result<ChatSession>>;
  get(tx: Tx, sessionId: string): Promise<Result<ChatSession>>;
  saveCursorChatId(tx: Tx, sessionId: string, cursorChatId: string): Promise<Result<ChatSession>>;
}

export interface CursorTurnPort {
  available(): boolean;
  turn(req: AgentTurnRequest, signal: AbortSignal): AsyncIterable<AgentEvent>;
}

export interface ScratchWorkspacePort {
  prepare(sessionId: string, input: ScratchPrepareInput): Promise<Result<string>>;
}

export interface ChatContextPort {
  load(ctx: UseCaseContext, session: ChatSession): Promise<Result<ChatContextBundle>>;
}

export interface RunInstructionSink {
  queue(runId: string, text: string): Promise<Result<void>>;
}

export type OpenChatRequest = {
  readonly kind: ChatKind;
  readonly subject: string;
};
