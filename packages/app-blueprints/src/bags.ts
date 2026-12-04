// SPDX-License-Identifier: Apache-2.0
// Knowledge bags: list, propose, decide, select references for a step and record signals.
// Bags learn under human review; packages and installs are never written, and no reference
// or signal records who wrote the code it points to.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  addDays,
  appError,
  assertNever,
  clampLimit,
  createEvent,
  err,
  isBefore,
  ok,
  parseIso,
  type AppError,
  type Page,
  type Result,
} from '@ambrosio/kernel';
import { verifyExactApprovalBinding } from '@ambrosio/domain-platform';
import {
  CreateKnowledgeReferenceRequest,
  KnowledgeReference,
  REFERENCE_ORIGINS,
  validate,
  type BagLayer,
  type ReferenceOrigin,
  type ReferenceStatus,
} from '@ambrosio/schemas';

import {
  bumpReferenceRevision,
  createReference,
  parseReferenceRevision,
  referenceIdentity,
  routeCandidate,
  transitionReference,
} from '@ambrosio/domain-blueprints';
import {
  selectReferences,
  type ReferenceSelection,
  type StepSelectionContext,
} from '@ambrosio/domain-blueprints';
import { canAutoApply, type BagChange } from '@ambrosio/domain-blueprints';
import { applySignal, type ReferenceSignal } from '@ambrosio/domain-blueprints';

import { BagLearningV2Service, type RecordOutcomeInput } from './bag-learning-v2-service.js';
import type {
  BagPorts,
  PolicyProposalTarget,
  ReferenceHistoryEntry,
  ReferenceSignalDelta,
  ReferenceSignalRow,
  StoredReferenceRow,
} from './ports/bags.js';

export type { BagPorts } from './ports/bags.js';

const SEGMENT_PATTERN = /^[a-z0-9-]+$/u;
const MERGED_CODE_KINDS: ReadonlySet<string> = new Set(['exemplar', 'convention']);

export type BagListFilter = { readonly layer?: BagLayer; readonly status?: ReferenceStatus };
export type BagPage = { readonly cursor?: string; readonly limit?: number };

export type BagListItem = {
  readonly id: string;
  readonly reference: KnowledgeReference;
  readonly revision: number;
  /** A team reference I hid for myself; the reference itself is unchanged. */
  readonly hiddenForMe: boolean;
};

/** Evidence for a reference learned from a colleague's merged pull request. */
export type MergedCodeEvidence = {
  readonly prRef: string;
  readonly mergeSha: string;
  readonly mergedAt: string;
  readonly authoredByMe: boolean;
  readonly reverted: boolean;
};

export type ProposeReferenceInput = {
  readonly agentKey: string;
  readonly slug: string;
  readonly origin: ReferenceOrigin;
  /** Request body; validated against the published create-reference schema. */
  readonly request: unknown;
  readonly confirmedWordingAndScope?: boolean;
  readonly normativeTarget?: PolicyProposalTarget;
  readonly mergedCode?: MergedCodeEvidence;
};

export type ProposeReferenceResult =
  | { readonly kind: 'reference'; readonly row: StoredReferenceRow }
  | { readonly kind: 'policy_proposal'; readonly proposalId: string };

export type ReferenceDecision =
  | { readonly decision: 'accept' }
  | { readonly decision: 'reject'; readonly reason?: string }
  | {
      readonly decision: 'edit';
      readonly body: string;
      readonly appliesWhen?: KnowledgeReference['appliesWhen'];
      readonly pointers?: KnowledgeReference['pointers'];
    }
  | { readonly decision: 'retire'; readonly reason?: string };

/** One reviewed decision on a reference, bound to the revision and payload the reviewer saw. */
export type DecideReferenceInput = ReferenceDecision & {
  readonly referenceId: string;
  readonly baseReferenceRev: number;
  readonly payloadHash: string;
  readonly approvalId: string;
};

function isHumanActor(actor: string): boolean {
  const trimmed = actor.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('human:')) {
    return true;
  }
  const machinePrefixes = ['run:', 'job:', 'job.', 'agent:', 'mcp:'] as const;
  if (machinePrefixes.some((prefix) => lower.startsWith(prefix))) {
    return false;
  }
  if (trimmed.includes(':')) {
    return false;
  }
  return true;
}

/** Payload an approval of a reference decision is bound to, computed over the stored reference. */
export function referenceDecisionPayload(
  row: StoredReferenceRow,
  baseReferenceRev: number,
  decision: ReferenceDecision,
): Record<string, unknown> {
  const reference = row.reference;
  return {
    kind: 'bag_decision',
    referenceId: row.id,
    baseReferenceRev,
    decision: decision.decision,
    body: decision.decision === 'edit' ? decision.body : reference.body,
    pointers:
      decision.decision === 'edit' ? (decision.pointers ?? reference.pointers) : reference.pointers,
    appliesWhen:
      decision.decision === 'edit'
        ? (decision.appliesWhen ?? reference.appliesWhen)
        : reference.appliesWhen,
  };
}

export type ReferenceHistory = {
  readonly id: string;
  readonly events: readonly ReferenceHistoryEntry[];
};

/** References chosen for one plan step, with the hash the context manifest records. */
export type StepSelection = ReferenceSelection & { readonly agentKey: string };

export type RecordSignalInput = {
  readonly referenceId: string;
  /** What produced the signal: a run, review, PR or commit; never a person. */
  readonly ref: string;
  readonly signal: ReferenceSignal;
};

export type RecordSignalResult = {
  readonly signal: ReferenceSignalRow;
  readonly row: StoredReferenceRow;
  readonly outcome: 'applied' | 'queued' | 'no_change';
};

function forbidden(message: string): Result<never, AppError> {
  return err(appError('forbidden', message));
}

/** Activation caps and disallowed transitions are preconditions the caller can fix. */
function asPrecondition(error: AppError): AppError {
  if (error.code === 'budget_exceeded' || error.code === 'invariant_violated') {
    return appError('precondition_failed', error.message, error.details, error);
  }
  return error;
}

/** A cited run outcome is the only signal the outcome learning path takes; retrieval alone is not one. */
function outcomeFromSignal(input: RecordSignalInput): RecordOutcomeInput | null {
  const signal = input.signal;
  if (signal.kind !== 'run_outcome' || !signal.cited) {
    return null;
  }
  if ((signal.injectedDelta ?? 0) > 0 || (signal.citedDelta ?? 0) > 0) {
    return null;
  }
  if (signal.commentOnSamePoint) {
    return {
      referenceId: input.referenceId,
      prId: input.ref,
      signal: 'human_comment',
      outcome: 0,
      policyBundleRuleIds: [],
    };
  }
  if (!signal.prMerged) {
    return null;
  }
  return {
    referenceId: input.referenceId,
    prId: input.ref,
    signal: 'ci',
    outcome: 1,
    policyBundleRuleIds: [],
  };
}

function withRevision(row: StoredReferenceRow, reference: KnowledgeReference): StoredReferenceRow {
  return Object.freeze({ ...row, reference, revision: parseReferenceRevision(reference.key) });
}

function signalDelta(before: KnowledgeReference, after: KnowledgeReference): ReferenceSignalDelta {
  return {
    ...(before.weight !== after.weight
      ? { weight: { before: before.weight, after: after.weight } }
      : {}),
    ...(before.usage.injected !== after.usage.injected
      ? { injected: { before: before.usage.injected, after: after.usage.injected } }
      : {}),
    ...(before.usage.cited !== after.usage.cited
      ? { cited: { before: before.usage.cited, after: after.usage.cited } }
      : {}),
    ...(after.lastVerifiedSha !== undefined && before.lastVerifiedSha !== after.lastVerifiedSha
      ? {
          lastVerifiedSha: { before: before.lastVerifiedSha ?? null, after: after.lastVerifiedSha },
        }
      : {}),
    ...(before.status !== after.status
      ? { status: { before: before.status, after: after.status } }
      : {}),
  };
}

/** Class A metadata changes a signal produced: counters, weight, verified SHA and re-anchoring. */
function metadataChanges(
  before: KnowledgeReference,
  after: KnowledgeReference,
  reanchored: boolean,
): readonly BagChange[] {
  const target = { kind: 'reference', key: before.key } as const;
  const changes: BagChange[] = [];
  if (before.weight !== after.weight) {
    changes.push({ target, kind: 'weight', before: before.weight, after: after.weight });
  }
  if (before.usage.injected !== after.usage.injected) {
    changes.push({
      target,
      kind: 'usage_counter',
      field: 'injected',
      before: before.usage.injected,
      after: after.usage.injected,
    });
  }
  if (before.usage.cited !== after.usage.cited) {
    changes.push({
      target,
      kind: 'usage_counter',
      field: 'cited',
      before: before.usage.cited,
      after: after.usage.cited,
    });
  }
  if (after.lastVerifiedSha !== undefined && before.lastVerifiedSha !== after.lastVerifiedSha) {
    changes.push(
      reanchored
        ? {
            target,
            kind: 'reanchor',
            beforeSha: before.lastVerifiedSha,
            afterSha: after.lastVerifiedSha,
            identicalSnippet: true,
          }
        : {
            target,
            kind: 'last_verified_sha',
            before: before.lastVerifiedSha,
            after: after.lastVerifiedSha,
          },
    );
  }
  return changes;
}

/** Reads the raw request so merged-code gates answer before the schema rejects the shape. */
function mergedCodePrecheck(request: unknown): {
  readonly isMergedCode: boolean;
  readonly isPublic: boolean;
} {
  if (typeof request !== 'object' || request === null) {
    return { isMergedCode: false, isPublic: false };
  }
  const layer: unknown = Reflect.get(request, 'layer');
  const source: unknown = Reflect.get(request, 'source');
  const kind: unknown =
    typeof source === 'object' && source !== null ? Reflect.get(source, 'kind') : undefined;
  return { isMergedCode: kind === 'merged_code', isPublic: layer === 'public' };
}

/** Knowledge-bag use cases; writes only bag references and their signals. */
export class BagService {
  private readonly deps: AppDeps;
  private readonly ports: BagPorts;
  private readonly learning: BagLearningV2Service;

  constructor(deps: AppDeps, ports: BagPorts) {
    this.deps = deps;
    this.ports = ports;
    this.learning = new BagLearningV2Service(deps, ports.learning);
  }

  async list(
    ctx: UseCaseContext,
    agentKey: string,
    filter: BagListFilter,
    page: BagPage,
  ): Promise<Result<Page<BagListItem>, AppError>> {
    void ctx;
    return this.deps.uow.read(async (tx) => {
      const listed = await this.ports.references.list(tx, {
        agentKey,
        ...(filter.layer !== undefined ? { layer: filter.layer } : {}),
        ...(filter.status !== undefined ? { status: filter.status } : {}),
        ...(page.cursor !== undefined ? { cursor: page.cursor } : {}),
        limit: clampLimit(page.limit),
      });
      if (!listed.ok) {
        return err(listed.error);
      }
      const hidden = await this.ports.references.hiddenKeys(tx, agentKey);
      if (!hidden.ok) {
        return err(hidden.error);
      }
      const hiddenIds = new Set(hidden.value.map(referenceIdentity));
      const items = listed.value.items.map((row) =>
        Object.freeze({
          id: row.id,
          reference: row.reference,
          revision: row.revision,
          hiddenForMe:
            row.reference.layer === 'team' && hiddenIds.has(referenceIdentity(row.reference.key)),
        }),
      );
      return ok({ items: Object.freeze(items), nextCursor: listed.value.nextCursor });
    });
  }

  async propose(
    ctx: UseCaseContext,
    input: ProposeReferenceInput,
  ): Promise<Result<ProposeReferenceResult, AppError>> {
    if (!SEGMENT_PATTERN.test(input.agentKey) || !SEGMENT_PATTERN.test(input.slug)) {
      return err(appError('validation_failed', 'agent key and slug must be lowercase slugs'));
    }
    if (!REFERENCE_ORIGINS.includes(input.origin)) {
      return err(appError('validation_failed', 'unknown reference origin'));
    }
    const merged = mergedCodePrecheck(input.request);
    if (merged.isMergedCode) {
      if (!this.deps.toggles.isOn('learning.fromColleagueCode')) {
        return err(appError('toggle_off', 'learning from colleagues code is disabled'));
      }
      if (merged.isPublic) {
        return forbidden('merged-code references never enter the public layer');
      }
    }
    const parsed = validate(CreateKnowledgeReferenceRequest, input.request);
    if (!parsed.ok) {
      return err(parsed.error);
    }
    const request = parsed.value;

    if (routeCandidate(request.body).route === 'policy_proposal') {
      const proposed = await this.ports.policyProposals.propose(ctx, {
        agentKey: input.agentKey,
        text: request.body,
        target: input.normativeTarget ?? 'policy_rule',
        riskClass: 'D',
      });
      if (!proposed.ok) {
        return err(proposed.error);
      }
      return ok({ kind: 'policy_proposal', proposalId: proposed.value.proposalId });
    }

    const isMergedCode = request.source.kind === 'merged_code';
    if (isMergedCode) {
      const gate = this.checkMergedCodeGate(request.layer, request.kind, input, request.pointers);
      if (!gate.ok) {
        return err(gate.error);
      }
    }

    const created = createReference({
      key: `${input.agentKey}/ref/${input.slug}@r1`,
      agents: [input.agentKey],
      layer: request.layer,
      kind: request.kind,
      body: request.body,
      pointers: request.pointers,
      appliesWhen: request.appliesWhen,
      origin: input.origin,
      source: request.source,
      ...(input.mergedCode !== undefined
        ? {
            lastVerifiedSha: input.mergedCode.mergeSha,
            mergedCodeRules: { prMerged: true, authoredByMe: input.mergedCode.authoredByMe },
          }
        : {}),
    });
    if (!created.ok) {
      return err(created.error);
    }

    return this.deps.uow.run(async (tx) => {
      if (isMergedCode && input.mergedCode !== undefined) {
        const count = await this.ports.references.countMergedCodeForPr(tx, input.mergedCode.prRef);
        if (!count.ok) {
          return err(count.error);
        }
        if (count.value >= this.deps.settings.get('learning.maxCandidatesPerPr')) {
          return forbidden('candidate limit reached for this pull request');
        }
      }
      let reference = created.value;
      const confirmsNow =
        input.origin === 'human' &&
        input.confirmedWordingAndScope === true &&
        (reference.kind === 'note' || reference.kind === 'counter_example');
      if (confirmsNow) {
        const cap = await this.activeCap(tx, reference.agents);
        if (!cap.ok) {
          return err(cap.error);
        }
        const activated = transitionReference(reference, 'active', {
          confirmedWordingAndScope: true,
          humanDecision: true,
          activeCap: cap.value,
        });
        if (!activated.ok) {
          return err(asPrecondition(activated.error));
        }
        reference = activated.value;
      }
      const shape = validate(KnowledgeReference, reference);
      if (!shape.ok) {
        return err(shape.error);
      }
      const row: StoredReferenceRow = Object.freeze({
        id: this.deps.ids.next(),
        reference,
        revision: parseReferenceRevision(reference.key),
        ...(input.mergedCode !== undefined ? { mergedPrRef: input.mergedCode.prRef } : {}),
        createdAt: this.deps.clock.now().toISOString(),
      });
      const inserted = await this.ports.references.insert(tx, row, this.historyEntry(row));
      if (!inserted.ok) {
        return err(inserted.error);
      }
      await this.appendEvent(tx, ctx, 'reference.proposed', row);
      return ok({ kind: 'reference', row });
    });
  }

  async decide(
    ctx: UseCaseContext,
    input: DecideReferenceInput,
  ): Promise<Result<StoredReferenceRow, AppError>> {
    if (!isHumanActor(ctx.actor)) {
      return forbidden('only a person decides on a reference');
    }
    return this.deps.uow.run(async (tx) => {
      const locked = await this.ports.references.lockForUpdate(tx, input.referenceId);
      if (!locked.ok) {
        return err(locked.error);
      }
      if (locked.value === null) {
        return err(appError('not_found', 'reference not found', { id: input.referenceId }));
      }
      const current = locked.value;
      const binding = verifyExactApprovalBinding({
        currentRev: current.revision,
        baseRev: input.baseReferenceRev,
        payload: referenceDecisionPayload(current, input.baseReferenceRev, input),
        payloadHash: input.payloadHash,
      });
      if (!binding.ok) {
        return err(binding.error);
      }
      const next = await this.applyDecision(tx, current.reference, input);
      if (!next.ok) {
        return err(next.error);
      }
      const shape = validate(KnowledgeReference, next.value);
      if (!shape.ok) {
        return err(shape.error);
      }
      const consumed = await this.ports.approvals.consume(tx, {
        approvalId: input.approvalId,
        action: 'knowledge.accept',
        payload: {
          referenceId: input.referenceId,
          baseRev: input.baseReferenceRev,
          payloadHash: input.payloadHash,
        },
      });
      if (!consumed.ok) {
        return err(consumed.error);
      }
      const row = withRevision(current, next.value);
      const note =
        input.decision === 'reject' || input.decision === 'retire'
          ? (input.reason ?? input.decision)
          : input.decision;
      const updated = await this.ports.references.decideUpdate(
        tx,
        row,
        this.historyEntry(row, note),
      );
      if (!updated.ok) {
        return err(updated.error);
      }
      await this.appendEvent(tx, ctx, 'reference.decided', row, input.decision);
      return ok(row);
    });
  }

  private async applyDecision(
    tx: Tx,
    reference: KnowledgeReference,
    decision: ReferenceDecision,
  ): Promise<Result<KnowledgeReference, AppError>> {
    switch (decision.decision) {
      case 'accept': {
        const cap = await this.activeCap(tx, reference.agents);
        if (!cap.ok) {
          return err(cap.error);
        }
        const accepted = transitionReference(reference, 'active', {
          humanDecision: true,
          confirmedWordingAndScope: true,
          activeCap: cap.value,
        });
        return accepted.ok ? accepted : err(asPrecondition(accepted.error));
      }
      case 'reject': {
        if (reference.status !== 'candidate') {
          return err(appError('precondition_failed', 'only candidate references can be rejected'));
        }
        const rejected = transitionReference(reference, 'retired', { humanDecision: true });
        return rejected.ok ? rejected : err(asPrecondition(rejected.error));
      }
      case 'retire': {
        const retired = transitionReference(reference, 'retired', { humanDecision: true });
        return retired.ok ? retired : err(asPrecondition(retired.error));
      }
      case 'edit': {
        if (reference.layer !== 'personal') {
          return forbidden('team and public references change through their catalogue or package');
        }
        if (reference.status === 'retired') {
          return err(appError('precondition_failed', 'retired references cannot be edited'));
        }
        if (routeCandidate(decision.body).route === 'policy_proposal') {
          return err(appError('validation_failed', 'normative wording belongs in policy'));
        }
        return ok({
          ...reference,
          body: decision.body,
          ...(decision.appliesWhen !== undefined ? { appliesWhen: decision.appliesWhen } : {}),
          ...(decision.pointers !== undefined ? { pointers: [...decision.pointers] } : {}),
          key: bumpReferenceRevision(reference.key),
        });
      }
      default:
        return assertNever(decision);
    }
  }

  async history(ctx: UseCaseContext, id: string): Promise<Result<ReferenceHistory, AppError>> {
    void ctx;
    return this.deps.uow.read(async (tx) => {
      const loaded = await this.ports.references.get(tx, id);
      if (!loaded.ok) {
        return err(loaded.error);
      }
      if (loaded.value === null) {
        return err(appError('not_found', 'reference not found', { id }));
      }
      const events = await this.ports.references.history(tx, id);
      if (!events.ok) {
        return err(events.error);
      }
      return ok(Object.freeze({ id, events: events.value }));
    });
  }

  async selectForStep(
    ctx: UseCaseContext,
    agentKey: string,
    step: StepSelectionContext,
  ): Promise<Result<StepSelection, AppError>> {
    void ctx;
    if (!this.deps.toggles.isOn('bags.enabled')) {
      const empty = selectReferences({ agentKey, references: [] }, step);
      return ok(Object.freeze({ ...empty, agentKey }));
    }
    return this.deps.uow.read(async (tx) => {
      const rows = await this.ports.references.listForAgents(tx, [agentKey]);
      if (!rows.ok) {
        return err(rows.error);
      }
      const hidden = await this.ports.references.hiddenKeys(tx, agentKey);
      if (!hidden.ok) {
        return err(hidden.error);
      }
      const selection = selectReferences(
        { agentKey, references: rows.value.map((row) => row.reference), hiddenKeys: hidden.value },
        step,
        {
          useCandidates: this.deps.toggles.isOn('bags.useCandidates'),
          tokenBudget: this.deps.settings.get('bags.tokenBudgetPerStep'),
        },
      );
      return ok(Object.freeze({ ...selection, agentKey }));
    });
  }

  async recordSignal(
    ctx: UseCaseContext,
    input: RecordSignalInput,
  ): Promise<Result<RecordSignalResult, AppError>> {
    if (input.ref.trim().length === 0) {
      return err(appError('validation_failed', 'a signal must cite what produced it'));
    }
    const outcome = outcomeFromSignal(input);
    if (outcome !== null) {
      return this.recordOutcomeSignal(ctx, input, outcome);
    }
    void ctx;
    return this.deps.uow.run(async (tx) => {
      const loaded = await this.ports.references.get(tx, input.referenceId);
      if (!loaded.ok) {
        return err(loaded.error);
      }
      if (loaded.value === null) {
        return err(appError('not_found', 'reference not found', { id: input.referenceId }));
      }
      const current = loaded.value;
      const applied = applySignal(current.reference, input.signal, { fromColleagueCode: false });
      if (!applied.ok) {
        return err(applied.error);
      }
      const before = current.reference;
      const after = applied.value.reference;
      const delta = signalDelta(before, after);
      const statusChanged = delta.status !== undefined;
      const metadata = metadataChanges(before, after, applied.value.reanchored === true);
      let autoApply = metadata.length > 0;
      for (const change of metadata) {
        const allowed = canAutoApply(change, {
          autoApplyMetadata: this.deps.toggles.isOn('bags.autoApplyMetadata'),
        });
        if (!allowed.ok) {
          return err(allowed.error);
        }
        autoApply = autoApply && allowed.value;
      }
      const result: RecordSignalResult['outcome'] =
        statusChanged || autoApply ? 'applied' : metadata.length > 0 ? 'queued' : 'no_change';
      const signal: ReferenceSignalRow = Object.freeze({
        id: this.deps.ids.next(),
        referenceId: current.id,
        kind: input.signal.kind,
        ref: input.ref,
        delta,
        applied: result !== 'queued',
        at: this.deps.clock.now().toISOString(),
      });
      const appended = await this.ports.signals.append(tx, signal);
      if (!appended.ok) {
        return err(appended.error);
      }
      if (result !== 'applied') {
        return ok({ signal, row: current, outcome: result });
      }
      const next: KnowledgeReference = autoApply
        ? after
        : { ...before, status: after.status, key: after.key };
      const row = withRevision(current, next);
      const updated = await this.ports.references.decideUpdate(
        tx,
        row,
        this.historyEntry(row, `signal: ${input.signal.kind}`),
      );
      if (!updated.ok) {
        return err(updated.error);
      }
      return ok({ signal, row, outcome: result });
    });
  }

  private async recordOutcomeSignal(
    ctx: UseCaseContext,
    input: RecordSignalInput,
    outcome: RecordOutcomeInput,
  ): Promise<Result<RecordSignalResult, AppError>> {
    const recorded = await this.learning.recordOutcome(ctx, outcome);
    if (!recorded.ok) {
      return err(recorded.error);
    }
    const reread = await this.deps.uow.read(async (tx) => {
      const row = await this.ports.references.get(tx, input.referenceId);
      if (!row.ok) {
        return err(row.error);
      }
      const signals = await this.ports.signals.listForReference(tx, input.referenceId);
      if (!signals.ok) {
        return err(signals.error);
      }
      return ok({ row: row.value, signals: signals.value });
    });
    if (!reread.ok) {
      return err(reread.error);
    }
    if (reread.value.row === null) {
      return err(appError('not_found', 'reference not found', { id: input.referenceId }));
    }
    const stored = [...reread.value.signals].reverse().find((row) => row.ref === input.ref);
    const signal: ReferenceSignalRow =
      stored ??
      Object.freeze({
        id: this.deps.ids.next(),
        referenceId: input.referenceId,
        kind: input.signal.kind,
        ref: input.ref,
        delta: {},
        applied: false,
        at: this.deps.clock.now().toISOString(),
      });
    return ok({
      signal,
      row: reread.value.row,
      outcome: recorded.value.applied ? 'applied' : 'no_change',
    });
  }

  private checkMergedCodeGate(
    layer: BagLayer,
    kind: string,
    input: ProposeReferenceInput,
    pointers: KnowledgeReference['pointers'],
  ): Result<void, AppError> {
    if (layer === 'public') {
      return forbidden('merged-code references never enter the public layer');
    }
    if (!MERGED_CODE_KINDS.has(kind)) {
      return err(appError('validation_failed', 'merged code yields exemplars or conventions'));
    }
    const evidence = input.mergedCode;
    if (evidence === undefined) {
      return forbidden('merged-code references need merge evidence');
    }
    if (evidence.authoredByMe) {
      return forbidden('code from my own pull requests is not a learning source');
    }
    if (evidence.reverted) {
      return forbidden('code from a reverted pull request is not a learning source');
    }
    const pinned = pointers.some(
      (pointer) => pointer.kind === 'pr' && pointer.mergedSha === evidence.mergeSha,
    );
    if (!pinned) {
      return forbidden('merged-code references must point to the pull request at the merge SHA');
    }
    const mergedAt = parseIso(evidence.mergedAt);
    if (!mergedAt.ok) {
      return forbidden('merge time is not readable');
    }
    const windowEnd = addDays(mergedAt.value, this.deps.settings.get('learning.revertWindowDays'));
    if (isBefore(this.deps.clock.now(), windowEnd)) {
      return forbidden('the revert window has not passed yet');
    }
    return ok(undefined);
  }

  private async activeCap(
    tx: Tx,
    agents: readonly string[],
  ): Promise<
    Result<{ readonly references: readonly KnowledgeReference[]; readonly maxActive: number }>
  > {
    const rows = await this.ports.references.listForAgents(tx, agents);
    if (!rows.ok) {
      return err(rows.error);
    }
    return ok({
      references: rows.value.map((row) => row.reference),
      maxActive: this.deps.settings.get('bags.maxActivePerAgentLayer'),
    });
  }

  private historyEntry(row: StoredReferenceRow, note?: string): ReferenceHistoryEntry {
    return Object.freeze({
      at: this.deps.clock.now().toISOString(),
      status: row.reference.status,
      revision: row.revision,
      ...(note !== undefined ? { note } : {}),
    });
  }

  private async appendEvent(
    tx: Tx,
    ctx: UseCaseContext,
    type: 'reference.proposed' | 'reference.decided',
    row: StoredReferenceRow,
    decision?: ReferenceDecision['decision'],
  ): Promise<void> {
    await this.deps.events.append(tx, [
      createEvent(
        {
          type,
          aggregate: 'knowledge_reference',
          aggregateId: row.id,
          actor: ctx.actor,
          payload: {
            key: row.reference.key,
            layer: row.reference.layer,
            status: row.reference.status,
            revision: row.revision,
            ...(decision !== undefined ? { decision } : {}),
          },
        },
        this.deps.clock,
      ),
    ]);
  }
}
