// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL chat session and MCP call repositories. Both run on the app pool inside the caller's
 * transaction. Chat rows hold identifiers and hashes only; MCP call arguments pass through secret
 * redaction before they are stored.
 */

import type { Tx } from '@ambrosio/app-kit';
import type { ChatSessionRepository } from '@ambrosio/app-platform';
import type { ChatSession } from '@ambrosio/domain-platform';
import { appError, err, ok, type Iso8601, type Result } from '@ambrosio/kernel';
import type { Selectable } from 'kysely';

import type { ChatSessionTable, McpCallTable, McpTool } from '../db-types.js';
import { redactValue } from '../../system/logger.js';
import { txOf } from '../unit-of-work.js';
import { errOf, isoOf, jsonbOf } from './repository-support.js';

/** Skill and mode columns stored for one chat kind; the caller derives them from the kind. */
export interface ChatKindColumns {
  readonly skill: string;
  readonly mode: 'ask' | 'plan' | null;
}

function sessionOf(row: Selectable<ChatSessionTable>): ChatSession {
  return {
    id: row.id,
    kind: row.kind,
    cursorChatId: row.cursor_chat_id,
    workspacePath: row.workspace_path,
    skillSetHash: row.skill_set_hash,
  };
}

/** Kysely implementation of {@link ChatSessionRepository}; wire it with the app pool. */
export class PgChatSessionRepository implements ChatSessionRepository {
  private readonly columnsFor: (kind: ChatSession['kind']) => ChatKindColumns;

  constructor(columnsFor: (kind: ChatSession['kind']) => ChatKindColumns) {
    this.columnsFor = columnsFor;
  }

  async create(
    tx: Tx,
    session: Omit<ChatSession, 'cursorChatId'> & { readonly cursorChatId?: null },
  ): Promise<Result<ChatSession>> {
    const columns = this.columnsFor(session.kind);
    try {
      const row = await txOf(tx)
        .insertInto('public.chat_session')
        .values({
          id: session.id,
          kind: session.kind,
          skill: columns.skill,
          mode: columns.mode,
          cursor_chat_id: null,
          workspace_path: session.workspacePath,
          skill_set_hash: session.skillSetHash,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      return ok(sessionOf(row));
    } catch (error) {
      return errOf(error);
    }
  }

  async get(tx: Tx, sessionId: string): Promise<Result<ChatSession>> {
    try {
      const row = await txOf(tx)
        .selectFrom('public.chat_session')
        .selectAll()
        .where('id', '=', sessionId)
        .executeTakeFirst();
      return row === undefined
        ? err(appError('not_found', 'chat session not found'))
        : ok(sessionOf(row));
    } catch (error) {
      return errOf(error);
    }
  }

  async saveCursorChatId(
    tx: Tx,
    sessionId: string,
    cursorChatId: string,
  ): Promise<Result<ChatSession>> {
    try {
      const row = await txOf(tx)
        .updateTable('public.chat_session')
        .set({ cursor_chat_id: cursorChatId, last_turn_at: new Date(), updated_at: new Date() })
        .where('id', '=', sessionId)
        .returningAll()
        .executeTakeFirst();
      return row === undefined
        ? err(appError('not_found', 'chat session not found'))
        : ok(sessionOf(row));
    } catch (error) {
      return errOf(error);
    }
  }
}

export const MCP_TOOLS = [
  'check_coverage',
  'search',
  'get_unit',
  'get_evidence',
  'get_project_hub',
  'trace_decision',
] as const satisfies readonly McpTool[];

/** One logged call of a read-only MCP tool; history rows may carry an earlier tool name. */
export interface McpCallRecord {
  readonly id: string;
  readonly runId: string | null;
  readonly stepId: string | null;
  readonly sessionId: string | null;
  readonly tool: string;
  readonly arguments: unknown;
  readonly resultHash: string | null;
  readonly status: 'ok' | 'denied' | 'error';
  readonly durationMs: number | null;
  readonly calledAt: Iso8601;
}

/** Log of MCP tool calls consumed by the MCP server wiring. */
export interface McpCallLog {
  append(tx: Tx, call: McpCallRecord): Promise<Result<void>>;
  listByRun(tx: Tx, runId: string): Promise<Result<readonly McpCallRecord[]>>;
}

function isMcpTool(value: string): value is McpTool {
  return (MCP_TOOLS as readonly string[]).includes(value);
}

function callOf(row: Selectable<McpCallTable>): McpCallRecord {
  return {
    id: row.id,
    runId: row.run_id,
    stepId: row.step_id,
    sessionId: row.session_id,
    tool: row.tool,
    arguments: row.arguments,
    resultHash: row.result_hash,
    status: row.status,
    durationMs: row.duration_ms,
    calledAt: isoOf(row.called_at),
  };
}

/** Kysely implementation of {@link McpCallLog}; wire it with the app pool. */
export class PgMcpCallRepository implements McpCallLog {
  async append(tx: Tx, call: McpCallRecord): Promise<Result<void>> {
    if (!isMcpTool(call.tool)) {
      return err(appError('validation_failed', 'unknown MCP tool name'));
    }
    const args = jsonbOf<McpCallTable['arguments']>(redactValue(call.arguments));
    if (!args.ok) {
      return args;
    }
    try {
      await txOf(tx)
        .insertInto('public.mcp_call')
        .values({
          id: call.id,
          run_id: call.runId,
          step_id: call.stepId,
          session_id: call.sessionId,
          tool: call.tool,
          arguments: args.value,
          result_hash: call.resultHash,
          status: call.status,
          duration_ms: call.durationMs,
          called_at: call.calledAt,
        })
        .execute();
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async listByRun(tx: Tx, runId: string): Promise<Result<readonly McpCallRecord[]>> {
    try {
      const rows = await txOf(tx)
        .selectFrom('public.mcp_call')
        .selectAll()
        .where('run_id', '=', runId)
        .orderBy('called_at', 'asc')
        .orderBy('id', 'asc')
        .execute();
      return ok(rows.map(callOf));
    } catch (error) {
      return errOf(error);
    }
  }
}
