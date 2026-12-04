// SPDX-License-Identifier: Apache-2.0
// Stable finding fingerprints and deduplication by severity and verifier agreement.

import { hashPayload } from '@ambrosio/kernel';

import { compareFindingSeverity, type Finding } from './finding';
import type { ReviewDimensionKey } from './dimensions';

export type FingerprintInput = {
  readonly dimension: ReviewDimensionKey;
  readonly path: string;
  readonly class: string;
};

/** Normalises paths for fingerprinting: forward slashes and no leading `./`. */
export function normaliseReviewPath(path: string): string {
  const withSlashes = path.replace(/\\/g, '/');
  if (withSlashes.startsWith('./')) {
    return withSlashes.slice(2);
  }
  return withSlashes;
}

/** Returns a stable fingerprint from dimension, normalised path and class only. */
export function computeFingerprint(input: FingerprintInput): string {
  const payload = {
    dimension: input.dimension,
    path: normaliseReviewPath(input.path),
    class: input.class,
  };
  return hashPayload(payload);
}

function verifierScore(finding: Finding): number {
  const verifier = finding.verifier;
  if (verifier === undefined) {
    return 0;
  }
  return verifier.agree * 1000 + verifier.votes;
}

function preferFinding(current: Finding, candidate: Finding): Finding {
  const severityCompare = compareFindingSeverity(candidate.severity, current.severity);
  if (severityCompare < 0) {
    return candidate;
  }
  if (severityCompare > 0) {
    return current;
  }
  if (verifierScore(candidate) > verifierScore(current)) {
    return candidate;
  }
  return current;
}

/** Keeps one finding per fingerprint, preferring higher severity then verifier agreement. */
export function dedupeByFingerprint(findings: readonly Finding[]): readonly Finding[] {
  const byFingerprint = new Map<string, Finding>();
  for (const finding of findings) {
    const key = finding.fingerprint;
    const existing = byFingerprint.get(key);
    if (existing === undefined) {
      byFingerprint.set(key, finding);
      continue;
    }
    byFingerprint.set(key, preferFinding(existing, finding));
  }
  return [...byFingerprint.values()];
}

export function fingerprintPartsFromFinding(finding: Finding): FingerprintInput {
  return {
    dimension: finding.dimension,
    path: finding.location.path,
    class: finding.class,
  };
}
