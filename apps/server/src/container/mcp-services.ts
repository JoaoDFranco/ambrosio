// SPDX-License-Identifier: Apache-2.0
// The read-only MCP tool dispatcher of one workspace. Every call is validated, scoped and logged on
// the app pool; the read tools themselves answer `unavailable` until a retrieval-backed
// implementation of each exists, so a call is recorded and refused rather than answered from
// nothing.

import { PgMcpCallRepository, type McpCallLog } from '@ambrosio/adapters/postgres';
import type { AppDeps, UnitOfWork, UseCaseContext } from '@ambrosio/app-kit';
import { isAtMost } from '@ambrosio/domain-platform';
import {
  hashPayload,
  ok,
  type Clock,
  type IdGenerator,
  type Result,
} from '@ambrosio/kernel';
import type { Classification, InvokeMcpToolRequest } from '@ambrosio/schemas';

import type { RequestCredential } from '../http/request-scope.js';
import type { McpCallDispatcher, McpCallRecorder } from '../routes/platform-ops.js';
import {
  createReadOnlyMcpToolDispatcher,
  type McpCallLogEntry,
  type McpCallLogWriter,
  type McpReadServices,
  type McpStepCitationSink,
  type RunContextLookup,
  type WorkspaceCeilingLookup,
} from '../wiring/mcp-tools.js';

import type { BrainWorkspaceResolver } from './brain-workspace.js';
import { unavailablePort } from './unavailable.js';

/**
 * Highest classification an owner call may read through a tool. Restricted content never leaves
 * the workspace through a tool whatever the caller holds.
 */
export const MCP_OWNER_CEILING: Classification = 'confidential';

/**
 * The ceiling of an owner call: the workspace's own default classification, never above
 * {@link MCP_OWNER_CEILING}. A workspace the brain does not know fails the lookup.
 */
export class WorkspaceClassificationCeiling implements WorkspaceCeilingLookup {
  readonly #workspaces: Pick<BrainWorkspaceResolver, 'resolve'>;

  constructor(workspaces: Pick<BrainWorkspaceResolver, 'resolve'>) {
    this.#workspaces = workspaces;
  }

  async workspaceCeiling(ctx: UseCaseContext): Promise<Result<Classification>> {
    const workspace = await this.#workspaces.resolve(ctx.workspaceId);
    if (!workspace.ok) {
      return workspace;
    }
    const own = workspace.value.defaultClassification;
    return ok(isAtMost(own, MCP_OWNER_CEILING) ? own : MCP_OWNER_CEILING);
  }
}

/** Writes one `mcp_call` row per call on the unit of work it is given: the app pool's. */
export class McpCallLogRepositoryWriter implements McpCallLogWriter {
  readonly #uow: UnitOfWork;
  readonly #calls: McpCallLog;

  constructor(uow: UnitOfWork, calls: McpCallLog) {
    this.#uow = uow;
    this.#calls = calls;
  }

  record(_ctx: UseCaseContext, entry: McpCallLogEntry): Promise<Result<void>> {
    return this.#uow.run((tx) =>
      this.#calls.append(tx, {
        id: entry.id,
        runId: entry.runId,
        stepId: entry.stepId,
        sessionId: entry.sessionId,
        tool: entry.tool,
        arguments: { argsHash: entry.argsHash },
        resultHash: entry.resultHash,
        status: entry.status,
        durationMs: null,
        calledAt: entry.at,
      }),
    );
  }
}

/** Records a refused call in the same log the dispatcher writes, arguments as a hash only. */
export class McpDenialRecorder implements McpCallRecorder {
  readonly #log: McpCallLogWriter;
  readonly #clock: Clock;
  readonly #ids: IdGenerator;

  constructor(log: McpCallLogWriter, clock: Clock, ids: IdGenerator) {
    this.#log = log;
    this.#clock = clock;
    this.#ids = ids;
  }

  recordDenied(
    ctx: UseCaseContext,
    credential: RequestCredential,
    request: InvokeMcpToolRequest,
  ): Promise<Result<void>> {
    return this.#log.record(ctx, {
      id: this.#ids.next(),
      tool: request.tool,
      argsHash: hashPayload(request.arguments),
      resultHash: null,
      status: 'denied',
      runId: credential.scope === 'run-read' ? credential.runId : null,
      stepId: null,
      sessionId: credential.scope === 'owner' ? (request.sessionId ?? null) : null,
      at: this.#clock.now().toISOString(),
    });
  }
}

export type McpServices = {
  readonly dispatcher: McpCallDispatcher;
  readonly denials: McpCallRecorder;
  readonly gaps: Readonly<Record<string, string>>;
};

export type McpInput = {
  readonly deps: AppDeps;
  readonly workspaces: Pick<BrainWorkspaceResolver, 'resolve'>;
};

export function buildMcpServices(input: McpInput): McpServices {
  const { deps } = input;
  const log = new McpCallLogRepositoryWriter(deps.uow, new PgMcpCallRepository());
  const dispatcher = createReadOnlyMcpToolDispatcher({
    services: unavailablePort<McpReadServices>('Read-only MCP tool'),
    runs: unavailablePort<RunContextLookup>('MCP run context'),
    workspace: new WorkspaceClassificationCeiling(input.workspaces),
    log,
    citations: unavailablePort<McpStepCitationSink>('MCP step citations'),
    clock: deps.clock,
    ids: deps.ids,
    hash: hashPayload,
  });
  return {
    dispatcher,
    denials: new McpDenialRecorder(log, deps.clock, deps.ids),
    gaps: {
      mcpTools: 'The six read tools have no retrieval-backed implementation yet, so each call is logged and refused',
      mcpRunContext: 'No lookup resolves a run token to its running step, so run-scoped calls are refused',
    },
  };
}
