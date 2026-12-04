// SPDX-License-Identifier: Apache-2.0
// Agent Gateway: interactive turns on the Cursor harness with final-block validation.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  CHAT_KIND_CONFIG,
  parseFinalBlocks,
  planChatTurn,
  scratchWorkspaceRelPath,
  validateFinalBlocks,
  type ChatSession,
  type FinalBlock,
} from '@ambrosio/domain-platform';
import { assertNever, type Result } from '@ambrosio/kernel';
import {
  AgentTurnRequest as AgentTurnRequestSchema,
  type AgentEvent,
  type AgentFinalBlock,
  type AgentTurnRequest,
  type ChatKind,
} from '@ambrosio/schemas';
import { Value } from '@sinclair/typebox/value';

import type {
  ChatContextPort,
  ChatSessionRepository,
  CursorTurnPort,
  OpenChatRequest,
  RunInstructionSink,
  ScratchWorkspacePort,
} from './ports/agent-gateway';

interface AgentGatewayPorts {
  readonly sessions: ChatSessionRepository;
  readonly cursor: CursorTurnPort;
  readonly scratch: ScratchWorkspacePort;
  readonly contexts: ChatContextPort;
  readonly instructions: RunInstructionSink;
}

function toAgentFinalBlocks(blocks: readonly FinalBlock[]): AgentFinalBlock[] {
  const mapped: AgentFinalBlock[] = [];
  for (const block of blocks) {
    switch (block.kind) {
      case 'answer':
        mapped.push({ kind: 'answer', text: block.markdown });
        break;
      case 'citations':
        mapped.push({ kind: 'citations', refs: [...block.refs] });
        break;
      case 'explainer_request':
        mapped.push({
          kind: 'explainer_request',
          subject: { kind: block.subject.kind, ref: block.subject.ref },
        });
        break;
      case 'proposals':
        mapped.push({ kind: 'proposals', items: [...block.items] });
        break;
      default:
        return assertNever(block);
    }
  }
  return mapped;
}

function kindUsesScratch(kind: ChatKind): boolean {
  return CHAT_KIND_CONFIG[kind].workspaceKinds.includes('scratch');
}

export class AgentGatewayService {
  private readonly ids: AppDeps['ids'];
  private readonly uow: AppDeps['uow'];
  private readonly settings: AppDeps['settings'];
  private readonly sessions: ChatSessionRepository;
  private readonly cursor: CursorTurnPort;
  private readonly scratch: ScratchWorkspacePort;
  private readonly contexts: ChatContextPort;
  private readonly instructions: RunInstructionSink;

  constructor(deps: AppDeps, ports: AgentGatewayPorts) {
    this.ids = deps.ids;
    this.uow = deps.uow;
    this.settings = deps.settings;
    this.sessions = ports.sessions;
    this.cursor = ports.cursor;
    this.scratch = ports.scratch;
    this.contexts = ports.contexts;
    this.instructions = ports.instructions;
  }

  async openChat(_ctx: UseCaseContext, request: OpenChatRequest): Promise<Result<ChatSession>> {
    const id = this.ids.next();
    let workspacePath = request.subject;
    if (kindUsesScratch(request.kind)) {
      const relPath = scratchWorkspaceRelPath(id);
      if (!relPath.ok) {
        return relPath;
      }
      workspacePath = relPath.value;
    }

    return this.uow.run((tx) =>
      this.sessions.create(tx, {
        id,
        kind: request.kind,
        cursorChatId: null,
        workspacePath,
        skillSetHash: hashSkillSet(request.kind),
      }),
    );
  }

  async *turn(
    ctx: UseCaseContext,
    sessionId: string,
    input: string,
    signal: AbortSignal,
  ): AsyncIterable<AgentEvent> {
    const allowedHarnesses = this.settings.get('harness.allowed');
    if (!allowedHarnesses.includes('cursor')) {
      yield {
        type: 'error',
        code: 'forbidden',
        message:
          'Interactive chats run on the Cursor harness, which harness.allowed does not permit.',
      };
      return;
    }

    const sessionResult = await this.uow.run((tx) => this.sessions.get(tx, sessionId));
    if (!sessionResult.ok) {
      yield {
        type: 'error',
        code: sessionResult.error.code,
        message: sessionResult.error.message,
      };
      return;
    }
    const session = sessionResult.value;

    const contextLoaded = await this.contexts.load(ctx, session);
    if (!contextLoaded.ok) {
      yield {
        type: 'error',
        code: contextLoaded.error.code,
        message: contextLoaded.error.message,
      };
      return;
    }
    const context = contextLoaded.value;

    const gatewayState = {
      allowedHarnesses,
      cursorAvailable: this.cursor.available(),
    };

    const planned = planChatTurn(
      session,
      {
        prompt: input,
        ...(context.headSha !== undefined ? { headSha: context.headSha } : {}),
      },
      gatewayState,
    );
    if (!planned.ok) {
      if (planned.error.code === 'unavailable') {
        yield { type: 'unavailable', reason: planned.error.message };
        return;
      }
      yield {
        type: 'error',
        code: planned.error.code,
        message: planned.error.message,
      };
      return;
    }

    if ('kind' in planned.value && planned.value.kind === 'queued_instruction') {
      if (context.runId === null) {
        yield {
          type: 'error',
          code: 'validation_failed',
          message: 'Run chat requires an active run id.',
        };
        return;
      }
      const queued = await this.instructions.queue(context.runId, planned.value.prompt);
      if (!queued.ok) {
        yield {
          type: 'error',
          code: queued.error.code,
          message: queued.error.message,
        };
        return;
      }
      yield { type: 'delta', text: 'Instruction queued for the next run step.' };
      return;
    }

    if (!this.cursor.available()) {
      yield {
        type: 'unavailable',
        reason:
          'Cursor is unavailable or out of quota. Retry when Cursor is available; Ambrosio does not fall back to another provider.',
      };
      return;
    }

    let workspacePath = session.workspacePath;
    if (kindUsesScratch(session.kind)) {
      const scratchPath = scratchWorkspaceRelPath(sessionId);
      if (!scratchPath.ok) {
        yield {
          type: 'error',
          code: scratchPath.error.code,
          message: scratchPath.error.message,
        };
        return;
      }
      const prepared = await this.scratch.prepare(sessionId, {
        contextPack: context.contextPack,
        skills: context.skills,
        agentsMd: context.agentsMd,
      });
      if (!prepared.ok) {
        yield {
          type: 'error',
          code: prepared.error.code,
          message: prepared.error.message,
        };
        return;
      }
      workspacePath = prepared.value;
    }

    const turnPlan = planned.value;
    if ('kind' in turnPlan) {
      yield {
        type: 'error',
        code: 'validation_failed',
        message: 'Unexpected queued instruction after Cursor planning.',
      };
      return;
    }

    const turnRequest: AgentTurnRequest = {
      sessionId,
      chatKind: session.kind,
      skill: turnPlan.skill,
      mode: turnPlan.mode,
      workspacePath,
      prompt: turnPlan.prompt,
      ...(session.cursorChatId !== null ? { cursorChatId: session.cursorChatId } : {}),
    };

    if (!Value.Check(AgentTurnRequestSchema, turnRequest)) {
      yield {
        type: 'error',
        code: 'validation_failed',
        message: 'Agent turn request failed schema validation.',
      };
      return;
    }

    const toolCallIds = new Set<string>();
    let accumulated = '';
    let newCursorChatId: string | undefined;

    for await (const event of this.cursor.turn(turnRequest, signal)) {
      if (signal.aborted) {
        yield { type: 'error', code: 'cancelled', message: 'Turn cancelled.' };
        return;
      }

      if (event.type === 'started' && event.cursorChatId !== undefined) {
        newCursorChatId = event.cursorChatId;
      }
      if (event.type === 'delta') {
        accumulated += event.text;
      }
      if (event.type === 'tool' && event.status === 'allowed') {
        toolCallIds.add(event.name);
      }
      if (event.type === 'error' || event.type === 'unavailable') {
        yield event;
        return;
      }
      if (event.type === 'final') {
        continue;
      }
      yield event;
    }

    if (signal.aborted) {
      yield { type: 'error', code: 'cancelled', message: 'Turn cancelled.' };
      return;
    }

    if (newCursorChatId !== undefined && session.cursorChatId === null) {
      const saved = await this.uow.run((tx) =>
        this.sessions.saveCursorChatId(tx, sessionId, newCursorChatId),
      );
      if (!saved.ok) {
        yield {
          type: 'error',
          code: saved.error.code,
          message: saved.error.message,
        };
        return;
      }
    }

    const parsed = parseFinalBlocks(accumulated);
    if (!parsed.ok) {
      yield {
        type: 'error',
        code: parsed.error.code === 'schema_mismatch' ? 'schema_mismatch' : parsed.error.code,
        message: parsed.error.message,
      };
      return;
    }

    const validated = validateFinalBlocks(parsed.value, {
      manifestRefs: context.manifestRefs,
      toolCallIds,
    });
    if (!validated.ok) {
      yield {
        type: 'error',
        code: validated.error.code === 'schema_mismatch' ? 'schema_mismatch' : 'validation_failed',
        message: validated.error.message,
      };
      return;
    }

    yield { type: 'final', blocks: toAgentFinalBlocks(validated.value) };
  }
}

function hashSkillSet(kind: ChatKind): string {
  const config = CHAT_KIND_CONFIG[kind];
  return `sha256:${kind}:${config.skill ?? 'none'}`;
}
