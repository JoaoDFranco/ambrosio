// SPDX-License-Identifier: Apache-2.0
// Deterministic retrospective Markdown from structured report input.

import { appError, err, ok, type Result } from '@ambrosio/kernel';

export type RetrospectiveDeviation = {
  readonly description: string;
  readonly reason: string;
};

export type RetrospectiveReportInput = {
  readonly whatHappened: readonly string[];
  readonly deviations: readonly RetrospectiveDeviation[];
  readonly knowledgeUsed: readonly string[];
  readonly knowledgeMissing: readonly string[];
  readonly proposals: readonly string[];
  readonly studyPlanItems: readonly string[];
  readonly followUpTicketDrafts: readonly string[];
  readonly myReflections?: string;
};

function escapeMarkdownText(text: string): string {
  return text.replace(/</g, '&lt;');
}

function renderBulletLines(lines: readonly string[]): string {
  return lines.map((line) => `- ${escapeMarkdownText(line)}`).join('\n');
}

function joinSections(sections: readonly string[]): string {
  return `${sections.filter((section) => section.length > 0).join('\n\n')}\n`;
}

/**
 * Renders a retrospective Markdown report with fixed section order and a separate reflections
 * section when human-track text is present.
 */
export function renderRetrospectiveMarkdown(input: RetrospectiveReportInput): Result<string> {
  if (input.whatHappened.length !== 5) {
    return err(
      appError('validation_failed', 'what happened summary must contain exactly five lines'),
    );
  }

  const sections: string[] = [
    `## What happened\n\n${input.whatHappened.map((line) => escapeMarkdownText(line)).join('\n')}`,
    `## Deviations from the plan and why\n\n${input.deviations.length === 0 ? '_None._' : input.deviations.map((entry) => `- ${escapeMarkdownText(entry.description)} — ${escapeMarkdownText(entry.reason)}`).join('\n')}`,
    `## Knowledge used\n\n${input.knowledgeUsed.length === 0 ? '_None._' : renderBulletLines(input.knowledgeUsed)}`,
    `## Knowledge missing\n\n${input.knowledgeMissing.length === 0 ? '_None._' : renderBulletLines(input.knowledgeMissing)}`,
    `## Proposals\n\n${input.proposals.length === 0 ? '_None._' : renderBulletLines(input.proposals)}`,
    `## Study plan items\n\n${input.studyPlanItems.length === 0 ? '_None._' : renderBulletLines(input.studyPlanItems)}`,
    `## Follow-up ticket drafts\n\n${input.followUpTicketDrafts.length === 0 ? '_None._' : renderBulletLines(input.followUpTicketDrafts)}`,
  ];

  if (input.myReflections !== undefined && input.myReflections.trim().length > 0) {
    sections.push(`## My reflections\n\n${escapeMarkdownText(input.myReflections.trim())}`);
  }

  return ok(joinSections(sections));
}
