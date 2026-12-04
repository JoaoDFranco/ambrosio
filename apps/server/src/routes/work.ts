// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance } from 'fastify';

import type { UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { INTAKE_DEPTHS, WORK_ROUTES, type EventType } from '@ambrosio/schemas';

import { serveEventStream, type StreamRecord, type StreamSource } from './event-stream.js';
import {
  registerCallRoute,
  registerTableRoute,
  tableRoute,
  useCaseContextOf,
  type RouteCall,
} from './route-kit.js';

const createItemRoute = tableRoute(WORK_ROUTES, 'POST', '/work-items');
const listItemsRoute = tableRoute(WORK_ROUTES, 'GET', '/work-items');
const getItemRoute = tableRoute(WORK_ROUTES, 'GET', '/work-items/{id}');
const importRoute = tableRoute(WORK_ROUTES, 'POST', '/work-items/import');
const startIntakeRoute = tableRoute(WORK_ROUTES, 'POST', '/work-items/{id}/intake');
const getIntakeRoute = tableRoute(WORK_ROUTES, 'GET', '/intake/{id}');
const intakeEventsRoute = tableRoute(WORK_ROUTES, 'GET', '/intake/{id}/events');
const answersRoute = tableRoute(WORK_ROUTES, 'POST', '/intake/{id}/answers');
const sendQuestionRoute = tableRoute(
  WORK_ROUTES,
  'POST',
  '/intake/{id}/questions/{questionId}/send',
);
const sourcesRoute = tableRoute(WORK_ROUTES, 'POST', '/intake/{id}/sources');
const depthRoute = tableRoute(WORK_ROUTES, 'POST', '/intake/{id}/depth');
const confirmRoute = tableRoute(WORK_ROUTES, 'POST', '/intake/{id}/confirm');
const listToolsRoute = tableRoute(WORK_ROUTES, 'GET', '/intake-tools');
const discoverToolsRoute = tableRoute(WORK_ROUTES, 'POST', '/intake-tools/discover');
const decideToolRoute = tableRoute(WORK_ROUTES, 'POST', '/intake-tools/{id}/decision');
const createPlanRoute = tableRoute(WORK_ROUTES, 'POST', '/work-items/{id}/plans');
const getPlanRoute = tableRoute(WORK_ROUTES, 'GET', '/plans/{id}');
const amendPlanRoute = tableRoute(WORK_ROUTES, 'PATCH', '/plans/{id}');
const approvePlanRoute = tableRoute(WORK_ROUTES, 'POST', '/plans/{id}/approve');
const agentRequestRoute = tableRoute(WORK_ROUTES, 'POST', '/work-items/{id}/agent-requests');
const startRunRoute = tableRoute(WORK_ROUTES, 'POST', '/runs');
const listRunsRoute = tableRoute(WORK_ROUTES, 'GET', '/runs');
const getRunRoute = tableRoute(WORK_ROUTES, 'GET', '/runs/{id}');
const runEventsRoute = tableRoute(WORK_ROUTES, 'GET', '/runs/{id}/events');
const gateDecisionRoute = tableRoute(WORK_ROUTES, 'POST', '/runs/{id}/gates/{gateId}/decision');
const runNoteRoute = tableRoute(WORK_ROUTES, 'POST', '/runs/{id}/notes');
const cancelRunRoute = tableRoute(WORK_ROUTES, 'POST', '/runs/{id}/cancel');

/**
 * Work items. Import accepts exactly one selector (`keys`, `urls`, `query` or `parent`); with no
 * ticket provider configured the service answers `unsupported_in_none_mode`.
 */
export interface WorkItemPort {
  create: RouteCall<typeof createItemRoute>;
  list: RouteCall<typeof listItemsRoute>;
  get: RouteCall<typeof getItemRoute>;
  import: RouteCall<typeof importRoute>;
  requestAgent: RouteCall<typeof agentRequestRoute>;
}

/**
 * Intake runs. Sending a question to a ticket provider needs a single-use approval bound to the
 * issue key and the exact stored question text; the route refuses a missing approval before the
 * service is called. Confirming needs an approval bound to the dossier hash.
 */
export interface IntakePort {
  start: RouteCall<typeof startIntakeRoute>;
  get: RouteCall<typeof getIntakeRoute>;
  answer: RouteCall<typeof answersRoute>;
  sendQuestion: RouteCall<typeof sendQuestionRoute>;
  addSource: RouteCall<typeof sourcesRoute>;
  changeDepth: RouteCall<typeof depthRoute>;
  confirm: RouteCall<typeof confirmRoute>;
}

/** Tool discovery returns candidates and decisions record trust; nothing is installed here. */
export interface IntakeToolPort {
  list: RouteCall<typeof listToolsRoute>;
  discover: RouteCall<typeof discoverToolsRoute>;
  decide: RouteCall<typeof decideToolRoute>;
}

/** Orchestration plans. Approving needs an approval bound to the plan and dossier hashes. */
export interface PlanPort {
  create: RouteCall<typeof createPlanRoute>;
  get: RouteCall<typeof getPlanRoute>;
  amend: RouteCall<typeof amendPlanRoute>;
  approve: RouteCall<typeof approvePlanRoute>;
}

/** Runs of approved plans. Cancelling an already cancelled run answers with the same run. */
export interface RunPort {
  start: RouteCall<typeof startRunRoute>;
  list: RouteCall<typeof listRunsRoute>;
  get: RouteCall<typeof getRunRoute>;
  decideGate: RouteCall<typeof gateDecisionRoute>;
  addNote: RouteCall<typeof runNoteRoute>;
  cancel: RouteCall<typeof cancelRunRoute>;
}

export type WorkStreamKind = 'intake' | 'run';

export type WorkEventRecord = {
  readonly id: string;
  readonly type: EventType;
  readonly data: unknown;
};

/** Stored and live events of one intake run or one run, keyed by event log id. */
export interface WorkEventSource {
  feed(
    ctx: UseCaseContext,
    stream: { readonly kind: WorkStreamKind; readonly id: string },
    afterId: string | null,
    limit: number,
  ): Promise<Result<readonly WorkEventRecord[]>>;
  subscribe(
    workspaceId: string,
    stream: { readonly kind: WorkStreamKind; readonly id: string },
    listener: (record: WorkEventRecord) => void,
  ): () => void;
}

export type WorkRouteDeps = {
  readonly items: WorkItemPort;
  readonly intake: IntakePort;
  readonly tools: IntakeToolPort;
  readonly plans: PlanPort;
  readonly runs: RunPort;
  readonly events: WorkEventSource;
};

const TERMINAL_EVENTS: Readonly<Record<WorkStreamKind, readonly EventType[]>> = {
  intake: ['intake.confirmed'],
  run: ['run.completed', 'run.cancelled'],
};

function requireApproval(approvalId: string | undefined, subject: string): Result<string> {
  if (approvalId === undefined) {
    return err(appError('approval_required', `${subject} needs an approval bound to its payload`));
  }
  return ok(approvalId);
}

function depthRank(depth: (typeof INTAKE_DEPTHS)[number]): number {
  return INTAKE_DEPTHS.indexOf(depth);
}

function sourceFor(
  events: WorkEventSource,
  ctx: UseCaseContext,
  kind: WorkStreamKind,
  id: string,
): StreamSource {
  const stream = { kind, id };
  const toRecord = (record: WorkEventRecord): StreamRecord => ({
    id: record.id,
    type: record.type,
    data: record.data,
  });
  return {
    feed: async (afterId, limit) => {
      const fed = await events.feed(ctx, stream, afterId, limit);
      return fed.ok ? ok(fed.value.map(toRecord)) : fed;
    },
    subscribe: (listener) =>
      events.subscribe(ctx.workspaceId, stream, (record) => {
        listener(toRecord(record));
      }),
  };
}

/**
 * Registers work item, import, intake, intake tool, plan and run routes. Imported items start
 * intake at depth `deep` unless a depth is given; lowering an imported item's depth needs a
 * reason; a run starts only from an approved plan.
 */
export function registerWorkRoutes(scope: FastifyInstance, deps: WorkRouteDeps): void {
  const { items, intake, tools, plans, runs, events } = deps;

  registerCallRoute(scope, createItemRoute, (ctx, input) => items.create(ctx, input), {
    created: true,
  });
  registerCallRoute(scope, listItemsRoute, (ctx, input) => items.list(ctx, input));
  registerCallRoute(scope, getItemRoute, (ctx, input) => items.get(ctx, input));
  registerCallRoute(scope, importRoute, (ctx, input) => items.import(ctx, input));

  registerTableRoute(scope, startIntakeRoute, async (request, reply) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    let depth = request.body.depth;
    const item = await items.get(ctx.value, {
      params: request.params,
      query: undefined,
      body: undefined,
    });
    if (!item.ok) {
      return item;
    }
    if (depth === undefined) {
      if (item.value.origin === 'imported') {
        depth = 'deep';
      }
    } else if (
      item.value.origin === 'imported' &&
      depthRank(depth) < depthRank('deep')
    ) {
      const reason = request.body.reason?.trim() ?? '';
      if (reason.length === 0) {
        return err(
          appError(
            'validation_failed',
            'Starting intake below the import default needs a reason, or use POST /intake/{id}/depth',
          ),
        );
      }
    }
    const started = await intake.start(ctx.value, {
      params: request.params,
      query: undefined,
      body: depth === undefined ? {} : { depth },
    });
    if (started.ok) {
      void reply.code(201);
    }
    return started;
  });

  registerCallRoute(scope, getIntakeRoute, (ctx, input) => intake.get(ctx, input));

  registerTableRoute(scope, intakeEventsRoute, async (request, reply) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    return serveEventStream(
      request,
      reply,
      sourceFor(events, ctx.value, 'intake', request.params.id),
      TERMINAL_EVENTS.intake,
    );
  });

  registerCallRoute(scope, answersRoute, (ctx, input) => intake.answer(ctx, input));

  registerTableRoute(scope, sendQuestionRoute, async (request) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const approval = requireApproval(request.body.approvalId, 'Sending a question');
    if (!approval.ok) {
      return approval;
    }
    return intake.sendQuestion(ctx.value, {
      params: request.params,
      query: undefined,
      body: { approvalId: approval.value },
    });
  });

  registerCallRoute(scope, sourcesRoute, (ctx, input) => intake.addSource(ctx, input));

  registerTableRoute(scope, depthRoute, async (request) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const current = await intake.get(ctx.value, {
      params: request.params,
      query: undefined,
      body: undefined,
    });
    if (!current.ok) {
      return current;
    }
    if (depthRank(request.body.depth) < depthRank(current.value.depth)) {
      const item = await items.get(ctx.value, {
        params: { id: current.value.workItemId },
        query: undefined,
        body: undefined,
      });
      if (!item.ok) {
        return item;
      }
      const reason = request.body.reason?.trim() ?? '';
      if (item.value.origin === 'imported' && reason.length === 0) {
        return err(
          appError('validation_failed', 'Lowering the depth of an imported item needs a reason'),
        );
      }
    }
    return intake.changeDepth(ctx.value, {
      params: request.params,
      query: undefined,
      body: request.body,
    });
  });

  registerTableRoute(scope, confirmRoute, async (request) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const approval = requireApproval(request.body.approvalId, 'Confirming intake');
    if (!approval.ok) {
      return approval;
    }
    return intake.confirm(ctx.value, {
      params: request.params,
      query: undefined,
      body: { ...request.body, approvalId: approval.value },
    });
  });

  registerCallRoute(scope, listToolsRoute, (ctx, input) => tools.list(ctx, input));
  registerCallRoute(scope, discoverToolsRoute, (ctx, input) => tools.discover(ctx, input));
  registerCallRoute(scope, decideToolRoute, (ctx, input) => tools.decide(ctx, input));

  registerCallRoute(scope, createPlanRoute, (ctx, input) => plans.create(ctx, input), {
    created: true,
  });
  registerCallRoute(scope, getPlanRoute, (ctx, input) => plans.get(ctx, input));
  registerCallRoute(scope, amendPlanRoute, (ctx, input) => plans.amend(ctx, input));

  registerTableRoute(scope, approvePlanRoute, async (request) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const approval = requireApproval(request.body.approvalId, 'Approving a plan');
    if (!approval.ok) {
      return approval;
    }
    return plans.approve(ctx.value, {
      params: request.params,
      query: undefined,
      body: { ...request.body, approvalId: approval.value },
    });
  });

  registerCallRoute(scope, agentRequestRoute, (ctx, input) => items.requestAgent(ctx, input), {
    created: true,
  });

  registerTableRoute(scope, startRunRoute, async (request, reply) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const plan = await plans.get(ctx.value, {
      params: { id: request.body.planId },
      query: undefined,
      body: undefined,
    });
    if (!plan.ok) {
      return plan;
    }
    if (plan.value.status !== 'approved' || plan.value.stale) {
      return err(
        appError('precondition_failed', 'A run starts only from an approved, current plan', {
          planId: request.body.planId,
          status: plan.value.status,
        }),
      );
    }
    const started = await runs.start(ctx.value, {
      params: undefined,
      query: undefined,
      body: request.body,
    });
    if (started.ok) {
      void reply.code(201);
    }
    return started;
  });

  registerCallRoute(scope, listRunsRoute, (ctx, input) => runs.list(ctx, input));
  registerCallRoute(scope, getRunRoute, (ctx, input) => runs.get(ctx, input));

  registerTableRoute(scope, runEventsRoute, async (request, reply) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    return serveEventStream(
      request,
      reply,
      sourceFor(events, ctx.value, 'run', request.params.id),
      TERMINAL_EVENTS.run,
    );
  });

  registerCallRoute(scope, gateDecisionRoute, (ctx, input) => runs.decideGate(ctx, input));
  registerCallRoute(scope, runNoteRoute, (ctx, input) => runs.addNote(ctx, input));
  registerCallRoute(scope, cancelRunRoute, (ctx, input) => runs.cancel(ctx, input));
}
