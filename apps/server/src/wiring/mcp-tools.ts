// SPDX-License-Identifier: Apache-2.0
import { Type, type Static } from '@sinclair/typebox';

import type { UseCaseContext } from '@ambrosio/app-kit';
import { isAtMost } from '@ambrosio/domain-platform';
import {
  appError,
  err,
  ok,
  type AppError,
  type Clock,
  type IdGenerator,
  type Result,
} from '@ambrosio/kernel';
import {
  ClassificationSchema,
  MAX_RESULT_BYTES,
  MCP_EVIDENCE_CALLS_PER_STEP,
  MCP_TOOL_INPUT_SCHEMAS,
  MCP_TOOL_NAMES,
  MCP_TOOL_OUTPUT_SCHEMAS,
  McpCitation,
  McpEvidenceSpan,
  validate,
  type Classification,
  type GetEvidenceOutput,
  type InvokeMcpToolRequest,
  type InvokeMcpToolResponse,
  type McpToolName,
  type RoutedProjectBrainEnvelope,
  type SearchOutput,
} from '@ambrosio/schemas';

import type { RequestCredential } from '../http/request-scope.js';
import type { McpCallDispatcher } from '../routes/platform-ops.js';

/** Bounds applied to every read a tool performs. */
export type McpReadScope = {
  /** Pinned brain watermark of the run; null reads at the current watermark. */
  readonly watermark: number | null;
  /** Highest classification the call may return. */
  readonly ceiling: Classification;
  /** Brains the run may read; null for an owner call, which is bounded by the workspace only. */
  readonly envelope: RoutedProjectBrainEnvelope | null;
};

/**
 * Read-only services behind the six tools. Each is bound to the workspace's `read` database role
 * by the caller that builds it. Results are untrusted until the dispatcher validates them.
 */
export interface McpReadServices {
  checkCoverage(ctx: UseCaseContext, scope: McpReadScope, input: unknown): Promise<Result<unknown>>;
  searchUnits(ctx: UseCaseContext, scope: McpReadScope, input: unknown): Promise<Result<unknown>>;
  getUnit(ctx: UseCaseContext, scope: McpReadScope, input: unknown): Promise<Result<unknown>>;
  getEvidenceSpans(
    ctx: UseCaseContext,
    scope: McpReadScope,
    input: unknown,
  ): Promise<Result<unknown>>;
  getHubSummary(ctx: UseCaseContext, scope: McpReadScope, input: unknown): Promise<Result<unknown>>;
  traceDecisionChain(
    ctx: UseCaseContext,
    scope: McpReadScope,
    input: unknown,
  ): Promise<Result<unknown>>;
}

/** What the dispatcher needs to know about the step a run token belongs to. */
export type McpRunContext = {
  readonly stepId: string;
  readonly pinnedWatermark: number;
  readonly ceiling: Classification;
  readonly envelope: RoutedProjectBrainEnvelope;
};

export interface RunContextLookup {
  /** Returns null when the run has no running step. */
  runContext(runId: string): Promise<Result<McpRunContext | null>>;
}

/** One logged call. Arguments and results appear as hashes only. */
export type McpCallLogEntry = {
  readonly id: string;
  readonly tool: string;
  readonly argsHash: string;
  readonly resultHash: string | null;
  readonly status: 'ok' | 'denied' | 'error';
  readonly runId: string | null;
  readonly stepId: string | null;
  readonly sessionId: string | null;
  readonly at: string;
};

/** Writes `mcp_call` rows on the application pool; the read pool holds no insert right. */
export interface McpCallLogWriter {
  record(ctx: UseCaseContext, entry: McpCallLogEntry): Promise<Result<void>>;
}

/** Records the spans a step received so they count as valid citations of that step. */
export interface McpStepCitationSink {
  recordSpans(
    ctx: UseCaseContext,
    step: { readonly runId: string; readonly stepId: string },
    spans: readonly McpEvidenceSpan[],
  ): Promise<Result<void>>;
}

export interface WorkspaceCeilingLookup {
  workspaceCeiling(ctx: UseCaseContext): Promise<Result<Classification>>;
}

export type ReadOnlyMcpToolDispatcherDeps = {
  readonly services: McpReadServices;
  readonly runs: RunContextLookup;
  readonly workspace: WorkspaceCeilingLookup;
  readonly log: McpCallLogWriter;
  readonly citations: McpStepCitationSink;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly hash: (value: unknown) => string;
};

const EvidenceCandidates = Type.Object(
  {
    spans: Type.Array(
      Type.Object(
        {
          span: McpEvidenceSpan,
          classification: ClassificationSchema,
          citation: McpCitation,
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
type EvidenceCandidates = Static<typeof EvidenceCandidates>;

function isToolName(name: string): name is McpToolName {
  return (MCP_TOOL_NAMES as readonly string[]).includes(name);
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function shrinkTo<T>(items: readonly T[], fits: (kept: T[]) => boolean): T[] {
  let kept = [...items];
  while (kept.length > 0 && !fits(kept)) {
    kept = kept.slice(0, Math.min(kept.length - 1, Math.floor(kept.length * 0.9)));
  }
  return kept;
}

type Prepared = {
  readonly output: unknown;
  readonly truncated: boolean;
  readonly spans: readonly McpEvidenceSpan[];
};

function withinCap(output: unknown): boolean {
  return byteLength(output) <= MAX_RESULT_BYTES;
}

/**
 * Builds the sole dispatcher for the six read-only MCP tools. Every call is logged; a call whose
 * log cannot be written fails closed and returns nothing from the tool.
 */
export function createReadOnlyMcpToolDispatcher(
  deps: ReadOnlyMcpToolDispatcherDeps,
): McpCallDispatcher {
  const evidenceCalls = new Map<string, number>();

  const logFailure = (): AppError => appError('unavailable', 'The tool call could not be recorded');

  async function dispatch(
    ctx: UseCaseContext,
    credential: RequestCredential,
    request: InvokeMcpToolRequest,
  ): Promise<Result<InvokeMcpToolResponse>> {
    const runId = credential.scope === 'run-read' ? credential.runId : null;
    const sessionId = credential.scope === 'owner' ? (request.sessionId ?? null) : null;
    const argsHash = deps.hash(request.arguments);
    let stepId: string | null = null;

    const record = async (
      status: McpCallLogEntry['status'],
      resultHash: string | null,
    ): Promise<Result<void>> =>
      deps.log.record(ctx, {
        id: deps.ids.next(),
        tool: request.tool,
        argsHash,
        resultHash,
        status,
        runId,
        stepId,
        sessionId,
        at: deps.clock.now().toISOString(),
      });

    const refuse = async (
      status: 'denied' | 'error',
      error: AppError,
    ): Promise<Result<InvokeMcpToolResponse>> => {
      const logged = await record(status, null);
      return logged.ok ? err(error) : err(logFailure());
    };

    if (!isToolName(request.tool)) {
      return refuse('denied', appError('validation_failed', 'Unknown tool'));
    }
    const tool = request.tool;

    const inputs = validate(MCP_TOOL_INPUT_SCHEMAS[tool], request.arguments);
    if (!inputs.ok) {
      return refuse('denied', appError('validation_failed', 'Tool arguments are invalid'));
    }

    let scope: McpReadScope;
    if (runId !== null) {
      const run = await deps.runs.runContext(runId);
      if (!run.ok) {
        return refuse('error', appError('unavailable', 'The run context could not be loaded'));
      }
      if (run.value === null) {
        return refuse('denied', appError('forbidden', 'The run has no running step'));
      }
      stepId = run.value.stepId;
      scope = {
        watermark: run.value.pinnedWatermark,
        ceiling: run.value.ceiling,
        envelope: run.value.envelope,
      };
    } else {
      const ceiling = await deps.workspace.workspaceCeiling(ctx);
      if (!ceiling.ok) {
        return refuse('error', appError('unavailable', 'The workspace ceiling could not be read'));
      }
      scope = { watermark: null, ceiling: ceiling.value, envelope: null };
    }

    let evidenceBudgetRemaining = 0;
    if (tool === 'get_evidence') {
      let key: string;
      if (runId !== null && stepId !== null) {
        key = `run:${runId}:${stepId}`;
      } else if (sessionId !== null) {
        key = `session:${sessionId}`;
      } else {
        return refuse('denied', appError('validation_failed', 'A session id is required'));
      }
      const used = evidenceCalls.get(key) ?? 0;
      if (used >= MCP_EVIDENCE_CALLS_PER_STEP) {
        return refuse('denied', appError('rate_limited', 'Evidence call limit reached'));
      }
      evidenceCalls.set(key, used + 1);
      evidenceBudgetRemaining = MCP_EVIDENCE_CALLS_PER_STEP - used - 1;
    }

    const serviceResult = await callService(tool, ctx, scope, inputs.value);
    if (!serviceResult.ok) {
      return refuse('error', serviceResult.error);
    }

    const prepared =
      tool === 'get_evidence'
        ? prepareEvidence(serviceResult.value, scope.ceiling, evidenceBudgetRemaining)
        : prepareOther(tool, serviceResult.value);
    if (!prepared.ok) {
      return refuse('error', prepared.error);
    }

    if (runId !== null && stepId !== null && prepared.value.spans.length > 0) {
      const cited = await deps.citations.recordSpans(ctx, { runId, stepId }, prepared.value.spans);
      if (!cited.ok) {
        return refuse('error', appError('unavailable', 'The returned spans could not be recorded'));
      }
    }

    const logged = await record('ok', deps.hash(prepared.value.output));
    if (!logged.ok) {
      return err(logFailure());
    }
    return ok({
      result: prepared.value.output,
      ...(prepared.value.truncated ? { truncated: true } : {}),
    });
  }

  function callService(
    tool: McpToolName,
    ctx: UseCaseContext,
    scope: McpReadScope,
    input: unknown,
  ): Promise<Result<unknown>> {
    switch (tool) {
      case 'check_coverage':
        return deps.services.checkCoverage(ctx, scope, input);
      case 'search':
        return deps.services.searchUnits(ctx, scope, input);
      case 'get_unit':
        return deps.services.getUnit(ctx, scope, input);
      case 'get_evidence':
        return deps.services.getEvidenceSpans(ctx, scope, input);
      case 'get_project_hub':
        return deps.services.getHubSummary(ctx, scope, input);
      case 'trace_decision':
        return deps.services.traceDecisionChain(ctx, scope, input);
    }
  }

  const invalidResult = (): AppError =>
    appError('unavailable', 'The tool result did not match its schema');

  function prepareEvidence(
    raw: unknown,
    ceiling: Classification,
    budgetRemaining: number,
  ): Result<Prepared> {
    const candidates = validate(EvidenceCandidates, raw);
    if (!candidates.ok) {
      return err(invalidResult());
    }
    const allowed = candidates.value.spans.filter(
      (entry) => entry.classification !== 'restricted' && isAtMost(entry.classification, ceiling),
    );
    const withheld = candidates.value.spans.length - allowed.length;
    const build = (kept: EvidenceCandidates['spans'], truncated: boolean): GetEvidenceOutput => ({
      spans: kept.map((entry) => entry.span),
      budgetRemaining,
      truncated,
      withheld,
      citations: kept.map((entry) => entry.citation),
    });
    let truncated = false;
    let kept = allowed;
    if (!withinCap(build(allowed, false))) {
      truncated = true;
      kept = shrinkTo(allowed, (items) => withinCap(build(items, true)));
    }
    const output = build(kept, truncated);
    const checked = validate(MCP_TOOL_OUTPUT_SCHEMAS.get_evidence, output);
    if (!checked.ok || !withinCap(output)) {
      return err(invalidResult());
    }
    return ok({ output: checked.value, truncated, spans: output.spans });
  }

  function prepareOther(
    tool: Exclude<McpToolName, 'get_evidence'>,
    raw: unknown,
  ): Result<Prepared> {
    const checked = validate(MCP_TOOL_OUTPUT_SCHEMAS[tool], raw);
    if (!checked.ok) {
      return err(invalidResult());
    }
    if (withinCap(checked.value)) {
      return ok({ output: checked.value, truncated: false, spans: [] });
    }
    if (tool !== 'search') {
      return err(appError('unavailable', 'The tool result is too large to return'));
    }
    const search = checked.value as SearchOutput;
    const build = (items: SearchOutput['items']): SearchOutput => ({
      ...search,
      items: [...items],
      truncated: true,
    });
    const kept = shrinkTo(search.items, (items) => withinCap(build(items)));
    const output = build(kept);
    if (!withinCap(output)) {
      return err(appError('unavailable', 'The tool result is too large to return'));
    }
    return ok({ output, truncated: true, spans: [] });
  }

  return { dispatch };
}
