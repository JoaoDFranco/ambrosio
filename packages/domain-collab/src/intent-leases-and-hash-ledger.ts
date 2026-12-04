// SPDX-License-Identifier: Apache-2.0
// Intent leases that warn about overlapping work, and the hash-chained audit ledger.

import {
  appError,
  canonicalJson,
  err,
  ok,
  sha256Hex,
  toIso,
  type AppError,
  type Result,
} from '@ambrosio/kernel';
import { LEDGER_ENTRY_KINDS, type LedgerEntryKind } from '@ambrosio/schemas';

import { globMatch } from './rbac-and-deny-first-acl';

export const LEASE_TTL_MS = 30 * 60 * 1000;

export type IntentLease = {
  readonly id: string;
  readonly projectId: string;
  readonly memberId: string;
  readonly repoSlug: string;
  readonly fileGlobs: readonly string[];
  readonly astSymbols: readonly string[];
  readonly dbTables: readonly string[];
  readonly acquiredAt: string;
  readonly expiresAt: string;
};

export type NewLeaseInput = Omit<IntentLease, 'acquiredAt' | 'expiresAt'>;

/** Creates a lease that expires after the fixed time to live. */
export function newLease(input: NewLeaseInput, now: Date): IntentLease {
  return {
    ...input,
    acquiredAt: toIso(now),
    expiresAt: toIso(new Date(now.getTime() + LEASE_TTL_MS)),
  };
}

function literalPrefix(glob: string): string {
  const star = glob.indexOf('*');
  return star === -1 ? glob : glob.slice(0, star);
}

function globsOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  if (globMatch(a, b) || globMatch(b, a)) return true;
  if (globMatch(a, literalPrefix(b)) || globMatch(b, literalPrefix(a))) return true;
  if (a.includes('**') || b.includes('**')) {
    const prefixA = literalPrefix(a);
    const prefixB = literalPrefix(b);
    return prefixA.startsWith(prefixB) || prefixB.startsWith(prefixA);
  }
  return false;
}

function shares(a: readonly string[], b: readonly string[]): boolean {
  return a.some((item) => b.includes(item));
}

/** True when two leases in one repository could touch the same file, symbol or table. */
export function leasesOverlap(a: IntentLease, b: IntentLease): boolean {
  if (a.repoSlug !== b.repoSlug) return false;
  return (
    a.fileGlobs.some((left) => b.fileGlobs.some((right) => globsOverlap(left, right))) ||
    shares(a.astSymbols, b.astSymbols) ||
    shares(a.dbTables, b.dbTables)
  );
}

/** Active leases held by other members that overlap the candidate. */
export function findLeaseConflicts(
  active: readonly IntentLease[],
  candidate: IntentLease,
  now: Date,
): readonly IntentLease[] {
  return active.filter(
    (lease) =>
      lease.memberId !== candidate.memberId &&
      Date.parse(lease.expiresAt) > now.getTime() &&
      leasesOverlap(lease, candidate),
  );
}

export const LEDGER_GENESIS_HASH = '0'.repeat(64);

export { LEDGER_ENTRY_KINDS };
export type { LedgerEntryKind };

export type LedgerEntry = {
  readonly seq: number;
  readonly projectId: string;
  readonly kind: LedgerEntryKind;
  readonly humanSponsorId: string;
  readonly agentPackageKey: string | null;
  readonly payload: unknown;
  readonly at: string;
  readonly prevEntryHash: string;
  readonly entryHash: string;
};

export type LedgerEntryBody = Omit<LedgerEntry, 'prevEntryHash' | 'entryHash'>;
export type LedgerEntryDraft = Omit<LedgerEntryBody, 'seq'>;

/** Hash of an entry body chained to the previous hash; lowercase hex without a prefix. */
export function computeEntryHash(prevEntryHash: string, entry: LedgerEntryBody): string {
  return sha256Hex(prevEntryHash + canonicalJson(ledgerBody(entry)));
}

function ledgerBody(entry: LedgerEntryBody): LedgerEntryBody {
  return {
    projectId: entry.projectId,
    kind: entry.kind,
    humanSponsorId: entry.humanSponsorId,
    agentPackageKey: entry.agentPackageKey,
    payload: entry.payload,
    at: entry.at,
    seq: entry.seq,
  };
}

/** Appends a draft after the current head, assigning the next sequence and chain hashes. */
export function appendLedgerEntry(head: LedgerEntry | null, draft: LedgerEntryDraft): LedgerEntry {
  const seq = head === null ? 1 : head.seq + 1;
  const prevEntryHash = head === null ? LEDGER_GENESIS_HASH : head.entryHash;
  const body: LedgerEntryBody = { ...ledgerBody({ ...draft, seq }), seq };
  return { ...body, prevEntryHash, entryHash: computeEntryHash(prevEntryHash, body) };
}

function broken(seq: number, reason: string): Result<void, AppError> {
  return err(appError('invariant_violated', `ledger chain broken: ${reason}`, { seq }));
}

/** Verifies sequence continuity and the hash chain, reporting the first broken sequence. */
export function verifyAuditLedgerChain(
  entries: readonly LedgerEntry[],
  startPrev: string = LEDGER_GENESIS_HASH,
): Result<void, AppError> {
  let prev = startPrev;
  let expectedSeq: number | null = startPrev === LEDGER_GENESIS_HASH ? 1 : null;
  for (const entry of entries) {
    if (expectedSeq !== null && entry.seq !== expectedSeq) {
      return broken(entry.seq, 'sequence gap');
    }
    if (entry.prevEntryHash !== prev) {
      return broken(entry.seq, 'previous hash mismatch');
    }
    const { prevEntryHash, entryHash } = entry;
    if (computeEntryHash(prevEntryHash, entry) !== entryHash) {
      return broken(entry.seq, 'entry hash mismatch');
    }
    prev = entryHash;
    expectedSeq = entry.seq + 1;
  }
  return ok(undefined);
}
