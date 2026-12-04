// SPDX-License-Identifier: Apache-2.0
// Validated proposal pipeline: deterministic checks, one repair, classification and staging.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  classifyUpdate,
  decideAfterValidation,
  isHumanActor,
  rebaseProposal,
  toProposalValidation,
  validateProposal,
  type Candidate,
  type Neighbour,
  type RebaseTarget,
  type RelateBounds,
  type UpdateClass,
  type ValidationError,
  type ValidationInput,
  type ValidationReport,
  type ValidationSpan,
} from '@ambrosio/domain-knowledge';
import { defineStepRegistry, onStepFailure, type StepErrorPolicy } from '@ambrosio/domain-platform';
import {
  appError,
  createEvent,
  err,
  hashPayload,
  ok,
  sha256Hex,
  toIso,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import { ProposalV2Schema, validate, type ProposalOpV2, type ProposalV2 } from '@ambrosio/schemas';

import type { PoolUnitsOfWork, ProposalDeterministicCheck } from './ports/accept';
import type { ProposalRepository } from './ports/knowledge';
import {
  fromStoredProposal,
  isUnitProposalKind,
  parseLinkPayload,
  parseUnitPayload,
  proposalKindForOp,
  supersedingUnitKey,
  toStoredProposal,
} from './proposals';
import { runOrRollback } from './tx-abort';

/** The repair port gets exactly one call per candidate. */
export const MAX_REPAIR_ATTEMPTS = 1;

export const PIPELINE_STEPS = ['validate', 'repair', 'classify', 'stage'] as const;
export type PipelineStep = (typeof PIPELINE_STEPS)[number];

const PIPELINE_REGISTRY = defineStepRegistry<PipelineStep>({
  validate: { mode: 'fail' },
  repair: { mode: 'retry', maxAttempts: MAX_REPAIR_ATTEMPTS, backoffMs: 0 },
  classify: { mode: 'fail' },
  stage: { mode: 'retry', maxAttempts: 3, backoffMs: 500 },
});

function unwrapRegistry(
  registry: Result<Readonly<Record<PipelineStep, StepErrorPolicy>>>,
): Readonly<Record<PipelineStep, StepErrorPolicy>> {
  if (!registry.ok) {
    throw new Error(registry.error.message);
  }
  return registry.value;
}

export const PIPELINE_STEP_POLICIES: Readonly<Record<PipelineStep, StepErrorPolicy>> =
  unwrapRegistry(PIPELINE_REGISTRY);

export type ProposalCandidate = {
  readonly origin: { readonly key: string };
  readonly proposal: ProposalV2;
};

/**
 * One failed deterministic check. Besides the five checks of the validated pipeline the
 * classification check of the domain validator reports as `classificationOk`.
 */
export type ValidationCheckError = {
  readonly check:
    'quoteHashOk' | 'relationsOk' | 'schemaOk' | 'timeOk' | 'scopeOk' | 'classificationOk';
  readonly message: string;
  readonly path: string;
};

/** Everything the update classifier needs about the neighbours of a candidate assertion. */
export type ProposalUpdateContext = {
  readonly candidate: Candidate;
  readonly neighbours: readonly Neighbour[];
  /** Unit key of every neighbour, by unit id. */
  readonly neighbourKeys: Readonly<Record<string, string>>;
  readonly equivalent: (a: string, b: string) => boolean;
  readonly relate?: RelateBounds;
};

/**
 * What the deterministic checks and the classifier read for one candidate. Locators address
 * `snapshotText` exactly as given; `update` is null when the candidate has no neighbour search.
 */
export type ProposalValidatorContext = Omit<ValidationInput, 'proposal'> & {
  readonly update: ProposalUpdateContext | null;
};

export type LatestVisibleRevision = RebaseTarget & { readonly revisionId: string };

export interface ValidatorContextPort {
  load(tx: Tx, candidate: ProposalCandidate): Promise<Result<ProposalValidatorContext>>;
  /**
   * The latest visible revision of the unit that holds `unitKey`, with the payload as it was at
   * `baseRev` when given; null when the unit has no visible revision.
   */
  latestVisible(
    tx: Tx,
    unitKey: string,
    baseRev?: number,
  ): Promise<Result<LatestVisibleRevision | null>>;
}

export type SkippedStep = {
  readonly step: string;
  readonly reason: string;
  readonly at: Iso8601;
};

export interface SkippedStepCollector {
  record(tx: Tx, input: SkippedStep): Promise<Result<void>>;
}

export interface RepairPort {
  repair(input: {
    readonly candidate: ProposalCandidate;
    readonly checkErrors: readonly ValidationCheckError[];
  }): Promise<Result<ProposalCandidate>>;
}

declare const preparedBrand: unique symbol;

/** A validated and classified proposal; only this module can read or build one. */
export type PreparedProposal = { readonly [preparedBrand]: true };

type PreparedState = {
  readonly proposal: ProposalV2;
  readonly originKey: string;
  readonly classification: UpdateClass;
  readonly skippedSteps: readonly SkippedStep[];
};

const preparedStates = new WeakMap<PreparedProposal, PreparedState>();

function makePrepared(state: PreparedState): PreparedProposal {
  const handle = Object.freeze({}) as PreparedProposal;
  preparedStates.set(handle, state);
  return handle;
}

export type PrepareOutcome =
  | { readonly status: 'ready'; readonly prepared: PreparedProposal }
  | {
      readonly status: 'discarded';
      readonly reasons: readonly string[];
      readonly originKey: string;
      readonly skippedSteps: readonly SkippedStep[];
    }
  | { readonly status: 'noop' };

export type StagedProposal = {
  readonly proposalId: string;
  readonly classification: UpdateClass;
};

export type DerivedOutcome =
  | { readonly status: 'staged'; readonly proposalId: string }
  | { readonly status: 'discarded'; readonly reasons: readonly string[] };

export type SubmitOutcome =
  | {
      readonly status: 'staged';
      readonly proposalId: string;
      readonly classification: UpdateClass;
    }
  | { readonly status: 'discarded'; readonly reasons: readonly string[] }
  | { readonly status: 'noop' };

export type RebaseOutcome =
  | { readonly status: 'rebased'; readonly rebased: readonly ProposalV2[] }
  | { readonly status: 'discarded'; readonly reasons: readonly string[] };

export type SaveEditedOutcome =
  | { readonly status: 'saved'; readonly proposal: ProposalV2 }
  | { readonly status: 'discarded'; readonly reasons: readonly string[] };

export type PipelinePorts = {
  readonly proposals: ProposalRepository;
  readonly validatorContext: ValidatorContextPort;
  readonly repair: RepairPort;
  readonly digest: SkippedStepCollector;
  readonly pools: PoolUnitsOfWork;
  /** Pause between stage attempts; the default waits on a timer. */
  readonly sleep?: (ms: number) => Promise<void>;
};

type CheckOutcome = {
  readonly context: ProposalValidatorContext;
  readonly report: ValidationReport;
  readonly checkErrors: readonly ValidationCheckError[];
};

type Classified =
  | {
      readonly status: 'classified';
      readonly proposal: ProposalV2;
      readonly classification: UpdateClass;
    }
  | { readonly status: 'noop' }
  | { readonly status: 'discarded'; readonly reasons: readonly string[] };

type RebaseRead =
  | { readonly kind: 'conflict'; readonly reasons: readonly string[] }
  | { readonly kind: 'existing'; readonly proposal: ProposalV2 }
  | {
      readonly kind: 'fresh';
      readonly proposal: ProposalV2;
      readonly producedBy: string;
    };

type Validated =
  | {
      readonly status: 'valid';
      readonly candidate: ProposalCandidate;
      readonly outcome: CheckOutcome;
    }
  | {
      readonly status: 'discarded';
      readonly reasons: readonly string[];
      readonly skippedSteps: readonly SkippedStep[];
    };

const CHECK_NAMES: Readonly<Record<string, ValidationCheckError['check']>> = {
  quoteHash: 'quoteHashOk',
  relations: 'relationsOk',
  schema: 'schemaOk',
  time: 'timeOk',
  scope: 'scopeOk',
  classification: 'classificationOk',
};

const CHECK_PATHS: Readonly<Record<ValidationCheckError['check'], string>> = {
  quoteHashOk: '/payload/evidence',
  relationsOk: '/payload/relations',
  schemaOk: '/payload/body',
  timeOk: '/payload/validFrom',
  scopeOk: '/target/unitKey',
  classificationOk: '/payload/classification',
};

const CLASSIFIED_OPS: readonly ProposalOpV2[] = [
  'ADD',
  'UPDATE',
  'CORROBORATE',
  'SUPERSEDE',
  'CONTEST',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normaliseOffset(text: string, offset: number): number {
  let removed = 0;
  let index = text.indexOf('\r\n');
  while (index !== -1 && index + 1 < offset) {
    removed += 1;
    index = text.indexOf('\r\n', index + 2);
  }
  return offset - removed;
}

/**
 * A quote that differs from the snapshot only in line endings is not a failure: both texts are
 * compared with `\r\n` folded to `\n`, and the quote hash is recomputed over the folded quote when
 * it matched the quote as written. Any other difference keeps failing.
 */
function normaliseSpan(span: ValidationSpan): ValidationSpan {
  const quote = span.quote.replaceAll('\r\n', '\n');
  const hashMatched = sha256Hex(span.quote) === span.quoteSha256;
  return {
    snapshotText: span.snapshotText.replaceAll('\r\n', '\n'),
    locator: {
      start: normaliseOffset(span.snapshotText, span.locator.start),
      end: normaliseOffset(span.snapshotText, span.locator.end),
    },
    quote,
    quoteSha256: hashMatched ? sha256Hex(quote) : span.quoteSha256,
  };
}

function payloadShapeErrors(proposal: ProposalV2): readonly ValidationError[] {
  if (!isUnitProposalKind(proposal.kind)) {
    return [];
  }
  const parsed =
    proposal.op === 'LINK'
      ? parseLinkPayload(proposal.payload)
      : parseUnitPayload(proposal.payload);
  return parsed.ok ? [] : [{ check: 'schema', message: `payload shape: ${parsed.error.message}` }];
}

function buildReport(
  proposal: ProposalV2,
  domain: ValidationReport,
  shape: readonly ValidationError[],
): ValidationReport {
  const counted = isUnitProposalKind(proposal.kind)
    ? domain.errors
    : domain.errors.filter((error) => error.check === 'schema');
  const errors = [...counted, ...shape];
  const failed = (check: string): boolean => errors.some((error) => error.check === check);
  return {
    quoteHashOk: !failed('quoteHash'),
    relationsOk: !failed('relations'),
    schemaOk: !failed('schema'),
    timeOk: !failed('time'),
    scopeOk: !failed('scope'),
    classificationOk: !failed('classification'),
    errors,
  };
}

function toCheckErrors(errors: readonly ValidationError[]): readonly ValidationCheckError[] {
  return errors.map((error) => {
    const check = CHECK_NAMES[error.check] ?? 'schemaOk';
    const span = /^span (\d+)/.exec(error.message);
    const path =
      check === 'quoteHashOk' && span !== null
        ? `${CHECK_PATHS[check]}/${span[1] ?? '0'}`
        : CHECK_PATHS[check];
    return { check, message: error.message, path };
  });
}

function failureReasons(errors: readonly ValidationCheckError[]): readonly string[] {
  return errors.map((error) => `${error.check}: ${error.message}`);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function assertHashable(payload: unknown): Result<string> {
  try {
    return ok(hashPayload(payload));
  } catch {
    return err(appError('validation_failed', 'the payload cannot be hashed'));
  }
}

function passThroughClass(op: ProposalOpV2): UpdateClass {
  switch (op) {
    case 'ADD':
      return 'ADD';
    case 'CORROBORATE':
      return 'CORROBORATE';
    case 'SUPERSEDE':
      return 'SUPERSEDE';
    case 'CONTEST':
      return 'CONTEST';
    case 'NOOP':
      return 'NOOP';
    case 'UPDATE':
    case 'DEPRECATE':
    case 'LINK':
    case 'MERGE':
    case 'SPLIT':
    case 'MOVE':
      return 'UPDATE';
    default:
      return 'UPDATE';
  }
}

export class ValidatedProposalPipeline implements ProposalDeterministicCheck {
  private readonly deps: AppDeps;
  private readonly ports: PipelinePorts;

  constructor(deps: AppDeps, ports: PipelinePorts) {
    this.deps = deps;
    this.ports = ports;
  }

  /**
   * Validates, repairs once and classifies a candidate. It reads on the read pool and holds no
   * transaction while the repair port runs, so a model call never pins a connection.
   */
  async prepare(
    ctx: UseCaseContext,
    candidate: ProposalCandidate,
  ): Promise<Result<PrepareOutcome>> {
    if (candidate.proposal.workspaceId !== ctx.workspaceId) {
      return err(appError('workspace_mismatch', 'the proposal belongs to another workspace'));
    }
    const validated = await this.validateAndRepair(candidate);
    if (!validated.ok) {
      return validated;
    }
    if (validated.value.status === 'discarded') {
      return ok({
        status: 'discarded',
        reasons: validated.value.reasons,
        originKey: candidate.origin.key,
        skippedSteps: validated.value.skippedSteps,
      });
    }
    const classified = this.classify(validated.value.candidate, validated.value.outcome);
    if (!classified.ok) {
      return classified;
    }
    if (classified.value.status === 'noop') {
      return ok({ status: 'noop' });
    }
    if (classified.value.status === 'discarded') {
      return ok({
        status: 'discarded',
        reasons: classified.value.reasons,
        originKey: candidate.origin.key,
        skippedSteps: [],
      });
    }
    return ok({
      status: 'ready',
      prepared: makePrepared({
        proposal: classified.value.proposal,
        originKey: candidate.origin.key,
        classification: classified.value.classification,
        skippedSteps: [],
      }),
    });
  }

  async stageInTx(
    tx: Tx,
    ctx: UseCaseContext,
    prepared: PreparedProposal,
  ): Promise<Result<StagedProposal>> {
    const state = preparedStates.get(prepared);
    if (state === undefined) {
      return err(appError('invariant_violated', 'the prepared proposal is unknown'));
    }
    const inserted = await this.insertProposal(tx, ctx, state.proposal, ctx.actor);
    if (!inserted.ok) {
      return inserted;
    }
    for (const skipped of state.skippedSteps) {
      const recorded = await this.ports.digest.record(tx, skipped);
      if (!recorded.ok) {
        return recorded;
      }
    }
    return ok({ proposalId: state.proposal.id, classification: state.classification });
  }

  async stageDerivedInTx(
    tx: Tx,
    ctx: UseCaseContext,
    input: { readonly proposal: ProposalV2; readonly originKey: string },
  ): Promise<Result<DerivedOutcome>> {
    if (input.proposal.op === 'NOOP') {
      return err(appError('validation_failed', 'a no-op proposal is never stored'));
    }
    const checked = await this.runChecks(tx, {
      origin: { key: input.originKey },
      proposal: input.proposal,
    });
    if (!checked.ok) {
      return checked;
    }
    if (checked.value.report.errors.length > 0) {
      const reasons = failureReasons(checked.value.checkErrors);
      const discarded = await this.discardInTx(tx, ctx, { reasons, originKey: input.originKey });
      if (!discarded.ok) {
        return discarded;
      }
      return ok({ status: 'discarded', reasons });
    }
    const proposal: ProposalV2 = {
      ...input.proposal,
      validation: toProposalValidation(checked.value.report),
    };
    const inserted = await this.insertProposal(tx, ctx, proposal, ctx.actor);
    if (!inserted.ok) {
      return inserted;
    }
    return ok({ status: 'staged', proposalId: proposal.id });
  }

  stageDerived(
    ctx: UseCaseContext,
    input: { readonly proposal: ProposalV2; readonly originKey: string },
  ): Promise<Result<DerivedOutcome>> {
    return runOrRollback(this.ports.pools.review, (tx) => this.stageDerivedInTx(tx, ctx, input));
  }

  async discardInTx(
    tx: Tx,
    ctx: UseCaseContext,
    input: {
      readonly reasons: readonly string[];
      readonly originKey: string;
      readonly skippedSteps?: readonly SkippedStep[];
    },
  ): Promise<Result<void>> {
    for (const skipped of input.skippedSteps ?? []) {
      const recorded = await this.ports.digest.record(tx, skipped);
      if (!recorded.ok) {
        return recorded;
      }
    }
    await this.deps.events.append(tx, [
      createEvent(
        {
          type: 'proposal.discarded_invalid',
          aggregate: 'proposal',
          aggregateId: input.originKey.length > 0 ? input.originKey : ctx.workspaceId,
          payload: {
            workspaceId: ctx.workspaceId,
            originKey: input.originKey,
            reasons: input.reasons,
          },
          actor: ctx.actor,
        },
        this.deps.clock,
      ),
    ]);
    return ok(undefined);
  }

  /**
   * `prepare`, then the insert (or the discard audit event) in one application-pool
   * transaction. A staging failure that the store reports as `unavailable` is retried under the
   * stage policy; every other failure returns at once.
   */
  async submit(ctx: UseCaseContext, candidate: ProposalCandidate): Promise<Result<SubmitOutcome>> {
    const prepared = await this.prepare(ctx, candidate);
    if (!prepared.ok) {
      return prepared;
    }
    const outcome = prepared.value;
    if (outcome.status === 'noop') {
      return ok({ status: 'noop' });
    }
    if (outcome.status === 'discarded') {
      const discarded = await runOrRollback(this.ports.pools.app, (tx) =>
        this.discardInTx(tx, ctx, {
          reasons: outcome.reasons,
          originKey: outcome.originKey,
          skippedSteps: outcome.skippedSteps,
        }),
      );
      if (!discarded.ok) {
        return discarded;
      }
      return ok({ status: 'discarded', reasons: outcome.reasons });
    }
    const sleep = this.ports.sleep ?? defaultSleep;
    let attempt = 1;
    for (;;) {
      const staged = await runOrRollback(this.ports.pools.app, (tx) =>
        this.stageInTx(tx, ctx, outcome.prepared),
      );
      if (staged.ok) {
        return ok({
          status: 'staged',
          proposalId: staged.value.proposalId,
          classification: staged.value.classification,
        });
      }
      if (staged.error.code !== 'unavailable') {
        return staged;
      }
      const action = onStepFailure(
        PIPELINE_STEP_POLICIES.stage,
        'stage',
        attempt,
        staged.error.message,
      );
      if (action.kind !== 'retry') {
        return staged;
      }
      await sleep(action.delayMs);
      attempt = action.attempt;
    }
  }

  /**
   * The deterministic checks again, on the transaction the caller owns, so the snapshot that is
   * checked is the one the caller writes. No repair and no insert.
   */
  async check(tx: Tx, proposal: ProposalV2): Promise<Result<void>> {
    const checked = await this.runChecks(tx, {
      origin: { key: proposal.originKeys[0] ?? '' },
      proposal,
    });
    if (!checked.ok) {
      return checked;
    }
    if (checked.value.report.errors.length === 0) {
      return ok(undefined);
    }
    const failing = [...new Set(checked.value.checkErrors.map((error) => error.check))];
    return err(
      appError('validation_failed', `deterministic checks failed: ${failing.join(', ')}`, {
        reason: 'deterministic_checks_failed',
        checks: failing,
        errors: checked.value.checkErrors.map((error) => ({
          check: error.check,
          message: error.message,
          path: error.path,
        })),
      }),
    );
  }

  /**
   * Re-bases an open proposal onto the latest visible revision of its unit as a new version. The
   * old row is never updated; it counts as superseded once the new row names it.
   */
  async rebase(ctx: UseCaseContext, proposalId: string): Promise<Result<RebaseOutcome>> {
    if (!isHumanActor(ctx.actor)) {
      return err(appError('forbidden', 'rebasing a proposal requires a human actor'));
    }
    const loaded = await this.ports.pools.read.read(async (tx): Promise<Result<RebaseRead>> => {
      const found = await this.ports.proposals.get(tx, ctx.workspaceId, proposalId);
      if (!found.ok) {
        return found;
      }
      const stored = found.value;
      if (stored === null) {
        return err(appError('not_found', 'proposal not found'));
      }
      if (stored.status !== 'open') {
        return err(appError('conflict', 'proposal is not open', { reason: 'proposal_not_open' }));
      }
      if (stored.supersededBy !== null) {
        return err(
          appError('conflict', 'a newer version supersedes the proposal', {
            reason: 'proposal_superseded',
            supersededBy: stored.supersededBy,
          }),
        );
      }
      if (
        stored.op === 'ADD' ||
        stored.op === 'SUPERSEDE' ||
        stored.op === 'CONTEST' ||
        stored.op === 'NOOP' ||
        stored.op === 'SPLIT' ||
        stored.op === 'MOVE'
      ) {
        return err(
          appError('validation_failed', 'the operation has no base revision to rebase', {
            reason: 'rebase_not_supported',
            op: stored.op,
          }),
        );
      }
      if (stored.targetRef === null) {
        return err(appError('validation_failed', 'the proposal names no unit key'));
      }
      const latest = await this.ports.validatorContext.latestVisible(
        tx,
        stored.targetRef,
        stored.baseRev,
      );
      if (!latest.ok) {
        return latest;
      }
      if (latest.value === null) {
        return err(appError('not_found', 'the unit has no visible revision'));
      }
      const proposal = fromStoredProposal(stored);
      const rebased = rebaseProposal(proposal, latest.value, () => proposal.validation);
      if (!rebased.ok) {
        if (rebased.error.code === 'conflict') {
          const fields = rebased.error.details?.['fields'];
          const names = Array.isArray(fields) ? fields.map(String).join(', ') : 'unknown';
          return ok({ kind: 'conflict', reasons: [`conflict: ${names}`] });
        }
        return rebased;
      }
      const existing = await this.ports.proposals.get(tx, ctx.workspaceId, rebased.value.id);
      if (!existing.ok) {
        return existing;
      }
      if (existing.value !== null) {
        return ok({ kind: 'existing', proposal: fromStoredProposal(existing.value) });
      }
      return ok({ kind: 'fresh', proposal: rebased.value, producedBy: stored.producedBy });
    });
    if (!loaded.ok) {
      return loaded;
    }
    const read = loaded.value;
    if (read.kind === 'conflict') {
      return ok({ status: 'discarded', reasons: read.reasons });
    }
    if (read.kind === 'existing') {
      return ok({ status: 'rebased', rebased: [read.proposal] });
    }
    const candidate: ProposalCandidate = {
      origin: { key: read.proposal.originKeys[0] ?? '' },
      proposal: read.proposal,
    };
    const validated = await this.validateAndRepair(candidate);
    if (!validated.ok) {
      return validated;
    }
    if (validated.value.status === 'discarded') {
      return ok({ status: 'discarded', reasons: validated.value.reasons });
    }
    const proposal: ProposalV2 = {
      ...validated.value.candidate.proposal,
      validation: toProposalValidation(validated.value.outcome.report),
    };
    const inserted = await runOrRollback(this.ports.pools.app, (tx) =>
      this.insertProposal(tx, ctx, proposal, read.producedBy),
    );
    if (!inserted.ok) {
      return inserted;
    }
    return ok({ status: 'rebased', rebased: [proposal] });
  }

  /**
   * Stores an owner edit as the next version of an open proposal. It is the only path by which an
   * edited payload reaches the proposal table, and it passes the same checks as a submission.
   */
  async saveEditedVersion(
    ctx: UseCaseContext,
    input: { readonly proposalId: string; readonly editedPayload: unknown },
  ): Promise<Result<SaveEditedOutcome>> {
    if (!isHumanActor(ctx.actor)) {
      return err(appError('forbidden', 'editing a proposal requires a human actor'));
    }
    const edited = assertHashable(input.editedPayload);
    if (!edited.ok) {
      return edited;
    }
    const loaded = await this.ports.pools.read.read(async (tx) => {
      const found = await this.ports.proposals.get(tx, ctx.workspaceId, input.proposalId);
      if (!found.ok) {
        return found;
      }
      if (found.value === null) {
        return err(appError('not_found', 'proposal not found'));
      }
      if (found.value.status !== 'open') {
        return err(appError('conflict', 'proposal is not open', { reason: 'proposal_not_open' }));
      }
      if (found.value.supersededBy !== null) {
        return err(
          appError('conflict', 'a newer version supersedes the proposal', {
            reason: 'proposal_superseded',
            supersededBy: found.value.supersededBy,
          }),
        );
      }
      return ok(found.value);
    });
    if (!loaded.ok) {
      return loaded;
    }
    const previous = fromStoredProposal(loaded.value);
    if (isRecord(input.editedPayload)) {
      const parsed = parseUnitPayload(input.editedPayload);
      if (parsed.ok && parsed.value.classification === 'restricted') {
        return err(appError('forbidden', 'restricted content cannot be proposed'));
      }
    }
    let target = previous.target;
    if (previous.op === 'SUPERSEDE' && previous.target.unitKey !== null) {
      const marker = '.superseded-by.';
      const splitAt = previous.target.unitKey.lastIndexOf(marker);
      if (splitAt > 0) {
        const incumbentKey = previous.target.unitKey.slice(0, splitAt);
        target = {
          ...previous.target,
          unitKey: supersedingUnitKey(incumbentKey, edited.value),
        };
      }
    }
    const next: ProposalV2 = {
      ...previous,
      id: this.deps.ids.next(),
      payload: input.editedPayload,
      payloadHash: edited.value,
      version: previous.version + 1,
      supersedesProposalId: previous.id,
      target,
    };
    const validated = await this.validateAndRepair({
      origin: { key: previous.originKeys[0] ?? '' },
      proposal: next,
    });
    if (!validated.ok) {
      return validated;
    }
    if (validated.value.status === 'discarded') {
      return ok({ status: 'discarded', reasons: validated.value.reasons });
    }
    const proposal: ProposalV2 = {
      ...next,
      validation: toProposalValidation(validated.value.outcome.report),
    };
    const inserted = await runOrRollback(this.ports.pools.app, (tx) =>
      this.insertProposal(tx, ctx, proposal, ctx.actor),
    );
    if (!inserted.ok) {
      return inserted;
    }
    return ok({ status: 'saved', proposal });
  }

  private async insertProposal(
    tx: Tx,
    ctx: UseCaseContext,
    proposal: ProposalV2,
    producedBy: string,
  ): Promise<Result<void>> {
    if (proposal.op === 'NOOP') {
      return err(appError('validation_failed', 'a no-op proposal is never stored'));
    }
    await this.ports.proposals.insert(
      tx,
      toStoredProposal(proposal, {
        producedBy,
        createdAt: toIso(this.deps.clock.now()),
      }),
    );
    await this.deps.events.append(tx, [
      createEvent(
        {
          type: 'proposal.created',
          aggregate: 'proposal',
          aggregateId: proposal.id,
          payload: {
            workspaceId: ctx.workspaceId,
            proposalId: proposal.id,
            target: proposal.target.unitKey ?? proposal.target.unitId ?? '',
          },
          actor: ctx.actor,
        },
        this.deps.clock,
      ),
    ]);
    return ok(undefined);
  }

  private async runChecks(tx: Tx, candidate: ProposalCandidate): Promise<Result<CheckOutcome>> {
    const context = await this.ports.validatorContext.load(tx, candidate);
    if (!context.ok) {
      return context;
    }
    const loaded = context.value;
    const domain = validateProposal({
      proposal: candidate.proposal,
      spans: loaded.spans.map(normaliseSpan),
      relationTargets: loaded.relationTargets,
      flavour: loaded.flavour,
      body: loaded.body,
      validFrom: loaded.validFrom,
      validTo: loaded.validTo,
      precision: loaded.precision,
      unitKey: loaded.unitKey,
      allowedScopePrefixes: loaded.allowedScopePrefixes,
      classification: loaded.classification,
      evidenceClassifications: loaded.evidenceClassifications,
    });
    const report = buildReport(candidate.proposal, domain, payloadShapeErrors(candidate.proposal));
    return ok({
      context: context.value,
      report,
      checkErrors: toCheckErrors(report.errors),
    });
  }

  private runReadChecks(candidate: ProposalCandidate): Promise<Result<CheckOutcome>> {
    return this.ports.pools.read.read((tx) => this.runChecks(tx, candidate));
  }

  /** Run the five deterministic checks only; no model repair. */
  private async validateDeterministicOnly(
    candidate: ProposalCandidate,
  ): Promise<Result<Validated>> {
    const first = await this.runReadChecks(candidate);
    if (!first.ok) {
      return first;
    }
    const decision = decideAfterValidation(first.value.report, 0);
    if (decision.kind !== 'accept') {
      return ok({
        status: 'discarded',
        reasons: [
          decision.kind === 'discard' ? decision.reason : 'validation failed',
          ...failureReasons(first.value.checkErrors),
        ],
        skippedSteps: [],
      });
    }
    return ok({ status: 'valid', candidate, outcome: first.value });
  }

  /** Validate, repair at most once, re-validate and re-hash. Holds no transaction during repair. */
  private async validateAndRepair(candidate: ProposalCandidate): Promise<Result<Validated>> {
    const first = await this.runReadChecks(candidate);
    if (!first.ok) {
      return first;
    }
    const firstDecision = decideAfterValidation(first.value.report, 0);
    if (firstDecision.kind === 'accept') {
      return ok({ status: 'valid', candidate, outcome: first.value });
    }
    if (firstDecision.kind === 'discard') {
      return ok({
        status: 'discarded',
        reasons: [firstDecision.reason, ...failureReasons(first.value.checkErrors)],
        skippedSteps: [],
      });
    }

    const skipped: SkippedStep[] = [];
    const repaired = await this.repairOnce(candidate, first.value.checkErrors, skipped);
    if (repaired.status === 'failed') {
      return ok({
        status: 'discarded',
        reasons: [`repair failed: ${repaired.message}`, ...failureReasons(first.value.checkErrors)],
        skippedSteps: skipped,
      });
    }
    const shape = validate(ProposalV2Schema, repaired.candidate.proposal);
    if (!shape.ok) {
      return ok({
        status: 'discarded',
        reasons: [`repair returned an invalid proposal: ${shape.error.message}`],
        skippedSteps: skipped,
      });
    }
    const original = candidate.proposal;
    const returned = repaired.candidate.proposal;
    if (
      returned.id !== original.id ||
      returned.workspaceId !== original.workspaceId ||
      repaired.candidate.origin.key !== candidate.origin.key
    ) {
      return ok({
        status: 'discarded',
        reasons: ['repair changed the identity of the proposal'],
        skippedSteps: skipped,
      });
    }
    const hash = assertHashable(returned.payload);
    if (!hash.ok) {
      return ok({
        status: 'discarded',
        reasons: ['repair returned a payload that cannot be hashed'],
        skippedSteps: skipped,
      });
    }
    const rehashed: ProposalCandidate = {
      origin: repaired.candidate.origin,
      proposal: { ...returned, payloadHash: hash.value },
    };
    const second = await this.runReadChecks(rehashed);
    if (!second.ok) {
      return second;
    }
    const secondDecision = decideAfterValidation(second.value.report, 1);
    if (secondDecision.kind !== 'accept') {
      return ok({
        status: 'discarded',
        reasons: [
          secondDecision.kind === 'discard'
            ? secondDecision.reason
            : 'validation failed after repair',
          ...failureReasons(second.value.checkErrors),
        ],
        skippedSteps: skipped,
      });
    }
    return ok({ status: 'valid', candidate: rehashed, outcome: second.value });
  }

  private async repairOnce(
    candidate: ProposalCandidate,
    checkErrors: readonly ValidationCheckError[],
    skipped: SkippedStep[],
  ): Promise<
    | { readonly status: 'repaired'; readonly candidate: ProposalCandidate }
    | { readonly status: 'failed'; readonly message: string }
  > {
    const sleep = this.ports.sleep ?? defaultSleep;
    let attempt = 1;
    for (;;) {
      const repaired = await this.ports.repair.repair({ candidate, checkErrors });
      if (repaired.ok) {
        return { status: 'repaired', candidate: repaired.value };
      }
      const action = onStepFailure(
        PIPELINE_STEP_POLICIES.repair,
        'repair',
        attempt,
        repaired.error.message,
      );
      switch (action.kind) {
        case 'retry':
          await sleep(action.delayMs);
          attempt = action.attempt;
          break;
        case 'skip':
          skipped.push({
            step: action.digestEntry.step,
            reason: action.digestEntry.reason,
            at: toIso(this.deps.clock.now()),
          });
          return { status: 'failed', message: repaired.error.message };
        case 'fail':
          return { status: 'failed', message: repaired.error.message };
        default:
          return { status: 'failed', message: repaired.error.message };
      }
    }
  }

  private classify(candidate: ProposalCandidate, outcome: CheckOutcome): Result<Classified> {
    const base: ProposalV2 = {
      ...candidate.proposal,
      validation: toProposalValidation(outcome.report),
    };
    const update = outcome.context.update;
    if (!isUnitProposalKind(base.kind) || !CLASSIFIED_OPS.includes(base.op) || update === null) {
      const label = isUnitProposalKind(base.kind) ? passThroughClass(base.op) : 'ADD';
      if (label === 'NOOP') {
        return ok({ status: 'noop' });
      }
      return ok({ status: 'classified', proposal: base, classification: label });
    }
    const verdict = classifyUpdate(
      update.candidate,
      update.neighbours,
      update.equivalent,
      update.relate,
    );
    if (verdict.cls === 'NOOP' || verdict.cls === 'DUPLICATE') {
      return ok({ status: 'noop' });
    }
    if (verdict.cls === 'ADD') {
      return ok({
        status: 'classified',
        classification: 'ADD',
        proposal: {
          ...base,
          op: 'ADD',
          kind: proposalKindForOp('ADD'),
          baseRev: 0,
          riskClass: verdict.riskClass,
        },
      });
    }
    const neighbour = update.neighbours.find((entry) => entry.unitId === verdict.targetUnitId);
    const neighbourKey =
      verdict.targetUnitId === null ? undefined : update.neighbourKeys[verdict.targetUnitId];
    if (neighbour === undefined || neighbourKey === undefined) {
      return ok({
        status: 'discarded',
        reasons: [`classification ${verdict.cls} names no known neighbour unit`],
      });
    }
    if (verdict.cls === 'SUPERSEDE') {
      if (!isRecord(base.payload)) {
        return ok({
          status: 'discarded',
          reasons: ['a superseding proposal needs an object payload'],
        });
      }
      const payload = {
        ...base.payload,
        supersedesUnitId: neighbour.unitId,
        supersedesBaseRev: neighbour.rev,
      };
      const hash = assertHashable(payload);
      if (!hash.ok) {
        return ok({ status: 'discarded', reasons: ['the payload cannot be hashed'] });
      }
      return ok({
        status: 'classified',
        classification: 'SUPERSEDE',
        proposal: {
          ...base,
          op: 'SUPERSEDE',
          kind: proposalKindForOp('SUPERSEDE'),
          payload,
          payloadHash: hash.value,
          target: { unitId: null, unitKey: supersedingUnitKey(neighbourKey, hash.value) },
          baseRev: 0,
          riskClass: verdict.riskClass,
        },
      });
    }
    const op: ProposalOpV2 = verdict.cls;
    return ok({
      status: 'classified',
      classification: verdict.cls,
      proposal: {
        ...base,
        op,
        kind: proposalKindForOp(op),
        target: { unitId: neighbour.unitId, unitKey: neighbourKey },
        baseRev: neighbour.rev,
        riskClass: verdict.riskClass,
      },
    });
  }
}
