// SPDX-License-Identifier: Apache-2.0
// Feature hub snapshot, project changelog, cited rolling summary and repo-agent affinity ranking.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

export type HubTicket = { readonly key: string; readonly title: string; readonly status: string };
export type HubSpec = { readonly sha: string; readonly title: string };
export type HubPr = {
  readonly repoSlug: string;
  readonly number: number;
  readonly title: string;
  readonly state: string;
};
export type HubBookMount = {
  readonly slug: string;
  readonly title: string;
  readonly citedRevisions: readonly number[];
};
export type RollingSummary = { readonly text: string; readonly wordCount: number };

export type FeatureHubSnapshot = {
  readonly projectId: string;
  readonly tickets: readonly HubTicket[];
  readonly specs: readonly HubSpec[];
  readonly prs: readonly HubPr[];
  readonly books: readonly HubBookMount[];
  readonly packages: readonly string[];
  readonly summary: RollingSummary | null;
};

export type FeatureHubSources = {
  readonly projectId: string;
  readonly slug: string;
  readonly tickets: readonly HubTicket[];
  readonly specs: readonly HubSpec[];
  readonly prs: readonly HubPr[];
  readonly books: readonly HubBookMount[];
  readonly packages: readonly { readonly key: string; readonly tags: readonly string[] }[];
  readonly summary: RollingSummary | null;
};

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Collects the sorted hub view; packages are limited to those tagged for this feature. */
export function buildFeatureHubSnapshot(sources: FeatureHubSources): FeatureHubSnapshot {
  const tag = `feature:${sources.slug}`;
  return {
    projectId: sources.projectId,
    tickets: [...sources.tickets].sort((a, b) => compare(a.key, b.key)),
    specs: [...sources.specs].sort((a, b) => compare(a.sha, b.sha)),
    prs: [...sources.prs].sort((a, b) => compare(a.repoSlug, b.repoSlug) || a.number - b.number),
    books: [...sources.books].sort((a, b) => compare(a.slug, b.slug)),
    packages: sources.packages
      .filter((pkg) => pkg.tags.includes(tag))
      .map((pkg) => pkg.key)
      .sort(compare),
    summary: sources.summary,
  };
}

export const CHANGELOG_KINDS = [
  'pr_merged',
  'spec_revised',
  'ticket_transitioned',
  'contest_resolved',
] as const;
export type ChangelogKind = (typeof CHANGELOG_KINDS)[number];

export const CHANGELOG_SUMMARY_MAX_CHARS = 400;

export type ChangelogEntry = {
  readonly kind: ChangelogKind;
  readonly ref: string;
  readonly summary: string;
  readonly recordedAt: string;
};

/** Validates and builds a changelog entry. */
export function makeChangelogEntry(input: {
  readonly kind: string;
  readonly ref: string;
  readonly summary: string;
  readonly recordedAt: string;
}): Result<ChangelogEntry, AppError> {
  const kind = CHANGELOG_KINDS.find((candidate) => candidate === input.kind);
  if (kind === undefined) {
    return err(appError('validation_failed', 'unknown changelog kind', { kind: input.kind }));
  }
  if (input.ref.trim() === '' || input.summary.trim() === '') {
    return err(appError('validation_failed', 'changelog ref and summary must not be empty'));
  }
  if (input.summary.length > CHANGELOG_SUMMARY_MAX_CHARS) {
    return err(
      appError('validation_failed', `summary exceeds ${CHANGELOG_SUMMARY_MAX_CHARS} characters`, {
        length: input.summary.length,
      }),
    );
  }
  return ok({ kind, ref: input.ref, summary: input.summary, recordedAt: input.recordedAt });
}

export const SUMMARY_WORD_CAP = 180;

const PR_CITATION = /\bPR #(\d+)\b/g;
const TOKEN_CHAR = /[A-Za-z0-9_-]/u;

function containsToken(text: string, token: string): boolean {
  let from = text.indexOf(token);
  while (from !== -1) {
    const before = text.charAt(from - 1);
    const after = text.charAt(from + token.length);
    if ((from === 0 || !TOKEN_CHAR.test(before)) && (after === '' || !TOKEN_CHAR.test(after))) {
      return true;
    }
    from = text.indexOf(token, from + 1);
  }
  return false;
}
const SPEC_CITATION = /\bspec@([0-9a-f]{7,})\b/g;
const UNIT_CITATION = /\bunit@r(\d+)\b/g;

function sentenceIsCited(sentence: string, snapshot: FeatureHubSnapshot): boolean {
  for (const match of sentence.matchAll(PR_CITATION)) {
    const number = Number(match[1]);
    if (snapshot.prs.some((pr) => pr.number === number)) return true;
  }
  if (snapshot.prs.some((pr) => containsToken(sentence, `${pr.repoSlug}#${pr.number}`))) {
    return true;
  }
  if (snapshot.tickets.some((ticket) => containsToken(sentence, ticket.key))) return true;
  for (const match of sentence.matchAll(SPEC_CITATION)) {
    const prefix = match[1] ?? '';
    if (snapshot.specs.some((spec) => spec.sha.startsWith(prefix))) return true;
  }
  for (const match of sentence.matchAll(UNIT_CITATION)) {
    const revision = Number(match[1]);
    if (snapshot.books.some((book) => book.citedRevisions.includes(revision))) return true;
  }
  return false;
}

/** Accepts a rolling summary only when it is short and every sentence cites the snapshot. */
export function checkRollingSummary(
  text: string,
  snapshot: FeatureHubSnapshot,
): Result<RollingSummary, AppError> {
  const trimmed = text.trim();
  const words = trimmed === '' ? 0 : trimmed.split(/\s+/u).length;
  if (words === 0) {
    return err(appError('validation_failed', 'summary must not be empty'));
  }
  if (words > SUMMARY_WORD_CAP) {
    return err(
      appError('validation_failed', `summary exceeds ${SUMMARY_WORD_CAP} words`, { words }),
    );
  }
  const sentences = trimmed.split(/(?<=[.!?])\s+/u);
  const uncited: number[] = [];
  sentences.forEach((sentence, index) => {
    if (!sentenceIsCited(sentence, snapshot)) {
      uncited.push(index);
    }
  });
  if (uncited.length > 0) {
    return err(
      appError('validation_failed', 'every summary sentence must cite a reference in the hub', {
        uncitedSentences: uncited,
      }),
    );
  }
  return ok({ text: trimmed, wordCount: words });
}

export type AffinityRow = {
  readonly repoSlug: string;
  readonly packageKey: string;
  readonly cleanMerges: number;
  readonly merges: number;
  readonly verdictsAccepted: number;
  readonly verdictsTotal: number;
};

export type AffinityRole = 'implementer' | 'reviewer' | 'sensor';

export const AFFINITY_TOP_N = 5;

/** Smoothed blend of clean-merge rate and accepted-verdict rate. */
export function affinityScore(row: AffinityRow): number {
  return (
    ((row.cleanMerges + 1) / (row.merges + 2)) * 0.6 +
    ((row.verdictsAccepted + 1) / (row.verdictsTotal + 2)) * 0.4
  );
}

/** Ranks packages for the given repos and role; counts for one package are summed across repos. */
export function rankAffinity(
  rows: readonly AffinityRow[],
  repoSlugs: readonly string[],
  role: AffinityRole,
  packageRoles: ReadonlyMap<string, string>,
): readonly { readonly packageKey: string; readonly score: number }[] {
  const merged = new Map<string, AffinityRow>();
  for (const row of rows) {
    if (!repoSlugs.includes(row.repoSlug) || packageRoles.get(row.packageKey) !== role) continue;
    const prior = merged.get(row.packageKey);
    merged.set(
      row.packageKey,
      prior === undefined
        ? row
        : {
            repoSlug: prior.repoSlug,
            packageKey: row.packageKey,
            cleanMerges: prior.cleanMerges + row.cleanMerges,
            merges: prior.merges + row.merges,
            verdictsAccepted: prior.verdictsAccepted + row.verdictsAccepted,
            verdictsTotal: prior.verdictsTotal + row.verdictsTotal,
          },
    );
  }
  return [...merged.values()]
    .map((row) => ({ packageKey: row.packageKey, score: affinityScore(row) }))
    .sort((a, b) => b.score - a.score || compare(a.packageKey, b.packageKey))
    .slice(0, AFFINITY_TOP_N);
}
