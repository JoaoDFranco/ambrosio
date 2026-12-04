// SPDX-License-Identifier: Apache-2.0
// Colleague pull request reviews: isolation, triage, drafting, and COMMENT-only posting.

import type { AppDeps, ApprovalGate, UseCaseContext } from '@ambrosio/app-kit';
import {
  COLLEAGUE_DENIED_ACTIONS,
  classifyAgentConfigChanges,
  colleagueCheckoutSpec,
  configSourceFor,
  detectAgentDirectedInstructions,
  isExecutionAllowed,
} from '@ambrosio/domain-reviews';
import { createColleagueReviewRequest, type ReviewTrigger } from '@ambrosio/domain-reviews';
import {
  buildPostedReviewPayload,
  assertPostable,
  type BuildPostedReviewPayloadResult,
} from '@ambrosio/domain-reviews';
import {
  createDraft,
  editDraft,
  voidDraftsOnHeadChange,
  type ReviewCommentDraft,
} from '@ambrosio/domain-reviews';
import {
  evaluateLearningEligibility,
  LEARNING_MAX_CANDIDATES_PER_PR,
  withdrawOnRevert,
  assertNoPersonFields,
  type LearningCandidate,
} from '@ambrosio/domain-reviews';
import {
  countInlineTriageDecisions,
  markAlreadyRaised,
  nitFindingsForSummary,
  triageFinding,
  type ColleagueTriageFinding,
  type ExistingReviewComment,
  type TriageDecision,
} from '@ambrosio/domain-reviews';
import { startRound, type ReviewRoundRecord } from '@ambrosio/domain-reviews';
import {
  appError,
  createEvent,
  hashPayload,
  toIso,
  type AppError,
  type Result,
  err,
  ok,
} from '@ambrosio/kernel';
import type { ColleagueReviewBrief, PostedReviewPayload, ReviewFinding } from '@ambrosio/schemas';
import { ReviewFinding as ReviewFindingSchema } from '@ambrosio/schemas';
import { Value } from '@sinclair/typebox/value';

import type { PrSyncService } from './pr-sync.js';
import { parsePrRef, type PrRef } from './ports/github.js';
import type {
  ColleagueCheckout,
  ColleagueLearningSink,
  LearningBagSignal,
  LearningHumanSignal,
  ColleagueReviewAgents,
  ColleagueReviewGitHubPort,
  ColleagueReviewRepository,
  ColleagueBriefDefaults,
  FollowUpReply,
  PostedReviewComment,
  StoredColleagueFinding,
  StoredExternalReview,
  StoredReviewCommentDraft,
  StoredReviewNote,
} from './ports/colleague.js';

export type PostOutcome =
  | { readonly mode: 'posted'; readonly reviewId: number }
  | { readonly mode: 'copy'; readonly text: string };

const COLLEAGUE_POLICY_VERSION = 'core-rubrics@1.0.0';

export type ColleagueReviewPorts = {
  readonly github: ColleagueReviewGitHubPort;
  readonly reviews: ColleagueReviewRepository;
  readonly checkout: ColleagueCheckout;
  readonly agents: ColleagueReviewAgents;
  readonly learning: ColleagueLearningSink;
  readonly briefDefaults: ColleagueBriefDefaults;
};

type PrSyncLike = Pick<PrSyncService, 'trackPr'>;

type RequestReviewInput = {
  readonly pr: string | { readonly repo: string; readonly number: number };
  readonly brief?: Partial<ColleagueReviewBrief>;
  readonly trigger: ReviewTrigger;
  readonly isFromOrganization?: boolean;
};

type TriageItem = {
  readonly findingId: string;
  readonly decision: TriageDecision;
  readonly note?: string;
};

function parseRequestPr(
  pr: RequestReviewInput['pr'],
): Result<{ readonly repo: string; readonly number: number }, AppError> {
  if (typeof pr === 'string') {
    const parsed = parsePrRef(pr);
    if (parsed === null) {
      return err(appError('validation_failed', 'pull request reference is invalid'));
    }
    return ok(parsed);
  }
  if (pr.repo.trim().length === 0 || pr.number < 1) {
    return err(appError('validation_failed', 'pull request reference is invalid'));
  }
  return ok(pr);
}

function validateFindingSchema(finding: ReviewFinding): Result<ReviewFinding, AppError> {
  if (!Value.Check(ReviewFindingSchema, finding)) {
    return err(appError('schema_mismatch', 'lens output failed review finding schema'));
  }
  return ok(finding);
}

function findingFingerprint(seed: string): string {
  return hashPayload({ colleagueReview: seed });
}

function agentConfigFindings(
  paths: readonly string[],
  headSha: string,
  policyVersion: string,
): readonly ReviewFinding[] {
  const findings: ReviewFinding[] = [];
  for (const path of paths) {
    findings.push({
      fingerprint: findingFingerprint(`agent-config:${path}`),
      round: 1,
      headSha,
      policyVersion,
      dimension: 'security-privacy',
      severity: 'important',
      class: 'agent-config-change',
      location: { path, startLine: 1, endLine: 1 },
      claim: `Pull request changes agent configuration at ${path}; review manually.`,
      scenario: 'The base branch agent configuration is used; the PR branch copy is not loaded.',
      references: [],
      humanVerdict: null,
      status: 'verified',
      verifier: { votes: 1, agree: 1, checkedBy: ['isolation'] },
    });
  }
  return findings;
}

function instructionFindings(
  text: string,
  source: string,
  headSha: string,
  policyVersion: string,
): readonly ReviewFinding[] {
  const directed = detectAgentDirectedInstructions(text);
  return directed.map((item, index) => ({
    fingerprint: findingFingerprint(`agent-instruction:${source}:${String(index)}:${item.excerpt}`),
    round: 1,
    headSha,
    policyVersion,
    dimension: 'security-privacy',
    severity: 'important',
    class: 'agent-directed-instruction',
    location: { path: source, startLine: 1, endLine: 1 },
    claim: `Untrusted content contains agent-directed instructions: ${item.excerpt}`,
    scenario: 'The text is passed to agents as data only and must not be followed.',
    references: [],
    humanVerdict: null,
    status: 'verified',
    verifier: { votes: 1, agree: 1, checkedBy: ['isolation'] },
  }));
}

function toTriageFinding(finding: ReviewFinding, id: string): StoredColleagueFinding {
  return {
    id,
    severity: finding.severity === 'pre_existing' ? 'pre_existing' : finding.severity,
    path: finding.location.path,
    line: finding.location.startLine,
    finding,
  };
}

function formatCopyText(payload: PostedReviewPayload): string {
  const lines: string[] = [payload.body];
  for (const comment of payload.comments) {
    lines.push('');
    lines.push(`${comment.path}:${String(comment.line)} (${comment.side})`);
    lines.push(comment.body);
  }
  return lines.join('\n');
}

function buildSummaryWithNits(base: string, nits: readonly StoredColleagueFinding[]): string {
  if (nits.length === 0) {
    return base;
  }
  const nitLines = nits.map(
    (nit) => `- ${nit.path}:${String(nit.line)} ${nit.finding?.claim ?? nit.note ?? ''}`,
  );
  const block = ['Nits (batched in summary):', ...nitLines].join('\n');
  return base.trim().length > 0 ? `${base.trim()}\n\n${block}` : block;
}

function colleaguePolicyVersion(): string {
  return COLLEAGUE_POLICY_VERSION;
}

function isAmbiguousGitHubError(error: AppError): boolean {
  return (
    error.code === 'timeout' || error.code === 'rate_limited' || error.code === 'external_failed'
  );
}

function commentKey(path: string, line: number | null, body: string): string {
  return JSON.stringify([path, line, body]);
}

function parseThreadComment(
  raw: unknown,
  fallbackPath: string,
  fallbackLine: number,
): ExistingReviewComment | null {
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  const pathValue = record['path'];
  const lineValue = record['line'];
  const path = typeof pathValue === 'string' && pathValue.length > 0 ? pathValue : fallbackPath;
  const line =
    typeof lineValue === 'number' && Number.isInteger(lineValue) && lineValue >= 1
      ? lineValue
      : fallbackLine;
  if (path.length === 0 || line < 1) {
    return null;
  }
  const user = record['user'];
  let authorKind: ExistingReviewComment['authorKind'] = 'human';
  if (typeof user === 'object' && user !== null) {
    const userRecord = user as Record<string, unknown>;
    const userType = userRecord['type'];
    if (userType === 'Bot') {
      authorKind = 'bot';
    }
  }
  return { path, line, authorKind };
}

export class ColleagueReviewService {
  private readonly clock: AppDeps['clock'];
  private readonly ids: AppDeps['ids'];
  private readonly uow: AppDeps['uow'];
  private readonly events: AppDeps['events'];
  private readonly settings: AppDeps['settings'];
  private readonly toggles: AppDeps['toggles'];
  private readonly github: ColleagueReviewGitHubPort;
  private readonly reviews: ColleagueReviewRepository;
  private readonly checkout: ColleagueCheckout;
  private readonly agents: ColleagueReviewAgents;
  private readonly learning: ColleagueLearningSink;
  private readonly briefDefaults: ColleagueBriefDefaults;
  private readonly approvals: ApprovalGate;
  private readonly prSync: PrSyncLike;

  constructor(
    deps: AppDeps,
    ports: ColleagueReviewPorts,
    options: { readonly approvals: ApprovalGate; readonly prSync: PrSyncLike },
  ) {
    this.clock = deps.clock;
    this.ids = deps.ids;
    this.uow = deps.uow;
    this.events = deps.events;
    this.settings = deps.settings;
    this.toggles = deps.toggles;
    this.github = ports.github;
    this.reviews = ports.reviews;
    this.checkout = ports.checkout;
    this.agents = ports.agents;
    this.learning = ports.learning;
    this.briefDefaults = ports.briefDefaults;
    this.approvals = options.approvals;
    this.prSync = options.prSync;
  }

  async requestReview(
    ctx: UseCaseContext,
    input: RequestReviewInput,
  ): Promise<Result<StoredExternalReview, AppError>> {
    if (!this.toggles.isOn('review.others')) {
      return err(appError('toggle_off', 'colleague reviews are disabled'));
    }
    const refResult = parseRequestPr(input.pr);
    if (!refResult.ok) {
      return refResult;
    }
    const ref = refResult.value;
    const headResult = await this.checkout.readHeadSha(ref);
    if (!headResult.ok) {
      return headResult;
    }
    const headSha = headResult.value;
    const defaults = await this.briefDefaults.getDefaults(ref.repo);
    const request = createColleagueReviewRequest({
      trigger: input.trigger,
      repo: ref.repo,
      number: ref.number,
      headSha,
      globalBrief: defaults.global,
      repoBrief: defaults.repo,
      explicitBrief: input.brief ?? {},
    });
    if (!request.ok) {
      return request;
    }
    const brief = request.value.brief;
    const executeToggleOn = this.toggles.isOn('review.others.execute');
    const isFromOrganization = input.isFromOrganization ?? false;
    const executionCheck = isExecutionAllowed(brief, { executeToggleOn, isFromOrganization });
    if (!executionCheck.ok) {
      return executionCheck;
    }
    if (brief.execution === 'sandboxed' && !executionCheck.value) {
      return err(appError('forbidden', 'sandboxed execution is not allowed for this pull request'));
    }

    const tracked = await this.prSync.trackPr(ctx, {
      repo: ref.repo,
      number: ref.number,
      reason: 'colleague_review',
    });
    if (!tracked.ok) {
      return tracked;
    }

    const cap = colleagueReviewRoundCap(this.settings);
    const policyVersion = colleaguePolicyVersion();
    const roundPlan = planColleagueRereview([], headSha, policyVersion, cap);
    if (!roundPlan.ok) {
      return roundPlan;
    }

    const marked = await this.analyze(ref, {
      headSha,
      executionAllowed: executionCheck.value,
      policyVersion,
      sinceHeadSha: null,
      postedFingerprints: new Set<string>(),
    });
    if (!marked.ok) {
      return marked;
    }

    const reviewId = this.ids.next();
    const review: StoredExternalReview = {
      id: reviewId,
      prId: tracked.value.id,
      repo: ref.repo,
      number: ref.number,
      headSha,
      brief,
      execution: brief.execution,
      status: 'draft',
      postedReviewId: null,
      summaryBody: null,
      round: roundPlan.value.round,
      payloadHash: null,
      isFromOrganization,
    };

    return this.uow.run(async (tx) => {
      const stored = await this.reviews.insertReview(tx, review);
      await this.reviews.replaceFindings(tx, reviewId, marked.value);
      return ok(stored);
    });
  }

  async requestFollowUpReview(
    ctx: UseCaseContext,
    input: { readonly priorReviewId: string; readonly trigger: ReviewTrigger },
  ): Promise<Result<StoredExternalReview, AppError>> {
    if (!this.toggles.isOn('review.others')) {
      return err(appError('toggle_off', 'colleague reviews are disabled'));
    }
    const prior = await this.uow.read(async (tx) => this.reviews.findById(tx, input.priorReviewId));
    if (prior === null) {
      return err(appError('not_found', 'colleague review not found'));
    }
    const ref: PrRef = { repo: prior.repo, number: prior.number };
    const headResult = await this.checkout.readHeadSha(ref);
    if (!headResult.ok) {
      return headResult;
    }
    const headSha = headResult.value;
    if (headSha === prior.headSha) {
      return err(appError('stale', 'no new commits since the last review'));
    }
    const defaults = await this.briefDefaults.getDefaults(ref.repo);
    const request = createColleagueReviewRequest({
      trigger: input.trigger,
      repo: ref.repo,
      number: ref.number,
      headSha,
      globalBrief: defaults.global,
      repoBrief: defaults.repo,
      explicitBrief: prior.brief,
    });
    if (!request.ok) {
      return request;
    }
    const brief = request.value.brief;
    const executeToggleOn = this.toggles.isOn('review.others.execute');
    const executionCheck = isExecutionAllowed(brief, {
      executeToggleOn,
      isFromOrganization: prior.isFromOrganization,
    });
    if (!executionCheck.ok) {
      return executionCheck;
    }
    if (brief.execution === 'sandboxed' && !executionCheck.value) {
      return err(appError('forbidden', 'sandboxed execution is not allowed for this pull request'));
    }

    const cap = colleagueReviewRoundCap(this.settings);
    const policyVersion = colleaguePolicyVersion();
    const history = await this.uow.read(async (tx) =>
      this.reviews.listReviewsByPrId(tx, prior.prId),
    );
    const roundPlan = planColleagueRereview(
      history.map((row) => ({
        round: row.round,
        headSha: row.headSha,
        policyVersion,
      })),
      headSha,
      policyVersion,
      cap,
    );
    if (!roundPlan.ok) {
      return roundPlan;
    }

    const postedFingerprints = await this.uow.read(async (tx) =>
      this.reviews.listPostedFindingFingerprints(tx, prior.prId),
    );
    const postedSet = new Set(postedFingerprints);

    const marked = await this.analyze(ref, {
      headSha,
      executionAllowed: executionCheck.value,
      policyVersion,
      sinceHeadSha: prior.headSha,
      postedFingerprints: postedSet,
    });
    if (!marked.ok) {
      return marked;
    }

    const reviewId = this.ids.next();
    const review: StoredExternalReview = {
      id: reviewId,
      prId: prior.prId,
      repo: ref.repo,
      number: ref.number,
      headSha,
      brief,
      execution: brief.execution,
      status: 'draft',
      postedReviewId: null,
      summaryBody: null,
      round: roundPlan.value.round,
      payloadHash: null,
      isFromOrganization: prior.isFromOrganization,
    };

    void ctx;

    return this.uow.run(async (tx) => {
      const stored = await this.reviews.insertReview(tx, review);
      await this.reviews.replaceFindings(tx, reviewId, marked.value);
      return ok(stored);
    });
  }

  private async analyze(
    ref: PrRef,
    scope: {
      readonly headSha: string;
      readonly executionAllowed: boolean;
      readonly policyVersion: string;
      readonly sinceHeadSha: string | null;
      readonly postedFingerprints: ReadonlySet<string>;
    },
  ): Promise<Result<readonly StoredColleagueFinding[], AppError>> {
    const { headSha, policyVersion, sinceHeadSha } = scope;
    const checkoutResult = await this.checkout.checkout(
      ref,
      colleagueCheckoutSpec({ number: ref.number, headSha }),
      COLLEAGUE_DENIED_ACTIONS,
      { sinceHeadSha },
    );
    if (!checkoutResult.ok) {
      return checkoutResult;
    }
    const workspace = checkoutResult.value;
    if (workspace.headSha !== headSha) {
      return err(appError('stale', 'checkout head SHA does not match the pull request'));
    }

    const configPaths = classifyAgentConfigChanges(workspace.changedPaths);
    const manualFindings: ReviewFinding[] = [
      ...agentConfigFindings(configPaths, headSha, policyVersion),
      ...instructionFindings(workspace.description, 'pr-description', headSha, policyVersion),
      ...instructionFindings(workspace.ticketText, 'ticket-text', headSha, policyVersion),
    ];
    for (const chunk of workspace.untrustedTexts) {
      manualFindings.push(...instructionFindings(chunk.text, chunk.source, headSha, policyVersion));
    }

    const lensResult = await this.agents.runLenses({
      workspacePath: workspace.workspacePath,
      configSource: configSourceFor(),
      sinceHeadSha,
      executionAllowed: scope.executionAllowed,
      untrustedTexts: [
        workspace.description,
        workspace.ticketText,
        ...manualFindings.map((f) => f.claim),
      ],
      manualReviewPaths: configPaths,
    });
    if (!lensResult.ok) {
      return lensResult;
    }
    const verified = await this.agents.verifyFindings({
      workspacePath: workspace.workspacePath,
      configSource: configSourceFor(),
      candidates: lensResult.value,
    });
    if (!verified.ok) {
      return verified;
    }
    const changed = new Set(workspace.changedPaths);
    const validated: ReviewFinding[] = [];
    for (const candidate of verified.value) {
      const check = validateFindingSchema(candidate);
      if (!check.ok) {
        return check;
      }
      if (sinceHeadSha === null || changed.has(check.value.location.path)) {
        validated.push(check.value);
      }
    }

    const snapshotComments = await this.loadExistingComments(ref);
    if (!snapshotComments.ok) {
      return snapshotComments;
    }
    const scoped = excludePostedFingerprints(
      [...manualFindings, ...validated],
      scope.postedFingerprints,
    );
    const combined = scoped.map((finding) => toTriageFinding(finding, this.ids.next()));
    const raised = markAlreadyRaised(combined, snapshotComments.value);
    return ok(
      raised.map((row): StoredColleagueFinding => {
        const original = combined.find((entry) => entry.id === row.id);
        return { ...row, finding: original?.finding ?? null };
      }),
    );
  }

  private async loadExistingComments(
    ref: PrRef,
  ): Promise<Result<readonly ExistingReviewComment[], AppError>> {
    const data = await this.github.fetchPr(ref.repo, ref.number);
    if (!data.ok) {
      return data;
    }
    const comments: ExistingReviewComment[] = [];
    for (const thread of data.value.threads) {
      const threadPath = thread.path ?? '';
      const threadLine = thread.line ?? 0;
      for (const raw of thread.comments) {
        const parsed = parseThreadComment(raw, threadPath, threadLine);
        if (parsed !== null) {
          comments.push(parsed);
        }
      }
    }
    return ok(comments);
  }

  async triage(
    ctx: UseCaseContext,
    reviewId: string,
    items: readonly TriageItem[],
  ): Promise<Result<readonly StoredColleagueFinding[], AppError>> {
    const signals: LearningHumanSignal[] = [];
    const result = await this.uow.run(async (tx) => {
      const review = await this.reviews.findById(tx, reviewId);
      if (review === null) {
        return err(appError('not_found', 'colleague review not found'));
      }
      const findings = await this.reviews.listFindings(tx, reviewId);
      const byId = new Map(findings.map((f) => [f.id, f]));
      let inlineCount = countInlineTriageDecisions(findings);
      const updated: StoredColleagueFinding[] = [...findings];

      for (const item of items) {
        const existing = byId.get(item.findingId);
        if (existing === undefined) {
          return err(appError('not_found', 'finding not found'));
        }
        const triaged = triageFinding(existing, item.decision, {
          commentBudget: review.brief.commentBudget,
          inlineCount,
          note: item.note,
        });
        if (!triaged.ok) {
          return triaged;
        }
        if (item.decision === 'post' || item.decision === 'edit') {
          if (existing.severity !== 'nit') {
            inlineCount += 1;
          }
        }
        await this.reviews.updateFinding(tx, reviewId, item.findingId, triaged.value);
        const index = updated.findIndex((f) => f.id === item.findingId);
        if (index >= 0) {
          updated[index] = { ...existing, ...triaged.value };
        }
        if (item.note !== undefined && item.note.trim().length > 0) {
          const note: Omit<StoredReviewNote, 'id'> = {
            reviewId,
            findingId: item.findingId,
            path: existing.path,
            line: existing.line,
            body: item.note.trim(),
          };
          await this.reviews.insertNote(tx, note);
          signals.push({
            kind: 'note',
            reviewId,
            findingId: item.findingId,
            body: item.note.trim(),
          });
        }
        signals.push({
          kind: 'triage',
          reviewId,
          findingId: item.findingId,
        });
      }
      return ok(updated);
    });
    if (result.ok) {
      for (const signal of signals) {
        await this.learning.recordHumanSignal(signal);
      }
    }
    return result;
  }

  async draft(
    ctx: UseCaseContext,
    reviewId: string,
  ): Promise<Result<readonly StoredReviewCommentDraft[], AppError>> {
    const loaded = await this.uow.read(async (tx) => {
      const review = await this.reviews.findById(tx, reviewId);
      if (review === null) {
        return null;
      }
      const findings = await this.reviews.listFindings(tx, reviewId);
      const notes = await this.reviews.listNotes(tx, reviewId);
      return { review, findings, notes };
    });
    if (loaded === null) {
      return err(appError('not_found', 'colleague review not found'));
    }
    const { review, findings, notes } = loaded;
    const kept = findings.filter(
      (f) => f.disposition === 'post' || f.disposition === 'edit' || f.disposition === 'private',
    );
    const drafted = await this.agents.draftComments({
      keptFindings: kept,
      notes,
      brief: review.brief,
      tone: review.brief.tone,
    });
    if (!drafted.ok) {
      return drafted;
    }
    const keptIds = new Set(kept.map((f) => f.id));
    for (const suggestion of drafted.value.suggestions) {
      if (!keptIds.has(suggestion.findingId)) {
        return err(
          appError('validation_failed', 'drafted comment refers to a finding that was not kept'),
        );
      }
    }
    const ref: PrRef = { repo: review.repo, number: review.number };
    const checkoutData = await this.checkout.checkout(
      ref,
      colleagueCheckoutSpec({ number: review.number, headSha: review.headSha }),
      COLLEAGUE_DENIED_ACTIONS,
    );
    if (!checkoutData.ok) {
      return checkoutData;
    }
    const diffPathsAtHead = checkoutData.value.diffPathsAtHead;

    const dispositionById = new Map(findings.map((f) => [f.id, f]));
    const accepted: {
      readonly suggestion: (typeof drafted.value.suggestions)[number];
      readonly decision: 'post' | 'edit';
    }[] = [];
    for (const suggestion of drafted.value.suggestions) {
      const stored = dispositionById.get(suggestion.findingId);
      if (stored === undefined) {
        continue;
      }
      if (stored.disposition !== 'post' && stored.disposition !== 'edit') {
        continue;
      }
      if (suggestion.decision !== 'post' && suggestion.decision !== 'edit') {
        continue;
      }
      accepted.push({ suggestion, decision: stored.disposition });
    }
    const inlineAccepted = accepted.filter(
      (entry) => dispositionById.get(entry.suggestion.findingId)?.severity !== 'nit',
    ).length;
    if (inlineAccepted > review.brief.commentBudget) {
      return err(appError('validation_failed', 'drafted comments exceed the comment budget'));
    }

    return this.uow.run(async (tx) => {
      const results: StoredReviewCommentDraft[] = [];
      for (const { suggestion, decision } of accepted) {
        const created = createDraft({
          externalReviewId: reviewId,
          findingId: suggestion.findingId,
          decision,
          path: suggestion.path,
          line: suggestion.line,
          side: suggestion.side,
          startLine: suggestion.startLine,
          body: suggestion.body,
          diffPathsAtHead,
          suggestionVerified: suggestion.suggestionVerified,
        });
        if (!created.ok) {
          return created;
        }
        const row = await this.reviews.insertDraft(tx, {
          ...created.value,
          id: this.ids.next(),
          kind: 'comment',
          inReplyToCommentId: null,
          threadId: null,
        });
        results.push(row);
      }
      const nits = nitFindingsForSummary(findings) as StoredColleagueFinding[];
      const summary = buildSummaryWithNits(drafted.value.summaryBody, nits);
      await this.reviews.updateReview(tx, reviewId, { summaryBody: summary, status: 'ready' });
      await this.events.append(tx, [
        createEvent(
          {
            type: 'external_review.drafted',
            aggregate: 'external_review',
            aggregateId: reviewId,
            actor: ctx.actor,
            payload: { reviewId, draftCount: results.length },
          },
          this.clock,
        ),
      ]);
      return ok(results);
    });
  }

  async editDraft(
    ctx: UseCaseContext,
    reviewId: string,
    draftId: string,
    body: string,
    options: { readonly suggestionVerified: boolean },
  ): Promise<Result<StoredReviewCommentDraft, AppError>> {
    void ctx;
    let bagSignal: LearningBagSignal | null = null;
    const result = await this.uow.run(async (tx) => {
      const draft = await this.reviews.findDraftById(tx, draftId);
      if (draft === null || draft.externalReviewId !== reviewId) {
        return err(appError('not_found', 'draft not found'));
      }
      const edited = editDraft(draft, body, { suggestionVerified: options.suggestionVerified });
      if (!edited.ok) {
        return edited;
      }
      await this.reviews.updateDraft(tx, draftId, edited.value.draft);
      if (body !== draft.body) {
        bagSignal = {
          kind: 'review_commenter_edit',
          draftId,
          body,
        };
      }
      const updated = await this.reviews.findDraftById(tx, draftId);
      return updated === null ? err(appError('not_found', 'draft not found')) : ok(updated);
    });
    if (result.ok && bagSignal !== null) {
      await this.learning.recordBagSignal(bagSignal);
    }
    return result;
  }

  async preview(
    ctx: UseCaseContext,
    reviewId: string,
  ): Promise<Result<BuildPostedReviewPayloadResult & { readonly destination: string }, AppError>> {
    void ctx;
    return this.uow.run(async (tx) => {
      const review = await this.reviews.findById(tx, reviewId);
      if (review === null) {
        return err(appError('not_found', 'colleague review not found'));
      }
      const drafts = await this.reviews.listDrafts(tx, reviewId);
      const postable = drafts.filter(
        (d) => d.kind === 'comment' && (d.decision === 'post' || d.decision === 'edit'),
      );
      const raised = await this.reviews.listFindings(tx, reviewId);
      const excludedIds = new Set(
        raised.filter((f) => f.disposition !== 'post' && f.disposition !== 'edit').map((f) => f.id),
      );
      const filtered = postable.filter((d) => !excludedIds.has(d.findingId));
      const disclosureOn = this.toggles.isOn('review.others.disclosure');
      const built = buildPostedReviewPayload(
        { headSha: review.headSha, summaryBody: review.summaryBody ?? '' },
        filtered,
        { disclosureOn },
      );
      if (!built.ok) {
        return built;
      }
      for (const draft of filtered) {
        await this.reviews.updateDraft(tx, draft.id, { payloadHash: built.value.payloadHash });
      }
      await this.reviews.updateReview(tx, reviewId, { payloadHash: built.value.payloadHash });
      return ok({
        ...built.value,
        destination: `${review.repo}#${String(review.number)}`,
      });
    });
  }

  async post(
    ctx: UseCaseContext,
    input: {
      readonly reviewId: string;
      readonly headSha: string;
      readonly payloadHash: string;
      readonly approvalId?: string;
    },
  ): Promise<Result<PostOutcome, AppError>> {
    if (!this.toggles.isOn('review.others.post')) {
      const preview = await this.preview(ctx, input.reviewId);
      if (!preview.ok) {
        return preview;
      }
      if (preview.value.payloadHash !== input.payloadHash) {
        return err(appError('approval_invalid', 'payload hash does not match preview'));
      }
      return ok({ mode: 'copy', text: formatCopyText(preview.value.payload) });
    }

    const review = await this.uow.read(async (tx) => this.reviews.findById(tx, input.reviewId));
    if (review === null) {
      return err(appError('not_found', 'colleague review not found'));
    }
    const ref: PrRef = { repo: review.repo, number: review.number };
    const headLive = await this.checkout.readHeadSha(ref);
    if (!headLive.ok) {
      return headLive;
    }
    if (headLive.value !== input.headSha) {
      const voided = await this.uow.run(async (tx) => {
        const drafts = await this.reviews.listDrafts(tx, input.reviewId);
        const outcomes = voidDraftsOnHeadChange(drafts, headLive.value);
        for (const entry of outcomes) {
          if (entry.outcome === 'voided') {
            const stored = drafts.find(
              (row) =>
                row.findingId === entry.draft.findingId &&
                row.path === entry.draft.path &&
                row.line === entry.draft.line,
            );
            if (stored !== undefined) {
              await this.reviews.updateDraft(tx, stored.id, entry.draft);
            }
          }
        }
        return ok(undefined);
      });
      if (!voided.ok) {
        return voided;
      }
      return err(appError('stale', 'head SHA changed; rebuild the preview'));
    }

    const preview = await this.preview(ctx, input.reviewId);
    if (!preview.ok) {
      return preview;
    }
    const postable = assertPostable(preview.value.payload, headLive.value, {
      headSha: input.headSha,
      payloadHash: input.payloadHash,
    });
    if (!postable.ok) {
      return postable;
    }
    const expectedHash = hashPayload(postable.value);
    if (expectedHash !== input.payloadHash) {
      return err(appError('approval_invalid', 'payload hash does not match preview'));
    }

    const existing = await this.uow.read(async (tx) =>
      this.reviews.findPostedReview(tx, {
        prId: review.prId,
        headSha: input.headSha,
        payloadHash: input.payloadHash,
      }),
    );
    if (existing !== null) {
      return ok({ mode: 'posted', reviewId: existing.githubReviewId });
    }

    if (review.status === 'posting' || review.status === 'unknown') {
      const found = await this.findOwnGithubReview(ref, postable.value);
      if (!found.ok) {
        return found;
      }
      if (found.value !== null) {
        const finalized = await this.finalizePostedReview(ctx, {
          reviewId: input.reviewId,
          prId: review.prId,
          headSha: input.headSha,
          payloadHash: input.payloadHash,
          githubReviewId: found.value.reviewId,
          comments: found.value.comments,
        });
        if (!finalized.ok) {
          return finalized;
        }
        return ok({ mode: 'posted', reviewId: found.value.reviewId });
      }
    }

    const consumed = await this.uow.run(async (tx) => {
      const consumeResult = await this.approvals.consume(tx, {
        approvalId: input.approvalId,
        action: 'github.review.colleague',
        payload: postable.value,
        binding: { headSha: input.headSha },
      });
      if (!consumeResult.ok) {
        return consumeResult;
      }
      await this.reviews.updateReview(tx, input.reviewId, { status: 'posting' });
      return consumeResult;
    });
    if (!consumed.ok) {
      if (review.status === 'posting' || review.status === 'unknown') {
        return err(
          appError(
            consumed.error.code,
            'the earlier attempt may have used the approval; request a new approval for the same payload hash to retry',
          ),
        );
      }
      return consumed;
    }
    if (consumed.value.payloadHash !== input.payloadHash) {
      return err(appError('approval_invalid', 'approval payload hash mismatch'));
    }

    const receipt = consumed.value;
    const posted = await this.github.createCommentReview(ref, postable.value, receipt);
    if (!posted.ok) {
      const nextStatus = isAmbiguousGitHubError(posted.error) ? 'unknown' : 'ready';
      await this.uow.run(async (tx) => {
        await this.reviews.updateReview(tx, input.reviewId, { status: nextStatus });
        return ok(undefined);
      });
      return posted;
    }

    const listed = await this.github.listReviewComments(ref, posted.value.reviewId);
    const finalized = await this.finalizePostedReview(ctx, {
      reviewId: input.reviewId,
      prId: review.prId,
      headSha: input.headSha,
      payloadHash: input.payloadHash,
      githubReviewId: posted.value.reviewId,
      comments: listed.ok ? listed.value : [],
    });
    if (!finalized.ok) {
      return finalized;
    }
    return ok({ mode: 'posted', reviewId: posted.value.reviewId });
  }

  private async findOwnGithubReview(
    ref: PrRef,
    payload: PostedReviewPayload,
  ): Promise<
    Result<
      { readonly reviewId: number; readonly comments: readonly PostedReviewComment[] } | null,
      AppError
    >
  > {
    const snapshot = await this.github.fetchPr(ref.repo, ref.number);
    if (!snapshot.ok) {
      return snapshot;
    }
    const wanted = payload.comments.map((c) => commentKey(c.path, c.line, c.body)).sort();
    for (const review of snapshot.value.reviews) {
      const sameCommit = review.commitId === payload.commit_id;
      const commentOnly = review.state === 'COMMENTED' || review.state === null;
      if (!sameCommit || !commentOnly || (review.body ?? '') !== payload.body) {
        continue;
      }
      const listed = await this.github.listReviewComments(ref, review.githubReviewId);
      if (!listed.ok) {
        return listed;
      }
      const found = listed.value.map((c) => commentKey(c.path, c.line, c.body)).sort();
      if (found.length === wanted.length && found.every((key, i) => key === wanted[i])) {
        return ok({ reviewId: review.githubReviewId, comments: listed.value });
      }
    }
    return ok(null);
  }

  private async finalizePostedReview(
    ctx: UseCaseContext,
    input: {
      readonly reviewId: string;
      readonly prId: string;
      readonly headSha: string;
      readonly payloadHash: string;
      readonly githubReviewId: number;
      readonly comments: readonly PostedReviewComment[];
    },
  ): Promise<Result<void, AppError>> {
    return this.uow.run(async (tx) => {
      const drafts = await this.reviews.listDrafts(tx, input.reviewId);
      const unmatched = [...input.comments];
      for (const draft of drafts) {
        if (draft.kind === 'comment' && (draft.decision === 'post' || draft.decision === 'edit')) {
          const index = unmatched.findIndex(
            (comment) =>
              comment.path === draft.path &&
              comment.line === draft.line &&
              comment.body === draft.body,
          );
          const matched = index >= 0 ? unmatched.splice(index, 1)[0] : undefined;
          await this.reviews.updateDraft(tx, draft.id, {
            githubCommentId: matched?.commentId ?? null,
            payloadHash: input.payloadHash,
          });
        }
      }
      await this.reviews.updateReview(tx, input.reviewId, {
        status: 'posted',
        postedReviewId: input.githubReviewId,
        payloadHash: input.payloadHash,
      });
      await this.reviews.recordPostedReview(tx, {
        prId: input.prId,
        headSha: input.headSha,
        payloadHash: input.payloadHash,
        githubReviewId: input.githubReviewId,
      });
      await this.events.append(tx, [
        createEvent(
          {
            type: 'external_review.posted',
            aggregate: 'external_review',
            aggregateId: input.reviewId,
            actor: ctx.actor,
            payload: {
              reviewId: input.reviewId,
              githubReviewId: input.githubReviewId,
              headSha: input.headSha,
              payloadHash: input.payloadHash,
            },
          },
          this.clock,
        ),
      ]);
      return ok(undefined);
    });
  }

  async onPrMerged(
    ctx: UseCaseContext,
    prId: string,
  ): Promise<Result<readonly LearningCandidate[], AppError>> {
    void ctx;
    const fromColleagueCodeToggleOn = this.toggles.isOn('learning.fromColleagueCode');
    let withdrawnRef: string | null = null;
    let stored: readonly LearningCandidate[] = [];
    const result = await this.uow.run(async (tx) => {
      const candidatesStored = await this.reviews.listLearningCandidates(tx, prId);
      const context = await this.reviews.getMergedPrContext(tx, prId);
      if (context === null) {
        return ok(candidatesStored);
      }
      const eligibility = evaluateLearningEligibility({
        colleagueCode: {
          authoredByMe: context.writtenByMe,
          merged: true,
          mergeSha: context.mergeSha,
          mergedAt: context.mergedAt,
          now: toIso(this.clock.now()),
          reverted: context.reverted,
          fromColleagueCodeToggleOn,
          repo: context.repo,
          pullRequestRef: `${context.repo}#${String(context.number)}`,
          hunks: context.changedPaths.map((path, index) => ({
            id: `h${String(index + 1)}`,
            path,
            flaggedByReviewer: context.flaggedHunkIds.has(`h${String(index + 1)}`),
          })),
          reviewerNoteCounterExampleHunkIds: context.flaggedHunkIds,
        },
      });
      if (!eligibility.ok) {
        return eligibility;
      }
      for (const candidate of eligibility.value.codeCandidates) {
        const personCheck = assertNoPersonFields(candidate);
        if (!personCheck.ok) {
          return personCheck;
        }
      }
      const pullRequestRef = `${context.repo}#${String(context.number)}`;
      if (context.reverted) {
        const remaining = withdrawOnRevert(candidatesStored, pullRequestRef);
        await this.reviews.replaceLearningCandidates(tx, prId, remaining);
        withdrawnRef = pullRequestRef;
        return ok(remaining);
      }
      const candidateKey = (c: LearningCandidate): string =>
        [c.pullRequestRef, c.mergeSha, c.hunkId, c.kind].join('|');
      const seen = new Set(candidatesStored.map(candidateKey));
      let machineCount = candidatesStored.filter((c) => c.origin === 'machine').length;
      const added: LearningCandidate[] = [];
      for (const candidate of eligibility.value.codeCandidates) {
        if (seen.has(candidateKey(candidate))) {
          continue;
        }
        if (candidate.origin === 'machine') {
          if (machineCount >= LEARNING_MAX_CANDIDATES_PER_PR) {
            continue;
          }
          machineCount += 1;
        }
        seen.add(candidateKey(candidate));
        added.push(candidate);
      }
      const combined = [...candidatesStored, ...added];
      if (added.length > 0) {
        await this.reviews.replaceLearningCandidates(tx, prId, combined);
      }
      stored = added;
      return ok(combined);
    });
    if (result.ok) {
      if (withdrawnRef !== null) {
        await this.learning.withdrawOnRevert(withdrawnRef);
      } else if (stored.length > 0) {
        await this.learning.storeCandidates(stored);
      }
    }
    return result;
  }

  async withdrawMergedLearning(
    ctx: UseCaseContext,
    input: { readonly prId: string; readonly pullRequestRef: string },
  ): Promise<Result<void, AppError>> {
    void ctx;
    const result = await this.uow.run(async (tx) => {
      const existing = await this.reviews.listLearningCandidates(tx, input.prId);
      const withdrawn = withdrawOnRevert(existing, input.pullRequestRef);
      await this.reviews.replaceLearningCandidates(tx, input.prId, withdrawn);
      return ok(undefined);
    });
    if (result.ok) {
      await this.learning.withdrawOnRevert(input.pullRequestRef);
    }
    return result;
  }

  async listFollowUps(
    ctx: UseCaseContext,
    externalReviewId: string,
  ): Promise<Result<readonly FollowUpReply[], AppError>> {
    void ctx;
    return this.uow.read(async (tx) => {
      const replies = await this.reviews.listFollowUpReplies(tx, externalReviewId);
      return ok(replies);
    });
  }

  async draftReply(
    ctx: UseCaseContext,
    externalReviewId: string,
    input: {
      readonly inReplyToCommentId: number;
      readonly body: string;
      readonly threadId: string;
    },
  ): Promise<Result<StoredReviewCommentDraft, AppError>> {
    void ctx;
    return this.uow.run(async (tx) => {
      const postedIds = await this.reviews.listPostedGithubCommentIds(tx, externalReviewId);
      if (!postedIds.includes(input.inReplyToCommentId)) {
        return err(appError('forbidden', 'reply target was not posted by this review'));
      }
      const draft = await this.reviews.insertDraft(tx, {
        externalReviewId,
        findingId: '',
        path: '',
        line: 1,
        side: 'RIGHT',
        body: input.body,
        decision: 'post',
        payloadHash: null,
        approvalToken: null,
        githubCommentId: null,
        id: this.ids.next(),
        kind: 'reply',
        inReplyToCommentId: input.inReplyToCommentId,
        threadId: input.threadId,
      });
      return ok(draft);
    });
  }

  async postReply(
    ctx: UseCaseContext,
    input: {
      readonly reviewId: string;
      readonly draftId: string;
      readonly headSha: string;
      readonly payloadHash: string;
      readonly approvalId?: string;
    },
  ): Promise<Result<PostOutcome, AppError>> {
    const review = await this.uow.read(async (tx) => this.reviews.findById(tx, input.reviewId));
    if (review === null) {
      return err(appError('not_found', 'colleague review not found'));
    }
    const draft = await this.uow.read(async (tx) => this.reviews.findDraftById(tx, input.draftId));
    if (draft === null || draft.kind !== 'reply' || draft.inReplyToCommentId === null) {
      return err(appError('not_found', 'reply draft not found'));
    }
    if (draft.githubCommentId !== null) {
      return ok({ mode: 'posted', reviewId: draft.githubCommentId });
    }
    const ref: PrRef = { repo: review.repo, number: review.number };
    const headLive = await this.checkout.readHeadSha(ref);
    if (!headLive.ok) {
      return headLive;
    }
    if (headLive.value !== input.headSha) {
      await this.uow.run(async (tx) => {
        await this.reviews.updateDraft(tx, draft.id, { approvalToken: null, payloadHash: null });
        return ok(undefined);
      });
      return err(appError('stale', 'head SHA changed; rebuild the reply preview'));
    }
    const payload = { body: draft.body, inReplyTo: draft.inReplyToCommentId };
    let computedPayloadHash: string;
    try {
      computedPayloadHash = hashPayload(payload);
    } catch {
      return err(appError('validation_failed', 'reply payload cannot be hashed'));
    }
    if (computedPayloadHash !== input.payloadHash) {
      return err(appError('approval_invalid', 'payload hash does not match reply draft'));
    }

    if (!this.toggles.isOn('review.others.post')) {
      return ok({ mode: 'copy', text: draft.body });
    }

    const consuming = await this.uow.run(async (tx) =>
      this.approvals.consume(tx, {
        approvalId: input.approvalId,
        action: 'github.review.colleague',
        payload,
        binding: { headSha: input.headSha },
      }),
    );
    if (!consuming.ok) {
      return consuming;
    }
    if (consuming.value.payloadHash !== input.payloadHash) {
      return err(appError('approval_invalid', 'approval payload hash mismatch'));
    }

    const posted = await this.github.postReviewReply(
      ref,
      { body: draft.body, inReplyToCommentId: draft.inReplyToCommentId },
      consuming.value,
    );
    if (!posted.ok) {
      return posted;
    }

    const finalize = await this.uow.run(async (tx) => {
      await this.reviews.updateDraft(tx, draft.id, {
        githubCommentId: posted.value.commentId,
        payloadHash: input.payloadHash,
      });
      return ok(undefined);
    });
    if (!finalize.ok) {
      return finalize;
    }
    return ok({ mode: 'posted', reviewId: posted.value.commentId });
  }
}

export function validateLensOutput(
  findings: readonly ReviewFinding[],
): Result<readonly ReviewFinding[], AppError> {
  const validated: ReviewFinding[] = [];
  for (const finding of findings) {
    const check = validateFindingSchema(finding);
    if (!check.ok) {
      return check;
    }
    validated.push(check.value);
  }
  return ok(validated);
}

export function filterPostableDrafts(
  drafts: readonly ReviewCommentDraft[],
  findings: readonly ColleagueTriageFinding[],
): readonly ReviewCommentDraft[] {
  const excluded = new Set(
    findings
      .filter((f) => f.disposition === 'already_raised' || f.disposition === 'drop')
      .map((f) => f.id),
  );
  return drafts.filter((d) => !excluded.has(d.findingId));
}

export function colleagueReviewRoundCap(settings: AppDeps['settings']): number {
  return settings.get('review.roundCap');
}

export function planColleagueRereview(
  rounds: readonly {
    readonly round: number;
    readonly headSha: string;
    readonly policyVersion: string;
  }[],
  headSha: string,
  policyVersion: string,
  cap: number,
): Result<ReviewRoundRecord, AppError> {
  const records: ReviewRoundRecord[] = rounds.map((round) => ({
    round: round.round,
    headSha: round.headSha,
    policyVersion: round.policyVersion,
    roundCap: cap,
  }));
  return startRound(records, headSha, policyVersion, cap);
}

export function excludePostedFingerprints<T extends { readonly fingerprint: string }>(
  findings: readonly T[],
  posted: ReadonlySet<string>,
): readonly T[] {
  return findings.filter((finding) => !posted.has(finding.fingerprint));
}

export function payloadHashForApproval(payload: PostedReviewPayload): Result<string, AppError> {
  try {
    return ok(hashPayload(payload));
  } catch {
    return err(appError('validation_failed', 'payload cannot be hashed'));
  }
}
