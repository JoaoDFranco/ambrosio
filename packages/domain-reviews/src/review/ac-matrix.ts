// SPDX-License-Identifier: Apache-2.0
// Acceptance-criteria coverage matrix for ticket-conformance review.

export type AcEvidenceStatus = 'covered' | 'partial' | 'missing';

export type AcceptanceCriterion = {
  readonly id: string;
  readonly text: string;
};

export type CriterionEvidence = {
  readonly criterionId: string;
  readonly paths: readonly string[];
  readonly status: AcEvidenceStatus;
};

export type AcMatrixRow = {
  readonly criterion: AcceptanceCriterion;
  readonly status: AcEvidenceStatus;
  readonly evidencePaths: readonly string[];
};

export type AcMatrix = {
  readonly rows: readonly AcMatrixRow[];
  readonly outOfScopeChanges: readonly string[];
};

/** Maps each acceptance criterion to evidence and lists unmapped changed paths. */
export function buildAcMatrix(
  criteria: readonly AcceptanceCriterion[],
  evidence: readonly CriterionEvidence[],
  changedPaths: readonly string[],
): AcMatrix {
  const evidenceById = new Map<string, CriterionEvidence>();
  for (const entry of evidence) {
    evidenceById.set(entry.criterionId, entry);
  }

  const mappedPaths = new Set<string>();
  const rows: AcMatrixRow[] = criteria.map((criterion) => {
    const match = evidenceById.get(criterion.id);
    if (match === undefined) {
      return {
        criterion,
        status: 'missing',
        evidencePaths: [],
      };
    }
    for (const path of match.paths) {
      mappedPaths.add(path);
    }
    return {
      criterion,
      status: match.status,
      evidencePaths: [...match.paths],
    };
  });

  const outOfScopeChanges = changedPaths.filter((path) => !mappedPaths.has(path)).sort();

  return { rows, outOfScopeChanges };
}
