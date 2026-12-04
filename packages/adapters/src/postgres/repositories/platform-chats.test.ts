// SPDX-License-Identifier: Apache-2.0
import type { Tx } from '@ambrosio/app-kit';
import { describe, expect, it } from 'vitest';

import { createDatabase } from '../db.js';
import { PgUnitOfWork } from '../unit-of-work.js';
import {
  MCP_TOOLS,
  PgChatSessionRepository,
  PgMcpCallRepository,
  type ChatKindColumns,
} from './platform-chats.js';

const databaseUrl = process.env['AMBROSIO_TEST_DATABASE_URL'];

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

class Rollback extends Error {
  readonly outcome: unknown;

  constructor(outcome: unknown) {
    super('rollback');
    this.outcome = outcome;
  }
}

function columnsFor(kind: string): ChatKindColumns {
  return { skill: kind === 'brain' ? 'brain-ask' : kind, mode: 'ask' };
}

describe('PgMcpCallRepository without a database', () => {
  it('rejects a tool name outside the six read tools', async () => {
    const result = await new PgMcpCallRepository().append(
      { __brand: 'Tx' },
      {
        id: uuid(1),
        runId: null,
        stepId: null,
        sessionId: null,
        tool: 'brain.search',
        arguments: {},
        resultHash: null,
        status: 'ok',
        durationMs: null,
        calledAt: '2030-01-01T00:00:00.000Z',
      },
    );
    expect(result.ok).toBe(false);
  });

  it('lists exactly the six read tools', () => {
    expect([...MCP_TOOLS]).toEqual([
      'check_coverage',
      'search',
      'get_unit',
      'get_evidence',
      'get_project_hub',
      'trace_decision',
    ]);
  });
});

describe.skipIf(!databaseUrl)('PgChatSessionRepository and PgMcpCallRepository', () => {
  async function rolledBack<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const handle = createDatabase({ connectionString: databaseUrl as string });
    try {
      await new PgUnitOfWork(handle.db).run(async (tx) => {
        throw new Rollback(await fn(tx));
      });
    } catch (error) {
      if (error instanceof Rollback) {
        return error.outcome as T;
      }
      throw error;
    } finally {
      await handle.close();
    }
    throw new Error('transaction did not roll back');
  }

  it('creates a session and saves the cursor chat id', async () => {
    const sessions = new PgChatSessionRepository(columnsFor);
    const outcome = await rolledBack(async (tx) => {
      await sessions.create(tx, {
        id: uuid(2),
        kind: 'brain',
        workspacePath: '/tmp/scratch',
        skillSetHash: `sha256:${'e'.repeat(64)}`,
      });
      return sessions.saveCursorChatId(tx, uuid(2), 'chat-1');
    });
    expect(outcome.ok && outcome.value.cursorChatId).toBe('chat-1');
  });

  it('accepts every read tool and redacts secrets in arguments', async () => {
    const calls = new PgMcpCallRepository();
    const outcome = await rolledBack(async (tx) => {
      const runId = uuid(3);
      for (const [index, tool] of MCP_TOOLS.entries()) {
        await calls.append(tx, {
          id: uuid(10 + index),
          runId,
          stepId: null,
          sessionId: null,
          tool,
          arguments: { token: 'super-secret-token-for-redaction-test' },
          resultHash: null,
          status: 'ok',
          durationMs: 1,
          calledAt: `2030-01-01T00:00:0${index}.000Z`,
        });
      }
      return calls.listByRun(tx, runId);
    });
    expect(outcome.ok && outcome.value.map((call) => call.tool)).toEqual([...MCP_TOOLS]);
    expect(JSON.stringify(outcome.ok && outcome.value)).not.toContain(
      'super-secret-token-for-redaction-test',
    );
  });
});
