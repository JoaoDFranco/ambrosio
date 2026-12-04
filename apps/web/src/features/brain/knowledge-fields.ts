// SPDX-License-Identifier: Apache-2.0
/**
 * Defensive readers for knowledge fields that newer servers add to unit and proposal payloads.
 * Each reader returns a narrow value or undefined, so screens never trust an unchecked shape.
 */

import { assertNever } from '@ambrosio/kernel';
import {
  AUTHORITY_CLASSES,
  CLASSIFICATIONS,
  PROPOSAL_OPS_V2,
  type AuthorityClass,
  type KnowledgeUnit,
  type ProposalOpV2,
  type ProposalResponse,
} from '@ambrosio/schemas';

export const UNIT_TIERS = ['T1', 'T2', 'T3'] as const;
export type UnitTier = (typeof UNIT_TIERS)[number];

export type UnitMeta = {
  /** Most restrictive of the unit's own and effective classification; unknown values read as restricted. */
  readonly classification: string;
  readonly restricted: boolean;
  readonly tier: UnitTier | undefined;
  readonly locked: boolean;
  readonly mountScope: string | undefined;
  readonly upstreamSupportWithdrawn: boolean;
  readonly changedSinceCheck: boolean;
};

export type EvidenceView = {
  readonly source: string;
  readonly stance: KnowledgeUnit['evidence'][number]['stance'];
  readonly quote: string | undefined;
  readonly originKey: string;
  readonly authorityClass: AuthorityClass | undefined;
};

export type EvidenceGroup = {
  readonly originKey: string;
  readonly items: readonly EvidenceView[];
};

function asRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function readString(
  record: Readonly<Record<string, unknown>> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function readBoolean(record: Readonly<Record<string, unknown>> | undefined, key: string): boolean {
  return record?.[key] === true;
}

function isTier(value: string | undefined): value is UnitTier {
  return value !== undefined && (UNIT_TIERS as readonly string[]).includes(value);
}

function isAuthorityClass(value: string | undefined): value is AuthorityClass {
  return value !== undefined && (AUTHORITY_CLASSES as readonly string[]).includes(value);
}

export function isProposalOpV2(value: unknown): value is ProposalOpV2 {
  return typeof value === 'string' && (PROPOSAL_OPS_V2 as readonly string[]).includes(value);
}

const CLASSIFICATION_ORDER: readonly string[] = CLASSIFICATIONS;
const RESTRICTED_RANK = CLASSIFICATION_ORDER.indexOf('restricted');

function rankOf(value: unknown): number {
  const index = typeof value === 'string' ? CLASSIFICATION_ORDER.indexOf(value) : -1;
  return index < 0 ? RESTRICTED_RANK : index;
}

function strictestClassification(unit: KnowledgeUnit): string {
  const record = asRecord(unit);
  const candidates = [record?.['classification'], record?.['effectiveClassification']].filter(
    (value) => value !== undefined,
  );
  if (candidates.length === 0) {
    return 'restricted';
  }
  const ranks = candidates.map(rankOf);
  const strictest = CLASSIFICATION_ORDER[Math.max(...ranks)];
  return strictest ?? 'restricted';
}

export function readUnitMeta(unit: KnowledgeUnit): UnitMeta {
  const record = asRecord(unit);
  const classification = strictestClassification(unit);
  const tier = readString(record, 'tier');
  return {
    classification,
    restricted: rankOf(classification) >= RESTRICTED_RANK,
    tier: isTier(tier) ? tier : undefined,
    locked: readBoolean(record, 'locked'),
    mountScope: readString(record, 'mountScope'),
    upstreamSupportWithdrawn: readBoolean(record, 'upstreamSupportWithdrawn'),
    changedSinceCheck: readBoolean(record, 'changedSinceCheck'),
  };
}

/** Groups evidence by origin key so several copies of one origin count once. */
export function groupEvidenceByOrigin(unit: KnowledgeUnit): readonly EvidenceGroup[] {
  const groups = new Map<string, EvidenceView[]>();
  for (const item of unit.evidence) {
    const locator = asRecord(item.locator);
    const originKey = readString(locator, 'originKey') ?? item.source;
    const authority = readString(locator, 'authorityClass');
    const view: EvidenceView = {
      source: item.source,
      stance: item.stance,
      quote: item.quote,
      originKey,
      authorityClass: isAuthorityClass(authority) ? authority : undefined,
    };
    const existing = groups.get(originKey);
    if (existing === undefined) {
      groups.set(originKey, [view]);
    } else {
      existing.push(view);
    }
  }
  return [...groups.entries()].map(([originKey, items]) => ({ originKey, items }));
}

export type ContestSideMeta = {
  readonly originKey: string | undefined;
  readonly authorityClass: AuthorityClass | undefined;
};

/** Reads the origin key and authority class a server may attach to a contest side. */
export function readContestSideMeta(side: unknown): ContestSideMeta {
  const record = asRecord(side);
  const authority = readString(record, 'authorityClass');
  return {
    originKey: readString(record, 'originKey'),
    authorityClass: isAuthorityClass(authority) ? authority : undefined,
  };
}

export type ProposalBinding = {
  readonly baseRev: number;
  readonly payloadHash: string;
  readonly groundTruthSha: string | undefined;
};

export type ProposalView = {
  readonly id: string;
  readonly op: ProposalOpV2 | undefined;
  readonly riskClass: string | undefined;
  readonly status: ProposalResponse['proposal']['status'];
  readonly target: string;
  readonly rationale: string;
  readonly diff: string | undefined;
  readonly citations: readonly string[];
  readonly authorityClass: AuthorityClass | undefined;
  readonly binding: ProposalBinding | undefined;
};

const SHA256_REF = /^sha256:[0-9a-f]{64}$/;

export function readProposalView(item: ProposalResponse): ProposalView {
  const proposal = item.proposal;
  const record = asRecord(proposal);
  const baseRev = record?.['baseRev'];
  const payloadHash = readString(record, 'payloadHash');
  const authority = readString(record, 'authorityClass');
  const binding: ProposalBinding | undefined =
    typeof baseRev === 'number' &&
    Number.isInteger(baseRev) &&
    baseRev >= 0 &&
    payloadHash !== undefined &&
    SHA256_REF.test(payloadHash)
      ? { baseRev, payloadHash, groundTruthSha: readString(record, 'groundTruthSha') }
      : undefined;
  return {
    id: item.id,
    op: isProposalOpV2(proposal.op) ? proposal.op : undefined,
    riskClass: proposal.riskClass,
    status: proposal.status,
    target: proposal.target,
    rationale: proposal.rationale,
    diff: proposal.diff,
    citations: proposal.evidence.flatMap((entry) => entry.refs),
    authorityClass: isAuthorityClass(authority) ? authority : undefined,
    binding,
  };
}

export type OpPolicy = {
  readonly label: string;
  /** Low-risk factual additions that may be accepted together. */
  readonly batchable: boolean;
  /** Operations that change or contest existing canon and need individual review. */
  readonly needsIndividualReview: boolean;
};

export function describeOp(op: ProposalOpV2): OpPolicy {
  switch (op) {
    case 'ADD':
      return { label: 'Add', batchable: true, needsIndividualReview: false };
    case 'CORROBORATE':
      return { label: 'Corroborate', batchable: true, needsIndividualReview: false };
    case 'LINK':
      return { label: 'Link', batchable: false, needsIndividualReview: false };
    case 'NOOP':
      return { label: 'No change', batchable: false, needsIndividualReview: false };
    case 'UPDATE':
      return { label: 'Update', batchable: false, needsIndividualReview: false };
    case 'DEPRECATE':
      return { label: 'Retire', batchable: false, needsIndividualReview: false };
    case 'MERGE':
      return { label: 'Merge', batchable: false, needsIndividualReview: false };
    case 'SPLIT':
      return { label: 'Split', batchable: false, needsIndividualReview: false };
    case 'MOVE':
      return { label: 'Move', batchable: false, needsIndividualReview: false };
    case 'SUPERSEDE':
      return { label: 'Supersede', batchable: false, needsIndividualReview: true };
    case 'CONTEST':
      return { label: 'Contest', batchable: false, needsIndividualReview: true };
    default:
      return assertNever(op);
  }
}

export function isBatchAcceptable(view: ProposalView): boolean {
  if (view.op === undefined || view.binding === undefined || view.status !== 'open') {
    return false;
  }
  if (view.riskClass !== 'A' && view.riskClass !== 'B') {
    return false;
  }
  return describeOp(view.op).batchable;
}
