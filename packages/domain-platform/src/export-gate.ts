// SPDX-License-Identifier: Apache-2.0
// Export classification, visibility and redaction gate.

import { hashPayload, type Iso8601 } from '@ambrosio/kernel';
import type { BagLayer, Classification } from '@ambrosio/schemas';

import { escalateForScan, parseClassificationOrRestricted } from './classification';
import { redact, scan, type RedactionPattern, type ScanCounts } from './redaction';

export type ExportVisibility = BagLayer;

export const EXPORT_VISIBILITY_ORDER: readonly ExportVisibility[] = ['personal', 'team', 'public'];

const VISIBILITY_RANK: Readonly<Record<ExportVisibility, number>> = {
  personal: 0,
  team: 1,
  public: 2,
};

/** Returns negative when `left` is narrower than `right`. */
export function compareExportVisibility(left: ExportVisibility, right: ExportVisibility): number {
  return VISIBILITY_RANK[left] - VISIBILITY_RANK[right];
}

/** True when `item` is at least as wide as `target`. */
export function isExportVisibilityAtLeast(
  item: ExportVisibility,
  target: ExportVisibility,
): boolean {
  return compareExportVisibility(item, target) >= 0;
}

export interface ExportItem {
  readonly id: string;
  readonly workspaceId: string;
  readonly classification: Classification | undefined;
  readonly visibility: ExportVisibility | undefined;
  readonly fields: Readonly<Record<string, string>>;
}

export interface ExportConfidentialReceipt {
  readonly action: 'export.confidential';
  readonly approvalId: string;
  readonly payloadHash: string;
  readonly consumedAt: Iso8601;
}

export interface ExportGateContext {
  readonly workspaceId: string;
  /** Local-only exports may use `personal`; shared bag exports must use `team` or `public`. */
  readonly targetVisibility: ExportVisibility;
  readonly allowConfidential: boolean;
  readonly confidentialApproval?: ExportConfidentialReceipt;
  readonly extraRedactionPatterns?: readonly RedactionPattern[];
}

export type ExclusionReason =
  'restricted' | 'confidential_not_approved' | 'other_workspace' | 'visibility' | 'unclassified';

export interface ExcludedExportItem {
  readonly id: string;
  readonly reason: ExclusionReason;
}

export interface IncludedExportItem {
  readonly id: string;
  readonly classification: Classification;
  readonly visibility: ExportVisibility;
  readonly fields: Readonly<Record<string, string>>;
}

export interface ExportGateResult {
  readonly included: readonly IncludedExportItem[];
  readonly excluded: readonly ExcludedExportItem[];
  readonly redaction: ScanCounts;
  readonly requiresApproval: boolean;
}

export interface ExportManifestPayload {
  readonly itemIds: readonly string[];
  readonly targetVisibility: ExportVisibility;
}

/** Canonical export manifest hashed for export.confidential approvals. */
export function exportManifestPayload(
  itemIds: readonly string[],
  targetVisibility: ExportVisibility,
): ExportManifestPayload {
  const sorted = [...itemIds].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  return { itemIds: sorted, targetVisibility };
}

function aggregateCountsFixed(left: ScanCounts, right: ScanCounts): ScanCounts {
  return {
    secrets: left.secrets + right.secrets,
    pii: left.pii + right.pii,
    customerIds: left.customerIds + right.customerIds,
  };
}

function redactFields(
  fields: Readonly<Record<string, string>>,
  options: ExportGateContext,
): { readonly fields: Readonly<Record<string, string>>; readonly counts: ScanCounts } {
  const redacted: Record<string, string> = {};
  let counts: ScanCounts = { secrets: 0, pii: 0, customerIds: 0 };
  for (const [key, value] of Object.entries(fields)) {
    const result = redact(value, { extraPatterns: options.extraRedactionPatterns });
    redacted[key] = result.text;
    counts = aggregateCountsFixed(counts, result.counts);
  }
  return { fields: redacted, counts };
}

function scanFields(
  fields: Readonly<Record<string, string>>,
  options: ExportGateContext,
): ScanCounts {
  let counts: ScanCounts = { secrets: 0, pii: 0, customerIds: 0 };
  for (const value of Object.values(fields)) {
    const found = scan(value, { extraPatterns: options.extraRedactionPatterns });
    counts = aggregateCountsFixed(counts, found);
  }
  return counts;
}

function confidentialReceiptMatches(
  items: readonly ExportItem[],
  context: ExportGateContext,
): boolean {
  const receipt = context.confidentialApproval;
  if (receipt === undefined) {
    return false;
  }
  if (receipt.action !== 'export.confidential') {
    return false;
  }
  const manifest = exportManifestPayload(
    items.map((entry) => entry.id),
    context.targetVisibility,
  );
  return receipt.payloadHash === hashPayload(manifest);
}

function isKnownExportVisibility(value: ExportVisibility): boolean {
  for (const allowed of EXPORT_VISIBILITY_ORDER) {
    if (allowed === value) {
      return true;
    }
  }
  return false;
}

/** Personal target is local-only; shared exports use team or public targets. */
function itemVisibleForExportTarget(item: ExportVisibility, target: ExportVisibility): boolean {
  if (target === 'personal') {
    return item === 'personal';
  }
  return isExportVisibilityAtLeast(item, target);
}

/** Filters and redacts export items; restricted content never leaves. */
export function gateExport(
  items: readonly ExportItem[],
  context: ExportGateContext,
): ExportGateResult {
  const included: IncludedExportItem[] = [];
  const excluded: ExcludedExportItem[] = [];
  let redaction: ScanCounts = { secrets: 0, pii: 0, customerIds: 0 };
  let requiresApproval = false;

  const receiptOk = confidentialReceiptMatches(items, context);

  for (const entry of items) {
    if (entry.classification === undefined || entry.visibility === undefined) {
      excluded.push({ id: entry.id, reason: 'unclassified' });
      continue;
    }

    if (!isKnownExportVisibility(entry.visibility)) {
      excluded.push({ id: entry.id, reason: 'unclassified' });
      continue;
    }

    const classification = parseClassificationOrRestricted(entry.classification);
    const visibility = entry.visibility;

    if (entry.workspaceId !== context.workspaceId) {
      excluded.push({ id: entry.id, reason: 'other_workspace' });
      continue;
    }

    if (!itemVisibleForExportTarget(visibility, context.targetVisibility)) {
      excluded.push({ id: entry.id, reason: 'visibility' });
      continue;
    }

    if (classification === 'restricted') {
      excluded.push({ id: entry.id, reason: 'restricted' });
      continue;
    }

    const fieldCounts = scanFields(entry.fields, context);
    redaction = aggregateCountsFixed(redaction, fieldCounts);
    const escalated = escalateForScan(classification, fieldCounts);
    if (escalated === 'restricted') {
      excluded.push({ id: entry.id, reason: 'restricted' });
      continue;
    }

    if (classification === 'confidential') {
      if (!context.allowConfidential || !receiptOk) {
        if (context.allowConfidential && !receiptOk) {
          requiresApproval = true;
        }
        excluded.push({
          id: entry.id,
          reason: 'confidential_not_approved',
        });
        continue;
      }
    }

    const redacted = redactFields(entry.fields, context);
    redaction = aggregateCountsFixed(redaction, redacted.counts);
    included.push({
      id: entry.id,
      classification,
      visibility,
      fields: redacted.fields,
    });
  }

  return { included, excluded, redaction, requiresApproval };
}
