// SPDX-License-Identifier: Apache-2.0
// Claim service: code anchors, the code-truth sweep, judge requests and verdicts recorded at commits.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  detectSweepHits,
  isHighImpact,
  parseNameStatus,
  resolveAnchor,
  type AnchorResolution,
  type CodeAnchor,
  type KnowledgeUnit,
  type NameStatusChange,
  type SweepHit,
} from '@ambrosio/domain-knowledge';
import {
  appError,
  createEvent,
  err,
  hashPayload,
  ok,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import type { ProposalKind, ProposalOpV2, ProposalV2, RiskClass } from '@ambrosio/schemas';

import type {
  AnchorDocumentSource,
  AnchorExpectations,
  AnchorObservation,
  CalibratedJudge,
  ClaimAnchor,
  ClaimCheckRow,
  ClaimMethod,
  ClaimPorts,
  ClaimResult,
  JudgeVerdict,
} from './ports/claims';
import type { StoredRevision } from './ports/knowledge';
import { runOrRollback } from './tx-abort';
import type { ProposalCandidate } from './validated-proposal-pipeline';

/** Default chosen: bounds judge calls per sweep so a large rename burst cannot exhaust the model budget. */
export const SWEEP_JUDGE_BUDGET = 25;

const SWEEP_BLUEPRINT = 'claim-sweep@1';
const SWEEP_MODEL = 'sweep';
const NORMATIVE_FLAVOURS: ReadonlySet<string> = new Set(['business-rule', 'decision']);
const GIT_SHA_PATTERN = /^[0-9a-f]{40,64}$/;

export type RegisterAnchorInput = {
  readonly unitId: string;
  readonly repo: string;
  readonly path: string;
  readonly symbol: string | null;
  readonly lineStart: number | null;
  readonly lineEnd: number | null;
  readonly blobSha: string;
  readonly snippetHash: string;
  readonly watchGlobs: readonly string[];
  readonly expectations?: AnchorExpectations;
  readonly document?: AnchorDocumentSource | null;
};

export type ClaimView = {
  readonly anchorId: string;
  readonly repo: string;
  readonly path: string;
  readonly symbol: string | null;
  readonly lineStart: number | null;
  readonly lineEnd: number | null;
  readonly lastVerifiedSha: string | null;
  readonly latestCheck: ClaimCheckRow | null;
};

export type SweepReport = {
  readonly reportId: string;
  readonly repo: string;
  readonly fromSha: string | null;
  readonly toSha: string;
  readonly hits: number;
  readonly unchanged: number;
  readonly moved: number;
  readonly changed: number;
  readonly deleted: number;
  readonly verified: number;
  readonly contradicted: number;
  readonly questions: number;
  readonly proposals: number;
  readonly judgeCalls: number;
  readonly judgeUnavailable: number;
  readonly budgetSkipped: number;
  readonly metaWrites: number;
};

type UnitContext = { readonly unit: KnowledgeUnit; readonly revision: StoredRevision | null };

type Observed = {
  readonly anchor: ClaimAnchor;
  readonly resolution: AnchorResolution;
  readonly observation: AnchorObservation;
};

type ClassAChange = {
  readonly unitContext: UnitContext;
  /** Null when the unit cannot be stamped yet because a hit anchor is deleted or unsettled. */
  readonly stampSha: string | null;
  readonly moves: readonly { anchorId: string; to: MoveTarget }[];
};

type MoveTarget = {
  readonly path: string;
  readonly startLine: number | null;
  readonly endLine: number | null;
  readonly snippetHash: string;
};

type Plan = {
  readonly rows: ClaimCheckRow[];
  readonly candidates: ProposalCandidate[];
  readonly classA: ClassAChange[];
  judgeCalls: number;
  judgeUnavailable: number;
  budgetSkipped: number;
  verified: number;
  contradicted: number;
  questions: number;
};

type ChangedOutcome =
  | { readonly kind: 'verified' }
  | { readonly kind: 'contradicted'; readonly verdict: JudgeVerdict }
  | { readonly kind: 'question' }
  | { readonly kind: 'open' };

function renamedPath(anchor: CodeAnchor, change: NameStatusChange): string | null {
  if (change.status === 'R' && change.oldPath === anchor.path) {
    return change.newPath;
  }
  return null;
}

function isNormative(unit: KnowledgeUnit): boolean {
  return NORMATIVE_FLAVOURS.has(unit.flavour);
}

function routedToOwner(unit: KnowledgeUnit): boolean {
  return unit.dok === 3 || unit.dok === 4 || isNormative(unit);
}

/** High-impact knowledge gets a second opinion from a judge of another model class. */
function highImpact(unit: KnowledgeUnit): boolean {
  return isHighImpact({ flavour: unit.flavour, highRiskScope: false, valuePercentile: 0 });
}

function deterministicVerdict(group: readonly Observed[]): boolean {
  return group.every((entry) => {
    const { expectations } = entry.anchor;
    const content = entry.observation.content;
    if (content === null) {
      return false;
    }
    const hasExpectation = expectations.symbolPresent || expectations.patterns.length > 0;
    if (!hasExpectation) {
      return false;
    }
    if (
      expectations.symbolPresent &&
      (entry.anchor.symbol === null || !content.includes(entry.anchor.symbol))
    ) {
      return false;
    }
    return expectations.patterns.every((pattern) => content.includes(pattern));
  });
}

function revisionPayload(
  context: UnitContext & { readonly revision: StoredRevision },
  rationale: string,
  extra: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const { unit, revision } = context;
  return {
    origin: 'machine',
    schemaId: revision.schemaId,
    body: revision.body,
    statement: revision.statement,
    humanStatement: revision.humanStatement,
    machineStatement: revision.machineStatement,
    dok: unit.dok,
    classification: unit.classification,
    halfLife: unit.halfLife,
    confidence: unit.confidence,
    scope: unit.scope,
    flavour: unit.flavour,
    rationale,
    blueprintVersion: SWEEP_BLUEPRINT,
    model: SWEEP_MODEL,
    ...extra,
  };
}

type ProposalBuild = {
  readonly id: string;
  readonly workspaceId: string;
  readonly kind: ProposalKind;
  readonly op: ProposalOpV2;
  readonly target: { readonly unitId: string | null; readonly unitKey: string | null };
  readonly baseRev: number;
  readonly payload: unknown;
  readonly riskClass: RiskClass;
  readonly flags: readonly string[];
  readonly originKey: string;
  readonly groundTruthSha: string | null;
};

function candidateOf(build: ProposalBuild): ProposalCandidate {
  const proposal: ProposalV2 = {
    id: build.id,
    workspaceId: build.workspaceId,
    kind: build.kind,
    op: build.op,
    target: build.target,
    baseRev: build.baseRev,
    payload: build.payload,
    payloadHash: hashPayload(build.payload),
    ...(build.groundTruthSha !== null && GIT_SHA_PATTERN.test(build.groundTruthSha)
      ? { groundTruthSha: `git:${build.groundTruthSha}` }
      : {}),
    authorityClass: 'code',
    validation: {
      schemaOk: true,
      citationSpansOk: true,
      classificationOk: true,
      scopeOk: true,
      flags: [...build.flags],
    },
    riskClass: build.riskClass,
    adaptationLocus: 'external-state',
    version: 1,
    supersedesProposalId: null,
    flags: [...build.flags],
    originKeys: [build.originKey],
  };
  return { origin: { key: build.originKey }, proposal };
}

export class ClaimService {
  private readonly deps: AppDeps;
  private readonly ports: ClaimPorts;

  constructor(deps: AppDeps, ports: ClaimPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async listClaims(ctx: UseCaseContext, unitId: string): Promise<Result<readonly ClaimView[]>> {
    return this.deps.uow.read(async (tx) => {
      const unit = await this.ports.units.getById(tx, ctx.workspaceId, unitId);
      if (!unit.ok) {
        return unit;
      }
      if (unit.value === null) {
        return err(appError('not_found', 'unit not found'));
      }
      const anchors = await this.ports.anchors.listForUnit(tx, unitId);
      if (!anchors.ok) {
        return anchors;
      }
      const checks = await this.ports.checks.listForUnit(tx, unitId);
      if (!checks.ok) {
        return checks;
      }
      const latest = [...checks.value].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))[0];
      return ok(
        anchors.value.map((anchor) => ({
          anchorId: anchor.id,
          repo: anchor.repo,
          path: anchor.path,
          symbol: anchor.symbol,
          lineStart: anchor.lineStart,
          lineEnd: anchor.lineEnd,
          lastVerifiedSha: anchor.lastVerifiedSha,
          latestCheck: latest ?? null,
        })),
      );
    });
  }

  async registerAnchor(
    ctx: UseCaseContext,
    input: RegisterAnchorInput,
  ): Promise<Result<{ anchorId: string }>> {
    if (input.path.length === 0 || input.repo.length === 0 || input.snippetHash.length === 0) {
      return err(appError('validation_failed', 'an anchor needs a repository, a path and a hash'));
    }
    return runOrRollback(this.deps.uow, async (tx) => {
      const unit = await this.ports.units.getById(tx, ctx.workspaceId, input.unitId);
      if (!unit.ok) {
        return unit;
      }
      if (unit.value === null) {
        return err(appError('not_found', 'unit not found'));
      }
      const anchor: Omit<ClaimAnchor, 'id'> = {
        unitId: input.unitId,
        repo: input.repo,
        path: input.path,
        symbol: input.symbol,
        lineStart: input.lineStart,
        lineEnd: input.lineEnd,
        blobSha: input.blobSha,
        snippetHash: input.snippetHash,
        watchGlobs: input.watchGlobs,
        lastVerifiedSha: null,
        expectations: input.expectations ?? { symbolPresent: false, patterns: [] },
        document: input.document ?? null,
      };
      const registered = await this.ports.anchors.register(tx, anchor);
      if (!registered.ok) {
        return registered;
      }
      return ok({ anchorId: registered.value.anchorId });
    });
  }

  async recordVerdict(
    ctx: UseCaseContext,
    verdict: {
      readonly unitId: string;
      readonly method: ClaimMethod;
      readonly sha: string | null;
      readonly result: ClaimResult;
      readonly verdictJson: unknown;
    },
  ): Promise<Result<void>> {
    if (verdict.result === 'verified' && (verdict.sha === null || verdict.sha.length === 0)) {
      return err(appError('invariant_violated', 'a verified verdict must be recorded at a commit'));
    }
    return runOrRollback(this.deps.uow, async (tx) => {
      const unit = await this.ports.units.getById(tx, ctx.workspaceId, verdict.unitId);
      if (!unit.ok) {
        return unit;
      }
      if (unit.value === null) {
        return err(appError('not_found', 'unit not found'));
      }
      const at = this.deps.clock.now().toISOString();
      const row: ClaimCheckRow = {
        id: this.deps.ids.next(),
        unitId: verdict.unitId,
        method: verdict.method,
        sha: verdict.sha,
        result: verdict.result,
        verdictJson: verdict.verdictJson,
        at,
      };
      const inserted = await this.ports.checks.insert(tx, row);
      if (!inserted.ok) {
        return inserted;
      }
      if (verdict.result === 'verified' && verdict.sha !== null && verdict.sha.length > 0) {
        const stamped = await this.ports.meta.stampLastVerified(
          tx,
          verdict.unitId,
          at,
          verdict.sha,
        );
        if (!stamped.ok) {
          return stamped;
        }
      }
      await this.appendCheckedEvents(tx, ctx, [row]);
      return ok(undefined);
    });
  }

  async runSweep(
    ctx: UseCaseContext,
    input: { readonly repo: string; readonly trigger: 'scheduled' | 'manual' },
  ): Promise<Result<SweepReport>> {
    if (input.trigger === 'scheduled' && !this.deps.toggles.isOn('sweep.daily')) {
      return err(appError('toggle_off', 'the daily code-truth sweep is off'));
    }
    const state = await this.deps.uow.read(async (tx) => {
      const watermark = await this.ports.sweeps.lastWatermark(tx, input.repo);
      if (!watermark.ok) {
        return watermark;
      }
      const anchors = await this.ports.anchors.index(tx, input.repo);
      if (!anchors.ok) {
        return anchors;
      }
      const judges = await this.ports.judges.eligibleJudges(tx, {});
      if (!judges.ok) {
        return judges;
      }
      return ok({ watermark: watermark.value, anchors: anchors.value, judges: judges.value });
    });
    if (!state.ok) {
      return state;
    }
    const head = await this.ports.git.headSha(input.repo);
    if (!head.ok) {
      return head;
    }
    const diff = await this.ports.git.diffNameStatus(input.repo, state.value.watermark, head.value);
    if (!diff.ok) {
      return diff;
    }
    const changes = parseNameStatus(diff.value);
    if (!changes.ok) {
      return changes;
    }
    const byAnchor = new Map<CodeAnchor, ClaimAnchor>(
      state.value.anchors.map((anchor) => [anchor, anchor]),
    );
    const hits = detectSweepHits(changes.value, state.value.anchors);
    const observed = await this.observeHits(input.repo, head.value, hits, byAnchor);
    if (!observed.ok) {
      return observed;
    }
    const contexts = await this.loadUnitContexts(ctx, observed.value);
    if (!contexts.ok) {
      return contexts;
    }
    const plan = await this.evaluate(ctx, {
      repo: input.repo,
      head: head.value,
      observed: observed.value,
      contexts: contexts.value,
      allAnchors: state.value.anchors,
      judges: state.value.judges,
    });
    if (!plan.ok) {
      return plan;
    }
    return this.commitSweep(ctx, {
      repo: input.repo,
      fromSha: state.value.watermark,
      head: head.value,
      observed: observed.value,
      plan: plan.value,
    });
  }

  private async observeHits(
    repo: string,
    head: string,
    hits: readonly SweepHit[],
    byAnchor: ReadonlyMap<CodeAnchor, ClaimAnchor>,
  ): Promise<Result<readonly Observed[]>> {
    const observed: Observed[] = [];
    for (const hit of hits) {
      const anchor = byAnchor.get(hit.anchor);
      if (anchor === undefined) {
        return err(appError('invariant_violated', 'a sweep hit does not match an indexed anchor'));
      }
      const renamed = renamedPath(anchor, hit.change);
      const paths = renamed === null ? [anchor.path] : [renamed, anchor.path];
      const snapshot = await this.ports.git.snapshotAt(repo, head, paths, anchor);
      if (!snapshot.ok) {
        return snapshot;
      }
      observed.push({
        anchor,
        resolution: resolveAnchor(anchor, snapshot.value),
        observation: snapshot.value,
      });
    }
    return ok(observed);
  }

  private async loadUnitContexts(
    ctx: UseCaseContext,
    observed: readonly Observed[],
  ): Promise<Result<ReadonlyMap<string, UnitContext>>> {
    const unitIds = [...new Set(observed.map((entry) => entry.anchor.unitId))];
    return this.deps.uow.read(async (tx) => {
      const contexts = new Map<string, UnitContext>();
      for (const unitId of unitIds) {
        const unit = await this.ports.units.getById(tx, ctx.workspaceId, unitId);
        if (!unit.ok) {
          return unit;
        }
        if (unit.value === null) {
          continue;
        }
        const revisions = await this.ports.units.listRevisions(tx, ctx.workspaceId, unitId);
        if (!revisions.ok) {
          return revisions;
        }
        contexts.set(unitId, {
          unit: unit.value,
          revision: revisions.value[revisions.value.length - 1] ?? null,
        });
      }
      return ok(contexts);
    });
  }

  private async evaluate(
    ctx: UseCaseContext,
    input: {
      readonly repo: string;
      readonly head: string;
      readonly observed: readonly Observed[];
      readonly contexts: ReadonlyMap<string, UnitContext>;
      readonly allAnchors: readonly ClaimAnchor[];
      readonly judges: readonly CalibratedJudge[];
    },
  ): Promise<Result<Plan>> {
    const at = this.deps.clock.now().toISOString();
    const plan: Plan = {
      rows: [],
      candidates: [],
      classA: [],
      judgeCalls: 0,
      judgeUnavailable: 0,
      budgetSkipped: 0,
      verified: 0,
      contradicted: 0,
      questions: 0,
    };
    const row = (
      unitId: string,
      method: ClaimMethod,
      result: ClaimResult,
      verdictJson: unknown,
    ): void => {
      plan.rows.push({
        id: this.deps.ids.next(),
        unitId,
        method,
        sha: input.head,
        result,
        verdictJson,
        at,
      });
    };

    const byUnit = new Map<string, Observed[]>();
    for (const entry of input.observed) {
      byUnit.set(entry.anchor.unitId, [...(byUnit.get(entry.anchor.unitId) ?? []), entry]);
    }

    for (const [unitId, group] of byUnit) {
      const context = input.contexts.get(unitId);
      if (context === undefined) {
        continue;
      }
      const moves: { anchorId: string; to: MoveTarget }[] = [];
      let refreshed = false;
      let deleted = false;
      const changed: Observed[] = [];
      for (const entry of group) {
        const { resolution } = entry;
        switch (resolution.kind) {
          case 'unchanged':
            row(unitId, 'deterministic', 'verified', {
              anchorId: entry.anchor.id,
              anchor: 'unchanged',
            });
            refreshed = true;
            break;
          case 'moved':
            row(unitId, 'deterministic', 'verified', {
              anchorId: entry.anchor.id,
              anchor: 'moved',
              from: resolution.previousPath,
              to: resolution.anchor.path,
            });
            moves.push({
              anchorId: entry.anchor.id,
              to: {
                path: resolution.anchor.path,
                startLine: resolution.anchor.lineStart,
                endLine: resolution.anchor.lineEnd,
                snippetHash: entry.anchor.snippetHash,
              },
            });
            refreshed = true;
            break;
          case 'changed':
            changed.push(entry);
            break;
          case 'deleted': {
            deleted = true;
            row(unitId, 'deterministic', 'inconclusive', {
              anchorId: entry.anchor.id,
              anchor: 'deleted',
            });
            if (context.revision !== null) {
              plan.candidates.push(
                this.obsoleteProposal(
                  ctx,
                  { unit: context.unit, revision: context.revision },
                  entry,
                ),
              );
            }
            break;
          }
        }
      }
      let settled = true;
      if (changed.length > 0) {
        const outcome = await this.verifyChanged(ctx, {
          plan,
          input,
          context,
          changed,
          row,
        });
        if (!outcome.ok) {
          return outcome;
        }
        settled = outcome.value.kind === 'verified';
      }
      const stampSha = !deleted && settled && (refreshed || changed.length > 0) ? input.head : null;
      if (stampSha !== null || moves.length > 0) {
        plan.classA.push({ unitContext: context, stampSha, moves });
      }
    }
    return ok(plan);
  }

  private async verifyChanged(
    ctx: UseCaseContext,
    args: {
      readonly plan: Plan;
      readonly input: {
        readonly repo: string;
        readonly head: string;
        readonly allAnchors: readonly ClaimAnchor[];
        readonly judges: readonly CalibratedJudge[];
      };
      readonly context: UnitContext;
      readonly changed: readonly Observed[];
      readonly row: (
        unitId: string,
        method: ClaimMethod,
        result: ClaimResult,
        verdictJson: unknown,
      ) => void;
    },
  ): Promise<Result<ChangedOutcome>> {
    const { plan, input, context, changed, row } = args;
    const unitId = context.unit.id;
    if (deterministicVerdict(changed)) {
      row(unitId, 'deterministic', 'verified', {
        anchors: changed.map((entry) => entry.anchor.id),
      });
      plan.verified += 1;
      return ok({ kind: 'verified' });
    }
    row(unitId, 'deterministic', 'inconclusive', {
      anchors: changed.map((entry) => entry.anchor.id),
    });
    if (context.revision === null) {
      return ok({ kind: 'open' });
    }
    const revised = { unit: context.unit, revision: context.revision };
    if (routedToOwner(context.unit)) {
      plan.candidates.push(this.questionProposal(ctx, revised, input.head, 'routed to the owner'));
      plan.questions += 1;
      return ok({ kind: 'question' });
    }
    if (input.judges.length === 0) {
      row(unitId, 'judge', 'judge_unavailable', { reason: 'no calibrated judge' });
      plan.judgeUnavailable += 1;
      return ok({ kind: 'open' });
    }
    if (plan.judgeCalls >= SWEEP_JUDGE_BUDGET) {
      plan.budgetSkipped += 1;
      return ok({ kind: 'open' });
    }

    const anchors = input.allAnchors.filter((anchor) => anchor.unitId === unitId);
    const firstJudge = input.judges[0];
    if (firstJudge === undefined) {
      return ok({ kind: 'open' });
    }
    const first = await this.askJudge(plan, input, context, firstJudge, anchors, revised.revision);
    if (!first.ok) {
      return first;
    }
    if (!highImpact(context.unit) || first.value.verdict === 'unclear') {
      return ok(this.settle(ctx, args, 'judge', first.value, null));
    }

    const secondList = await this.deps.uow.read((tx) =>
      this.ports.judges.eligibleJudges(tx, { modelClassExclude: firstJudge.modelClass }),
    );
    if (!secondList.ok) {
      return secondList;
    }
    const secondJudge = secondList.value[0];
    const budgetSpent = plan.judgeCalls >= SWEEP_JUDGE_BUDGET;
    if (secondJudge === undefined || budgetSpent) {
      if (secondJudge === undefined) {
        row(unitId, 'second_judge', 'judge_unavailable', { reason: 'no second judge available' });
        plan.judgeUnavailable += 1;
      } else {
        row(unitId, 'second_judge', 'inconclusive', { reason: 'sweep judge budget exhausted' });
        plan.budgetSkipped += 1;
      }
      row(unitId, 'judge', 'inconclusive', { verdict: first.value });
      plan.candidates.push(
        this.questionProposal(ctx, revised, input.head, 'second opinion missing'),
      );
      plan.questions += 1;
      return ok({ kind: 'question' });
    }
    const second = await this.askJudge(
      plan,
      input,
      context,
      secondJudge,
      anchors,
      revised.revision,
    );
    if (!second.ok) {
      return second;
    }
    if (second.value.verdict !== first.value.verdict) {
      row(unitId, 'judge', 'inconclusive', { verdict: first.value });
      row(unitId, 'second_judge', 'inconclusive', { verdict: second.value });
      plan.candidates.push(this.questionProposal(ctx, revised, input.head, 'judges disagree'));
      plan.questions += 1;
      return ok({ kind: 'question' });
    }
    return ok(this.settle(ctx, args, 'judge', first.value, second.value));
  }

  private async askJudge(
    plan: Plan,
    input: { readonly repo: string; readonly head: string },
    context: UnitContext,
    judge: CalibratedJudge,
    anchors: readonly ClaimAnchor[],
    revision: StoredRevision,
  ): Promise<Result<JudgeVerdict>> {
    plan.judgeCalls += 1;
    return this.ports.judge.judge({
      profileId: judge.profileId,
      repo: input.repo,
      sha: input.head,
      unitKey: context.unit.key,
      statement: revision.statement,
      anchors,
    });
  }

  private settle(
    ctx: UseCaseContext,
    args: {
      readonly plan: Plan;
      readonly input: { readonly head: string; readonly allAnchors: readonly ClaimAnchor[] };
      readonly context: UnitContext;
      readonly row: (
        unitId: string,
        method: ClaimMethod,
        result: ClaimResult,
        verdictJson: unknown,
      ) => void;
    },
    method: 'judge',
    first: JudgeVerdict,
    second: JudgeVerdict | null,
  ): ChangedOutcome {
    const { plan, input, context, row } = args;
    const unitId = context.unit.id;
    const result: ClaimResult =
      first.verdict === 'holds'
        ? 'verified'
        : first.verdict === 'contradicted'
          ? 'contradicted'
          : 'inconclusive';
    row(unitId, method, result, { verdict: first });
    if (second !== null) {
      row(unitId, 'second_judge', result, { verdict: second });
    }
    if (result === 'verified') {
      plan.verified += 1;
      return { kind: 'verified' };
    }
    if (result === 'inconclusive' || context.revision === null) {
      return { kind: 'open' };
    }
    plan.contradicted += 1;
    const revised = { unit: context.unit, revision: context.revision };
    const documented = input.allAnchors.find(
      (anchor) => anchor.unitId === unitId && anchor.document !== null,
    );
    plan.candidates.push(
      documented?.document != null
        ? this.docCorrectionProposal(ctx, revised, input.head, documented.document, first)
        : this.contradictedRevisionProposal(ctx, revised, input.head, first),
    );
    return { kind: 'contradicted', verdict: first };
  }

  private obsoleteProposal(
    ctx: UseCaseContext,
    context: { unit: KnowledgeUnit; revision: StoredRevision },
    entry: Observed,
  ): ProposalCandidate {
    const originKey = `sweep:obsolete:${context.unit.id}:${entry.anchor.id}`;
    return candidateOf({
      id: this.deps.ids.next(),
      workspaceId: ctx.workspaceId,
      kind: 'ku_deprecate',
      op: 'DEPRECATE',
      target: { unitId: context.unit.id, unitKey: context.unit.key },
      baseRev: context.revision.rev,
      payload: revisionPayload(
        context,
        'The code this claim is anchored to no longer exists; the claim is possibly obsolete.',
        {},
      ),
      riskClass: 'B',
      flags: ['possibly_obsolete'],
      originKey,
      groundTruthSha: null,
    });
  }

  private questionProposal(
    ctx: UseCaseContext,
    context: { unit: KnowledgeUnit; revision: StoredRevision },
    sha: string,
    why: string,
  ): ProposalCandidate {
    const originKey = `sweep:question:${context.unit.id}:${sha}`;
    const payload = {
      origin: 'machine',
      schemaId: 'ambrosio.ku/question@1',
      body: {
        question: `Does this still hold at ${sha}: ${context.revision.statement}`,
        whyItMatters: `The anchored code changed and the claim could not be settled automatically (${why}).`,
        owner: ctx.actor,
        status: 'open',
      },
      statement: `Does this still hold at ${sha}: ${context.revision.statement}`,
      humanStatement: null,
      machineStatement: `Does this still hold at ${sha}: ${context.revision.statement}`,
      dok: null,
      classification: context.unit.classification,
      halfLife: 'long',
      confidence: 'inferred',
      scope: context.unit.scope,
      flavour: 'core/question',
      blueprintVersion: SWEEP_BLUEPRINT,
      model: SWEEP_MODEL,
    };
    return candidateOf({
      id: this.deps.ids.next(),
      workspaceId: ctx.workspaceId,
      kind: 'ku_create',
      op: 'ADD',
      target: { unitId: null, unitKey: `${context.unit.key}-question` },
      baseRev: 0,
      payload,
      riskClass: 'C',
      flags: ['claim_question'],
      originKey,
      groundTruthSha: sha,
    });
  }

  private contradictedRevisionProposal(
    ctx: UseCaseContext,
    context: { unit: KnowledgeUnit; revision: StoredRevision },
    sha: string,
    verdict: JudgeVerdict,
  ): ProposalCandidate {
    const closedAt: Iso8601 = this.deps.clock.now().toISOString();
    return candidateOf({
      id: this.deps.ids.next(),
      workspaceId: ctx.workspaceId,
      kind: 'ku_update',
      op: 'UPDATE',
      target: { unitId: context.unit.id, unitKey: context.unit.key },
      baseRev: context.revision.rev,
      payload: revisionPayload(context, verdict.rationale, {
        validTo: closedAt,
        precision: 'instant',
        observedBehaviour: verdict.observedBehaviour ?? verdict.rationale,
        verifiedAtSha: sha,
      }),
      riskClass: 'B',
      flags: ['claim_contradicted'],
      originKey: `sweep:contradicted:${context.unit.id}:${sha}`,
      groundTruthSha: sha,
    });
  }

  private docCorrectionProposal(
    ctx: UseCaseContext,
    context: { unit: KnowledgeUnit; revision: StoredRevision },
    sha: string,
    document: AnchorDocumentSource,
    verdict: JudgeVerdict,
  ): ProposalCandidate {
    const suggested = verdict.observedBehaviour ?? verdict.rationale;
    return candidateOf({
      id: this.deps.ids.next(),
      workspaceId: ctx.workspaceId,
      kind: 'doc_correction',
      op: 'UPDATE',
      target: { unitId: context.unit.id, unitKey: context.unit.key },
      baseRev: context.revision.rev,
      payload: {
        sourceUri: document.sourceUri,
        contradictedQuote: document.quote,
        evidenceSha: sha,
        suggestedText:
          suggested.length > 0
            ? suggested
            : 'The behaviour at the evidence commit differs from the quoted text.',
      },
      riskClass: 'B',
      flags: ['doc_correction'],
      originKey: `sweep:doc-correction:${context.unit.id}:${sha}`,
      groundTruthSha: sha,
    });
  }

  private classAProposal(
    ctx: UseCaseContext,
    change: ClassAChange,
    head: string,
  ): ProposalCandidate | null {
    const { unit, revision } = change.unitContext;
    if (revision === null) {
      return null;
    }
    const moved = change.moves.length > 0;
    const stamp = change.stampSha !== null;
    return candidateOf({
      id: this.deps.ids.next(),
      workspaceId: ctx.workspaceId,
      kind: 'ku_update',
      op: 'UPDATE',
      target: { unitId: unit.id, unitKey: unit.key },
      baseRev: revision.rev,
      payload: revisionPayload(
        { unit, revision },
        moved
          ? 'Anchored code moved without changing; the anchor location follows it.'
          : 'Anchored code is unchanged; the last-verified commit advances.',
        {
          ...(stamp ? { lastVerifiedSha: head } : {}),
          anchorMoves: change.moves,
        },
      ),
      riskClass: 'A',
      flags: [moved ? 'class_a:anchor_moved' : 'class_a:last_verified'],
      originKey: `sweep:class-a:${unit.id}:${head}`,
      groundTruthSha: head,
    });
  }

  private async commitSweep(
    ctx: UseCaseContext,
    input: {
      readonly repo: string;
      readonly fromSha: string | null;
      readonly head: string;
      readonly observed: readonly Observed[];
      readonly plan: Plan;
    },
  ): Promise<Result<SweepReport>> {
    const { plan, head } = input;
    const autoApply = this.deps.toggles.isOn('dream.autoApplyClassA');
    const reportId = this.deps.ids.next();
    const at = this.deps.clock.now().toISOString();
    const counts = { unchanged: 0, moved: 0, changed: 0, deleted: 0 };
    for (const entry of input.observed) {
      counts[entry.resolution.kind] += 1;
    }

    return runOrRollback(this.deps.uow, async (tx): Promise<Result<SweepReport>> => {
      let metaWrites = 0;
      const candidates = [...plan.candidates];
      for (const change of plan.classA) {
        if (autoApply) {
          if (change.stampSha !== null) {
            const stamped = await this.ports.meta.stampLastVerified(
              tx,
              change.unitContext.unit.id,
              at,
              change.stampSha,
            );
            metaWrites += 1;
            if (!stamped.ok) {
              return stamped;
            }
          }
          for (const move of change.moves) {
            const moved = await this.ports.meta.moveAnchor(tx, move.anchorId, move.to);
            metaWrites += 1;
            if (!moved.ok) {
              return moved;
            }
          }
        } else {
          const proposal = this.classAProposal(ctx, change, head);
          if (proposal !== null) {
            candidates.push(proposal);
          }
        }
      }
      for (const row of plan.rows) {
        const inserted = await this.ports.checks.insert(tx, row);
        if (!inserted.ok) {
          return inserted;
        }
      }
      let staged = 0;
      for (const candidate of candidates) {
        const outcome = await this.ports.pipeline.stageDerivedInTx(tx, ctx, {
          proposal: candidate.proposal,
          originKey: candidate.origin.key,
        });
        if (!outcome.ok) {
          return outcome;
        }
        if (outcome.value.status === 'staged') {
          staged += 1;
        }
      }
      const completed = await this.ports.sweeps.complete(tx, {
        id: this.deps.ids.next(),
        repo: input.repo,
        fromSha: input.fromSha,
        toSha: head,
        hits: input.observed.length,
        reportId,
      });
      if (!completed.ok) {
        return completed;
      }
      await this.appendCheckedEvents(tx, ctx, plan.rows);
      await this.deps.events.append(tx, [
        createEvent(
          {
            type: 'sweep.completed',
            aggregate: 'sweep',
            aggregateId: reportId,
            payload: {
              workspaceId: ctx.workspaceId,
              repo: input.repo,
              fromSha: input.fromSha,
              toSha: head,
              hits: input.observed.length,
            },
            actor: ctx.actor,
          },
          this.deps.clock,
        ),
      ]);
      return ok({
        reportId,
        repo: input.repo,
        fromSha: input.fromSha,
        toSha: head,
        hits: input.observed.length,
        ...counts,
        verified: plan.verified,
        contradicted: plan.contradicted,
        questions: plan.questions,
        proposals: staged,
        judgeCalls: plan.judgeCalls,
        judgeUnavailable: plan.judgeUnavailable,
        budgetSkipped: plan.budgetSkipped,
        metaWrites,
      });
    });
  }

  private async appendCheckedEvents(
    tx: Tx,
    ctx: UseCaseContext,
    rows: readonly ClaimCheckRow[],
  ): Promise<void> {
    if (rows.length === 0) {
      return;
    }
    await this.deps.events.append(
      tx,
      rows.map((row) =>
        createEvent(
          {
            type: 'claim.checked',
            aggregate: 'claim',
            aggregateId: row.id,
            payload: {
              workspaceId: ctx.workspaceId,
              unitId: row.unitId,
              method: row.method,
              result: row.result,
              sha: row.sha,
            },
            actor: ctx.actor,
          },
          this.deps.clock,
        ),
      ),
    );
  }
}
