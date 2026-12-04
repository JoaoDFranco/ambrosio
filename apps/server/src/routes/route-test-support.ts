// SPDX-License-Identifier: Apache-2.0
// Shared fixtures for route tests: an application with every session, platform and operations
// route mounted over in-memory fake services and a fake clock.
import type { FastifyInstance } from 'fastify';

import { newRecordingLogger } from '@ambrosio/app-kit/testing';
import type { EventRecord } from '@ambrosio/app-platform';
import type { OutboxMessage } from '@ambrosio/domain-platform';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import {
  settingDefault,
  type ApprovalAction,
  type AgentEvent,
  type ApprovalView,
  type BackupResponse,
  type ToggleKey,
  type ToggleMode,
} from '@ambrosio/schemas';

import { createHttpApp, mountWorkspaceRoutes } from '../http/app.js';
import { createSessionManager, type SessionManager } from '../http/security.js';
import {
  createTestSupervisor,
  prepareWebDist,
  sequentialIds,
  sequentialRandomBytes,
  TestClock,
} from '../http/test-support.js';
import { registerPlatformOpsRoutes, type PlatformOpsRouteDeps } from './platform-ops.js';
import { registerPlatformRoutes, type PlatformRouteDeps } from './platform.js';
import { registerSessionExchangeRoute } from './session-exchange.js';
import { registerSessionRoutes } from './session.js';

export const OSS_TOKEN = 'bearer-token-for-ws-oss-route-tests';
export const CLIENT_TOKEN = 'bearer-token-for-ws-client-route-tests';

const WORKSPACE_IDS = new Set(['ws-oss', 'ws-client']);

async function* asyncOf<T>(items: readonly T[]): AsyncGenerator<T> {
  for (const item of items) {
    await Promise.resolve();
    yield item;
  }
}

export function authHeaders(port: number, token: string = OSS_TOKEN): Record<string, string> {
  return { host: `127.0.0.1:${port}`, authorization: `Bearer ${token}` };
}

export class FakeApprovals {
  readonly tokens = new Map<
    string,
    { readonly view: ApprovalView; consumed: boolean; readonly destination: string | undefined }
  >();
  private counter = 0;

  private readonly clock: TestClock;

  constructor(clock: TestClock) {
    this.clock = clock;
  }

  readonly issue = (
    _ctx: unknown,
    request: {
      readonly action: ApprovalAction;
      readonly payload: unknown;
      readonly binding?: { readonly destination?: string };
    },
  ): Promise<Result<ApprovalView>> => {
    this.counter += 1;
    const issuedAt = this.clock.now();
    const view: ApprovalView = {
      id: `00000000-0000-4000-8000-${String(this.counter).padStart(12, '0')}`,
      action: request.action,
      payloadHash: `sha256:${'a'.repeat(64)}`,
      preview: { payload: request.payload },
      binding: request.binding ?? {},
      status: 'issued',
      issuedAt: issuedAt.toISOString(),
      expiresAt: new Date(issuedAt.getTime() + 15 * 60 * 1000).toISOString(),
      consumedAt: null,
    };
    this.tokens.set(view.id, {
      view,
      consumed: false,
      destination: request.binding?.destination,
    });
    return Promise.resolve(ok(view));
  };

  readonly get = (_ctx: unknown, id: string): Promise<Result<ApprovalView>> => {
    const found = this.tokens.get(id);
    return Promise.resolve(
      found === undefined ? err(appError('not_found', 'approval not found')) : ok(found.view),
    );
  };
}

export class FakeEventLog {
  readonly records: EventRecord[] = [];
  readonly listeners = new Map<string, Set<(record: EventRecord) => void>>();

  readonly workspaceOf = new Map<string, string>();

  append(record: EventRecord, workspaceId = 'ws-oss'): void {
    this.records.push(record);
    this.workspaceOf.set(record.id, workspaceId);
  }

  emit(workspaceId: string, record: EventRecord): void {
    for (const listener of this.listeners.get(workspaceId) ?? []) {
      listener(record);
    }
  }

  readonly subscribe = (
    workspaceId: string,
    listener: (record: EventRecord) => void,
  ): (() => void) => {
    const set = this.listeners.get(workspaceId) ?? new Set();
    set.add(listener);
    this.listeners.set(workspaceId, set);
    return () => {
      set.delete(listener);
    };
  };

  readonly audit = (): Promise<Result<{ items: EventRecord[]; nextCursor: string | null }>> =>
    Promise.resolve(ok({ items: [...this.records].reverse(), nextCursor: null }));

  readonly query = (): Promise<Result<{ items: EventRecord[]; nextCursor: string | null }>> =>
    Promise.resolve(ok({ items: [...this.records], nextCursor: null }));

  readonly feed = (
    ctx: { readonly workspaceId: string },
    afterId: string,
    limit: number,
  ): Promise<Result<readonly EventRecord[]>> => {
    const own = this.records.filter(
      (record) => this.workspaceOf.get(record.id) === ctx.workspaceId,
    );
    const index = own.findIndex((record) => record.id === afterId);
    if (index === -1) {
      return Promise.resolve(err(appError('not_found', 'event id not found')));
    }
    return Promise.resolve(ok(own.slice(index + 1, index + 1 + limit)));
  };
}

export function eventRecord(id: string, aggregateId = 'agg-1'): EventRecord {
  return {
    id,
    type: 'approval.issued',
    aggregate: 'approval',
    aggregateId,
    actor: 'human',
    occurredAt: '2026-03-28T12:00:00.000Z',
    payload: { note: id },
  };
}

export class FakeToggles {
  readonly writes: { readonly key: string; readonly value: unknown }[] = [];
  readonly values = new Map<string, unknown>();
  readonly modes = new Map<string, ToggleMode>();

  readonly list = (): Promise<
    Result<
      readonly {
        readonly key: ToggleKey;
        readonly mode: ToggleMode;
        readonly setBy: 'default';
        readonly locked: boolean;
      }[]
    >
  > =>
    Promise.resolve(
      ok([
        { key: 'intake.enabled', mode: 'locked_on', setBy: 'default', locked: false },
        {
          key: 'sql.execute',
          mode: this.modes.get('sql.execute') ?? 'off',
          setBy: 'default',
          locked: false,
        },
      ]),
    );

  readonly get = <K extends Parameters<typeof settingDefault>[0]>(
    key: K,
  ): ReturnType<typeof settingDefault<K>> => {
    const stored = this.values.get(key);
    return (stored === undefined ? settingDefault(key) : stored) as ReturnType<
      typeof settingDefault<K>
    >;
  };

  readonly validateChange = (_ctx: unknown, key: string, value: unknown): Promise<Result<void>> => {
    if (key === 'runs.maxConcurrent' && value === 99) {
      return Promise.resolve(err(appError('forbidden', 'Setting is locked')));
    }
    return Promise.resolve(ok(undefined));
  };

  readonly setValue = async (_ctx: unknown, key: string, value: unknown): Promise<Result<void>> => {
    const valid = await this.validateChange(_ctx, key, value);
    if (!valid.ok) {
      return valid;
    }
    this.writes.push({ key, value });
    this.values.set(key, value);
    return Promise.resolve(ok(undefined));
  };
}

export class FakeOutbox {
  readonly messages = new Map<string, OutboxMessage>();
  readonly sent: string[] = [];
  readonly consumed = new Set<string>();
  slackPostOn = true;
  private counter = 0;

  private readonly approvals: FakeApprovals;

  constructor(approvals: FakeApprovals) {
    this.approvals = approvals;
  }

  readonly draft = (
    _ctx: unknown,
    input: Pick<OutboxMessage, 'destination' | 'text' | 'blocks' | 'source'>,
  ): Promise<Result<OutboxMessage>> => {
    this.counter += 1;
    const message: OutboxMessage = {
      id: `outbox-${this.counter}`,
      destination: input.destination,
      text: input.text,
      blocks: input.blocks,
      source: input.source,
      scan: { secrets: 0, pii: 0, customerIds: 0 },
      payloadHash: `sha256:${'b'.repeat(64)}`,
      status: 'awaiting_approval',
    };
    this.messages.set(message.id, message);
    return Promise.resolve(ok(message));
  };

  readonly approve = (
    _ctx: unknown,
    id: string,
    approvalId: string | undefined,
  ): Promise<Result<OutboxMessage>> => {
    const message = this.messages.get(id);
    if (message === undefined) {
      return Promise.resolve(err(appError('not_found', 'outbox message not found')));
    }
    const token = approvalId === undefined ? undefined : this.approvals.tokens.get(approvalId);
    if (token === undefined || approvalId === undefined) {
      return Promise.resolve(err(appError('approval_required', 'approval is required')));
    }
    if (this.consumed.has(approvalId)) {
      return Promise.resolve(err(appError('approval_used', 'approval was already used')));
    }
    if (token.destination !== message.destination.to) {
      return Promise.resolve(
        err(appError('approval_invalid', 'approval is for another destination')),
      );
    }
    this.consumed.add(approvalId);
    const approved: OutboxMessage = { ...message, status: 'approved', approvalId };
    this.messages.set(id, approved);
    return Promise.resolve(ok(approved));
  };

  readonly send = (
    _ctx: unknown,
    id: string,
  ): Promise<
    Result<
      | { readonly kind: 'posted'; readonly message: OutboxMessage }
      | {
          readonly kind: 'copy_and_deep_link';
          readonly text: string;
          readonly deepLink: string;
          readonly message: OutboxMessage;
        }
    >
  > => {
    const message = this.messages.get(id);
    if (message === undefined) {
      return Promise.resolve(err(appError('not_found', 'outbox message not found')));
    }
    if (message.status !== 'approved') {
      return Promise.resolve(err(appError('conflict', 'outbox message is not approved')));
    }
    if (!this.slackPostOn) {
      return Promise.resolve(
        ok({
          kind: 'copy_and_deep_link' as const,
          text: message.text,
          deepLink: 'https://slack.example.test/archives/C0000',
          message,
        }),
      );
    }
    this.sent.push(id);
    const posted: OutboxMessage = { ...message, status: 'sent' };
    this.messages.set(id, posted);
    return Promise.resolve(ok({ kind: 'posted' as const, message: posted }));
  };

  readonly list = (): Promise<Result<readonly OutboxMessage[]>> =>
    Promise.resolve(ok([...this.messages.values()]));
}

export type RouteHarness = {
  readonly app: FastifyInstance;
  readonly port: number;
  readonly clock: TestClock;
  readonly sessionManager: SessionManager;
  readonly approvals: FakeApprovals;
  readonly eventLog: FakeEventLog;
  readonly toggles: FakeToggles;
  readonly outbox: FakeOutbox;
  readonly exchangeFileWrites: string[];
  readonly sqlExecuteOn: { value: boolean };
  readonly dispatched: string[];
  readonly denied: { readonly tool: string; readonly reason: string }[];
  readonly backupsCreated: number[];
  readonly cursorAvailable: { value: boolean };
};

const DB_BACKUP: BackupResponse = {
  id: '018f1234-5678-7890-abcd-ef1234567890',
  path: '/home/ambrosio/backups/ws-oss.dump',
  sizeBytes: 4096,
  sha256: 'c'.repeat(64),
  createdAt: '2026-03-28T12:00:00.000Z',
};

/** Builds an application with the session, platform and operations routes over fakes. */
export async function buildRouteHarness(port: number): Promise<RouteHarness> {
  const clock = new TestClock();
  const { supervisor } = await createTestSupervisor(['ws-oss', 'ws-client']);
  const sessionManager = createSessionManager({
    clock,
    ids: sequentialIds('sess'),
    randomBytes: sequentialRandomBytes(),
    workspaceTokens: { 'ws-oss': OSS_TOKEN, 'ws-client': CLIENT_TOKEN },
  });
  const approvals = new FakeApprovals(clock);
  const eventLog = new FakeEventLog();
  const toggles = new FakeToggles();
  const outbox = new FakeOutbox(approvals);
  const exchangeFileWrites: string[] = [];
  const sqlExecuteOn = { value: false };
  const dispatched: string[] = [];
  const denied: { readonly tool: string; readonly reason: string }[] = [];
  const backupsCreated: number[] = [];
  const cursorAvailable = { value: false };
  const ids = sequentialIds('op');

  const platformDeps: PlatformRouteDeps = {
    approvals,
    events: eventLog,
    eventStream: eventLog,
    toggles,
    workspaces: supervisor,
    models: {
      load: () =>
        Promise.resolve(
          ok({
            profiles: {
              jobs: {
                decision: { provider: 'cursor' as const, modelClass: 'deep-reasoner' as const },
              },
              dataPolicy: {
                allowCode: true,
                allowedClassifications: ['internal' as const],
                neverSend: [],
              },
              providers: { api: { enabled: false, approvedProviderRequired: true } },
            },
            modelClassMapping: {},
          }),
        ),
    },
    bakeoffs: {
      start: (_ctx, request) =>
        Promise.resolve(
          ok({
            id: '018f1234-5678-7890-abcd-ef1234567891',
            job: request.job,
            status: 'running',
            startedAt: clock.now().toISOString(),
          }),
        ),
    },
  };

  const opsDeps: PlatformOpsRouteDeps = {
    clock,
    ids,
    outbox,
    sql: {
      ask: (_ctx, input) =>
        Promise.resolve(
          ok({
            id: '018f1234-5678-7890-abcd-ef1234567892',
            question: input.question,
            sql: 'select 1',
            dialect: 'postgresql' as const,
            target: input.target,
            validation: {
              statementType: 'select' as const,
              tables: [],
              limit: 100,
              target: input.target,
              sqlHash: `sha256:${'d'.repeat(64)}`,
            },
            executed: false,
            executedAt: null,
            rowCount: null,
            approvalId: null,
            verifiedUnitId: null,
          }),
        ),
      get: () => Promise.resolve(err(appError('not_found', 'sql query not found'))),
      execute: () =>
        Promise.resolve(
          sqlExecuteOn.value
            ? err(appError('invariant_violated', 'executor is not wired in this fixture'))
            : err(appError('toggle_off', 'sql.execute is disabled')),
        ),
    },
    defaultSqlTarget: 'analytics',
    ecosystem: {
      scan: () =>
        Promise.resolve(
          ok({
            id: '018f1234-5678-7890-abcd-ef1234567893',
            scannedAt: clock.now().toISOString(),
            entries: [],
          }),
        ),
      getScan: () => Promise.resolve(err(appError('not_found', 'scan not found'))),
      decide: () => Promise.resolve(err(appError('not_found', 'scan not found'))),
      apply: () => Promise.resolve(err(appError('toggle_off', 'ecosystem apply is disabled'))),
    },
    ecosystemRestore: {
      restore: (_ctx, date) => {
        eventLog.append({
          id: `event-restore-${date}`,
          type: 'ecosystem.restored',
          aggregate: 'ecosystem_archive',
          aggregateId: date,
          actor: 'human',
          occurredAt: clock.now().toISOString(),
          payload: { date },
        });
        return Promise.resolve(
          ok({
            date,
            archivePath: `/archive/${date}`,
            restored: ['/home/user/a.md', '/home/user/b.md'],
            mismatches: [],
            outcome: 'restored' as const,
          }),
        );
      },
    },
    exports: {
      createExport: () => Promise.resolve(ok({ id: '018f1234-5678-7890-abcd-ef1234567894' })),
      listExports: () => Promise.resolve(ok({ items: [], nextCursor: null })),
    },
    imports: {
      importArchive: () => Promise.resolve(ok({ drafts: 1, droppedRestricted: 0 })),
    },
    exportArchives: { pathOf: () => Promise.resolve(ok('/tmp/export.md')) },
    backups: {
      create: () => {
        backupsCreated.push(1);
        return Promise.resolve(ok(DB_BACKUP));
      },
      list: () => Promise.resolve(ok({ items: [DB_BACKUP], nextCursor: null })),
    },
    chats: {
      openChat: (_ctx, request) =>
        Promise.resolve(
          ok({
            id: '018f1234-5678-7890-abcd-ef1234567895',
            kind: request.kind,
            cursorChatId: null,
            workspacePath: request.subject,
            skillSetHash: 'hash',
          }),
        ),
      turn: () =>
        asyncOf<AgentEvent>(
          cursorAvailable.value
            ? [{ type: 'delta', text: 'hello' }]
            : [{ type: 'unavailable', reason: 'Cursor is not available' }],
        ),
    },
    chatDirectory: { get: () => Promise.resolve(err(appError('not_found', 'chat not found'))) },
    mcpTools: { read: new Set(['search_units']), write: new Set(['create_ticket']) },
    mcp: {
      dispatch: (_ctx, _credential, request) => {
        dispatched.push(request.tool);
        return Promise.resolve(ok({ result: { found: 0 } }));
      },
    },
    mcpDenials: {
      recordDenied: (_ctx, _credential, request, reason) => {
        denied.push({ tool: request.tool, reason });
        return Promise.resolve(ok(undefined));
      },
    },
  };

  const app = await createHttpApp({
    port,
    webDistDir: await prepareWebDist(),
    logger: newRecordingLogger(),
    clock,
    ids: sequentialIds('req'),
    randomBytes: sequentialRandomBytes(),
    actor: 'human',
    supervisor,
    sessionManager,
    registerRoutes: (instance) => {
      mountWorkspaceRoutes(instance, (scope) => {
        registerSessionRoutes(scope, {
          sessionManager,
          exchangeFile: {
            writeFor: (slug) => {
              exchangeFileWrites.push(slug);
              return Promise.resolve(ok(undefined));
            },
          },
          health: {
            check: () =>
              Promise.resolve({
                status: 'ok' as const,
                checks: [
                  {
                    id: 'database',
                    label: 'Database reachable',
                    status: 'ok' as const,
                    detail: 'ok',
                  },
                ],
              }),
          },
          schemaVersionOf: (slug) =>
            Promise.resolve(
              WORKSPACE_IDS.has(slug) ? ok('V100') : err(appError('not_found', 'unknown')),
            ),
          actor: 'human',
        });
        registerSessionExchangeRoute(scope, { sessionManager });
        registerPlatformRoutes(scope, platformDeps);
        registerPlatformOpsRoutes(scope, opsDeps);
      });
    },
  });
  await app.ready();
  return {
    app,
    port,
    clock,
    sessionManager,
    approvals,
    eventLog,
    toggles,
    outbox,
    exchangeFileWrites,
    sqlExecuteOn,
    dispatched,
    denied,
    backupsCreated,
    cursorAvailable,
  };
}

export type ModuleHarness = {
  readonly app: FastifyInstance;
  readonly port: number;
  readonly clock: TestClock;
  readonly approvals: FakeApprovals;
  readonly sessionManager: SessionManager;
};

/** Builds an application that mounts only the routes `register` adds, under both prefixes. */
export async function buildModuleHarness(
  port: number,
  register: (scope: FastifyInstance, approvals: FakeApprovals) => void,
): Promise<ModuleHarness> {
  const clock = new TestClock();
  const { supervisor } = await createTestSupervisor(['ws-oss', 'ws-client']);
  const sessionManager = createSessionManager({
    clock,
    ids: sequentialIds('sess'),
    randomBytes: sequentialRandomBytes(),
    workspaceTokens: { 'ws-oss': OSS_TOKEN, 'ws-client': CLIENT_TOKEN },
  });
  const approvals = new FakeApprovals(clock);
  const app = await createHttpApp({
    port,
    webDistDir: await prepareWebDist(),
    logger: newRecordingLogger(),
    clock,
    ids: sequentialIds('req'),
    randomBytes: sequentialRandomBytes(),
    actor: 'human',
    supervisor,
    sessionManager,
    registerRoutes: (instance) => {
      mountWorkspaceRoutes(instance, (scope) => {
        register(scope, approvals);
      });
    },
  });
  await app.ready();
  return { app, port, clock, approvals, sessionManager };
}
