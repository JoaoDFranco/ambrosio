// SPDX-License-Identifier: Apache-2.0
// Claim types and the authority each kind of source carries for each claim type.

import { assertNever } from '@ambrosio/kernel';
import type { AuthorityClass } from '@ambrosio/schemas';

export const CLAIM_TYPES = [
  'code-behaviour',
  'config-data-contract',
  'decision',
  'process-policy',
  'product-intent',
  'opinion',
  'synthetic',
] as const;
export type ClaimType = (typeof CLAIM_TYPES)[number];

export type AuthorityQualifier = 'owner-confirmed-meeting' | 'owning-document' | 'pm-document';

export type AuthorityKey = AuthorityClass | AuthorityQualifier;

/** Default chosen: a source kind the table does not list for a claim type counts at the floor. */
export const UNLISTED_AUTHORITY_WEIGHT = 0.3;

/** Weight of synthetic (machine-produced) evidence for every claim type. */
export const SYNTHETIC_AUTHORITY_WEIGHT = 0.2;

export const AUTHORITY_WEIGHTS: Readonly<
  Record<ClaimType, Readonly<Partial<Record<AuthorityKey, number>>>>
> = {
  'code-behaviour': {
    code: 1.0,
    test: 0.9,
    pr: 0.6,
    document: 0.5,
    meeting: 0.4,
    chat: 0.3,
    synthetic: SYNTHETIC_AUTHORITY_WEIGHT,
  },
  'config-data-contract': {
    schema: 1.0,
    code: 1.0,
    test: 0.9,
    pr: 0.6,
    document: 0.5,
    chat: 0.3,
    synthetic: SYNTHETIC_AUTHORITY_WEIGHT,
  },
  decision: {
    'decision-record': 1.0,
    'owner-confirmed-meeting': 0.6,
    pr: 0.6,
    ticket: 0.6,
    chat: 0.3,
    synthetic: SYNTHETIC_AUTHORITY_WEIGHT,
  },
  'process-policy': {
    'owning-document': 1.0,
    document: 0.5,
    ticket: 0.4,
    chat: 0.3,
    synthetic: SYNTHETIC_AUTHORITY_WEIGHT,
  },
  'product-intent': {
    'pm-document': 1.0,
    meeting: 0.6,
    ticket: 0.5,
    chat: 0.3,
    synthetic: SYNTHETIC_AUTHORITY_WEIGHT,
  },
  opinion: {},
  synthetic: {},
};

/**
 * Weight of one source for a claim type. Opinions are unweighted (the owner decides) and yield
 * null; synthetic evidence is always the synthetic weight.
 */
export function authorityWeight(
  claimType: ClaimType,
  authorityClass: AuthorityClass,
  qualifier?: AuthorityQualifier,
): number | null {
  if (claimType === 'opinion') {
    return null;
  }
  if (authorityClass === 'synthetic' || claimType === 'synthetic') {
    return SYNTHETIC_AUTHORITY_WEIGHT;
  }
  const row = AUTHORITY_WEIGHTS[claimType];
  if (qualifier === 'owner-confirmed-meeting' && authorityClass === 'meeting') {
    const qualified = row[qualifier];
    if (qualified !== undefined) {
      return qualified;
    }
  }
  if (
    (qualifier === 'owning-document' || qualifier === 'pm-document') &&
    authorityClass === 'document'
  ) {
    const qualified = row[qualifier];
    if (qualified !== undefined) {
      return qualified;
    }
  }
  return row[authorityClass] ?? UNLISTED_AUTHORITY_WEIGHT;
}

const FLAVOUR_CLAIM_TYPES: Readonly<Record<string, ClaimType>> = {
  'system-component': 'code-behaviour',
  'data-flow': 'code-behaviour',
  dependency: 'code-behaviour',
  'code-guide': 'code-behaviour',
  'code-map': 'code-behaviour',
  'how-to': 'code-behaviour',
  runbook: 'code-behaviour',
  pitfall: 'code-behaviour',
  'feature-flag': 'config-data-contract',
  'metric-definition': 'config-data-contract',
  'data-asset': 'config-data-contract',
  'query-example': 'config-data-contract',
  decision: 'decision',
  'policy-rule': 'process-policy',
  'product-behaviour': 'product-intent',
  'business-rule': 'product-intent',
  concept: 'product-intent',
  brainlift: 'opinion',
  'point-of-view': 'opinion',
  insight: 'opinion',
};

const SYNTHETIC_CAPABLE_FLAVOURS: ReadonlySet<string> = new Set(['episodic', 'meta']);

/** Maps a flavour to its claim type; unknown flavours are product intent. */
export function claimTypeForFlavour(
  flavour: string,
  syntheticSource = false,
  memoryType?: string,
): ClaimType {
  if (memoryType === 'episodic' || memoryType === 'meta') {
    return syntheticSource ? 'synthetic' : 'product-intent';
  }
  if (SYNTHETIC_CAPABLE_FLAVOURS.has(flavour)) {
    return syntheticSource ? 'synthetic' : 'product-intent';
  }
  return FLAVOUR_CLAIM_TYPES[flavour] ?? 'product-intent';
}

export type AuthoritySourceOrigin = 'human' | 'machine';

const TEST_PATH = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[a-z0-9]+$|_test\.[a-z0-9]+$/;
const SCHEMA_PATH = /(^|\/)(migrations?|ddl)\/|\.ddl$|\.sql$/;
const CODE_PATH = /\.(ts|tsx|js|mjs|cjs|jsx|py|java|go|rb|rs|kt|scala|cs)$/i;

/** Pure transform from a source kind (or path) and origin to its authority class. */
export function authorityClassForSourceKind(
  kind: string,
  origin: AuthoritySourceOrigin,
): AuthorityClass {
  switch (origin) {
    case 'machine':
      return 'synthetic';
    case 'human':
      break;
    default:
      return assertNever(origin);
  }
  const normalised = kind.trim().toLowerCase();
  switch (normalised) {
    case 'code':
      return 'code';
    case 'test':
    case 'tests':
      return 'test';
    case 'migration':
    case 'ddl':
    case 'schema':
      return 'schema';
    case 'pr':
    case 'pull-request':
      return 'pr';
    case 'ticket':
    case 'issue':
      return 'ticket';
    case 'adr':
    case 'decision-log':
    case 'decision-record':
      return 'decision-record';
    case 'meeting':
    case 'meeting-note':
    case 'meeting-notes':
    case 'transcript':
      return 'meeting';
    case 'chat':
    case 'slack':
      return 'chat';
    case 'run':
    case 'run-record':
      return 'run';
    default:
      break;
  }
  if (TEST_PATH.test(normalised)) {
    return 'test';
  }
  if (SCHEMA_PATH.test(normalised)) {
    return 'schema';
  }
  if (CODE_PATH.test(normalised)) {
    return 'code';
  }
  return 'document';
}
