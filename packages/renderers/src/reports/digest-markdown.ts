// SPDX-License-Identifier: Apache-2.0
// Deterministic digest Markdown from structured digest input.

import { appError, assertNever, err, ok, type Result } from '@ambrosio/kernel';
import {
  DIGEST_SECTION_KEYS,
  type DigestKind,
  type DigestSectionKeyForKind,
} from '@ambrosio/schemas';

export type { DigestKind };

export type DigestItemReference =
  | { readonly kind: 'unit'; readonly ref: string }
  | { readonly kind: 'pr'; readonly repo: string; readonly number: number }
  | { readonly kind: 'run'; readonly id: string }
  | { readonly kind: 'event'; readonly id: string };

export type DigestItem = {
  readonly id: string;
  readonly statement: string;
  readonly references: readonly DigestItemReference[];
};

export type DigestStatisticLine = {
  readonly label: string;
  readonly value: string;
};

export type DigestSectionContent =
  | { readonly items: readonly DigestItem[] }
  | { readonly statistics: readonly DigestStatisticLine[] };

export type DigestRenderInput = {
  readonly kind: DigestKind;
  readonly sections: Readonly<
    Partial<Record<DigestSectionKeyForKind<DigestKind>, DigestSectionContent>>
  >;
};

const SECTION_HEADINGS: { readonly [K in DigestKind]: Record<string, string> } = {
  overnight: {
    dreamCycleResults: 'Dream Cycle results by risk class',
    codeDrift: 'Code drift',
    conflictsAwaitingMe: 'Conflicts awaiting me',
    preparationForToday: "Preparation for today's tickets",
    overnightCost: 'Cost of the night',
  },
  daily: {
    mergedPrsInWatchedAreas: 'Merged PRs in watched areas',
    prGraph: 'PR graph (blocked, ready, waiting on me)',
    myRunsAndReviews: 'My runs and reviews',
    ticketChangesOnMyTickets: 'Ticket changes on my tickets',
    notesIngested: 'Notes ingested',
    learningCards: 'Learning cards',
    suggestedResearchQuestions: 'Suggested research questions',
  },
  weekly: {
    themesOfTheWeek: 'Themes of the week',
    knowledgeGrowthByBook: 'Knowledge growth by book',
    acceptedAndRejectedProposals: 'Accepted and rejected proposals',
    mostStaleAreas: 'Most stale areas',
    learningProgress: 'Learning progress',
    recommendedReading: 'Recommended reading',
    retrospectivePatterns: 'Retrospective patterns',
    ecosystemDrift: 'Ecosystem drift',
    weeklyCost: 'Weekly cost',
  },
};

function escapeDigestText(text: string): string {
  return text.replace(/</g, '&lt;');
}

function formatReference(reference: DigestItemReference): string {
  switch (reference.kind) {
    case 'unit':
      return reference.ref;
    case 'pr':
      return `${reference.repo}#${reference.number}`;
    case 'run':
      return reference.id;
    case 'event':
      return reference.id;
    default:
      return assertNever(reference);
  }
}

function isSectionEmpty(content: DigestSectionContent): boolean {
  if ('items' in content) {
    return content.items.length === 0;
  }
  return content.statistics.length === 0;
}

function renderSectionBody(content: DigestSectionContent): Result<string> {
  if ('items' in content) {
    const lines: string[] = [];
    for (const item of content.items) {
      if (item.references.length === 0) {
        return err(
          appError(
            'validation_failed',
            'digest item must cite a unit, pull request, run or event',
            {
              itemId: item.id,
            },
          ),
        );
      }
      const refs = item.references.map((reference) => formatReference(reference)).join(', ');
      lines.push(`- ${escapeDigestText(item.statement)} (${refs})`);
    }
    return ok(lines.join('\n'));
  }
  const statLines = content.statistics.map(
    (line) => `- ${escapeDigestText(line.label)}: ${escapeDigestText(line.value)}`,
  );
  return ok(statLines.join('\n'));
}

function allowedSectionKeys(kind: DigestKind): readonly string[] {
  return DIGEST_SECTION_KEYS[kind];
}

/**
 * Renders a digest Markdown body for overnight, daily or weekly kinds. Sections follow the
 * canonical order for the kind; empty sections are omitted.
 */
export function renderDigestMarkdown(input: DigestRenderInput): Result<string> {
  const allowed = new Set(allowedSectionKeys(input.kind));
  for (const key of Object.keys(input.sections)) {
    if (!allowed.has(key)) {
      return err(
        appError('validation_failed', 'digest section key is not valid for the digest kind', {
          key,
          kind: input.kind,
        }),
      );
    }
  }

  const headings = SECTION_HEADINGS[input.kind];
  const blocks: string[] = [];

  for (const key of DIGEST_SECTION_KEYS[input.kind]) {
    const content = input.sections[key];
    if (content === undefined || isSectionEmpty(content)) {
      continue;
    }
    const bodyResult = renderSectionBody(content);
    if (!bodyResult.ok) {
      return bodyResult;
    }
    blocks.push(`## ${headings[key] ?? key}\n\n${bodyResult.value}`);
  }

  if (blocks.length === 0) {
    return ok('\n');
  }
  return ok(`${blocks.join('\n\n')}\n`);
}
