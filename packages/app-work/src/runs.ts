// SPDX-License-Identifier: Apache-2.0
// Runs: start an approved plan, drive its steps through the cage, gates, notes and recovery.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  IMPLEMENTATION_PREFIX,
  MANDATORY_GATE_KINDS,
  assertLaunchArgsSafe,
  bindRunToPlan,
  canStartImplementationRun,
  canStartStep,
  classifyStepEffect,
  computePlanHash,
  createAmendment,
  createRun,
  decideGate,
  deriveToolPolicy,
  requestGate,
  transitionRun,
  transitionStep,
  transitionWorkItem,
  type ApprovedPlanBinding,
  type BlueprintPin,
  type Gate,
  type GateDecision,
  type Plan,
  type StepEffect,
  type WorkItem,
} from '@ambrosio/domain-work';
import {
  routeFrontierTask,
  type RouteOutcome,
  type TaskCapability,
} from '@ambrosio/domain-platform';
import {
  appError,
  createEvent,
  err,
  hashPayload,
  isPayloadHash,
  ok,
  sha256Hex,
  toIso,
  type AppError,
  type DomainEvent,
  type ErrorCode,
  type Result,
} from '@ambrosio/kernel';
import {
  ContextManifestV2Schema,
  HARNESS_KINDS,
  MODEL_ROLES,
  REASONING_TIERS,
  validate,
  type HarnessArtifactBundle,
  type HarnessKind,
  type HarnessTurnOutcome,
  type HarnessTurnRequest,
  type ModelFamilyRef,
  type ModelRole,
  type PlanStep,
  type ReasoningTier,
  type RunStepSpec,
  type ToolPolicy,
  type WorkflowStep,
} from '@ambrosio/schemas';

import { runAtomic } from './atomic';
import type { HarnessSpawnContext, HarnessTurnHandle } from './ports/harness-adapter-port';
import type { StoredPlan } from './ports/orchestrator';
import {
  NOTE_KINDS,
  type CageEnvironment,
  type CompiledBundleRef,
  type NoteInput,
  type RunBundleFile,
  type RunFilter,
  type RunNote,
  type RunPorts,
  type StoredRun,
  type StoredRunStep,
} from './ports/runs';
import { WorktreeService } from './worktrees';

/** Role name of a plan step that a human completes by hand; it starts no harness. */
export const MANUAL_STEP_ROLE = 'manual';
export const DEFAULT_RUN_TIMEOUT_SEC = 3600;
export const RUN_TOKEN_GRACE_SEC = 300;
export const MCP_REGISTRATION_PATH = 'mcp.json';
export const RUN_TOKEN_ENV_NAME = 'AMBROSIO_RUN_TOKEN';
export const EGM_WORKFLOW_KEY = 'egm';

export type EgmTurnInput = {
  readonly sessionId: string;
  readonly workItemId: string;
  readonly shadowPath: string;
  readonly stage: 'elephant' | 'goldfish';
  readonly harness: HarnessKind;
  readonly modelRole: string;
  readonly modelFamily: string;
  readonly reasoningTier: string;
  readonly prompt: string;
  readonly toolPolicy: ToolPolicy;
  /** Files the turn must produce, relative to the shadow checkout. */
  readonly outputs: readonly { path: string; schema: string }[];
};

/** The outcome of one turn together with the id of the one-step run that carried it. */
export type EgmTurnResult = HarnessTurnOutcome & { readonly runId: string };

export interface EgmTurnRunner {
  runTurn(ctx: UseCaseContext, input: EgmTurnInput): Promise<Result<EgmTurnResult>>;
}

/** Hash over the sorted `path NUL sha256` lines of a bundle's files. */
export function bundleContentHash(files: readonly { path: string; sha256: string }[]): string {
  const lines = files.map((file) => `${file.path}\0${file.sha256}`).sort();
  return sha256Hex(lines.join('\n'));
}

export type RunStartInput = {
  readonly workItemId: string;
  readonly workflowKey: string;
  readonly use?: readonly string[];
  readonly skip?: readonly string[];
  readonly harness?: HarnessKind;
};

type RunSession = {
  readonly workflowSteps: readonly WorkflowStep[];
  readonly harnesses: readonly HarnessKind[];
  readonly mountFiles: readonly RunBundleFile[];
  readonly mcp: {
    readonly enabled: boolean;
    readonly workspaceSlug: string;
    readonly apiPort: number;
  };
  envs: Readonly<Record<HarnessKind, CageEnvironment>> | null;
  hookOffset: number;
};

type StepLaunch = {
  readonly capability: TaskCapability;
  readonly prompt: string;
  readonly shadowPaths: readonly string[];
  readonly toolPolicy: ToolPolicy | null;
  readonly model: {
    readonly role: ModelRole;
    readonly family: ModelFamilyRef;
    readonly tier: ReasoningTier;
  } | null;
  readonly outputs: readonly { path: string; schema: string }[];
  readonly excludeWriterRationale: boolean;
};

const ZERO_USAGE = { turns: 0, inputTokens: 0, outputTokens: 0 } as const;

function agentKeyOf(step: PlanStep): string {
  const at = step.blueprint.indexOf('@');
  return at === -1 ? step.blueprint : step.blueprint.slice(0, at);
}

function blueprintVersionOf(step: PlanStep): string {
  const at = step.blueprint.indexOf('@');
  return at === -1 ? '1' : step.blueprint.slice(at + 1);
}

function isManualRole(role: string): boolean {
  return role === MANUAL_STEP_ROLE;
}

function isReviewerRole(role: string): boolean {
  return role === 'reviewer' || role.endsWith('-reviewer');
}

function toWorkflowStep(step: PlanStep): WorkflowStep {
  if (isManualRole(step.role)) {
    return { id: step.id, kind: 'wait', until: 'manual' };
  }
  const readOnly = step.mode === 'ask' || step.mode === 'plan';
  return {
    id: step.id,
    kind: 'agent',
    blueprint: agentKeyOf(step),
    ...(step.mode === undefined ? {} : { mode: step.mode, readOnly }),
  };
}

function toPlan(stored: StoredPlan): Plan {
  const {
    workspaceId,
    workItemId,
    intakeRunId,
    planHash,
    approvedByToken,
    rejectionReason,
    startedAt,
    createdAt,
    updatedAt,
    version,
    ...plan
  } = stored;
  void [
    workspaceId,
    workItemId,
    intakeRunId,
    planHash,
    approvedByToken,
    rejectionReason,
    startedAt,
    createdAt,
    updatedAt,
    version,
  ];
  return plan;
}

export function isAutomatedActor(actor: string): boolean {
  const normalized = actor.trim().toLowerCase();
  return (
    normalized.length === 0 ||
    normalized === 'system' ||
    normalized.startsWith('system:') ||
    normalized.startsWith('run:') ||
    normalized.startsWith('agent:')
  );
}

function capabilityFor(step: StoredRunStep, effect: StepEffect): TaskCapability {
  if (isReviewerRole(step.role)) {
    return 'rubber_duck';
  }
  return effect === 'read_only' ? 'long_context_graph_spec' : 'repo_coding_refactor';
}

function mergeArtifacts(refs: readonly CompiledBundleRef[]): HarnessArtifactBundle {
  const distinct = new Map<string, HarnessArtifactBundle>();
  for (const ref of refs) {
    if (!distinct.has(ref.artifacts.bundleSha256)) {
      distinct.set(ref.artifacts.bundleSha256, ref.artifacts);
    }
  }
  const bundles = [...distinct.values()];
  const first = bundles[0];
  if (first !== undefined && bundles.length === 1) {
    return first;
  }
  const seen = new Set<string>();
  const artifacts: HarnessArtifactBundle['artifacts'][number][] = [];
  for (const bundle of bundles) {
    for (const artifact of bundle.artifacts) {
      const key = `${artifact.kind}\0${artifact.name}\0${artifact.contentSha256}`;
      if (!seen.has(key)) {
        seen.add(key);
        artifacts.push(artifact);
      }
    }
  }
  return {
    artifacts,
    bundleSha256: hashPayload(artifacts.map((artifact) => artifact.contentSha256).sort()),
  };
}

function modelRoleOf(value: string): Result<ModelRole> {
  const match = MODEL_ROLES.find((role) => role === value);
  return match === undefined ? err(appError('validation_failed', 'unknown model role')) : ok(match);
}

function reasoningTierOf(value: string): Result<ReasoningTier> {
  const match = REASONING_TIERS.find((tier) => tier === value);
  return match === undefined
    ? err(appError('validation_failed', 'unknown reasoning tier'))
    : ok(match);
}

export class RunService {
  private readonly clock: AppDeps['clock'];
  private readonly ids: AppDeps['ids'];
  private readonly uow: AppDeps['uow'];
  private readonly events: AppDeps['events'];
  private readonly settings: AppDeps['settings'];
  private readonly ports: RunPorts;
  private readonly worktrees: WorktreeService;
  private readonly sessions = new Map<string, RunSession>();
  private readonly turns = new Map<string, HarnessTurnHandle>();

  constructor(deps: AppDeps, ports: RunPorts) {
    this.clock = deps.clock;
    this.ids = deps.ids;
    this.uow = deps.uow;
    this.events = deps.events;
    this.settings = deps.settings;
    this.ports = ports;
    this.worktrees = new WorktreeService(deps, ports);
  }

  readonly runEgmTurn: EgmTurnRunner['runTurn'] = (ctx, input) => this.executeEgmTurn(ctx, input);

  async start(ctx: UseCaseContext, input: RunStartInput): Promise<Result<StoredRun>> {
    const prepared = await this.prepareStart(ctx, input);
    if (!prepared.ok) {
      return prepared;
    }
    const { item, plan } = prepared.value;
    if (item.repo === null) {
      return err(appError('validation_failed', 'the work item has no repository to run in'));
    }
    const mismatch = this.checkPlanSelection(plan, input);
    if (!mismatch.ok) {
      return mismatch;
    }
    const staleness = await this.ports.intake.checkStaleness(ctx, plan.intakeRunId, {
      trigger: 'step_boundary',
    });
    if (!staleness.ok) {
      return staleness;
    }
    if (staleness.value.stale) {
      return err(appError('stale', 'the intake dossier changed since the plan was approved'));
    }
    const admitted = await this.admit(ctx, item.repo);
    if (!admitted.ok) {
      return admitted;
    }

    const harness = input.harness ?? prepared.value.defaultHarness;
    const runId = this.ids.next();
    const runDir = await this.ports.paths.runDir(ctx, runId);
    if (!runDir.ok) {
      return runDir;
    }
    const root = await this.ports.paths.workspaceRoot(ctx);
    if (!root.ok) {
      return root;
    }
    const watermark = await this.ports.watermark.current(ctx);
    if (!watermark.ok) {
      return watermark;
    }

    const refs = new Map<string, CompiledBundleRef>();
    const pins: Record<string, BlueprintPin> = {};
    for (const step of plan.steps) {
      if (isManualRole(step.role)) {
        continue;
      }
      const compiled = await this.ports.blueprints.compiled(ctx, {
        key: agentKeyOf(step),
        version: blueprintVersionOf(step),
      });
      if (!compiled.ok) {
        return compiled;
      }
      refs.set(step.id, compiled.value);
      pins[step.id] = {
        key: compiled.value.key,
        version: compiled.value.version,
        hash: compiled.value.compiledHash,
      };
    }
    const workflowSteps = plan.steps.map(toWorkflowStep);
    const created = createRun({
      id: runId,
      workItemId: item.id,
      workflowKey: input.workflowKey,
      workflowVersion: '1.0.0',
      runner: 'local',
      workflowSteps,
      blueprintPins: pins,
    });
    if (!created.ok) {
      return created;
    }
    const binding: ApprovedPlanBinding = {
      planId: plan.planId,
      planHash: plan.planHash,
      status: 'approved',
      stepIds: plan.steps.map((step) => step.id),
    };
    const bound = bindRunToPlan(created.value.run, binding);
    const started = transitionRun(
      bound,
      created.value.steps,
      { kind: 'start' },
      this.clock,
      ctx.actor,
    );
    if (!started.ok) {
      return started;
    }

    const harnesses = [
      ...new Set<HarnessKind>([harness, ...plan.steps.map((step) => step.harness ?? harness)]),
    ];
    const session = await this.openSession(ctx, workflowSteps, [...refs.values()], harnesses);
    if (!session.ok) {
      return session;
    }
    const nowIso = toIso(this.clock.now());
    const steps: StoredRunStep[] = started.value.steps.map((step) => {
      const planStep = plan.steps.find((entry) => entry.id === step.name);
      return {
        ...step,
        version: 1,
        role: planStep?.role ?? '',
        harness: isManualRole(planStep?.role ?? '') ? null : (planStep?.harness ?? harness),
        compiledHash: null,
        bundleContentHash: null,
        policyBundleHash: null,
        brainWatermark: null,
        errorCode: null,
        errorMessage: null,
        usage: ZERO_USAGE,
        artifacts: [],
      };
    });
    const draft: StoredRun = {
      ...started.value.run,
      workspaceId: ctx.workspaceId,
      ticketKey: item.externalKey ?? item.id,
      title: item.title,
      repo: item.repo,
      codeRoot: root.value,
      worktreePath: null,
      branch: null,
      harness,
      timeoutSec: DEFAULT_RUN_TIMEOUT_SEC,
      pinnedWatermark: null,
      runDir: runDir.value,
      steps,
      createdAt: nowIso,
      updatedAt: nowIso,
      version: 1,
    };
    const tree = await this.worktrees.create(ctx, draft);
    if (!tree.ok) {
      return tree;
    }
    const stored: StoredRun = {
      ...draft,
      worktreePath: tree.value.path,
      branch: tree.value.branch,
    };

    const inserted = await runAtomic(this.uow, async (tx) => {
      const insertedRun = await this.ports.runs.insert(tx, stored);
      if (!insertedRun.ok) {
        return insertedRun;
      }
      const pinned = await this.ports.runs.pinWatermark(tx, runId, watermark.value);
      if (!pinned.ok) {
        return pinned;
      }
      const emitted: DomainEvent[] = [...started.value.events];
      if (item.status === 'planned') {
        const moved = transitionWorkItem(
          item,
          { kind: 'advance_to_running' },
          this.clock,
          ctx.actor,
        );
        if (!moved.ok) {
          return moved;
        }
        await this.ports.workItems.save(tx, moved.value.item);
        if (moved.value.event !== null) {
          emitted.push(moved.value.event);
        }
      }
      const marked = await this.ports.plans.update(
        tx,
        { ...plan, startedAt: nowIso, updatedAt: nowIso, version: plan.version + 1 },
        plan.version,
      );
      if (!marked.ok) {
        return marked;
      }
      await this.events.append(tx, emitted);
      return ok({ ...stored, pinnedWatermark: pinned.value });
    });
    if (!inserted.ok) {
      await runAtomic(this.uow, (tx) => this.ports.locks.release(tx, tree.value.branch, runId));
      return inserted;
    }
    this.sessions.set(runId, session.value);
    return this.drive(ctx, runId);
  }

  async list(ctx: UseCaseContext, filter: RunFilter): Promise<Result<readonly StoredRun[]>> {
    const listed = await this.uow.read((tx) => this.ports.runs.list(tx, filter));
    if (!listed.ok) {
      return listed;
    }
    return ok(listed.value.filter((run) => run.workspaceId === ctx.workspaceId));
  }

  async get(ctx: UseCaseContext, runId: string): Promise<Result<StoredRun>> {
    return this.load(ctx, runId);
  }

  async decideGate(
    ctx: UseCaseContext,
    gateId: string,
    input: { decision: GateDecision; reason?: string },
  ): Promise<Result<Gate>> {
    const loaded = await this.uow.read(async (tx) => {
      const gate = await this.ports.runs.getGate(tx, gateId);
      if (!gate.ok) {
        return gate;
      }
      if (gate.value === null) {
        return err(appError('not_found', 'gate not found'));
      }
      const run = await this.ports.runs.get(tx, gate.value.runId);
      if (!run.ok) {
        return run;
      }
      if (run.value === null || run.value.workspaceId !== ctx.workspaceId) {
        return err(appError('not_found', 'run not found'));
      }
      return ok({ gate: gate.value, run: run.value });
    });
    if (!loaded.ok) {
      return loaded;
    }
    const { gate, run } = loaded.value;
    const decided = decideGate(
      gate,
      input.decision,
      { actor: ctx.actor, comment: input.reason ?? null, approvalId: null },
      this.clock,
    );
    if (!decided.ok) {
      return decided;
    }

    let rebind: StoredPlan | null = null;
    if (input.decision === 'approved' && gate.kind === 'plan_amendment') {
      const found = await this.approvedAmendment(run);
      if (!found.ok) {
        return found;
      }
      rebind = found.value;
    }

    const persisted = await runAtomic(this.uow, async (tx) => {
      const updated = await this.ports.runs.updateGate(tx, decided.value.gate);
      if (!updated.ok) {
        return updated;
      }
      await this.events.append(tx, [decided.value.event]);
      return ok(undefined);
    });
    if (!persisted.ok) {
      return persisted;
    }

    if (input.decision === 'rejected') {
      const cancelled = await this.cancelLoaded(ctx, run, 'gate rejected');
      if (!cancelled.ok) {
        return cancelled;
      }
      return ok(decided.value.gate);
    }
    if (run.status === 'waiting_gate') {
      const resumed = await this.resume(ctx, run, rebind);
      if (!resumed.ok) {
        return resumed;
      }
      const driven = await this.drive(ctx, run.id);
      if (!driven.ok) {
        return driven;
      }
    }
    return ok(decided.value.gate);
  }

  async addNote(ctx: UseCaseContext, input: NoteInput): Promise<Result<RunNote>> {
    if (!(NOTE_KINDS as readonly string[]).includes(input.kind)) {
      return err(appError('validation_failed', 'unknown note kind'));
    }
    if (input.text.trim().length === 0) {
      return err(appError('validation_failed', 'a note needs text'));
    }
    if (
      input.anchor.kind === 'line' &&
      (!Number.isInteger(input.anchor.line) || input.anchor.line < 1)
    ) {
      return err(appError('validation_failed', 'a line anchor needs a line of one or more'));
    }
    const anchor = input.anchor;
    return runAtomic(this.uow, async (tx) => {
      if (anchor.kind === 'work_item') {
        const item = await this.ports.workItems.get(tx, ctx.workspaceId, anchor.workItemId);
        if (!item.ok) {
          return item;
        }
        if (item.value === null) {
          return err(appError('not_found', 'work item not found'));
        }
      } else {
        const run = await this.ports.runs.get(tx, anchor.runId);
        if (!run.ok) {
          return run;
        }
        if (run.value === null || run.value.workspaceId !== ctx.workspaceId) {
          return err(appError('not_found', 'run not found'));
        }
        if (anchor.kind === 'step' && !run.value.steps.some((step) => step.id === anchor.stepId)) {
          return err(appError('not_found', 'step not found'));
        }
      }
      const note: RunNote = {
        ...input,
        id: this.ids.next(),
        workspaceId: ctx.workspaceId,
        author: ctx.actor,
        createdAt: toIso(this.clock.now()),
        consumedByStepId: null,
      };
      const inserted = await this.ports.runs.insertNote(tx, note);
      if (!inserted.ok) {
        return inserted;
      }
      await this.events.append(tx, [
        createEvent(
          {
            type: 'note.added',
            aggregate: anchor.kind === 'work_item' ? 'work_item' : 'run',
            aggregateId: anchor.kind === 'work_item' ? anchor.workItemId : anchor.runId,
            payload: { noteId: note.id, kind: note.kind, anchor: note.anchor },
            actor: ctx.actor,
          },
          this.clock,
        ),
      ]);
      return ok(note);
    });
  }

  async cancel(ctx: UseCaseContext, runId: string, reason: string): Promise<Result<StoredRun>> {
    const run = await this.load(ctx, runId);
    if (!run.ok) {
      return run;
    }
    return this.cancelLoaded(ctx, run.value, reason);
  }

  async completeManualStep(
    ctx: UseCaseContext,
    stepId: string,
    input: {
      outcome: 'completed' | 'cancelled';
      artifacts: readonly { path: string; sha256: string }[];
    },
  ): Promise<Result<StoredRunStep>> {
    if (isAutomatedActor(ctx.actor)) {
      return err(appError('forbidden', 'only a person can complete a manual step'));
    }
    if (input.artifacts.some((artifact) => !isPayloadHash(artifact.sha256))) {
      return err(appError('validation_failed', 'artifact hashes must be sha256 references'));
    }
    const found = await this.uow.read((tx) => this.ports.runs.getByStepId(tx, stepId));
    if (!found.ok) {
      return found;
    }
    const run = found.value;
    if (run === null || run.workspaceId !== ctx.workspaceId) {
      return err(appError('not_found', 'step not found'));
    }
    const step = run.steps.find((entry) => entry.id === stepId);
    if (step === undefined || step.kind !== 'wait') {
      return err(appError('precondition_failed', 'only a manual step can be completed by hand'));
    }
    if (step.status !== 'running' || run.status !== 'running') {
      return err(appError('conflict', 'the manual step is not waiting for a person'));
    }
    if (input.outcome === 'cancelled') {
      const cancelled = await this.cancelLoaded(ctx, run, 'manual step cancelled');
      if (!cancelled.ok) {
        return cancelled;
      }
      const after = cancelled.value.steps.find((entry) => entry.id === stepId);
      return after === undefined ? err(appError('not_found', 'step not found')) : ok(after);
    }
    const done = transitionStep(run, step, { kind: 'succeed' }, this.clock, ctx.actor);
    if (!done.ok) {
      return done;
    }
    const next: StoredRunStep = {
      ...step,
      ...done.value.step,
      usage: ZERO_USAGE,
      artifacts: input.artifacts,
    };
    const saved = await this.save(
      run,
      { ...run, steps: replaceStep(run.steps, next) },
      done.value.events,
    );
    if (!saved.ok) {
      return saved;
    }
    const driven = await this.drive(ctx, run.id);
    if (!driven.ok) {
      return driven;
    }
    const after = driven.value.steps.find((entry) => entry.id === stepId);
    return after === undefined ? err(appError('not_found', 'step not found')) : ok(after);
  }

  /**
   * Fails every harness step that was running when the server stopped. Manual steps wait for a
   * person, not for a process, so they are left alone.
   */
  async recoverInterrupted(
    ctx: UseCaseContext,
  ): Promise<Result<{ failedSteps: number; failedRuns: number }>> {
    const listed = await this.uow.read((tx) =>
      this.ports.runs.list(tx, { statuses: ['running', 'waiting_gate'] }),
    );
    if (!listed.ok) {
      return listed;
    }
    let failedSteps = 0;
    let failedRuns = 0;
    for (const run of listed.value) {
      if (run.workspaceId !== ctx.workspaceId) {
        continue;
      }
      const interrupted = run.steps.filter(
        (step) => step.status === 'running' && step.kind !== 'wait',
      );
      if (interrupted.length === 0) {
        continue;
      }
      let current = run;
      const emitted: DomainEvent[] = [];
      for (const step of interrupted) {
        const failed = transitionStep(current, step, { kind: 'fail' }, this.clock, ctx.actor);
        if (!failed.ok) {
          return failed;
        }
        emitted.push(...failed.value.events);
        current = {
          ...current,
          steps: replaceStep(current.steps, {
            ...step,
            ...failed.value.step,
            errorCode: 'unavailable',
            errorMessage: 'the server restarted while this step was running',
          }),
        };
        failedSteps += 1;
      }
      const noneLeft = !current.steps.some(
        (step) => step.status === 'queued' || step.status === 'running',
      );
      let release = false;
      if (noneLeft) {
        const failed = transitionRun(
          current,
          current.steps,
          { kind: 'fail' },
          this.clock,
          ctx.actor,
        );
        if (!failed.ok) {
          return failed;
        }
        emitted.push(...failed.value.events);
        current = { ...current, ...failed.value.run };
        failedRuns += 1;
        release = true;
      }
      const saved = await this.save(run, current, emitted, release);
      if (!saved.ok) {
        return saved;
      }
    }
    return ok({ failedSteps, failedRuns });
  }

  private async prepareStart(
    ctx: UseCaseContext,
    input: RunStartInput,
  ): Promise<
    Result<{
      item: WorkItem;
      plan: StoredPlan;
      defaultHarness: HarnessKind;
    }>
  > {
    const loaded = await this.uow.read(async (tx) => {
      const item = await this.ports.workItems.get(tx, ctx.workspaceId, input.workItemId);
      if (!item.ok) {
        return item;
      }
      if (item.value === null) {
        return err(appError('not_found', 'work item not found'));
      }
      const plans = await this.ports.plans.listForWorkItem(tx, input.workItemId);
      if (!plans.ok) {
        return plans;
      }
      return ok({ item: item.value, plans: plans.value });
    });
    if (!loaded.ok) {
      return loaded;
    }
    const byNewest = [...loaded.value.plans].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const approved = byNewest.find((plan) => plan.status === 'approved');
    if (approved === undefined) {
      if (byNewest[0]?.status === 'stale') {
        return err(appError('stale', 'the plan is stale; propose and approve a new plan'));
      }
      return err(appError('approval_required', 'an approved plan is required to start a run'));
    }
    const defaults = await this.ports.defaults.harness(ctx);
    if (!defaults.ok) {
      return defaults;
    }
    return ok({ item: loaded.value.item, plan: approved, defaultHarness: defaults.value });
  }

  private checkPlanSelection(plan: StoredPlan, input: RunStartInput): Result<void> {
    const mandatory = new Set<string>([...IMPLEMENTATION_PREFIX, ...MANDATORY_GATE_KINDS]);
    for (const id of input.skip ?? []) {
      if (mandatory.has(id)) {
        return err(
          appError('forbidden', 'a mandatory step or gate cannot be skipped', {
            reason: 'mandatory_gate_cannot_be_skipped',
            step: id,
          }),
        );
      }
    }
    const stepIds = new Set(plan.steps.map((step) => step.id));
    const agentKeys = new Set(plan.steps.map(agentKeyOf));
    const skipsPlannedStep = (input.skip ?? []).some((id) => stepIds.has(id));
    const usesUnplannedAgent = (input.use ?? []).some((key) => !agentKeys.has(key));
    if (skipsPlannedStep || usesUnplannedAgent) {
      return err(
        appError('precondition_failed', 'the request differs from the approved plan', {
          reason: 'replan_required',
        }),
      );
    }
    return ok(undefined);
  }

  private async admit(ctx: UseCaseContext, repo: string | null): Promise<Result<void>> {
    const counts = await this.uow.read(async (tx) => ({
      awaiting: await this.ports.prs.countAgentPrsAwaitingReview(tx, ctx.workspaceId),
      running: await this.ports.workItems.countRunningImplementationRuns(tx, ctx.workspaceId),
      onRepo: await this.ports.workItems.countRunningRunsOnRepo(tx, ctx.workspaceId, repo),
    }));
    const decision = canStartImplementationRun({
      awaitingMyReviewCount: counts.awaiting,
      runningImplementationRuns: counts.running,
      runningRunsOnRepo: counts.onRepo,
      limits: {
        reviewCapacityLimit: this.settings.get('runs.reviewCapacityLimit'),
        maxConcurrent: this.settings.get('runs.maxConcurrent'),
        maxConcurrentPerRepo: this.settings.get('runs.maxConcurrentPerRepo'),
      },
    });
    if (!decision.ok) {
      return decision;
    }
    if (!decision.value.allowed) {
      return err(
        appError('precondition_failed', 'a new run cannot start right now', {
          reason: decision.value.reason,
        }),
      );
    }
    return ok(undefined);
  }

  private async openSession(
    ctx: UseCaseContext,
    workflowSteps: readonly WorkflowStep[],
    refs: readonly CompiledBundleRef[],
    harnesses: readonly HarnessKind[],
  ): Promise<Result<RunSession>> {
    const mcp = await this.ports.mcp.forRun(ctx);
    if (!mcp.ok) {
      return mcp;
    }
    let mountFiles: readonly RunBundleFile[] = [];
    if (refs.length > 0) {
      const compiled = this.ports.mounts.compile({ bundle: mergeArtifacts(refs), harnesses });
      if (!compiled.ok) {
        return compiled;
      }
      mountFiles = compiled.value;
    }
    return ok({ workflowSteps, harnesses, mountFiles, mcp: mcp.value, envs: null, hookOffset: 0 });
  }

  private async load(ctx: UseCaseContext, runId: string): Promise<Result<StoredRun>> {
    const loaded = await this.uow.read((tx) => this.ports.runs.get(tx, runId));
    if (!loaded.ok) {
      return loaded;
    }
    if (loaded.value === null || loaded.value.workspaceId !== ctx.workspaceId) {
      return err(appError('not_found', 'run not found'));
    }
    return ok(loaded.value);
  }

  /**
   * Persists the difference between two snapshots of a run: the run row when it changed, every
   * step object that was replaced, the events, and optionally the branch lock release.
   */
  private async save(
    before: StoredRun,
    after: StoredRun,
    emitted: readonly DomainEvent[],
    terminal = false,
    extra?: (tx: Tx) => Promise<Result<void>>,
  ): Promise<Result<StoredRun>> {
    const saved = await runAtomic(this.uow, async (tx) => {
      const steps: StoredRunStep[] = [];
      for (const step of after.steps) {
        const previous = before.steps.find((entry) => entry.id === step.id);
        if (previous === undefined || previous === step) {
          steps.push(step);
          continue;
        }
        const next = { ...step, version: previous.version + 1 };
        const updated = await this.ports.runs.updateStep(tx, next, previous.version);
        if (!updated.ok) {
          return updated;
        }
        steps.push(next);
      }
      const next: StoredRun = {
        ...after,
        steps,
        version: before.version + 1,
        updatedAt: toIso(this.clock.now()),
      };
      const updatedRun = await this.ports.runs.updateRun(tx, next, before.version);
      if (!updatedRun.ok) {
        return updatedRun;
      }
      if (terminal && before.branch !== null) {
        const released = await this.ports.locks.release(tx, before.branch, before.id);
        if (!released.ok) {
          return released;
        }
      }
      if (extra !== undefined) {
        const done = await extra(tx);
        if (!done.ok) {
          return done;
        }
      }
      await this.events.append(tx, emitted);
      return ok(next);
    });
    if (saved.ok && terminal) {
      this.teardown(saved.value);
    }
    return saved;
  }

  private teardown(run: StoredRun): void {
    this.ports.credentials.revoke(run.id);
    if (run.runDir !== null) {
      this.ports.cage.release(run.runDir);
    }
    this.sessions.delete(run.id);
    this.turns.delete(run.id);
  }

  private async cancelLoaded(
    ctx: UseCaseContext,
    run: StoredRun,
    reason: string,
  ): Promise<Result<StoredRun>> {
    const latest = await this.load(ctx, run.id);
    if (!latest.ok) {
      return latest;
    }
    const current = latest.value;
    if (
      current.status === 'succeeded' ||
      current.status === 'failed' ||
      current.status === 'cancelled'
    ) {
      return err(appError('conflict', 'the run has already finished'));
    }
    const handle = this.turns.get(current.id);
    if (handle !== undefined) {
      await handle.cancel(reason);
    }
    const moved = transitionRun(current, current.steps, { kind: 'cancel' }, this.clock, ctx.actor);
    if (!moved.ok) {
      return moved;
    }
    const steps = current.steps.map((step) => {
      const match = moved.value.steps.find((entry) => entry.id === step.id);
      return match === undefined || match.status === step.status
        ? step
        : { ...step, status: match.status };
    });
    return this.save(current, { ...current, ...moved.value.run, steps }, moved.value.events, true);
  }

  private async resume(
    ctx: UseCaseContext,
    run: StoredRun,
    rebind: StoredPlan | null,
  ): Promise<Result<StoredRun>> {
    const moved = transitionRun(
      run,
      run.steps,
      { kind: 'leave_waiting_gate' },
      this.clock,
      ctx.actor,
    );
    if (!moved.ok) {
      return moved;
    }
    let next: StoredRun = { ...run, ...moved.value.run };
    if (rebind !== null) {
      next = {
        ...next,
        ...bindRunToPlan(next, {
          planId: rebind.planId,
          planHash: rebind.planHash,
          status: 'approved',
          stepIds: rebind.steps.map((step) => step.id),
        }),
      };
    }
    return this.save(run, next, moved.value.events);
  }

  private async approvedAmendment(run: StoredRun): Promise<Result<StoredPlan>> {
    const plans = await this.uow.read((tx) => this.ports.plans.listForWorkItem(tx, run.workItemId));
    if (!plans.ok) {
      return plans;
    }
    const amended = plans.value.find(
      (plan) => plan.status === 'approved' && plan.previousPlanId === run.planId,
    );
    if (amended === undefined) {
      return err(
        appError('precondition_failed', 'the amended plan must be approved before the run resumes'),
      );
    }
    return ok(amended);
  }

  private async drive(ctx: UseCaseContext, runId: string): Promise<Result<StoredRun>> {
    for (;;) {
      const loaded = await this.load(ctx, runId);
      if (!loaded.ok) {
        return loaded;
      }
      const run = loaded.value;
      if (run.status !== 'running') {
        return ok(run);
      }
      const steps = run.stepOrder.flatMap((name) => run.steps.filter((step) => step.name === name));
      const next = steps.find((step) => step.status === 'queued' || step.status === 'running');
      if (next === undefined) {
        return this.finish(ctx, run, { kind: 'succeed' });
      }
      if (next.status === 'running') {
        return ok(run);
      }

      let plan: StoredPlan | null = null;
      if (run.planId !== null) {
        const found = await this.uow.read((tx) => this.ports.plans.get(tx, run.planId ?? ''));
        if (!found.ok) {
          return found;
        }
        plan = found.value;
      }
      const boundary = run.steps.some((step) => step.status === 'succeeded');
      if (boundary && plan !== null) {
        const staleness = await this.ports.intake.checkStaleness(ctx, plan.intakeRunId, {
          trigger: 'step_boundary',
        });
        if (!staleness.ok) {
          return staleness;
        }
        if (staleness.value.stale) {
          return this.raiseAmendment(ctx, run, next, plan, staleness.value.reasons);
        }
      }

      if (next.kind === 'wait') {
        const begun = transitionStep(run, next, { kind: 'start' }, this.clock, ctx.actor);
        if (!begun.ok) {
          return begun;
        }
        const saved = await this.save(
          run,
          { ...run, steps: replaceStep(run.steps, { ...next, ...begun.value.step }) },
          begun.value.events,
        );
        return saved;
      }

      const ran = await this.runAgentStep(ctx, run, next, plan, null);
      if (!ran.ok) {
        // A step that could not start leaves the run unable to continue, so it fails closed.
        const current = await this.load(ctx, runId);
        if (current.ok && current.value.status === 'running') {
          await this.finish(ctx, current.value, { kind: 'fail' });
        }
        return ran;
      }
      if (ran.value.run.status !== 'running') {
        return ok(ran.value.run);
      }
    }
  }

  private async finish(
    ctx: UseCaseContext,
    run: StoredRun,
    transition: { kind: 'succeed' } | { kind: 'fail' },
  ): Promise<Result<StoredRun>> {
    const moved = transitionRun(run, run.steps, transition, this.clock, ctx.actor);
    if (!moved.ok) {
      return moved;
    }
    return this.save(run, { ...run, ...moved.value.run }, moved.value.events, true);
  }

  private async raiseAmendment(
    ctx: UseCaseContext,
    run: StoredRun,
    next: StoredRunStep,
    plan: StoredPlan,
    reasons: readonly string[],
  ): Promise<Result<StoredRun>> {
    const base = toPlan(plan);
    const amended = createAmendment(
      base,
      { ...base, planId: this.ids.next() },
      `the intake dossier changed during the run: ${reasons.join(', ')}`,
    );
    const gate = requestGate(
      { id: this.ids.next(), runId: run.id, stepId: next.id, kind: 'plan_amendment' },
      this.clock,
      ctx.actor,
    );
    if (!gate.ok) {
      return gate;
    }
    const moved = transitionRun(
      run,
      run.steps,
      { kind: 'enter_waiting_gate' },
      this.clock,
      ctx.actor,
    );
    if (!moved.ok) {
      return moved;
    }
    const nowIso = toIso(this.clock.now());
    return this.save(
      run,
      { ...run, ...moved.value.run },
      [...moved.value.events, gate.value.event],
      false,
      async (tx) => {
        const storedPlan: StoredPlan = {
          ...amended,
          workspaceId: ctx.workspaceId,
          workItemId: plan.workItemId,
          intakeRunId: plan.intakeRunId,
          planHash: computePlanHash(amended),
          approvedByToken: null,
          rejectionReason: null,
          startedAt: null,
          createdAt: nowIso,
          updatedAt: nowIso,
          version: 1,
        };
        const inserted = await this.ports.plans.insert(tx, storedPlan);
        if (!inserted.ok) {
          return inserted;
        }
        return this.ports.runs.insertGate(tx, gate.value.gate);
      },
    );
  }

  private async failStep(
    ctx: UseCaseContext,
    runId: string,
    stepId: string,
    code: ErrorCode,
    message: string,
  ): Promise<Result<{ run: StoredRun; outcome: HarnessTurnOutcome | null }>> {
    const loaded = await this.load(ctx, runId);
    if (!loaded.ok) {
      return loaded;
    }
    const run = loaded.value;
    const step = run.steps.find((entry) => entry.id === stepId);
    if (run.status !== 'running' || step === undefined || step.status !== 'running') {
      return ok({ run, outcome: null });
    }
    const failedStep = transitionStep(run, step, { kind: 'fail' }, this.clock, ctx.actor);
    if (!failedStep.ok) {
      return failedStep;
    }
    const withStep: StoredRun = {
      ...run,
      steps: replaceStep(run.steps, {
        ...step,
        ...failedStep.value.step,
        errorCode: code,
        errorMessage: message,
      }),
    };
    const failedRun = transitionRun(
      withStep,
      withStep.steps,
      { kind: 'fail' },
      this.clock,
      ctx.actor,
    );
    if (!failedRun.ok) {
      return failedRun;
    }
    const saved = await this.save(
      run,
      { ...withStep, ...failedRun.value.run },
      [...failedStep.value.events, ...failedRun.value.events],
      true,
    );
    if (!saved.ok) {
      return saved;
    }
    return ok({ run: saved.value, outcome: null });
  }

  private async runAgentStep(
    ctx: UseCaseContext,
    initial: StoredRun,
    step: StoredRunStep,
    plan: StoredPlan | null,
    launch: StepLaunch | null,
  ): Promise<Result<{ run: StoredRun; outcome: HarnessTurnOutcome | null }>> {
    const session = this.sessions.get(initial.id);
    const harness = step.harness;
    if (
      session === undefined ||
      harness === null ||
      initial.runDir === null ||
      initial.worktreePath === null ||
      initial.pinnedWatermark === null ||
      step.blueprintKey === null ||
      step.blueprintVersion === null
    ) {
      return err(appError('unavailable', 'the run is not prepared in this process'));
    }
    const { runDir, worktreePath } = { runDir: initial.runDir, worktreePath: initial.worktreePath };

    const compiled = await this.ports.blueprints.compiled(ctx, {
      key: step.blueprintKey,
      version: step.blueprintVersion,
    });
    if (!compiled.ok) {
      return compiled;
    }
    const binding: ApprovedPlanBinding | null =
      plan === null
        ? null
        : {
            planId: plan.planId,
            planHash: plan.planHash,
            status: 'approved',
            stepIds: plan.steps.map((entry) => entry.id),
          };
    const allowed = canStartStep(initial, step, binding, {
      gates: [],
      workflowSteps: session.workflowSteps,
      resolvedBlueprintHash: compiled.value.compiledHash,
      runSteps: initial.steps,
    });
    if (!allowed.ok) {
      return allowed;
    }

    const effect = classifyStepEffect({
      kind: 'agent',
      mode: step.resolvedMode,
      readOnly: step.readOnly,
    });
    const expectedEmail = await this.ports.identity.expectedGitEmail(ctx);
    if (!expectedEmail.ok) {
      return expectedEmail;
    }
    if (effect === 'worktree' && launch === null) {
      const configured = await this.ports.worktrees.configuredEmail({ path: worktreePath });
      if (!configured.ok) {
        return configured;
      }
      if (configured.value !== expectedEmail.value) {
        return err(
          appError('forbidden', 'the worktree git email does not match the workspace identity', {
            reason: 'git_email_mismatch',
          }),
        );
      }
    }

    const reviewer = isReviewerRole(step.role);
    const writer = [...initial.steps]
      .reverse()
      .find(
        (entry) =>
          entry.status === 'succeeded' &&
          entry.kind === 'agent' &&
          !isReviewerRole(entry.role) &&
          entry.policyBundleHash !== null,
      );
    const instructions = await this.uow.read((tx) =>
      this.ports.runs.pendingInstructions(tx, initial.id),
    );
    if (!instructions.ok) {
      return instructions;
    }
    const context = await this.ports.context.compile(ctx, {
      runId: initial.id,
      stepId: step.id,
      workItemId: initial.workItemId,
      role: reviewer ? 'reviewer' : 'writer',
      instructions: instructions.value.map((note) => note.text),
      excludeWriterRationale: reviewer || launch?.excludeWriterRationale === true,
      pinnedWatermark: initial.pinnedWatermark,
    });
    if (!context.ok) {
      return context;
    }
    const manifest = validate(ContextManifestV2Schema, context.value.manifest);
    if (!manifest.ok) {
      return err(appError('validation_failed', 'the context manifest does not match its schema'));
    }
    if (
      reviewer &&
      writer !== undefined &&
      (writer.policyBundleHash !== context.value.policyBundleHash ||
        writer.brainWatermark !== context.value.brainWatermark)
    ) {
      return err(
        appError(
          'invariant_violated',
          'the reviewer must see the same policy and brain as the writer',
          {
            reason: 'reviewer_parity',
          },
        ),
      );
    }

    const toolPolicy: ToolPolicy =
      launch?.toolPolicy !== null && launch?.toolPolicy !== undefined
        ? { ...launch.toolPolicy, runId: initial.id, stepId: step.id }
        : deriveToolPolicy({
            runId: initial.id,
            stepId: step.id,
            phase: 'run',
            hasApprovedPlan: effect === 'worktree' && initial.planHash !== null,
            worktreePath,
            blueprint: null,
            lockedPolicy: null,
            userAllowlists: null,
            intakeTools: null,
            activeProfileKey: '',
            passedGateKinds: [],
          });
    const firstStep = session.envs === null;
    const bundle = this.ports.bundleCompiler.compile({
      runId: initial.id,
      stepId: step.id,
      firstStep,
      manifest: context.value.manifest,
      contextPack: context.value.file,
      toolPolicy,
    });
    if (!bundle.ok) {
      return bundle;
    }
    const files: RunBundleFile[] = [...bundle.value.files];
    if (firstStep) {
      files.push(...session.mountFiles);
      if (session.mcp.enabled) {
        const content = JSON.stringify({
          servers: {
            ambrosio: {
              transport: 'stdio',
              command: 'ambrosio',
              args: [
                'mcp',
                '--workspace',
                session.mcp.workspaceSlug,
                '--port',
                String(session.mcp.apiPort),
              ],
              envNames: [RUN_TOKEN_ENV_NAME],
            },
          },
        });
        files.push({
          path: MCP_REGISTRATION_PATH,
          sha256: `sha256:${sha256Hex(content)}`,
          content,
        });
      }
    }
    const contentHash = bundleContentHash(files);
    const receipt = await this.ports.bundles.write(runDir, { contentHash, files });
    if (!receipt.ok) {
      return receipt;
    }

    const begun = transitionStep(initial, step, { kind: 'start' }, this.clock, ctx.actor);
    if (!begun.ok) {
      return begun;
    }
    const running: StoredRunStep = {
      ...step,
      ...begun.value.step,
      compiledHash: compiled.value.compiledHash,
      bundleContentHash: contentHash,
      policyBundleHash: context.value.policyBundleHash,
      brainWatermark: context.value.brainWatermark,
    };
    const startedRun = await this.save(
      initial,
      { ...initial, steps: replaceStep(initial.steps, running) },
      begun.value.events,
      false,
      async (tx) => {
        const manifestSaved = await this.ports.runs.saveManifest(tx, {
          id: this.ids.next(),
          runStepId: step.id,
          manifestSha256: context.value.manifestSha256,
          manifest: manifest.value,
        });
        if (!manifestSaved.ok) {
          return manifestSaved;
        }
        return this.ports.runs.markInstructionsConsumed(
          tx,
          instructions.value.map((note) => note.id),
          step.id,
        );
      },
    );
    if (!startedRun.ok) {
      return startedRun;
    }
    const run = startedRun.value;
    const fail = (code: ErrorCode, message: string) =>
      this.failStep(ctx, run.id, step.id, code, message);

    if (firstStep) {
      const token = this.ports.credentials.issue({
        workspaceSlug: session.mcp.workspaceSlug,
        runId: run.id,
        ttlSeconds: run.timeoutSec + RUN_TOKEN_GRACE_SEC,
      });
      const prepared = await this.ports.cage.prepare({
        runDir,
        worktreePath,
        workspaceRoot: run.codeRoot,
        expectedEmail: expectedEmail.value,
        harnesses: session.harnesses,
        runReadToken: token,
        receipt: receipt.value,
      });
      if (!prepared.ok) {
        return fail(prepared.error.code, prepared.error.message);
      }
      session.envs = prepared.value;
    }
    const environment = session.envs?.[harness];
    if (environment === undefined) {
      return fail('precondition_failed', 'the cage prepared no environment for this harness');
    }

    const snapshot = await this.ports.cage.beforeStep(runDir, worktreePath, step.id);
    if (!snapshot.ok) {
      return fail('precondition_failed', snapshot.error.message);
    }
    const hooks = await this.ports.cage.verifyHooksLayer(runDir, harness, step.id);
    if (!hooks.ok) {
      return fail(hooks.error.code, hooks.error.message);
    }
    const launchArgs = toolPolicy.shell.allow.flatMap((entry) => entry.split(/\s+/));
    const safe = assertLaunchArgsSafe(launchArgs);
    if (!safe.ok) {
      return fail(safe.error.code, safe.error.message);
    }

    let model = launch?.model ?? null;
    if (model === null) {
      const route = await this.route(ctx, step, effect);
      if (!route.ok) {
        return fail(route.error.code, route.error.message);
      }
      model = modelOf(route.value);
    }
    const airgapped = await this.ports.defaults.airgapped(ctx);
    if (!airgapped.ok) {
      return fail(airgapped.error.code, airgapped.error.message);
    }
    const mount = await this.ports.harness.mount({
      runId: run.id,
      stepId: step.id,
      harness,
      runDir,
      bundle: compiled.value.artifacts,
      contextPackPath: `${runDir}/${context.value.file.path}`,
      readOnlyShadowPaths: launch?.shadowPaths ?? [],
    });
    if (!mount.ok) {
      return fail(mount.error.code, mount.error.message);
    }
    const request: HarnessTurnRequest = {
      runId: run.id,
      stepId: step.id,
      harness,
      modelRole: model.role,
      modelFamily: model.family,
      reasoningTier: model.tier,
      planHash: run.planHash ?? hashPayload({ run: run.id }),
      policyBundleHash: context.value.policyBundleHash,
      brainWatermark: run.pinnedWatermark ?? 0,
      mount: mount.value,
      toolPolicy,
      airgapped: airgapped.value,
    };
    const outputs = launch?.outputs ?? [
      { path: `steps/${step.id}/result.json`, schema: 'step-result' },
    ];
    const spec: RunStepSpec = {
      worktreePath,
      blueprint: {
        key: compiled.value.key,
        version: compiled.value.version,
        compiledHash: compiled.value.compiledHash,
      },
      model: { id: model.family.familyId },
      prompt: launch?.prompt ?? `Run step ${step.name} as ${step.role} using the context pack.`,
      contextPackPath: `${runDir}/${context.value.file.path}`,
      outputs: [...outputs],
      budgets: { timeoutSec: run.timeoutSec },
      toolPolicy,
    };
    const spawn: HarnessSpawnContext = {
      runDir,
      mountRoot: `${runDir}/${mount.value.mountRelativeDir}`,
      toolPolicyPath: `${runDir}/steps/${step.id}/tool-policy.json`,
      hooksPath: `${runDir}/hooks.json`,
      env: environment.env,
      allowedSecretKeys: environment.allowedSecretKeys,
    };
    const handle = await this.ports.harness.startTurn(request, spec, spawn);
    if (!handle.ok) {
      return fail(handle.error.code, handle.error.message);
    }
    this.turns.set(run.id, handle.value);
    const result = await handle.value.result();
    this.turns.delete(run.id);
    if (!result.ok) {
      return fail(result.error.code, result.error.message);
    }
    const outcome = result.value;

    const after = await this.ports.cage.afterStep(runDir, worktreePath, snapshot.value);
    if (!after.ok) {
      const failed = await fail('invariant_violated', after.error.message);
      return failed.ok ? ok({ run: failed.value.run, outcome }) : failed;
    }
    const logs = await this.ports.hookLogs.read({ runDir, fromOffset: session.hookOffset });
    if (logs.ok) {
      session.hookOffset = logs.value.nextOffset;
      const violations = logs.value.entries.filter((entry) => entry.decision === 'violation');
      if (violations.length > 0) {
        const failed = await fail('forbidden', 'a hook recorded a policy violation');
        return failed.ok ? ok({ run: failed.value.run, outcome }) : failed;
      }
    }
    const finishWith = async (
      code: ErrorCode,
      message: string,
    ): Promise<Result<{ run: StoredRun; outcome: HarnessTurnOutcome | null }>> => {
      const failed = await fail(code, message);
      return failed.ok ? ok({ run: failed.value.run, outcome }) : failed;
    };
    switch (outcome.status) {
      case 'blocked_by_cage':
        return finishWith(
          'forbidden',
          `the cage blocked the turn: ${outcome.cageViolations.join('; ')}`,
        );
      case 'cancelled':
        return finishWith('cancelled', 'the turn was cancelled');
      case 'failed':
        return finishWith('external_failed', `the harness exited with code ${outcome.exitCode}`);
      case 'succeeded':
        break;
    }
    const produced = new Set(outcome.artifacts.map((artifact) => artifact.path));
    const contractMet =
      outputs.every((output) => produced.has(output.path)) &&
      outcome.artifacts.every((artifact) => isPayloadHash(artifact.sha256));
    if (!contractMet) {
      return finishWith('schema_mismatch', 'the step output does not match its contract');
    }

    const latest = await this.load(ctx, run.id);
    if (!latest.ok) {
      return latest;
    }
    const current = latest.value;
    const live = current.steps.find((entry) => entry.id === step.id);
    if (current.status !== 'running' || live === undefined || live.status !== 'running') {
      return ok({ run: current, outcome });
    }
    const done = transitionStep(current, live, { kind: 'succeed' }, this.clock, ctx.actor);
    if (!done.ok) {
      return done;
    }
    const saved = await this.save(
      current,
      {
        ...current,
        steps: replaceStep(current.steps, {
          ...live,
          ...done.value.step,
          artifacts: outcome.artifacts,
        }),
      },
      done.value.events,
    );
    if (!saved.ok) {
      return saved;
    }
    return ok({ run: saved.value, outcome });
  }

  private async route(
    ctx: UseCaseContext,
    step: StoredRunStep,
    effect: StepEffect,
  ): Promise<Result<RouteOutcome>> {
    const router = await this.ports.router.context(ctx);
    if (!router.ok) {
      return router;
    }
    return routeFrontierTask(capabilityFor(step, effect), router.value);
  }

  private async executeEgmTurn(
    ctx: UseCaseContext,
    input: EgmTurnInput,
  ): Promise<Result<EgmTurnResult>> {
    if (!(HARNESS_KINDS as readonly string[]).includes(input.harness)) {
      return err(appError('validation_failed', 'unknown harness'));
    }
    const role = modelRoleOf(input.modelRole);
    if (!role.ok) {
      return role;
    }
    const tier = reasoningTierOf(input.reasoningTier);
    if (!tier.ok) {
      return tier;
    }
    const admitted = await this.admit(ctx, null);
    if (!admitted.ok) {
      return admitted;
    }
    const family: ModelFamilyRef = {
      familyId: input.modelFamily,
      kind:
        role.value === 'local_l1' || role.value === 'local_l2' ? 'open_weight' : 'frontier_cloud',
    };
    const compiled = await this.ports.blueprints.compiled(ctx, {
      key: `${EGM_WORKFLOW_KEY}-${input.stage}`,
      version: '1',
    });
    if (!compiled.ok) {
      return compiled;
    }
    const runId = this.ids.next();
    const runDir = await this.ports.paths.runDir(ctx, runId);
    if (!runDir.ok) {
      return runDir;
    }
    const watermark = await this.ports.watermark.current(ctx);
    if (!watermark.ok) {
      return watermark;
    }
    const workflowSteps: WorkflowStep[] = [
      { id: 'turn', kind: 'agent', blueprint: compiled.value.key, mode: 'ask', readOnly: true },
    ];
    const created = createRun({
      id: runId,
      workItemId: input.workItemId,
      workflowKey: EGM_WORKFLOW_KEY,
      workflowVersion: '1.0.0',
      runner: 'local',
      workflowSteps,
      blueprintPins: {
        turn: {
          key: compiled.value.key,
          version: compiled.value.version,
          hash: compiled.value.compiledHash,
        },
      },
    });
    if (!created.ok) {
      return created;
    }
    const started = transitionRun(
      created.value.run,
      created.value.steps,
      { kind: 'start' },
      this.clock,
      ctx.actor,
    );
    if (!started.ok) {
      return started;
    }
    const session = await this.openSession(ctx, workflowSteps, [compiled.value], [input.harness]);
    if (!session.ok) {
      return session;
    }
    const root = await this.ports.paths.workspaceRoot(ctx);
    if (!root.ok) {
      return root;
    }
    const nowIso = toIso(this.clock.now());
    const stored: StoredRun = {
      ...started.value.run,
      workspaceId: ctx.workspaceId,
      ticketKey: input.sessionId,
      title: `${EGM_WORKFLOW_KEY} ${input.stage} turn`,
      repo: null,
      codeRoot: root.value,
      worktreePath: input.shadowPath,
      branch: null,
      harness: input.harness,
      timeoutSec: DEFAULT_RUN_TIMEOUT_SEC,
      pinnedWatermark: null,
      runDir: runDir.value,
      steps: started.value.steps.map((step) => ({
        ...step,
        version: 1,
        role: input.stage,
        harness: input.harness,
        compiledHash: null,
        bundleContentHash: null,
        policyBundleHash: null,
        brainWatermark: null,
        errorCode: null,
        errorMessage: null,
        usage: ZERO_USAGE,
        artifacts: [],
      })),
      createdAt: nowIso,
      updatedAt: nowIso,
      version: 1,
    };
    const inserted = await runAtomic(this.uow, async (tx) => {
      const insertedRun = await this.ports.runs.insert(tx, stored);
      if (!insertedRun.ok) {
        return insertedRun;
      }
      const pinned = await this.ports.runs.pinWatermark(tx, runId, watermark.value);
      if (!pinned.ok) {
        return pinned;
      }
      await this.events.append(tx, started.value.events);
      return ok({ ...stored, pinnedWatermark: pinned.value });
    });
    if (!inserted.ok) {
      return inserted;
    }
    this.sessions.set(runId, session.value);
    const step = inserted.value.steps[0];
    if (step === undefined) {
      return err(appError('invariant_violated', 'a turn run has exactly one step'));
    }
    const outputs = input.outputs;
    const launch: StepLaunch = {
      capability: input.stage === 'goldfish' ? 'rubber_duck' : 'long_context_graph_spec',
      prompt: input.prompt,
      shadowPaths: [input.shadowPath],
      toolPolicy: input.toolPolicy,
      model: { role: role.value, family, tier: tier.value },
      outputs,
      excludeWriterRationale: input.stage === 'goldfish',
    };
    const ran = await this.runAgentStep(ctx, inserted.value, step, null, launch);
    if (!ran.ok) {
      await this.abandonTurnRun(ctx, runId, ran.error);
      return ran;
    }
    if (ran.value.outcome === null) {
      return err(appError('unavailable', 'the turn did not complete', { runId }));
    }
    const closed = await this.load(ctx, runId);
    if (closed.ok && closed.value.status === 'running') {
      const finished = await this.finish(ctx, closed.value, { kind: 'succeed' });
      if (!finished.ok) {
        return finished;
      }
    }
    return ok({ ...ran.value.outcome, runId });
  }

  private async abandonTurnRun(ctx: UseCaseContext, runId: string, cause: AppError): Promise<void> {
    const loaded = await this.load(ctx, runId);
    if (!loaded.ok || loaded.value.status !== 'running') {
      return;
    }
    const running = loaded.value.steps.find((step) => step.status === 'running');
    if (running !== undefined) {
      await this.failStep(ctx, runId, running.id, cause.code, cause.message);
      return;
    }
    await this.finish(ctx, loaded.value, { kind: 'fail' });
  }
}

function modelOf(route: RouteOutcome): NonNullable<StepLaunch['model']> {
  return { role: route.role, family: route.family, tier: route.reasoningTier };
}

function replaceStep(
  steps: readonly StoredRunStep[],
  next: StoredRunStep,
): readonly StoredRunStep[] {
  return steps.map((step) => (step.id === next.id ? next : step));
}
