// SPDX-License-Identifier: Apache-2.0
// Own-PR review pipeline: deterministic checks, lenses, verification and comment-only posting.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  COMMENT_CLASSES,
  REVIEW_DIMENSIONS,
  REVIEW_ROUND_CAP,
  applyVerifierVotes,
  bucketFindings,
  buildAcMatrix,
  computeFingerprint,
  dedupeByFingerprint,
  getDimension,
  isVerdictCurrent,
  markStaleOnNewCommit,
  planFollowUpRound,
  proposalTargetFor,
  runFlagChecks,
  startRound,
  verdictFromRound,
  type AcMatrix,
  type CriterionEvidence,
  type Finding,
  type FlagCheckReport,
  type ParsedDiff,
  type ParsedDiffFile,
  type ParsedDiffHunk,
  type ParsedDiffLine,
  type ReviewRoundRecord,
} from '@ambrosio/domain-reviews';
import {
  appError,
  createEvent,
  hashPayload,
  type AppError,
  type Result,
  err,
  ok,
} from '@ambrosio/kernel';
import type { ExplainerDocument, PostedReviewPayload, ReviewFinding } from '@ambrosio/schemas';
import { ReviewFinding as ReviewFindingSchema } from '@ambrosio/schemas';
import { Value } from '@sinclair/typebox/value';

import type { PrRef } from './ports/github';
import type {
  BagSignalInput,
  LensRequest,
  ReviewBundle,
  ReviewPorts,
  StoredFinding,
  StoredReview,
} from './ports/review-agents';

export type { ReviewBundle } from './ports/review-agents';
export type { ReviewPorts } from './ports/review-agents';
export {
  COMMENT_CLASSES,
  REVIEW_DIMENSIONS,
  proposalTargetFor,
  type CommentClass,
} from '@ambrosio/domain-reviews';
export { planFollowUpRound, groupByBugClass, markStaleOnNewCommit } from '@ambrosio/domain-reviews';

/** PR title must look like `[PROJ-123] Short summary`. */
export const TITLE_FORMAT_PATTERN = /^\[[A-Z][A-Z0-9]*-\d+\]\s+.+$/u;

/** Default chosen: advisory tiers set parallel lens count and whether the explainer is mandatory. */
export const RISK_TIER_LENS_COUNTS = {
  trivial: { lensCount: 2, explainerMandatory: false },
  small: { lensCount: 4, explainerMandatory: false },
  non_trivial: { lensCount: 8, explainerMandatory: true },
  large: { lensCount: 12, explainerMandatory: true },
} as const;

export type RiskTier = keyof typeof RISK_TIER_LENS_COUNTS;

export const NON_TRIVIAL_RISK_TIER: RiskTier = 'non_trivial';

const RISK_TIER_ORDER: readonly RiskTier[] = ['trivial', 'small', 'non_trivial', 'large'];

function isAtLeastNonTrivial(tier: RiskTier): boolean {
  return RISK_TIER_ORDER.indexOf(tier) >= RISK_TIER_ORDER.indexOf(NON_TRIVIAL_RISK_TIER);
}

/** Default chosen: diff line budget before the tier shifts upward. */
export const DIFF_LINE_LARGE_THRESHOLD = 800;

/** Default chosen: diff line budget for the smallest tier. */
export const DIFF_LINE_SMALL_THRESHOLD = 120;

/** Default chosen: file count that marks a large change. */
export const CHANGED_FILE_LARGE_THRESHOLD = 25;

/** Default chosen: paths that always raise the advisory tier. */
export const SENSITIVE_PATH_GLOBS = [
  '**/migrations/**',
  '**/.env*',
  '**/secrets/**',
  '**/auth/**',
] as const;

/** Default chosen: dependency manifest filenames to scan deterministically. */
export const DEPENDENCY_MANIFEST_FILES = [
  'package.json',
  'pnpm-lock.yaml',
  'go.mod',
  'Cargo.toml',
  'requirements.txt',
] as const;

/** Default chosen: test filename anti-pattern for mocked boundaries under test. */
export const TEST_MOCK_ANTI_PATTERN = /(mock|stub|fake).*(repository|adapter|port|client)/iu;

/** Default chosen: required PR body section headings. */
export const PR_TEMPLATE_SECTIONS = ['## Summary', '## Test plan', '## Agent Summary'] as const;

/** Default chosen: body text for comment-only GitHub reviews. */
export const POSTED_REVIEW_BODY = 'Ambrosio review comments';

export type StartReviewInput = {
  readonly prId: string;
  readonly reviewerPolicyBundleHash: string;
  readonly reviewerBrainWatermark: string;
  readonly mode?: 'standard' | 'preflight';
};

export type StartReviewResult = {
  readonly review: StoredReview;
  readonly findings: readonly StoredFinding[];
  readonly disagreements: readonly {
    readonly ruleId: string;
    readonly writer: string;
    readonly reviewer: string;
  }[];
  readonly buckets: ReturnType<typeof bucketFindings>;
  readonly failedDimensions: readonly string[];
};

export type RecordVerdictInput = {
  readonly findingId: string;
  readonly verdict: Finding['humanVerdict'] extends infer V ? Exclude<V, null> : never;
  readonly reason?: string;
  readonly headSha: string;
};

export type PostReviewInput = {
  readonly reviewId: string;
  readonly findingIds: readonly string[];
  readonly headSha: string;
  readonly approvalId?: string;
};

export type PolicyRuleDisagreement = {
  readonly ruleId: string;
  readonly writer: string;
  readonly reviewer: string;
};

function parseHunkLines(rawLines: readonly string[]): ParsedDiffHunk {
  const lines: ParsedDiffLine[] = [];
  for (const line of rawLines) {
    if (line.startsWith('+++') || line.startsWith('---')) {
      continue;
    }
    if (line.startsWith('+')) {
      lines.push({ kind: 'add', text: line.slice(1) });
      continue;
    }
    if (line.startsWith('-')) {
      lines.push({ kind: 'del', text: line.slice(1) });
      continue;
    }
    if (line.startsWith(' ') || line.startsWith('\\')) {
      lines.push({ kind: 'context', text: line.slice(1) });
    }
  }
  return { lines };
}

function pathFromGitDiffHeader(header: string): {
  readonly oldPath: string;
  readonly newPath: string;
} {
  const match = /^diff --git a\/(.+?) b\/(.+)$/u.exec(header);
  if (match === null) {
    return { oldPath: '', newPath: '' };
  }
  return { oldPath: match[1] ?? '', newPath: match[2] ?? '' };
}

function parseUnifiedDiffForReview(diffText: string, changedPaths: readonly string[]): ParsedDiff {
  const normalized = diffText.replace(/\r\n/g, '\n');
  if (!normalized.includes('diff --git ')) {
    const hunk = parseHunkLines(normalized.split('\n'));
    return {
      files: changedPaths.map((path) => ({
        path,
        status: 'modified' as const,
        hunks: hunk.lines.length > 0 ? [hunk] : [],
      })),
    };
  }

  const rawLines = normalized.split('\n');
  const files: ParsedDiffFile[] = [];
  let index = 0;
  while (index < rawLines.length) {
    const line = rawLines[index] ?? '';
    if (!line.startsWith('diff --git ')) {
      index += 1;
      continue;
    }
    let { oldPath, newPath } = pathFromGitDiffHeader(line);
    index += 1;
    let renamed = false;
    let newFile = false;
    let deletedFile = false;
    const hunks: ParsedDiffHunk[] = [];
    hunkLoop: while (index < rawLines.length) {
      const current = rawLines[index] ?? '';
      if (current.startsWith('diff --git ')) {
        break;
      }
      if (current.startsWith('rename from ')) {
        oldPath = current.slice('rename from '.length);
        index += 1;
        continue;
      }
      if (current.startsWith('rename to ')) {
        newPath = current.slice('rename to '.length);
        renamed = true;
        index += 1;
        continue;
      }
      if (current.startsWith('new file mode ')) {
        newFile = true;
        index += 1;
        continue;
      }
      if (current.startsWith('deleted file mode ')) {
        deletedFile = true;
        index += 1;
        continue;
      }
      if (current.startsWith('@@')) {
        index += 1;
        const hunkLines: string[] = [];
        while (index < rawLines.length) {
          const hunkLine = rawLines[index] ?? '';
          if (hunkLine.startsWith('@@') || hunkLine.startsWith('diff --git ')) {
            break hunkLoop;
          }
          hunkLines.push(hunkLine);
          index += 1;
        }
        hunks.push(parseHunkLines(hunkLines));
        continue;
      }
      index += 1;
    }
    const path = newPath.length > 0 ? newPath : oldPath;
    if (path.length === 0) {
      continue;
    }
    const status: ParsedDiffFile['status'] = renamed
      ? 'renamed'
      : newFile
        ? 'added'
        : deletedFile
          ? 'deleted'
          : 'modified';
    files.push({
      path,
      ...(renamed ? { oldPath } : {}),
      status,
      hunks,
    });
  }
  if (files.length === 0) {
    const hunk = parseHunkLines(normalized.split('\n'));
    return {
      files: changedPaths.map((path) => ({
        path,
        status: 'modified' as const,
        hunks: hunk.lines.length > 0 ? [hunk] : [],
      })),
    };
  }
  return { files };
}

function planArtifactRefs(bundle: ReviewBundle): readonly string[] {
  return bundle.runManifest
    .filter((entry) => entry.kind === 'plan')
    .map((entry) => `${entry.kind}:${entry.ref}`);
}

function acEvidenceFromChangedPaths(
  criteria: ReviewBundle['acceptanceCriteria'],
  changedPaths: readonly string[],
): readonly CriterionEvidence[] {
  const testPaths = changedPaths.filter(
    (path) => path.endsWith('.test.ts') || path.endsWith('.spec.ts'),
  );
  const srcPaths = changedPaths.filter((path) => !testPaths.includes(path));
  return criteria.map((criterion) => {
    const paths = [...new Set([...srcPaths, ...testPaths])];
    if (paths.length === 0) {
      return { criterionId: criterion.id, paths: [], status: 'missing' as const };
    }
    const status =
      testPaths.length > 0 && srcPaths.length > 0 ? ('covered' as const) : ('partial' as const);
    return { criterionId: criterion.id, paths, status };
  });
}

type DeterministicCheckResult = {
  readonly issues: readonly string[];
  readonly acMatrix: AcMatrix;
  readonly flagReport: FlagCheckReport;
};

function findingsFromDeterministicChecks(
  bundle: ReviewBundle,
  checks: DeterministicCheckResult,
  round: number,
): Finding[] {
  const out: Finding[] = [];
  const push = (input: {
    readonly dimension: ReviewFinding['dimension'];
    readonly class: string;
    readonly path: string;
    readonly claim: string;
    readonly severity: ReviewFinding['severity'];
  }): void => {
    out.push({
      fingerprint: computeFingerprint({
        dimension: input.dimension,
        path: input.path,
        class: input.class,
      }),
      round,
      headSha: bundle.headSha,
      policyVersion: bundle.policyVersion,
      dimension: input.dimension,
      severity: input.severity,
      class: input.class,
      location: { path: input.path, startLine: 1, endLine: 1 },
      claim: input.claim,
      scenario: input.claim,
      references: [],
      status: 'verified',
      humanVerdict: null,
      verifier: { votes: 1, agree: 1, checkedBy: ['deterministic'] },
    });
  };

  for (const issue of checks.issues) {
    if (issue === 'ci_not_passing') {
      push({
        dimension: 'policy-compliance',
        class: 'ci-failing',
        path: bundle.changedPaths[0] ?? 'pr',
        claim: 'CI is not passing for this pull request',
        severity: 'important',
      });
      continue;
    }
    if (issue === 'title_format') {
      push({
        dimension: 'docs-sync',
        class: 'title-format',
        path: 'pull-request',
        claim: 'PR title does not match the required ticket format',
        severity: 'important',
      });
    }
  }

  for (const row of checks.acMatrix.rows) {
    if (row.status === 'covered') {
      continue;
    }
    push({
      dimension: 'ticket-conformance',
      class: row.status === 'missing' ? 'ac-missing' : 'ac-partial',
      path: row.evidencePaths[0] ?? bundle.changedPaths[0] ?? 'diff',
      claim: `Acceptance criterion ${row.criterion.id} is ${row.status}`,
      severity: 'important',
    });
  }

  for (const result of checks.flagReport.results) {
    if (result.status !== 'fail') {
      continue;
    }
    const evidencePath = result.evidence[0]?.path ?? bundle.changedPaths[0] ?? 'diff';
    push({
      dimension: 'rollout-flags',
      class: `flag-${result.check}`,
      path: evidencePath,
      claim: result.message,
      severity: 'important',
    });
  }

  for (const path of checks.acMatrix.outOfScopeChanges) {
    push({
      dimension: 'ticket-conformance',
      class: 'out-of-scope',
      path,
      claim: `Changed path is not mapped to any acceptance criterion: ${path}`,
      severity: 'nit',
    });
  }

  return out;
}

function manifestRefSet(
  manifest: readonly { readonly kind: string; readonly ref: string }[],
): Set<string> {
  return new Set(manifest.map((entry) => `${entry.kind}:${entry.ref}`));
}

function referenceResolves(
  reference: { readonly kind: string; readonly ref: string },
  manifest: Set<string>,
): boolean {
  return manifest.has(`${reference.kind}:${reference.ref}`);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function globToRegExp(glob: string): RegExp {
  let pattern = '^';
  for (let index = 0; index < glob.length; index += 1) {
    const character = glob[index];
    if (character === undefined) {
      break;
    }
    if (character === '*') {
      const next = glob[index + 1];
      if (next === '*') {
        const slash = glob[index + 2];
        if (slash === '/') {
          pattern += '(?:.*/)?';
          index += 2;
        } else {
          pattern += '.*';
          index += 1;
        }
      } else {
        pattern += '[^/]*';
      }
      continue;
    }
    if (character === '?') {
      pattern += '[^/]';
      continue;
    }
    pattern += escapeRegExp(character);
  }
  pattern += '$';
  return new RegExp(pattern);
}

function matchesPathGlob(path: string, glob: string): boolean {
  return globToRegExp(glob).test(path);
}

function baseRiskTier(bundle: ReviewBundle): RiskTier {
  const sensitive = bundle.changedPaths.some((path) =>
    SENSITIVE_PATH_GLOBS.some((pattern) => matchesPathGlob(path, pattern)),
  );
  if (
    bundle.diffLineCount >= DIFF_LINE_LARGE_THRESHOLD ||
    bundle.changedPaths.length >= CHANGED_FILE_LARGE_THRESHOLD
  ) {
    return 'large';
  }
  if (sensitive || bundle.diffLineCount >= DIFF_LINE_SMALL_THRESHOLD) {
    return 'non_trivial';
  }
  if (bundle.diffLineCount <= 40 && bundle.changedPaths.length <= 3) {
    return 'trivial';
  }
  return 'small';
}

function computeRiskTier(bundle: ReviewBundle, deterministicIssueCount: number): RiskTier {
  let tier = baseRiskTier(bundle);
  if (deterministicIssueCount > 0 && tier === 'trivial') {
    tier = 'small';
  }
  if (deterministicIssueCount > 2 && tier === 'small') {
    tier = 'non_trivial';
  }
  return tier;
}

function selectLensDimensions(tier: RiskTier): readonly ReviewFinding['dimension'][] {
  const count = RISK_TIER_LENS_COUNTS[tier].lensCount;
  const lensKeys = REVIEW_DIMENSIONS.filter((entry) => {
    return entry.checker === 'lens' || entry.checker === 'both';
  }).map((entry) => entry.key);
  return lensKeys.slice(0, count);
}

function comparePolicyDisagreements(bundle: ReviewBundle): readonly PolicyRuleDisagreement[] {
  const reviewerByRule = new Map(
    bundle.reviewerRuleVerdicts.map((entry) => [entry.ruleId, entry.verdict] as const),
  );
  const out: PolicyRuleDisagreement[] = [];
  for (const writer of bundle.writerSelfAssessment) {
    const reviewer = reviewerByRule.get(writer.ruleId);
    if (reviewer === undefined) {
      continue;
    }
    if (writer.verdict !== reviewer) {
      out.push({ ruleId: writer.ruleId, writer: writer.verdict, reviewer });
    }
  }
  return out.sort((left, right) => left.ruleId.localeCompare(right.ruleId));
}

function runDeterministicChecks(
  bundle: ReviewBundle,
  parsedDiff: ParsedDiff,
): DeterministicCheckResult {
  const issues: string[] = [];
  if (bundle.ciState.state !== 'passing') {
    issues.push('ci_not_passing');
  }
  if (!TITLE_FORMAT_PATTERN.test(bundle.title)) {
    issues.push('title_format');
  }
  for (const section of PR_TEMPLATE_SECTIONS) {
    if (!bundle.prBody.includes(section)) {
      issues.push(`missing_section:${section}`);
    }
  }
  if (bundle.diffLineCount > DIFF_LINE_LARGE_THRESHOLD) {
    issues.push('diff_too_large');
  }
  for (const path of bundle.changedPaths) {
    for (const pattern of SENSITIVE_PATH_GLOBS) {
      if (matchesPathGlob(path, pattern)) {
        issues.push(`sensitive_path:${path}`);
      }
    }
    if (path.endsWith('.test.ts') && TEST_MOCK_ANTI_PATTERN.test(bundle.diffText)) {
      issues.push(`test_anti_pattern:${path}`);
    }
    if (DEPENDENCY_MANIFEST_FILES.some((name) => path.endsWith(name))) {
      issues.push(`dependency_file:${path}`);
    }
  }

  const evidence = acEvidenceFromChangedPaths(bundle.acceptanceCriteria, bundle.changedPaths);
  const acMatrix = buildAcMatrix(bundle.acceptanceCriteria, evidence, bundle.changedPaths);
  for (const row of acMatrix.rows) {
    if (row.status === 'missing') {
      issues.push(`ac_missing:${row.criterion.id}`);
    } else if (row.status === 'partial') {
      issues.push(`ac_partial:${row.criterion.id}`);
    }
  }

  const flagReport = runFlagChecks(parsedDiff, undefined, { prBody: bundle.prBody });
  for (const result of flagReport.results) {
    if (result.status === 'fail') {
      issues.push(`flag_fail:${result.check}`);
    }
  }

  return { issues, acMatrix, flagReport };
}

function toRoundRecords(reviews: readonly StoredReview[]): readonly ReviewRoundRecord[] {
  return reviews.map((review) => ({
    round: review.round,
    headSha: review.headSha,
    policyVersion: review.policyVersion,
    roundCap: review.roundCap,
  }));
}

function prRefFromBundle(bundle: ReviewBundle): PrRef {
  return { repo: bundle.repo, number: bundle.number };
}

export class ReviewService {
  private readonly clock: AppDeps['clock'];
  private readonly ids: AppDeps['ids'];
  private readonly uow: AppDeps['uow'];
  private readonly events: AppDeps['events'];
  private readonly toggles: AppDeps['toggles'];
  private readonly logger: AppDeps['logger'];
  private readonly ports: ReviewPorts;

  constructor(deps: AppDeps, ports: ReviewPorts) {
    this.clock = deps.clock;
    this.ids = deps.ids;
    this.uow = deps.uow;
    this.events = deps.events;
    this.toggles = deps.toggles;
    this.logger = deps.logger;
    this.ports = ports;
  }

  async startReview(
    ctx: UseCaseContext,
    input: StartReviewInput,
  ): Promise<Result<StartReviewResult, AppError>> {
    return this.uow.run(async (tx) => {
      const writer = await this.ports.bundles.loadWriterStep(tx, input.prId);
      if (
        writer.policyBundleHash !== input.reviewerPolicyBundleHash ||
        writer.brainWatermark !== input.reviewerBrainWatermark
      ) {
        return err(appError('invariant_violated', 'writer and reviewer policy bundle mismatch'));
      }

      const bundle = await this.ports.bundles.loadBundle(tx, input.prId);
      const parsedDiff = parseUnifiedDiffForReview(bundle.diffText, bundle.changedPaths);
      const deterministic = runDeterministicChecks(bundle, parsedDiff);
      const riskTier = computeRiskTier(bundle, deterministic.issues.length);
      const mode = input.mode ?? 'standard';

      if (mode === 'preflight' && isAtLeastNonTrivial(riskTier)) {
        const design = await this.ports.agents.designReview({
          headSha: bundle.headSha,
          policyVersion: bundle.policyVersion,
          changedPaths: bundle.changedPaths,
          riskTier,
        });
        if (!design.ok) {
          return design;
        }
      }

      const priorRounds = await this.ports.reviews.listRounds(tx, input.prId);
      const roundStarted = startRound(
        toRoundRecords(priorRounds),
        bundle.headSha,
        bundle.policyVersion,
        REVIEW_ROUND_CAP,
      );
      if (!roundStarted.ok) {
        return roundStarted;
      }
      const roundNumber = roundStarted.value.round;

      const isFollowUpRound = priorRounds.length > 0;
      let diffText = bundle.diffText;
      let postedFingerprints: ReadonlySet<string> = new Set();

      if (isFollowUpRound) {
        const previousRound = priorRounds[priorRounds.length - 1];
        if (previousRound) {
          diffText = await this.ports.bundles.loadRangeDiff(
            tx,
            input.prId,
            previousRound.headSha,
            bundle.headSha,
          );

          const allPriorFindings = await Promise.all(
            priorRounds.map((round) => this.ports.reviews.listFindings(tx, round.id)),
          );
          const posted = allPriorFindings.flat().filter((finding) => finding.posted);
          postedFingerprints = new Set(posted.map((finding) => finding.finding.fingerprint));
        }
      }

      const selected = selectLensDimensions(riskTier);
      const manifest = manifestRefSet(bundle.runManifest);
      const disagreements = comparePolicyDisagreements(bundle);
      const lensRequests: LensRequest[] = selected.map((dimension) => ({
        dimension,
        headSha: bundle.headSha,
        policyVersion: bundle.policyVersion,
        policyBundleHash: input.reviewerPolicyBundleHash,
        brainWatermark: input.reviewerBrainWatermark,
        diff: diffText,
        ticketSpec: bundle.ticketSpec,
        planArtifactRefs: planArtifactRefs(bundle),
        prBody: bundle.prBody,
        ciState: bundle.ciState,
        contextManifest: bundle.runManifest.map((entry) => `${entry.kind}:${entry.ref}`),
        readOnly: true,
      }));

      const settled = await Promise.allSettled(
        lensRequests.map((request) => this.ports.agents.runLens(request)),
      );

      const failedDimensions: string[] = [];
      const candidates: Finding[] = [];

      for (let index = 0; index < settled.length; index += 1) {
        const dimension = selected[index] ?? 'correctness';
        const outcome = settled[index];
        if (outcome === undefined) {
          failedDimensions.push(dimension);
          continue;
        }
        if (outcome.status === 'rejected') {
          failedDimensions.push(dimension);
          continue;
        }
        const lensResult = outcome.value;
        if (!lensResult.ok) {
          failedDimensions.push(dimension);
          if (lensResult.error.code === 'schema_mismatch') {
            this.logger.warn('lens returned schema_mismatch', { dimension });
          }
          continue;
        }
        const accepted: Finding[] = [];
        let lensValid = true;
        for (const raw of lensResult.value) {
          if (!Value.Check(ReviewFindingSchema, raw)) {
            this.logger.warn('lens returned an invalid finding shape', { dimension });
            lensValid = false;
            break;
          }
          const unresolved = raw.references.filter(
            (reference) => !referenceResolves(reference, manifest),
          );
          if (unresolved.length > 0 || raw.references.length === 0) {
            this.logger.warn('discarding finding without fully resolvable references', {
              dimension,
              refs: unresolved.map((reference) => reference.ref),
            });
            continue;
          }
          accepted.push(raw);
        }
        if (!lensValid) {
          failedDimensions.push(dimension);
          continue;
        }
        candidates.push(...accepted);
      }

      const verified: Finding[] = [];
      for (const candidate of candidates) {
        const dimensionMeta = getDimension(candidate.dimension);
        const rubricRequiresStyle =
          dimensionMeta.ok && dimensionMeta.value.key === 'conventions-taste';
        const votes = await this.ports.agents.verify(candidate, bundle);
        if (!votes.ok) {
          this.logger.warn('verifier failed for candidate finding', {
            dimension: candidate.dimension,
            code: votes.error.code,
          });
          failedDimensions.push(candidate.dimension);
          continue;
        }
        const applied = applyVerifierVotes(
          candidate,
          {
            votes: votes.value.votes,
            agree: votes.value.agree,
            checkedBy: [...votes.value.checkedBy],
          },
          { rubricRequiresStyle },
        );
        if (applied.ok) {
          verified.push(applied.value);
        }
      }

      const deterministicFindings = findingsFromDeterministicChecks(
        bundle,
        deterministic,
        roundNumber,
      );
      const deduped = dedupeByFingerprint([...verified, ...deterministicFindings]);

      let finalFindings = deduped;

      if (isFollowUpRound && priorRounds.length > 0) {
        const previousRound = priorRounds[priorRounds.length - 1];
        if (previousRound) {
          const followUpPlan = planFollowUpRound(
            {
              round: previousRound.round,
              headSha: previousRound.headSha,
              policyVersion: previousRound.policyVersion,
              roundCap: previousRound.roundCap,
            },
            bundle.headSha,
            deduped,
            postedFingerprints,
          );
          finalFindings = followUpPlan.findings;
        }
      }

      const buckets = bucketFindings(finalFindings);

      const explainRequired = RISK_TIER_LENS_COUNTS[riskTier].explainerMandatory;
      let walkthrough: ExplainerDocument | null = null;
      if (explainRequired || finalFindings.length > 0) {
        const explained = await this.ports.agents.explain(bundle, finalFindings);
        if (!explained.ok) {
          return explained;
        }
        walkthrough = explained.value;
      }

      const status: StoredReview['status'] = failedDimensions.length > 0 ? 'partial' : 'complete';

      const storedReview = await this.ports.reviews.insertReview(tx, {
        prId: input.prId,
        round: roundNumber,
        headSha: bundle.headSha,
        policyVersion: bundle.policyVersion,
        riskTier,
        mode,
        status,
        roundCap: REVIEW_ROUND_CAP,
        walkthrough,
        githubPostState: 'local',
      });

      const storedFindings: StoredFinding[] = [];
      for (const finding of finalFindings) {
        const stored = await this.ports.reviews.insertFinding(tx, {
          reviewId: storedReview.id,
          finding,
          humanVerdict: null,
          verdictReason: null,
          posted: false,
        });
        storedFindings.push(stored);
      }

      await this.events.append(tx, [
        createEvent(
          {
            type: 'review.completed',
            aggregate: 'review',
            aggregateId: storedReview.id,
            actor: ctx.actor,
            payload: {
              prId: input.prId,
              headSha: bundle.headSha,
              status,
              failedDimensions,
              deterministicIssues: deterministic.issues,
            },
          },
          this.clock,
        ),
      ]);

      const orderedDisagreements = [...disagreements];
      return ok({
        review: storedReview,
        findings: storedFindings,
        disagreements: orderedDisagreements,
        buckets,
        failedDimensions,
      });
    });
  }

  async recordVerdict(
    ctx: UseCaseContext,
    input: RecordVerdictInput,
  ): Promise<Result<StoredFinding, AppError>> {
    return this.uow.run(async (tx) => {
      const row = await this.ports.reviews.findFinding(tx, input.findingId);
      if (row === null) {
        return err(appError('not_found', 'finding not found'));
      }
      const review = await this.ports.reviews.findReview(tx, row.reviewId);
      if (review === null) {
        return err(appError('not_found', 'review not found'));
      }

      const bundle = await this.ports.bundles.loadBundle(tx, review.prId);
      if (
        input.headSha !== bundle.headSha ||
        bundle.policyVersion !== review.policyVersion ||
        row.finding.status === 'stale' ||
        row.finding.headSha !== bundle.headSha ||
        row.finding.policyVersion !== bundle.policyVersion
      ) {
        return err(appError('stale', 'finding verdict is stale'));
      }

      const verdict = verdictFromRound({
        round: review.round,
        headSha: review.headSha,
        policyVersion: review.policyVersion,
        roundCap: review.roundCap,
      });
      if (!isVerdictCurrent(verdict, bundle.headSha, bundle.policyVersion)) {
        return err(appError('stale', 'finding verdict is stale'));
      }

      const base = row.finding;
      const updatedFinding: ReviewFinding =
        base.status === 'verified' || base.status === 'dropped'
          ? { ...base, humanVerdict: input.verdict }
          : {
              ...base,
              status: 'verified',
              humanVerdict: input.verdict,
              verifier: base.verifier ?? ({ votes: 1, agree: 1, checkedBy: ['cockpit'] } as const),
            };

      await this.ports.reviews.updateFinding(tx, input.findingId, {
        finding: updatedFinding,
        humanVerdict: input.verdict,
        verdictReason: input.reason ?? null,
      });

      await this.events.append(tx, [
        createEvent(
          {
            type: 'finding.verdict',
            aggregate: 'finding',
            aggregateId: input.findingId,
            actor: ctx.actor,
            payload: {
              reviewId: review.id,
              verdict: input.verdict,
              headSha: input.headSha,
            },
          },
          this.clock,
        ),
      ]);

      const signal: BagSignalInput = {
        kind: 'verdict',
        reviewId: review.id,
        findingId: input.findingId,
        verdict: input.verdict,
      };
      await this.ports.signals.record(signal);

      if (input.verdict === 'false_positive') {
        await this.ports.signals.record({
          kind: 'note',
          reviewId: review.id,
          body: 'reviewer evaluation case',
        });
      }

      const refreshed = await this.ports.reviews.findFinding(tx, input.findingId);
      if (refreshed === null) {
        return err(appError('not_found', 'finding not found after update'));
      }
      return ok(refreshed);
    });
  }

  async syncHeadSha(
    _ctx: UseCaseContext,
    reviewId: string,
    newHeadSha: string,
  ): Promise<Result<readonly StoredFinding[], AppError>> {
    return this.uow.run(async (tx) => {
      const review = await this.ports.reviews.findReview(tx, reviewId);
      if (review === null) {
        return err(appError('not_found', 'review not found'));
      }
      const findings = await this.ports.reviews.listFindings(tx, reviewId);
      const staleFindings = markStaleOnNewCommit(
        findings.map((row) => row.finding),
        newHeadSha,
      );
      for (let index = 0; index < findings.length; index += 1) {
        const row = findings[index];
        const stale = staleFindings[index];
        if (row === undefined || stale === undefined) {
          continue;
        }
        if (stale.status !== row.finding.status) {
          await this.ports.reviews.updateFinding(tx, row.id, { finding: stale });
        }
      }
      const updated = await this.ports.reviews.listFindings(tx, reviewId);
      return ok(updated);
    });
  }

  async addInstruction(
    ctx: UseCaseContext,
    reviewId: string,
    body: string,
  ): Promise<
    Result<
      {
        readonly instructionId: string;
        readonly stepId: string | null;
        readonly proposalTarget: ReturnType<typeof proposalTargetFor>;
      },
      AppError
    >
  > {
    return this.uow.run(async (tx) => {
      const review = await this.ports.reviews.findReview(tx, reviewId);
      if (review === null) {
        return err(appError('not_found', 'review not found'));
      }

      const bundle = await this.ports.bundles.loadBundle(tx, review.prId);

      const classified = await this.ports.agents.classifyComment(body);
      if (!classified.ok) {
        return classified;
      }

      if (!COMMENT_CLASSES.includes(classified.value)) {
        return err(appError('validation_failed', 'unknown comment class'));
      }

      const siblingReviews = await this.ports.reviews.listRounds(tx, review.prId);
      const priorInstructions: ReviewRoundRecord[] = [];
      for (const sibling of siblingReviews) {
        const rows = await this.ports.reviews.listInstructions(tx, sibling.id);
        const completedInstructions = rows.filter((row) => row.fixerStepId !== null);
        for (let index = 0; index < completedInstructions.length; index += 1) {
          priorInstructions.push({
            round: priorInstructions.length + 1,
            headSha: sibling.headSha,
            policyVersion: sibling.policyVersion,
            roundCap: sibling.roundCap,
          });
        }
      }
      const roundStarted = startRound(
        priorInstructions,
        review.headSha,
        review.policyVersion,
        review.roundCap,
      );
      if (!roundStarted.ok) {
        return roundStarted;
      }

      const proposalTarget = proposalTargetFor(classified.value, { prNumber: bundle.number });

      const instruction = await this.ports.reviews.insertInstruction(tx, {
        reviewId,
        body,
        classification: classified.value,
        fixerStepId: null,
      });

      const launched = await this.ports.fixer.startFixerStep(tx, {
        reviewId,
        instructionId: instruction.id,
        body,
        round: roundStarted.value.round,
      });
      if (!launched.ok) {
        return launched;
      }

      await this.ports.reviews.updateInstruction(tx, instruction.id, {
        fixerStepId: launched.value.stepId,
      });

      await this.ports.signals.record({
        kind: 'instruction',
        reviewId,
        instructionId: instruction.id,
        classification: classified.value,
      });

      return ok({
        instructionId: instruction.id,
        stepId: launched.value.stepId,
        proposalTarget,
      });
    });
  }

  async postReview(
    ctx: UseCaseContext,
    input: PostReviewInput,
  ): Promise<Result<{ readonly state: string }, AppError>> {
    void ctx;
    if (!this.toggles.isOn('github.posting.enabled')) {
      return err(appError('toggle_off', 'github posting is disabled'));
    }

    const approvalId = input.approvalId;
    if (approvalId === undefined) {
      return err(appError('approval_required', 'github.review.own approval is required'));
    }

    const prepared = await this.uow.read(async (tx) => {
      const review = await this.ports.reviews.findReview(tx, input.reviewId);
      if (review === null) {
        return err(appError('not_found', 'review not found'));
      }
      if (review.mode === 'preflight') {
        return err(appError('validation_failed', 'preflight reviews are never posted'));
      }
      if (review.githubPostState === 'posted') {
        return ok({
          kind: 'already_posted' as const,
        });
      }

      const bundle = await this.ports.bundles.loadBundle(tx, review.prId);
      if (bundle.headSha !== input.headSha) {
        return err(appError('stale', 'pull request head moved'));
      }

      const findingRows = await this.ports.reviews.listFindings(tx, input.reviewId);
      const selected = findingRows.filter((row) => input.findingIds.includes(row.id));

      const comments = selected.map((row) => ({
        path: row.finding.location.path,
        line: row.finding.location.startLine,
        side: 'RIGHT' as const,
        body: row.finding.claim,
      }));

      const payload: PostedReviewPayload = {
        event: 'COMMENT',
        commit_id: input.headSha,
        body: POSTED_REVIEW_BODY,
        comments,
      };
      const payloadHash = hashPayload(payload);

      return ok({
        kind: 'ready' as const,
        review,
        bundle,
        selected,
        payload,
        payloadHash,
      });
    });

    if (!prepared.ok) {
      return prepared;
    }
    if (prepared.value.kind === 'already_posted') {
      return ok({ state: 'posted' });
    }

    const { bundle, selected, payload } = prepared.value;
    const ref = prRefFromBundle(bundle);

    const snapshot = await this.ports.github.fetchPr(bundle.repo, bundle.number);
    if (!snapshot.ok) {
      if (prepared.value.review.githubPostState === 'unknown') {
        return err(appError('unknown_outcome', 'github review post outcome is unknown'));
      }
      return snapshot;
    }
    const existing = snapshot.value.reviews.find(
      (row) => row.commitId === input.headSha && row.body === POSTED_REVIEW_BODY,
    );
    if (existing !== undefined) {
      await this.uow.run(async (tx) => {
        await this.ports.reviews.updateReview(tx, input.reviewId, { githubPostState: 'posted' });
        for (const row of selected) {
          await this.ports.reviews.updateFinding(tx, row.id, { posted: true });
        }
      });
      return ok({ state: 'posted' });
    }

    const consumed = await this.uow.run(async (tx) => {
      return this.ports.approvals.consume(tx, {
        approvalId,
        action: 'github.review.own',
        payload,
        binding: { headSha: input.headSha },
      });
    });
    if (!consumed.ok) {
      return consumed;
    }

    const posted = await this.ports.github.createCommentReview(ref, payload, consumed.value);
    if (!posted.ok) {
      if (posted.error.code === 'timeout' || posted.error.code === 'unknown_outcome') {
        await this.uow.run(async (tx) => {
          await this.ports.reviews.updateReview(tx, input.reviewId, { githubPostState: 'unknown' });
        });
        return err(appError('unknown_outcome', 'github review post outcome is unknown'));
      }
      return posted;
    }

    await this.uow.run(async (tx) => {
      await this.ports.reviews.updateReview(tx, input.reviewId, { githubPostState: 'posted' });
      for (const row of selected) {
        await this.ports.reviews.updateFinding(tx, row.id, { posted: true });
      }
    });

    return ok({ state: 'posted' });
  }

  planFollowUp(
    previousRound: ReviewRoundRecord,
    newHeadSha: string,
    findings: readonly Finding[],
    postedFingerprints: ReadonlySet<string>,
  ): ReturnType<typeof planFollowUpRound> {
    return planFollowUpRound(previousRound, newHeadSha, findings, postedFingerprints);
  }
}
