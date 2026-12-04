// SPDX-License-Identifier: Apache-2.0
/** Pure helpers for the Today dashboard data shaping. */

import { assertNever } from '@ambrosio/kernel';
import type {
  DigestListResponse,
  PrSnapshot,
  ProposalResponse,
  RunResponse,
  SettingsResponse,
} from '@ambrosio/schemas';
import { settingDefault } from '@ambrosio/schemas';
import type { InfiniteData } from '@tanstack/react-query';

import type { ChipReference } from '../../components/ai/reference-chips';
import { formatRelative } from '../../lib/format';

type PagedItems<T> = {
  readonly items: readonly T[];
  readonly nextCursor?: string | null;
};

type DigestEntry = DigestListResponse['items'][number];

const DEFAULT_REVIEW_CAPACITY = settingDefault('runs.reviewCapacityLimit');
const DIGEST_HEADLINE_LIMIT = 6;
const PR_REF_PATTERN = /^([^/\s#]+)\/([^#\s]+)#([1-9][0-9]*)$/;
const UNIT_REF_PATTERN = /^[^\s@]+@r[1-9][0-9]*$/;

type DigestHeadlineItem = {
  readonly ref: string;
  readonly summary: string;
};

export function flattenPages<T>(data: InfiniteData<PagedItems<T>> | undefined): readonly T[] {
  if (data === undefined) {
    return [];
  }
  return data.pages.flatMap((page) => page.items);
}

export function hasMorePages(data: InfiniteData<PagedItems<unknown>> | undefined): boolean {
  if (data === undefined) {
    return false;
  }
  return data.pages.some((page) => page.nextCursor != null);
}

export function workItemKey(run: RunResponse): string {
  return run.workItemId.slice(0, 8);
}

export function currentRunStep(run: RunResponse): string {
  const active = run.steps.find(
    (step) => step.status === 'running' || step.status === 'waiting_gate',
  );
  return active?.role ?? '—';
}

export function runElapsedMs(run: RunResponse, now: Date): number {
  if (run.startedAt === null) {
    return 0;
  }
  return Math.max(0, now.getTime() - Date.parse(run.startedAt));
}

export function runningRuns(runs: readonly RunResponse[]): readonly RunResponse[] {
  return runs.filter((run) => run.status === 'running');
}

export type PendingGate = {
  readonly gateId: string;
  readonly gateLabel: string;
  readonly runId: string;
  readonly runLabel: string;
};

export function pendingGates(runs: readonly RunResponse[]): readonly PendingGate[] {
  const gates: PendingGate[] = [];
  for (const run of runs) {
    for (const gate of run.gates) {
      if (gate.status === 'pending') {
        gates.push({
          gateId: gate.id,
          gateLabel: gate.label,
          runId: run.id,
          runLabel: workItemKey(run),
        });
      }
    }
  }
  return gates;
}

export function prStableKey(snapshot: PrSnapshot): string {
  return `${snapshot.pr.repo.replace('/', '-')}--${snapshot.pr.number}`;
}

export function prRepoLabel(snapshot: PrSnapshot): string {
  return `${snapshot.pr.repo}#${snapshot.pr.number}`;
}

export function ciLabel(state: PrSnapshot['pr']['ci']['state']): string {
  switch (state) {
    case 'pending':
      return 'CI pending';
    case 'failing':
      return 'CI failing';
    case 'passing':
      return 'CI passing';
    default:
      return assertNever(state);
  }
}

export function prsAwaitingReview(snapshots: readonly PrSnapshot[]): readonly PrSnapshot[] {
  return snapshots.filter(
    (snapshot) =>
      snapshot.pr.state === 'OPEN' &&
      !snapshot.pr.draft &&
      (snapshot.pr.reviewDecision === 'REVIEW_REQUIRED' || snapshot.pr.reviewDecision === null),
  );
}

/** Counts open, non-draft agent-authored PRs that still await a review decision. */
export function agentPrsAwaitingReview(snapshots: readonly PrSnapshot[]): number {
  return prsAwaitingReview(snapshots).filter((snapshot) => snapshot.pr.authoredByAgent).length;
}

/** External work item key for a PR, falling back to its first linked ticket key. */
export function prExternalKey(snapshot: PrSnapshot): string | undefined {
  return snapshot.pr.workItemExternalKey ?? snapshot.pr.ticketKeys[0];
}

/** Human-readable age of a PR since it was opened. */
export function prCreatedAge(snapshot: PrSnapshot, now: Date): string {
  return formatRelative(snapshot.pr.createdAt, now);
}

/** True when the count has reached the configured limit (inclusive). */
export function isAtCapacity(count: number | null, limit: number): boolean {
  return count !== null && count >= limit;
}

export function countOpenProposals(
  proposals: readonly ProposalResponse[],
  partial: boolean,
): {
  readonly total: number;
  readonly partial: boolean;
  readonly label: string;
} {
  let total = 0;
  for (const row of proposals) {
    if (row.proposal.status !== 'open') {
      continue;
    }
    total += 1;
  }
  const suffix = partial ? '+' : '';
  return {
    total,
    partial,
    label: `${total}${suffix} pending proposal${total === 1 ? '' : 's'}`,
  };
}

function isDigestHeadlineItem(value: unknown): value is DigestHeadlineItem {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record.ref === 'string' && typeof record.summary === 'string';
}

export function digestRefToChip(ref: string): ChipReference {
  const trimmed = ref.trim();
  const prMatch = PR_REF_PATTERN.exec(trimmed);
  if (prMatch !== null) {
    const repo = `${prMatch[1]}/${prMatch[2]}`;
    const number = Number(prMatch[3]);
    return { kind: 'pr', repo, number, id: String(number), resolved: false };
  }
  if (UNIT_REF_PATTERN.test(trimmed)) {
    return { kind: 'unit', ref: trimmed, resolved: true };
  }
  return { kind: 'event', id: trimmed, label: trimmed, resolved: false };
}

export function digestHeadlineMarkdown(digest: DigestEntry | undefined): {
  readonly markdown: string;
  readonly references: readonly ChipReference[];
} {
  if (digest === undefined) {
    return { markdown: '', references: [] };
  }
  const items: Array<{
    readonly ref: string;
    readonly summary: string;
  }> = [];
  for (const section of digest.sections) {
    const sectionItems = section.items as readonly unknown[];
    for (const item of sectionItems) {
      if (!isDigestHeadlineItem(item)) {
        continue;
      }
      items.push({ ref: item.ref, summary: item.summary });
      if (items.length >= DIGEST_HEADLINE_LIMIT) {
        break;
      }
    }
    if (items.length >= DIGEST_HEADLINE_LIMIT) {
      break;
    }
  }
  const seenRefs = new Set<string>();
  const references: ChipReference[] = [];
  for (const item of items) {
    const trimmed = item.ref.trim();
    if (seenRefs.has(trimmed)) {
      continue;
    }
    seenRefs.add(trimmed);
    references.push(digestRefToChip(item.ref));
  }
  const markdown = items.map((item) => `- ${item.summary}`).join('\n');
  return { markdown, references };
}

export function reviewCapacityLimit(settings: SettingsResponse | undefined): number {
  const raw = settings?.values['runs.reviewCapacityLimit'];
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 1) {
    return raw;
  }
  return DEFAULT_REVIEW_CAPACITY;
}

export function newestOvernightDigest(items: readonly DigestEntry[]): DigestEntry | undefined {
  if (items.length === 0) {
    return undefined;
  }
  return items.reduce((latest, item) =>
    Date.parse(item.createdAt) > Date.parse(latest.createdAt) ? item : latest,
  );
}

export function blockingReason(snapshot: PrSnapshot): string | undefined {
  const first = snapshot.blockedBy[0];
  return first !== undefined && first.length > 0 ? first : undefined;
}
