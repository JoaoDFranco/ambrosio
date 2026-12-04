// SPDX-License-Identifier: Apache-2.0
// Drift detection between stored ticket spec projections and live provider issues.

import { assertNever } from '@ambrosio/kernel';

/** Drift statuses aligned with ticket_link.drift_status database values. */
export const DRIFT_STATUSES = ['in_sync', 'drifted'] as const;

export type DriftStatus = (typeof DRIFT_STATUSES)[number];

/** Fields compared when detecting spec drift after publishing. */
export const DRIFT_COMPARED_FIELDS = [
  'summary',
  'descriptionHash',
  'issueType',
  'parent',
  'labels',
  'components',
] as const;

export type DriftComparedField = (typeof DRIFT_COMPARED_FIELDS)[number];

export type IssueProjection = {
  readonly provider: string;
  readonly summary: string;
  readonly descriptionHash: string;
  readonly issueType: string;
  readonly parent: string | null;
  readonly labels: readonly string[];
  readonly components: readonly string[];
};

export type FieldDriftEntry = {
  readonly field: DriftComparedField;
  readonly before: unknown;
  readonly after: unknown;
  readonly status: DriftStatus;
};

export type DriftReport = {
  readonly status: DriftStatus;
  readonly fields: readonly FieldDriftEntry[];
};

export type TicketLinkRunGate = {
  readonly confirmedSpecVersion: string;
  readonly latestSpecVersion: string;
  readonly driftStatus: DriftStatus;
};

function fieldValue(projection: IssueProjection, field: DriftComparedField): unknown {
  switch (field) {
    case 'summary':
      return projection.summary;
    case 'descriptionHash':
      return projection.descriptionHash;
    case 'issueType':
      return projection.issueType;
    case 'parent':
      return projection.parent;
    case 'labels':
      return projection.labels;
    case 'components':
      return projection.components;
    default:
      assertNever(field);
  }
}

function valuesEqual(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) {
      return false;
    }
    return left.every((item, index) => item === right[index]);
  }
  return left === right;
}

/** Compares stored and current issue projections field by field. */
export function detectDrift(
  storedProjection: IssueProjection,
  currentIssueProjection: IssueProjection,
): DriftReport {
  const fields: FieldDriftEntry[] = DRIFT_COMPARED_FIELDS.map((field) => {
    const before = fieldValue(storedProjection, field);
    const after = fieldValue(currentIssueProjection, field);
    const status: DriftStatus = valuesEqual(before, after) ? 'in_sync' : 'drifted';
    return { field, before, after, status };
  });

  const status: DriftStatus = fields.some((entry) => entry.status === 'drifted')
    ? 'drifted'
    : 'in_sync';

  return { status, fields };
}

/** True when agents may run against the confirmed latest spec with no drift. */
export function isSpecConfirmedForRun(link: TicketLinkRunGate): boolean {
  return link.confirmedSpecVersion === link.latestSpecVersion && link.driftStatus === 'in_sync';
}
