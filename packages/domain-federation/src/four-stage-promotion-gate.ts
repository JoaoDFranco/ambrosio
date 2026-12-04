// SPDX-License-Identifier: Apache-2.0
// Four-stage fail-closed gate for promoting a unit from one brain to a shared brain.

import { SECRET_PATTERNS, hashPayload } from '@ambrosio/kernel';
import type { Classification } from '@ambrosio/schemas';

import { parseBrainScope, type BrainScope } from './okf-bundle-and-precedence';

export interface PromotionPayload {
  readonly statement: string;
  readonly body: string;
  readonly tags: readonly string[];
}

export interface LineageNode {
  readonly id: string;
  readonly kind: 'unit' | 'source';
  readonly classification: Classification;
  readonly visibility: 'shared' | 'private';
  readonly storageScope: 'brain' | 'external_sidecar';
  readonly derivedFrom: readonly string[];
}

export interface PromotionRequest {
  readonly sourceBrain: BrainScope;
  readonly targetBrain: BrainScope;
  readonly unitKey: string;
  readonly baseRev: number;
  readonly payload: PromotionPayload;
  readonly rootLineageIds: readonly string[];
  readonly lineage: readonly LineageNode[];
  readonly trigger: 'human' | 'background';
  readonly actorIsHuman: boolean;
  readonly sensitiveTerms: readonly string[];
  readonly externalSecretScan:
    | { readonly status: 'clean' }
    | { readonly status: 'findings'; readonly count: number }
    | { readonly status: 'unavailable' };
  readonly approval?: {
    readonly action: string;
    readonly baseRev: number;
    readonly payloadHash: string;
  };
}

export type PromotionBlockReason =
  | 'auto_promotion_forbidden'
  | 'invalid_target'
  | 'lineage_restricted'
  | 'lineage_private'
  | 'lineage_sidecar'
  | 'lineage_unverifiable'
  | 'secret_detected'
  | 'pii_detected'
  | 'secret_scan_unavailable'
  | 'path_not_generalized'
  | 'approval_missing'
  | 'approval_action_mismatch'
  | 'base_revision_changed'
  | 'payload_hash_mismatch';

export type PromotionGateVerdict =
  | { readonly kind: 'pass'; readonly payloadHash: string }
  | {
      readonly kind: 'blocked';
      readonly stage: 0 | 1 | 2 | 3 | 4;
      readonly reason: PromotionBlockReason;
      readonly details: Readonly<Record<string, unknown>>;
      readonly suggestedPayload?: PromotionPayload;
    };

interface PiiPattern {
  readonly label: string;
  readonly regex: RegExp;
  readonly accept?: (match: string) => boolean;
}

function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let value = digits.charCodeAt(index) - 48;
    if (double) {
      value *= 2;
      if (value > 9) {
        value -= 9;
      }
    }
    sum += value;
    double = !double;
  }
  return sum % 10 === 0;
}

const PROMOTION_PII_PATTERNS: readonly PiiPattern[] = [
  {
    label: 'email',
    regex:
      /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}/g,
    accept: (match) => {
      const domain = match.slice(match.lastIndexOf('@') + 1).toLowerCase();
      return domain !== 'example.com' && domain !== 'example.org';
    },
  },
  {
    label: 'phone',
    regex:
      /(?<![0-9A-Za-z])(?:\+[0-9][0-9 ().-]{5,18}[0-9]|\([0-9]{3}\)[0-9 ().-]{3,12}[0-9])(?![0-9A-Za-z])/g,
  },
  {
    label: 'iban',
    regex:
      /(?<![A-Za-z0-9])[A-Z]{2}[0-9]{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?(?![A-Za-z0-9])/g,
  },
  {
    label: 'card_number',
    regex: /(?<![0-9])(?:[0-9][ -]?){12,18}[0-9](?![0-9])/g,
    accept: (match) => luhnValid(match.replace(/[ -]/g, '')),
  },
  {
    label: 'national_id',
    regex: /(?<![0-9])[0-9]{3}-[0-9]{2}-[0-9]{4}(?![0-9])/g,
  },
];

function payloadStrings(payload: PromotionPayload): readonly string[] {
  return [payload.statement, payload.body, ...payload.tags];
}

function countMatches(
  text: string,
  pattern: { regex: RegExp; accept?: (m: string) => boolean },
): number {
  const regex = new RegExp(
    pattern.regex.source,
    pattern.regex.flags.includes('g') ? pattern.regex.flags : `${pattern.regex.flags}g`,
  );
  let count = 0;
  for (const match of text.matchAll(regex)) {
    if (pattern.accept === undefined || pattern.accept(match[0])) {
      count += 1;
    }
  }
  return count;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const LOCAL_PATH_PATTERNS: readonly RegExp[] = [
  /\/Users\/[^/\s]+\//g,
  /\/home\/[^/\s]+\//g,
  /[A-Za-z]:\\Users\\[^\\\s]+\\/g,
];

/** Rewrites home-directory prefixes to `~/` and reports how many were rewritten. */
export function generalizeLocalPaths(text: string): { text: string; replacements: number } {
  let result = text;
  let replacements = 0;
  for (const pattern of LOCAL_PATH_PATTERNS) {
    result = result.replace(pattern, () => {
      replacements += 1;
      return '~/';
    });
  }
  return { text: result, replacements };
}

/** Hash the human signs; covers exactly the statement, body and tags. */
export function promotionPayloadHash(payload: PromotionPayload): string {
  return hashPayload({ statement: payload.statement, body: payload.body, tags: [...payload.tags] });
}

type Blocked = Extract<PromotionGateVerdict, { kind: 'blocked' }>;

function blocked(
  stage: Blocked['stage'],
  reason: PromotionBlockReason,
  details: Readonly<Record<string, unknown>> = {},
  suggestedPayload?: PromotionPayload,
): Blocked {
  return suggestedPayload === undefined
    ? { kind: 'blocked', stage, reason, details }
    : { kind: 'blocked', stage, reason, details, suggestedPayload };
}

function evaluateLineage(request: PromotionRequest): Blocked | undefined {
  if (request.rootLineageIds.length === 0) {
    return blocked(1, 'lineage_unverifiable', { reason: 'no_lineage_roots' });
  }
  const nodes = new Map(request.lineage.map((node) => [node.id, node] as const));
  const visited = new Set<string>();
  const queue = [...request.rootLineageIds];
  for (let head = 0; head < queue.length; head += 1) {
    const id = queue[head];
    if (id === undefined || visited.has(id)) {
      continue;
    }
    visited.add(id);
    const node = nodes.get(id);
    if (node === undefined) {
      return blocked(1, 'lineage_unverifiable', { nodeId: id });
    }
    if (node.classification === 'restricted') {
      return blocked(1, 'lineage_restricted', { nodeId: id });
    }
    if (node.visibility === 'private') {
      return blocked(1, 'lineage_private', { nodeId: id });
    }
    if (node.storageScope === 'external_sidecar') {
      return blocked(1, 'lineage_sidecar', { nodeId: id });
    }
    queue.push(...node.derivedFrom);
  }
  return undefined;
}

function evaluateContentScan(request: PromotionRequest): Blocked | undefined {
  if (request.externalSecretScan.status === 'unavailable') {
    return blocked(2, 'secret_scan_unavailable');
  }
  if (request.externalSecretScan.status === 'findings') {
    return blocked(2, 'secret_detected', {
      source: 'external_scan',
      count: request.externalSecretScan.count,
    });
  }
  const strings = payloadStrings(request.payload);
  const secretHits: { label: string; count: number }[] = [];
  for (const pattern of SECRET_PATTERNS) {
    const count = strings.reduce((sum, text) => sum + countMatches(text, pattern), 0);
    if (count > 0) {
      secretHits.push({ label: pattern.label, count });
    }
  }
  if (secretHits.length > 0) {
    return blocked(2, 'secret_detected', { patterns: secretHits });
  }
  const piiHits: { label: string; count: number }[] = [];
  for (const pattern of PROMOTION_PII_PATTERNS) {
    const count = strings.reduce((sum, text) => sum + countMatches(text, pattern), 0);
    if (count > 0) {
      piiHits.push({ label: pattern.label, count });
    }
  }
  let termCount = 0;
  for (const term of request.sensitiveTerms) {
    if (term.trim() === '') {
      continue;
    }
    const regex = new RegExp(`(?<![A-Za-z0-9])${escapeRegex(term)}(?![A-Za-z0-9])`, 'gi');
    termCount += strings.reduce((sum, text) => sum + [...text.matchAll(regex)].length, 0);
  }
  if (termCount > 0) {
    piiHits.push({ label: 'sensitive_term', count: termCount });
  }
  if (piiHits.length > 0) {
    return blocked(2, 'pii_detected', { patterns: piiHits });
  }
  return undefined;
}

function evaluatePaths(request: PromotionRequest): Blocked | undefined {
  let replacements = 0;
  const rewrite = (text: string): string => {
    const result = generalizeLocalPaths(text);
    replacements += result.replacements;
    return result.text;
  };
  const suggested: PromotionPayload = {
    statement: rewrite(request.payload.statement),
    body: rewrite(request.payload.body),
    tags: request.payload.tags.map(rewrite),
  };
  if (replacements === 0) {
    return undefined;
  }
  return blocked(3, 'path_not_generalized', { replacements }, suggested);
}

function evaluateSignOff(request: PromotionRequest, payloadHash: string): Blocked | undefined {
  const { approval } = request;
  if (approval === undefined) {
    return blocked(4, 'approval_missing');
  }
  if (approval.action !== 'brain.promote') {
    return blocked(4, 'approval_action_mismatch', { action: approval.action });
  }
  if (approval.baseRev !== request.baseRev) {
    return blocked(4, 'base_revision_changed', {
      approvedBaseRev: approval.baseRev,
      currentBaseRev: request.baseRev,
    });
  }
  if (approval.payloadHash !== payloadHash) {
    return blocked(4, 'payload_hash_mismatch');
  }
  return undefined;
}

/** Runs the four stages in order and stops at the first block. */
function isSharedBrainScope(scope: BrainScope): boolean {
  return scope !== 'personal' && (scope.startsWith('team:') || scope.startsWith('company:'));
}

export function evaluatePromotion(request: PromotionRequest): PromotionGateVerdict {
  if (request.trigger !== 'human' || !request.actorIsHuman) {
    return blocked(0, 'auto_promotion_forbidden');
  }
  const sourceScope = parseBrainScope(String(request.sourceBrain));
  if (!sourceScope.ok) {
    return blocked(0, 'invalid_target', { brain: request.sourceBrain, role: 'source' });
  }
  const targetScope = parseBrainScope(String(request.targetBrain));
  if (!targetScope.ok || !isSharedBrainScope(request.targetBrain)) {
    return blocked(0, 'invalid_target', { targetBrain: request.targetBrain });
  }
  if (request.targetBrain === request.sourceBrain) {
    return blocked(0, 'invalid_target', { targetBrain: request.targetBrain });
  }
  const failure =
    evaluateLineage(request) ?? evaluateContentScan(request) ?? evaluatePaths(request);
  if (failure !== undefined) {
    return failure;
  }
  const payloadHash = promotionPayloadHash(request.payload);
  return evaluateSignOff(request, payloadHash) ?? { kind: 'pass', payloadHash };
}
