// SPDX-License-Identifier: Apache-2.0
// Deterministic pull request review findings Markdown report.

import { ok, type Result } from '@ambrosio/kernel';
import type { FindingSeverity, ReviewFinding } from '@ambrosio/schemas';

type FindingReference = ReviewFinding['references'][number];

export type ReviewReportInput = {
  readonly repo: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly policyVersion: string;
  readonly findings: readonly ReviewFinding[];
};

const SEVERITY_ORDER: readonly FindingSeverity[] = ['important', 'nit', 'pre_existing'];

function escapeMarkdownText(text: string): string {
  return text.replace(/</g, '&lt;');
}

function formatReference(reference: FindingReference): string {
  return `${reference.kind} ${reference.ref}`;
}

function formatVerifier(finding: ReviewFinding): string {
  if (finding.verifier === undefined) {
    return 'verifier: pending';
  }
  const methods = finding.verifier.checkedBy.join(', ');
  return `verifier: ${finding.verifier.agree}/${finding.verifier.votes} (${methods})`;
}

function formatHumanVerdict(finding: ReviewFinding): string {
  if (finding.humanVerdict === null) {
    return 'human verdict: none recorded';
  }
  return `human verdict: ${finding.humanVerdict}`;
}

function renderFinding(finding: ReviewFinding, includeHeadSha: boolean): string {
  const location = `${finding.location.path}:${finding.location.startLine}-${finding.location.endLine}`;
  const references =
    finding.references.length === 0
      ? 'references: none'
      : `references: ${finding.references.map((reference) => formatReference(reference)).join('; ')}`;
  const lines = [
    `### ${escapeMarkdownText(finding.dimension)} (${finding.severity})`,
    `- location: ${escapeMarkdownText(location)}`,
    `- claim: ${escapeMarkdownText(finding.claim)}`,
    `- scenario: ${escapeMarkdownText(finding.scenario)}`,
    `- ${references}`,
    `- ${formatVerifier(finding)}`,
    `- ${formatHumanVerdict(finding)}`,
  ];
  if (includeHeadSha) {
    lines.splice(1, 0, `- head SHA: ${finding.headSha}`);
  }
  return lines.join('\n');
}

function renderSeverityGroup(
  severity: FindingSeverity,
  findings: readonly ReviewFinding[],
): string {
  if (findings.length === 0) {
    return '';
  }
  const title =
    severity === 'pre_existing' ? 'Pre-existing' : severity === 'important' ? 'Important' : 'Nit';
  return `## ${title}\n\n${findings.map((finding) => renderFinding(finding, false)).join('\n\n')}`;
}

/**
 * Renders review findings for the current head SHA and lists earlier-commit findings separately.
 * The report describes findings only; it does not state a merge outcome.
 */
export function renderReviewReportMarkdown(input: ReviewReportInput): Result<string> {
  const current: ReviewFinding[] = [];
  const stale: ReviewFinding[] = [];
  for (const finding of input.findings) {
    if (finding.headSha === input.headSha) {
      current.push(finding);
    } else {
      stale.push(finding);
    }
  }

  const header = [
    `# Review report: ${escapeMarkdownText(input.repo)}#${input.prNumber}`,
    `- head SHA: ${input.headSha}`,
    `- policy version: ${escapeMarkdownText(input.policyVersion)}`,
  ].join('\n');

  const bodyParts: string[] = [header];

  for (const severity of SEVERITY_ORDER) {
    const group = current.filter((finding) => finding.severity === severity);
    const rendered = renderSeverityGroup(severity, group);
    if (rendered.length > 0) {
      bodyParts.push(rendered);
    }
  }

  if (stale.length > 0) {
    bodyParts.push(
      `## Stale (earlier commit)\n\n${stale.map((finding) => renderFinding(finding, true)).join('\n\n')}`,
    );
  }

  return ok(`${bodyParts.join('\n\n')}\n`);
}
