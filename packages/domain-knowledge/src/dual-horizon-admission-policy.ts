// SPDX-License-Identifier: Apache-2.0
// Dual-horizon admission: a deterministic firewall, a personal and team scorer, and the
// minimiser input and output contract used before anything is proposed to a shared brain.

import { SECRET_PATTERNS, appError, err, hashPayload, ok, type Result } from '@ambrosio/kernel';
import type { AdmissionVerdict, BrainScopeValue } from '@ambrosio/schemas';

export type Stage0Category =
  | 'external_sidecar'
  | 'ephemeral'
  | 'secret'
  | 'sensitive_identifier'
  | 'personal_life'
  | 'unresolved_exploration';

export const CONTENT_CATEGORIES = [
  'service_invariant',
  'adr_decision',
  'schema_contract',
  'pitfall_runbook',
  'personal_preference',
  'study_note',
  'personal_conviction',
  'meeting_summary',
  'exploratory_hypothesis',
  'other',
] as const;
export type ContentCategory = (typeof CONTENT_CATEGORIES)[number];

export const CONTENT_TYPE_PRIORS: Readonly<
  Record<ContentCategory, { readonly personal: number; readonly team: number }>
> = {
  service_invariant: { personal: 0.9, team: 0.9 },
  adr_decision: { personal: 0.9, team: 0.9 },
  schema_contract: { personal: 0.9, team: 0.95 },
  pitfall_runbook: { personal: 0.85, team: 0.85 },
  personal_preference: { personal: 0.9, team: 0.05 },
  study_note: { personal: 0.8, team: 0.05 },
  personal_conviction: { personal: 0.95, team: 0.05 },
  meeting_summary: { personal: 0.5, team: 0.4 },
  exploratory_hypothesis: { personal: 0.3, team: 0.1 },
  other: { personal: 0.4, team: 0.2 },
};

export const ADMISSION_WEIGHTS = {
  wT: 0.35,
  wU: 0.2,
  wC: 0.25,
  wN: 0.2,
  wCorr: 0.3,
} as const;

export const PERSONAL_ADMISSION_THRESHOLD = 0.65;
export const TEAM_ADMISSION_THRESHOLD = 0.75;

export const DEFAULT_PERSONAL_LIFE_TERMS: readonly string[] = [
  'tax',
  'mortgage',
  'salary',
  'compensation',
  'medical',
  'diagnosis',
  'visa',
  'insurance',
];

export interface AdmissionEvidence {
  readonly originKey: string;
  readonly synthetic: boolean;
  readonly quoteHashOk: boolean;
  readonly probePassed: boolean;
  readonly ownerPinned: boolean;
}

export interface AdmissionCandidate {
  readonly text: string;
  readonly storageScope: 'brain' | 'external_sidecar';
  readonly ephemeral: boolean;
  readonly episodeState:
    'closed_verified' | 'committed' | 'pinned' | 'open_exploratory' | 'abandoned_branch';
  readonly contentCategory: ContentCategory;
  readonly evidence: readonly AdmissionEvidence[];
}

export type Stage0Result =
  | { readonly verdict: 'pass' }
  | { readonly verdict: 'rejected_firewall'; readonly category: Stage0Category };

const SENSITIVE_IDENTIFIER_PATTERNS: readonly RegExp[] = [
  /(?<![0-9])[0-9]{3}-[0-9]{2}-[0-9]{4}(?![0-9])/,
  /(?<![A-Za-z0-9])[A-Z]{2}[0-9]{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?(?![A-Za-z0-9])/,
  /(?<![0-9])(?:[0-9][ -]?){12,18}[0-9](?![0-9])/,
  /\b(?:tax|vat|tin|nif)\s*(?:id|number|no\.?)\s*[:#]?\s*[A-Z0-9-]{6,}/i,
  /\b(?:passport|driver'?s? licen[cs]e|national id)\s*(?:number|no\.?|id)?\s*[:#]?\s*[A-Z0-9]{6,}/i,
  /\b(?:bank\s+)?(?:account|routing)\s*(?:number|no\.?)\s*[:#]?\s*[0-9]{6,}/i,
  /\b(?:patient|medical record|health)\s*(?:id|number|no\.?)\s*[:#]?\s*[A-Z0-9-]{5,}/i,
];

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsTerm(text: string, term: string): boolean {
  if (term.trim() === '') {
    return false;
  }
  return new RegExp(`(?<![A-Za-z0-9])${escapeRegex(term.trim())}(?![A-Za-z0-9])`, 'i').test(text);
}

function hasSecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) =>
    new RegExp(pattern.regex.source, pattern.regex.flags).test(text),
  );
}

/** Deterministic firewall: no model calls, first matching category wins. */
export function evaluateStage0(
  candidate: AdmissionCandidate,
  config: { readonly personalLifeTerms: readonly string[] },
): Stage0Result {
  const reject = (category: Stage0Category): Stage0Result => ({
    verdict: 'rejected_firewall',
    category,
  });
  if (candidate.storageScope === 'external_sidecar') {
    return reject('external_sidecar');
  }
  if (candidate.ephemeral) {
    return reject('ephemeral');
  }
  if (hasSecret(candidate.text)) {
    return reject('secret');
  }
  if (SENSITIVE_IDENTIFIER_PATTERNS.some((pattern) => pattern.test(candidate.text))) {
    return reject('sensitive_identifier');
  }
  const terms = [...DEFAULT_PERSONAL_LIFE_TERMS, ...config.personalLifeTerms];
  if (terms.some((term) => containsTerm(candidate.text, term))) {
    return reject('personal_life');
  }
  if (
    candidate.episodeState === 'open_exploratory' ||
    candidate.episodeState === 'abandoned_branch'
  ) {
    return reject('unresolved_exploration');
  }
  return { verdict: 'pass' };
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function distinctOrigins(items: readonly AdmissionEvidence[]): number {
  return new Set(items.map((item) => item.originKey)).size;
}

function corroboration(candidate: AdmissionCandidate): number {
  const independent = candidate.evidence.filter((item) => !item.synthetic);
  if (
    independent.some((item) => item.quoteHashOk) ||
    candidate.evidence.some((item) => item.probePassed || item.ownerPinned) ||
    candidate.episodeState === 'pinned'
  ) {
    return 1;
  }
  return independent.length > 0 ? 0.5 : 0;
}

function syntheticCorrelation(candidate: AdmissionCandidate): number {
  const synthetic = candidate.evidence.filter((item) => item.synthetic);
  if (synthetic.length === 0) {
    return 0;
  }
  const independent = candidate.evidence.filter((item) => !item.synthetic);
  if (independent.length === 0 && distinctOrigins(synthetic) === 1) {
    return 1;
  }
  return distinctOrigins(synthetic) > distinctOrigins(independent) ? 0.5 : 0;
}

function score(input: {
  readonly prior: number;
  readonly utility: number | undefined;
  readonly similarity: number | undefined;
  readonly corroboration: number;
  readonly correlation: number;
}): number {
  const utility = clampUnit(input.utility ?? 0);
  const novelty = 1 - clampUnit(input.similarity ?? 1);
  const raw =
    ADMISSION_WEIGHTS.wT * input.prior +
    ADMISSION_WEIGHTS.wU * utility +
    ADMISSION_WEIGHTS.wC * input.corroboration +
    ADMISSION_WEIGHTS.wN * novelty -
    ADMISSION_WEIGHTS.wCorr * input.correlation;
  return round4(clampUnit(raw));
}

/** Hash of the candidate text; the audit trail keeps this instead of the text. */
export function admissionCandidateHash(candidate: AdmissionCandidate): string {
  return hashPayload({ text: candidate.text });
}

export interface AdmissionScoringInput {
  /** Temperature-zero utility per horizon; a missing value counts as zero. */
  readonly utility: {
    readonly personal?: number;
    readonly teams?: Readonly<Record<string, number>>;
  };
  /** Highest similarity to what the target brain already holds, per horizon. */
  readonly similarity: {
    readonly personal?: number;
    readonly teams?: Readonly<Record<string, number>>;
  };
  readonly boundTeamTargets: readonly BrainScopeValue[];
}

/** Scores a candidate for both horizons; team scores exist only for routed targets. */
export function evaluateAdmission(
  candidate: AdmissionCandidate,
  input: AdmissionScoringInput,
  config: { readonly personalLifeTerms: readonly string[] } = { personalLifeTerms: [] },
): AdmissionVerdict {
  const candidateSha256 = admissionCandidateHash(candidate);
  const stage0 = evaluateStage0(candidate, config);
  if (stage0.verdict === 'rejected_firewall') {
    return {
      candidateSha256,
      stage0Verdict: 'rejected_firewall',
      stage0Category: stage0.category,
      contentCategory: candidate.contentCategory,
      scorePersonal: 0,
      scoresTeam: Object.fromEntries(input.boundTeamTargets.map((target) => [target, 0])),
      admittedPersonal: false,
      admittedTeams: [],
    };
  }
  const prior = CONTENT_TYPE_PRIORS[candidate.contentCategory];
  const shared = {
    corroboration: corroboration(candidate),
    correlation: syntheticCorrelation(candidate),
  };
  const scorePersonal = score({
    prior: prior.personal,
    utility: input.utility.personal,
    similarity: input.similarity.personal,
    ...shared,
  });
  const admittedPersonal = scorePersonal >= PERSONAL_ADMISSION_THRESHOLD;
  const scoresTeam: Record<string, number> = {};
  const admittedTeams: BrainScopeValue[] = [];
  for (const target of [...new Set(input.boundTeamTargets)].sort()) {
    const teamScore = score({
      prior: prior.team,
      utility: input.utility.teams?.[target],
      similarity: input.similarity.teams?.[target],
      ...shared,
    });
    scoresTeam[target] = teamScore;
    if (admittedPersonal && teamScore >= TEAM_ADMISSION_THRESHOLD) {
      admittedTeams.push(target);
    }
  }
  return {
    candidateSha256,
    stage0Verdict: 'pass',
    contentCategory: candidate.contentCategory,
    scorePersonal,
    scoresTeam,
    admittedPersonal,
    admittedTeams,
  };
}

export interface MinimizerInput {
  readonly claim: string;
  readonly evidenceLocator: string;
  readonly teamCharter: string;
  readonly transmissionNorm: string;
}

const LOCAL_PATH_PATTERNS: readonly RegExp[] = [
  /\/Users\/[^/\s]+\//g,
  /\/home\/[^/\s]+\//g,
  /[A-Za-z]:\\Users\\[^\\\s]+\\/g,
];

function stripLocalPaths(text: string): string {
  return LOCAL_PATH_PATTERNS.reduce((current, pattern) => current.replace(pattern, '~/'), text);
}

/** Builds the minimiser input; it has no transcript field and carries no local paths. */
export function buildMinimizerInput(
  candidateClaim: string,
  evidenceLocator: string,
  charter: { readonly teamCharter: string; readonly transmissionNorm: string },
): MinimizerInput {
  return {
    claim: stripLocalPaths(candidateClaim),
    evidenceLocator: stripLocalPaths(evidenceLocator),
    teamCharter: charter.teamCharter,
    transmissionNorm: charter.transmissionNorm,
  };
}

const EMAIL_PATTERN =
  /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}/;
const LOCAL_PATH_TEST = /(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)/;
const IDENTIFIER_TOKEN =
  /\b(?:[A-Z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)*|[A-Za-z]+(?:_[A-Za-z0-9]+)+|[a-z]+[A-Z][A-Za-z0-9]*)\b/g;
const COMMON_WORDS: ReadonlySet<string> = new Set([
  'a',
  'an',
  'the',
  'this',
  'that',
  'these',
  'those',
  'it',
  'its',
  'we',
  'our',
  'use',
  'when',
  'if',
  'always',
  'never',
  'all',
  'each',
  'every',
  'any',
  'no',
  'not',
  'must',
  'should',
  'may',
  'can',
  'will',
  'do',
  'does',
  'for',
  'to',
  'in',
  'on',
  'of',
  'and',
  'or',
  'but',
  'with',
  'without',
  'before',
  'after',
  'then',
  'there',
  'here',
  'only',
  'one',
  'two',
  'by',
  'from',
  'as',
  'is',
  'are',
  'be',
  'while',
  'once',
  'at',
  'so',
  'because',
  'since',
  'unless',
  'until',
]);

function wordSet(text: string): Set<string> {
  return new Set((text.match(/[A-Za-z0-9_-]+/g) ?? []).map((word) => word.toLowerCase()));
}

/** Rejects minimiser output that leaks paths, secrets, emails or terms that came from nowhere. */
export function verifyMinimizerOutput(output: string, input: MinimizerInput): Result<void> {
  if (LOCAL_PATH_TEST.test(output)) {
    return err(
      appError('validation_failed', 'minimiser output contains a local path', {
        reason: 'local_path',
      }),
    );
  }
  const secretLabels = SECRET_PATTERNS.filter((pattern) =>
    new RegExp(pattern.regex.source, pattern.regex.flags).test(output),
  ).map((pattern) => pattern.label);
  if (secretLabels.length > 0) {
    return err(
      appError('validation_failed', 'minimiser output contains a secret', {
        reason: 'secret',
        labels: secretLabels,
      }),
    );
  }
  if (EMAIL_PATTERN.test(output)) {
    return err(
      appError('validation_failed', 'minimiser output contains an email address', {
        reason: 'email',
      }),
    );
  }
  const allowed = new Set([...wordSet(input.claim), ...wordSet(input.teamCharter)]);
  const foreign = new Set<string>();
  for (const match of output.matchAll(IDENTIFIER_TOKEN)) {
    const token = match[0].toLowerCase();
    if (!allowed.has(token) && !COMMON_WORDS.has(token)) {
      foreign.add(match[0]);
    }
  }
  if (foreign.size > 0) {
    return err(
      appError('validation_failed', 'minimiser output introduces terms absent from its input', {
        reason: 'foreign_terms',
        terms: [...foreign].sort(),
      }),
    );
  }
  return ok(undefined);
}

export interface AdmissionAuditRecord {
  readonly candidateSha256: string;
  readonly contentCategory: string;
  readonly stage0Verdict: AdmissionVerdict['stage0Verdict'];
  readonly stage0Category?: string;
  readonly scorePersonal: number;
  readonly scoresTeam: Readonly<Record<string, number>>;
}

/** Audit row for one admission decision; it holds a hash and scores, never text. */
export function buildAdmissionAuditRecord(
  candidate: AdmissionCandidate,
  verdict: AdmissionVerdict,
): AdmissionAuditRecord {
  const base = {
    candidateSha256: admissionCandidateHash(candidate),
    contentCategory: verdict.contentCategory,
    stage0Verdict: verdict.stage0Verdict,
    scorePersonal: verdict.scorePersonal,
    scoresTeam: { ...verdict.scoresTeam },
  };
  return verdict.stage0Category === undefined
    ? base
    : { ...base, stage0Category: verdict.stage0Category };
}
