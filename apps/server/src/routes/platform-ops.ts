// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';

import type { UseCaseContext } from '@ambrosio/app-kit';
import type {
  AgentGatewayService,
  EcosystemService,
  ExportService,
  ImportService,
  OutboxService,
  SqlService,
} from '@ambrosio/app-platform';
import {
  appError,
  err,
  ok,
  type Clock,
  type IdGenerator,
  type Page,
  type Result,
} from '@ambrosio/kernel';
import {
  ApproveOutboxMessageRequest,
  PLATFORM_ROUTES,
  type AgentEvent,
  type BackupListResponse,
  type BackupResponse,
  type ChatSessionResponse,
  type EcosystemApplyResponse,
  type EcosystemScanResponse,
  type InvokeMcpToolRequest,
  type InvokeMcpToolResponse,
  type RecordEcosystemDecisionsRequest,
  type SendOutboxMessageResponse,
  type SlackOutboxMessage,
  type SqlQueryResponse,
} from '@ambrosio/schemas';

import { openSseStream, type SseEvent } from '../http/sse.js';
import { requestState, type RequestCredential } from '../http/request-scope.js';
import {
  pageParams,
  registerTableRoute,
  tableRoute,
  useCaseContextOf,
  type PageParams,
} from './route-kit.js';

/** Creates and lists database backups of the request's workspace. */
export interface BackupOperations {
  create(ctx: UseCaseContext): Promise<Result<BackupResponse>>;
  list(ctx: UseCaseContext, page: PageParams): Promise<Result<Page<BackupResponse>>>;
}

/** Runs one allowed tool call on behalf of the credential that made the request and records it. */
export interface McpCallDispatcher {
  dispatch(
    ctx: UseCaseContext,
    credential: RequestCredential,
    request: InvokeMcpToolRequest,
  ): Promise<Result<InvokeMcpToolResponse>>;
}

/** Records a refused tool call so the denial is auditable even though nothing ran. */
export interface McpCallRecorder {
  recordDenied(
    ctx: UseCaseContext,
    credential: RequestCredential,
    request: InvokeMcpToolRequest,
    reason: 'forbidden' | 'validation_failed',
  ): Promise<Result<void>>;
}

/** Ecosystem scans and decisions expressed as the API shapes the routes return. */
export interface EcosystemOperations {
  scan(ctx: UseCaseContext): Promise<Result<EcosystemScanResponse>>;
  getScan(ctx: UseCaseContext, scanId: string): Promise<Result<EcosystemScanResponse>>;
  decide(
    ctx: UseCaseContext,
    request: RecordEcosystemDecisionsRequest,
  ): Promise<Result<EcosystemScanResponse>>;
  apply(ctx: UseCaseContext, approvalId: string): Promise<Result<EcosystemApplyResponse>>;
}

/** Reads one chat session in its API shape. */
export interface ChatDirectory {
  get(ctx: UseCaseContext, chatId: string): Promise<Result<ChatSessionResponse>>;
}

/** Resolves the archive path of a previously created export. */
export interface ExportArchiveLocator {
  pathOf(ctx: UseCaseContext, exportId: string): Promise<Result<string>>;
}

/** Tool names the MCP-call route may forward; every other name is refused before dispatch. */
export type McpToolPolicy = {
  readonly read: ReadonlySet<string>;
  readonly write: ReadonlySet<string>;
};

export type PlatformOpsRouteDeps = {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly outbox: Pick<OutboxService, 'draft' | 'approve' | 'send' | 'list'>;
  readonly sql: Pick<SqlService, 'ask' | 'get' | 'execute'>;
  readonly defaultSqlTarget: string;
  readonly ecosystem: EcosystemOperations;
  readonly ecosystemRestore: Pick<EcosystemService, 'restore'>;
  readonly exports: Pick<ExportService, 'createExport' | 'listExports'>;
  readonly imports: Pick<ImportService, 'importArchive'>;
  readonly exportArchives: ExportArchiveLocator;
  readonly backups: BackupOperations;
  readonly chats: Pick<AgentGatewayService, 'openChat' | 'turn'>;
  readonly chatDirectory: ChatDirectory;
  readonly mcpTools: McpToolPolicy;
  readonly mcp: McpCallDispatcher;
  readonly mcpDenials: McpCallRecorder;
};

const EXPORT_STATUS = 'created' as const;
const IMPORT_STATUS = 'completed' as const;

type OutboxMessage = Awaited<ReturnType<OutboxService['draft']>> extends Result<infer M> ? M : never;

function toOutboxResponse(message: OutboxMessage): SlackOutboxMessage {
  return {
    id: message.id,
    destination: {
      type: message.destination.type,
      to: message.destination.to,
      ...(message.destination.threadTs === undefined
        ? {}
        : { threadTs: message.destination.threadTs }),
    },
    text: message.text,
    blocks: message.blocks === null ? null : [...message.blocks],
    source: { kind: message.source.kind, id: message.source.id },
    scan: message.scan ?? { secrets: 0, pii: 0, customerIds: 0 },
    payloadHash: message.payloadHash,
    status: message.status,
    ...(message.approvalId === undefined ? {} : { approvalId: message.approvalId }),
    ...(message.permalink === undefined || message.permalink === null
      ? {}
      : { permalink: message.permalink }),
    ...(message.postedAt === undefined ? {} : { postedAt: message.postedAt }),
  };
}

function offsetOf(cursor: string | undefined): Result<number> {
  if (cursor === undefined) {
    return ok(0);
  }
  if (!/^\d+$/.test(cursor)) {
    return err(appError('validation_failed', 'Cursor is not valid'));
  }
  return ok(Number(cursor));
}

const emptyReplay: AsyncIterable<SseEvent> = {
  [Symbol.asyncIterator]: () => ({
    next: () => Promise.resolve({ done: true, value: undefined }),
  }),
};

function chatFrame(event: AgentEvent, sequence: number): SseEvent {
  if (event.type === 'unavailable') {
    return {
      id: String(sequence),
      type: 'error',
      data: { type: 'error', code: 'unavailable', message: event.reason },
    };
  }
  return { id: String(sequence), type: event.type, data: event };
}

/** Registers outbox, SQL, ecosystem, export, import, backup, chat and tool-call routes. */
export function registerPlatformOpsRoutes(
  scope: FastifyInstance,
  deps: PlatformOpsRouteDeps,
): void {
  registerTableRoute(
    scope,
    tableRoute(PLATFORM_ROUTES, 'POST', '/outbox'),
    async (request, reply) => {
      const ctx = useCaseContextOf(request);
      if (!ctx.ok) {
        return ctx;
      }
      const { destination, text, blocks, source } = request.body;
      const drafted = await deps.outbox.draft(ctx.value, {
        destination,
        text,
        blocks: blocks ?? null,
        source,
      });
      if (!drafted.ok) {
        return drafted;
      }
      void reply.code(201);
      return ok(toOutboxResponse(drafted.value));
    },
  );

  registerTableRoute(scope, tableRoute(PLATFORM_ROUTES, 'GET', '/outbox'), async (request) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const offset = offsetOf(request.query.cursor);
    if (!offset.ok) {
      return offset;
    }
    const { limit } = pageParams(request.query);
    const listed = await deps.outbox.list(ctx.value, {});
    if (!listed.ok) {
      return listed;
    }
    const window = listed.value.slice(offset.value, offset.value + limit);
    const next = offset.value + window.length;
    return ok({
      items: window.map(toOutboxResponse),
      nextCursor: next < listed.value.length ? String(next) : null,
    });
  });

  registerTableRoute(
    scope,
    tableRoute(PLATFORM_ROUTES, 'POST', '/outbox/{id}/approve'),
    async (request) => {
      const ctx = useCaseContextOf(request);
      if (!ctx.ok) {
        return ctx;
      }
      const body: Partial<ApproveOutboxMessageRequest> = request.body;
      const approved = await deps.outbox.approve(ctx.value, request.params.id, body.approvalId);
      if (!approved.ok) {
        return approved;
      }
      return ok(toOutboxResponse(approved.value));
    },
    { bodySchema: Type.Partial(ApproveOutboxMessageRequest) },
  );

  registerTableRoute(
    scope,
    tableRoute(PLATFORM_ROUTES, 'POST', '/outbox/{id}/send'),
    async (request) => {
      const ctx = useCaseContextOf(request);
      if (!ctx.ok) {
        return ctx;
      }
      const sent = await deps.outbox.send(ctx.value, request.params.id);
      if (!sent.ok) {
        return sent;
      }
      const body: SendOutboxMessageResponse =
        sent.value.kind === 'posted'
          ? { delivery: 'posted', message: toOutboxResponse(sent.value.message) }
          : {
              delivery: 'copy_and_link',
              message: toOutboxResponse(sent.value.message),
              deepLink: sent.value.deepLink,
            };
      return ok(body);
    },
  );

  const toSqlResponse = (query: {
    readonly id: string;
    readonly question: string;
    readonly sql: string;
    readonly dialect: string;
    readonly target: string;
    readonly validation: unknown;
    readonly executed: boolean;
    readonly verifiedUnitId: string | null;
  }): SqlQueryResponse => ({
    id: query.id,
    question: query.question,
    sql: query.sql,
    dialect: query.dialect,
    target: query.target,
    validation: JSON.stringify(query.validation),
    executed: query.executed,
    verifiedUnitId: query.verifiedUnitId,
  });

  registerTableRoute(
    scope,
    tableRoute(PLATFORM_ROUTES, 'POST', '/sql/questions'),
    async (request, reply) => {
      const ctx = useCaseContextOf(request);
      if (!ctx.ok) {
        return ctx;
      }
      const asked = await deps.sql.ask(ctx.value, {
        question: request.body.question,
        target: request.body.target ?? deps.defaultSqlTarget,
      });
      if (!asked.ok) {
        return asked;
      }
      void reply.code(201);
      return ok(toSqlResponse(asked.value));
    },
  );

  registerTableRoute(scope, tableRoute(PLATFORM_ROUTES, 'GET', '/sql/{id}'), async (request) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const found = await deps.sql.get(ctx.value, request.params.id);
    if (!found.ok) {
      return found;
    }
    return ok(toSqlResponse(found.value));
  });

  registerTableRoute(
    scope,
    tableRoute(PLATFORM_ROUTES, 'POST', '/sql/{id}/execute'),
    async (request) => {
      const ctx = useCaseContextOf(request);
      if (!ctx.ok) {
        return ctx;
      }
      const executed = await deps.sql.execute(
        ctx.value,
        request.params.id,
        request.body.approvalId,
      );
      if (!executed.ok) {
        return executed;
      }
      const { result } = executed.value;
      return ok({
        columns: [...result.columns],
        rows: result.rows.map((row) => [...row]),
        rowCount: result.rowCount,
        truncated: result.truncated,
      });
    },
  );

  registerTableRoute(
    scope,
    tableRoute(PLATFORM_ROUTES, 'POST', '/ecosystem/scans'),
    async (request, reply) => {
      const ctx = useCaseContextOf(request);
      if (!ctx.ok) {
        return ctx;
      }
      const scanned = await deps.ecosystem.scan(ctx.value);
      if (!scanned.ok) {
        return scanned;
      }
      void reply.code(201);
      return scanned;
    },
  );

  registerTableRoute(
    scope,
    tableRoute(PLATFORM_ROUTES, 'GET', '/ecosystem/scans/{id}'),
    (request) => {
      const ctx = useCaseContextOf(request);
      if (!ctx.ok) {
        return Promise.resolve(ctx);
      }
      return deps.ecosystem.getScan(ctx.value, request.params.id);
    },
  );

  registerTableRoute(
    scope,
    tableRoute(PLATFORM_ROUTES, 'POST', '/ecosystem/decisions'),
    (request) => {
      const ctx = useCaseContextOf(request);
      if (!ctx.ok) {
        return Promise.resolve(ctx);
      }
      return deps.ecosystem.decide(ctx.value, request.body);
    },
  );

  registerTableRoute(scope, tableRoute(PLATFORM_ROUTES, 'POST', '/ecosystem/apply'), (request) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return Promise.resolve(ctx);
    }
    return deps.ecosystem.apply(ctx.value, request.body.approvalId);
  });

  registerTableRoute(
    scope,
    tableRoute(PLATFORM_ROUTES, 'POST', '/ecosystem/restore'),
    async (request) => {
      const ctx = useCaseContextOf(request);
      if (!ctx.ok) {
        return ctx;
      }
      const restored = await deps.ecosystemRestore.restore(ctx.value, request.body.date);
      if (!restored.ok) {
        return restored;
      }
      if (restored.value.outcome === 'failed') {
        return err(
          appError('conflict', 'Restore did not complete', {
            mismatches: restored.value.mismatches.length,
          }),
        );
      }
      const body: EcosystemApplyResponse = {
        applied: restored.value.restored.length,
        archiveDate: restored.value.date,
      };
      return ok(body);
    },
  );

  registerTableRoute(
    scope,
    tableRoute(PLATFORM_ROUTES, 'POST', '/exports'),
    async (request, reply) => {
      const ctx = useCaseContextOf(request);
      if (!ctx.ok) {
        return ctx;
      }
      const { kind, targetVisibility, approvalId, filter } = request.body;
      const ids = filter?.['ids'];
      if (ids !== undefined && !(Array.isArray(ids) && ids.every((id) => typeof id === 'string'))) {
        return err(appError('validation_failed', 'Export filter ids must be a list of strings'));
      }
      const created = await deps.exports.createExport(ctx.value, {
        kind,
        targetVisibility: targetVisibility ?? 'public',
        ...(approvalId === undefined ? {} : { approvalId }),
        ...(ids === undefined ? {} : { itemFilter: { ids: ids } }),
      });
      if (!created.ok) {
        return created;
      }
      void reply.code(201);
      return ok({
        id: created.value.id,
        kind,
        status: EXPORT_STATUS,
        createdAt: deps.clock.now().toISOString(),
      });
    },
  );

  registerTableRoute(scope, tableRoute(PLATFORM_ROUTES, 'GET', '/exports'), async (request) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const listed = await deps.exports.listExports(ctx.value, pageParams(request.query));
    if (!listed.ok) {
      return listed;
    }
    return ok({
      items: listed.value.items.map((row) => ({
        id: row.id,
        kind: row.kind,
        status: EXPORT_STATUS,
        createdAt: row.createdAt,
      })),
      nextCursor: listed.value.nextCursor,
    });
  });

  registerTableRoute(
    scope,
    tableRoute(PLATFORM_ROUTES, 'POST', '/imports'),
    async (request, reply) => {
      const ctx = useCaseContextOf(request);
      if (!ctx.ok) {
        return ctx;
      }
      const { exportId, path } = request.body;
      let archivePath = path;
      if (archivePath === undefined) {
        if (exportId === undefined) {
          return err(appError('validation_failed', 'An import needs a path or an export id'));
        }
        const located = await deps.exportArchives.pathOf(ctx.value, exportId);
        if (!located.ok) {
          return located;
        }
        archivePath = located.value;
      }
      const startedAt = deps.clock.now().toISOString();
      const imported = await deps.imports.importArchive(ctx.value, { path: archivePath });
      if (!imported.ok) {
        return imported;
      }
      void reply.code(201);
      return ok({ id: deps.ids.next(), status: IMPORT_STATUS, startedAt });
    },
  );

  registerTableRoute(
    scope,
    tableRoute(PLATFORM_ROUTES, 'POST', '/backups'),
    async (request, reply) => {
      const ctx = useCaseContextOf(request);
      if (!ctx.ok) {
        return ctx;
      }
      const created = await deps.backups.create(ctx.value);
      if (!created.ok) {
        return created;
      }
      void reply.code(201);
      return created;
    },
  );

  registerTableRoute(scope, tableRoute(PLATFORM_ROUTES, 'GET', '/backups'), async (request) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const listed = await deps.backups.list(ctx.value, pageParams(request.query));
    if (!listed.ok) {
      return listed;
    }
    const body: BackupListResponse = {
      items: listed.value.items.map((item) => ({ ...item })),
      nextCursor: listed.value.nextCursor,
    };
    return ok(body);
  });

  registerTableRoute(
    scope,
    tableRoute(PLATFORM_ROUTES, 'POST', '/chats'),
    async (request, reply) => {
      const ctx = useCaseContextOf(request);
      if (!ctx.ok) {
        return ctx;
      }
      const { chatKind, subjectRef } = request.body;
      const opened = await deps.chats.openChat(ctx.value, {
        kind: chatKind,
        subject: subjectRef ?? '.',
      });
      if (!opened.ok) {
        return opened;
      }
      const body: ChatSessionResponse = {
        id: opened.value.id,
        chatKind,
        ...(subjectRef === undefined ? {} : { subjectRef }),
        ...(opened.value.cursorChatId === null ? {} : { cursorChatId: opened.value.cursorChatId }),
        createdAt: deps.clock.now().toISOString(),
      };
      void reply.code(201);
      return ok(body);
    },
  );

  registerTableRoute(scope, tableRoute(PLATFORM_ROUTES, 'GET', '/chats/{id}'), (request) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return Promise.resolve(ctx);
    }
    return deps.chatDirectory.get(ctx.value, request.params.id);
  });

  registerTableRoute(
    scope,
    tableRoute(PLATFORM_ROUTES, 'POST', '/chats/{id}/turns'),
    async (request, reply) => {
      const ctx = useCaseContextOf(request);
      if (!ctx.ok) {
        return ctx;
      }
      const controller = new AbortController();
      const stream = openSseStream(reply, {
        lastEventId: null,
        replay: () => emptyReplay,
        subscribe: () => () => undefined,
      });
      reply.raw.on('close', () => {
        controller.abort();
      });
      let sequence = 0;
      try {
        for await (const event of deps.chats.turn(
          ctx.value,
          request.params.id,
          request.body.message,
          controller.signal,
        )) {
          sequence += 1;
          stream.write(chatFrame(event, sequence));
          if (event.type === 'unavailable') {
            break;
          }
        }
      } catch {
        sequence += 1;
        stream.write(
          chatFrame(
            { type: 'error', code: 'unavailable', message: 'The chat turn could not be completed' },
            sequence,
          ),
        );
      } finally {
        stream.close();
      }
      return ok(undefined);
    },
  );

  registerTableRoute(
    scope,
    tableRoute(PLATFORM_ROUTES, 'POST', '/mcp-calls'),
    async (request, reply) => {
      const ctx = useCaseContextOf(request);
      if (!ctx.ok) {
        return ctx;
      }
      const credential = requestState(request).scope?.credential;
      if (credential === undefined) {
        return err(appError('forbidden', 'Request has no credential'));
      }
      const { tool } = request.body;
      if (deps.mcpTools.write.has(tool)) {
        await deps.mcpDenials.recordDenied(ctx.value, credential, request.body, 'forbidden');
        return err(appError('forbidden', 'Write tools cannot be called through this route'));
      }
      if (!deps.mcpTools.read.has(tool)) {
        await deps.mcpDenials.recordDenied(ctx.value, credential, request.body, 'validation_failed');
        return err(appError('validation_failed', 'Unknown tool', { tool }));
      }
      void reply.code(200);
      return deps.mcp.dispatch(ctx.value, credential, request.body);
    },
  );
}
