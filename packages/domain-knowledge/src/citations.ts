// SPDX-License-Identifier: Apache-2.0
// Citation parsing and claim validation against the context manifest and tool log.

import { ok, type Result } from '@ambrosio/kernel';
import type { ContextManifest } from '@ambrosio/schemas';

export type Citation =
  | { readonly kind: 'unit'; readonly unitKey: string; readonly revision: number }
  | { readonly kind: 'reference'; readonly key: string }
  | { readonly kind: 'tool'; readonly toolCallId: string };

export type AgentClaim = {
  readonly id: string;
  readonly text: string;
  readonly citations: readonly string[];
};

export type CitationIssue =
  | { readonly kind: 'uncited'; readonly claimId: string }
  | { readonly kind: 'unknown_ref'; readonly claimId: string; readonly citation: string }
  | {
      readonly kind: 'revision_mismatch';
      readonly claimId: string;
      readonly citation: string;
      readonly manifestRevision: number;
      readonly citedRevision: number;
    };

export type CitationReport = {
  readonly issues: readonly CitationIssue[];
};

const UNIT_CITATION_PATTERN = /^(.+)@r(\d+)$/;
const TOOL_CALL_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseUnitRevision(
  ref: string,
): { readonly unitKey: string; readonly revision: number } | null {
  const match = UNIT_CITATION_PATTERN.exec(ref);
  if (!match) {
    return null;
  }
  const revision = Number(match[2]);
  if (!Number.isInteger(revision) || revision < 1 || match[1] === undefined) {
    return null;
  }
  return { unitKey: match[1], revision };
}

/** Parses unit revisions, reference keys and logged tool-call identifiers. */
export function parseCitation(raw: string): Citation | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const unit = parseUnitRevision(trimmed);
  if (unit) {
    return { kind: 'unit', unitKey: unit.unitKey, revision: unit.revision };
  }
  if (TOOL_CALL_ID_PATTERN.test(trimmed)) {
    return { kind: 'tool', toolCallId: trimmed.toLowerCase() };
  }
  return { kind: 'reference', key: trimmed };
}

type ManifestIndexes = {
  readonly refs: ReadonlySet<string>;
  readonly unitRevisions: ReadonlyMap<string, ReadonlySet<number>>;
};

function indexManifest(manifest: ContextManifest): ManifestIndexes {
  const refs = new Set<string>();
  const unitRevisions = new Map<string, Set<number>>();
  for (const item of manifest.items) {
    refs.add(item.ref);
    const parsed = parseUnitRevision(item.ref);
    if (parsed) {
      const existing = unitRevisions.get(parsed.unitKey) ?? new Set<number>();
      existing.add(parsed.revision);
      unitRevisions.set(parsed.unitKey, existing);
    }
  }
  return { refs, unitRevisions };
}

function normalizeToolLog(toolLog: ReadonlySet<string>): ReadonlySet<string> {
  const normalized = new Set<string>();
  for (const id of toolLog) {
    normalized.add(id.toLowerCase());
  }
  return normalized;
}

function toolLogContains(toolCallId: string, normalizedLog: ReadonlySet<string>): boolean {
  return normalizedLog.has(toolCallId.toLowerCase());
}

function buildReport(
  claims: readonly AgentClaim[],
  manifest: ContextManifest,
  toolLog: ReadonlySet<string>,
): CitationReport {
  const indexes = indexManifest(manifest);
  const normalizedToolLog = normalizeToolLog(toolLog);
  const issues: CitationIssue[] = [];

  for (const claim of claims) {
    if (claim.citations.length === 0) {
      issues.push({ kind: 'uncited', claimId: claim.id });
      continue;
    }
    for (const citationRaw of claim.citations) {
      const parsed = parseCitation(citationRaw);
      if (!parsed) {
        issues.push({ kind: 'unknown_ref', claimId: claim.id, citation: citationRaw });
        continue;
      }
      switch (parsed.kind) {
        case 'tool':
          if (!toolLogContains(parsed.toolCallId, normalizedToolLog)) {
            issues.push({ kind: 'unknown_ref', claimId: claim.id, citation: citationRaw });
          }
          break;
        case 'reference':
          if (!indexes.refs.has(parsed.key) && !toolLogContains(parsed.key, normalizedToolLog)) {
            issues.push({ kind: 'unknown_ref', claimId: claim.id, citation: citationRaw });
          }
          break;
        case 'unit': {
          const manifestRevisions = indexes.unitRevisions.get(parsed.unitKey);
          if (manifestRevisions === undefined || manifestRevisions.size === 0) {
            issues.push({ kind: 'unknown_ref', claimId: claim.id, citation: citationRaw });
            break;
          }
          if (!manifestRevisions.has(parsed.revision)) {
            const manifestRevision = Math.max(...manifestRevisions);
            issues.push({
              kind: 'revision_mismatch',
              claimId: claim.id,
              citation: citationRaw,
              manifestRevision,
              citedRevision: parsed.revision,
            });
          }
          break;
        }
        default:
          break;
      }
    }
  }

  return { issues };
}

/** Succeeds only when every claim is cited and every citation resolves to the manifest or tool log. */
export function validateClaims(
  claims: readonly AgentClaim[],
  manifest: ContextManifest,
  toolLog: ReadonlySet<string>,
): Result<void, CitationReport> {
  const report = buildReport(claims, manifest, toolLog);
  if (report.issues.length === 0) {
    return ok(undefined);
  }
  return { ok: false, error: report };
}
