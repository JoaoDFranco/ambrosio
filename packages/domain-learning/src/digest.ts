// SPDX-License-Identifier: Apache-2.0
// Digest composition from computed inputs: overnight, daily and weekly learning loops.

import {
  appError,
  assertNever,
  canonicalJson,
  err,
  ok,
  type AppError,
  type Result,
} from '@ambrosio/kernel';
import { DIGEST_SECTION_KEYS, type DreamProposal, type DreamRiskClass } from '@ambrosio/schemas';

function compareCodeUnits(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  const sharedLength = Math.min(left.length, right.length);
  for (let index = 0; index < sharedLength; index += 1) {
    const difference = left.charCodeAt(index) - right.charCodeAt(index);
    if (difference !== 0) {
      return difference;
    }
  }
  return left.length - right.length;
}

export { DIGEST_SECTION_KEYS };

export const DIGEST_KINDS = ['overnight', 'daily', 'weekly'] as const;
export type DigestKind = (typeof DIGEST_KINDS)[number];

export const DIGEST_ACTIONS = [
  'accept',
  'edit',
  'reject',
  'open_in_book',
  'explain_more',
  'research_this',
  'write_note',
] as const;
export type DigestAction = (typeof DIGEST_ACTIONS)[number];

export type DigestReference =
  | { readonly kind: 'unit'; readonly ref: string }
  | { readonly kind: 'pr'; readonly repo: string; readonly number: number }
  | { readonly kind: 'run'; readonly id: string }
  | { readonly kind: 'event'; readonly id: string };

export type DigestItem = {
  readonly id: string;
  readonly statement: string;
  readonly references: readonly DigestReference[];
  readonly actions: readonly DigestAction[];
  readonly proposalId?: string;
  readonly prose?: string;
};

export type DigestStatisticLine = {
  readonly label: string;
  readonly value: string;
};

export type DigestCostTotal = {
  readonly currency: string;
  readonly amount: number;
};

export type DigestBookGrowthEntry = {
  readonly bookKey: string;
  readonly unitCount: number;
};

export type DigestEcosystemDriftEntry = {
  readonly label: string;
  readonly count: number;
};

export type DigestSection = {
  readonly key: DigestSectionKey;
  readonly items?: readonly DigestItem[];
  readonly statistics?: readonly DigestStatisticLine[];
};

export type DigestContent = {
  readonly kind: DigestKind;
  readonly period: string;
  readonly sections: readonly DigestSection[];
};

export const DAILY_CARDS_MIN = 3;
export const DAILY_CARDS_MAX = 5;

type DigestSectionKey =
  | (typeof DIGEST_SECTION_KEYS.overnight)[number]
  | (typeof DIGEST_SECTION_KEYS.daily)[number]
  | (typeof DIGEST_SECTION_KEYS.weekly)[number];

export type DigestItemDraft = {
  readonly id: string;
  readonly statement: string;
  readonly references: readonly DigestReference[];
  readonly proposalId?: string;
};

export type OvernightDigestInput = {
  readonly dream: {
    readonly shadow: boolean;
    readonly proposals: readonly DreamProposal[];
    readonly shadowProposalCount: number;
  };
  readonly ambrosioHealth: readonly DigestItemDraft[];
  readonly codeDrift: readonly DigestItemDraft[];
  readonly conflictsAwaitingMe: readonly DigestItemDraft[];
  readonly preparationForToday: readonly DigestItemDraft[];
  readonly overnightCost?: DigestCostTotal;
};

export type DailyDigestInput = {
  readonly asOf: Date;
  readonly mergedPrsInWatchedAreas: readonly DigestItemDraft[];
  readonly prGraph: readonly DigestItemDraft[];
  readonly myRunsAndReviews: readonly DigestItemDraft[];
  readonly ticketChangesOnMyTickets: readonly DigestItemDraft[];
  readonly notesIngested: readonly DigestItemDraft[];
  readonly dueLearningCards: readonly DailyCardDraft[];
  readonly suggestedResearchQuestions: readonly DigestItemDraft[];
};

export type WeeklyDigestInput = {
  readonly themesOfTheWeek: readonly DigestItemDraft[];
  readonly knowledgeGrowthByBook: readonly DigestBookGrowthEntry[];
  readonly acceptedAndRejectedProposals: readonly DigestItemDraft[];
  readonly mostStaleAreas: readonly DigestItemDraft[];
  readonly learningProgress: readonly DigestItemDraft[];
  readonly recommendedReading: readonly DigestItemDraft[];
  readonly retrospectivePatterns: readonly DigestItemDraft[];
  readonly ecosystemDrift: readonly DigestEcosystemDriftEntry[];
  readonly weeklyCost?: DigestCostTotal;
};

export type ComposeDigestInput = OvernightDigestInput | DailyDigestInput | WeeklyDigestInput;

export type DailyCardDraft = DigestItemDraft & {
  readonly dueAt: string;
};

const PROPOSAL_ACTIONS: readonly DigestAction[] = [
  'accept',
  'edit',
  'reject',
  'open_in_book',
  'explain_more',
  'research_this',
  'write_note',
];

const STANDARD_ACTIONS: readonly DigestAction[] = [
  'open_in_book',
  'explain_more',
  'research_this',
  'write_note',
];

const RISK_CLASS_ORDER: readonly DreamRiskClass[] = ['A', 'B', 'C', 'D'];

function referenceSortKey(reference: DigestReference): string {
  switch (reference.kind) {
    case 'unit':
      return `unit:${reference.ref}`;
    case 'pr':
      return `pr:${reference.repo}#${reference.number}`;
    case 'run':
      return `run:${reference.id}`;
    case 'event':
      return `event:${reference.id}`;
    default:
      return assertNever(reference);
  }
}

function itemSortKey(item: DigestItem): string {
  const refs = item.references.map(referenceSortKey).sort(compareCodeUnits);
  return refs.join('|');
}

function sortItems(items: readonly DigestItem[]): readonly DigestItem[] {
  return [...items].sort((left, right) => {
    const keyCompare = compareCodeUnits(itemSortKey(left), itemSortKey(right));
    if (keyCompare !== 0) {
      return keyCompare;
    }
    return compareCodeUnits(left.id, right.id);
  });
}

function formatMoneyAmount(amount: number): string {
  return amount.toFixed(2);
}

function statisticsFromCostTotal(
  total: DigestCostTotal | undefined,
): readonly DigestStatisticLine[] {
  if (total === undefined || total.currency.length === 0 || !Number.isFinite(total.amount)) {
    return [];
  }
  return [{ label: total.currency, value: formatMoneyAmount(total.amount) }];
}

function statisticsFromBookGrowth(
  entries: readonly DigestBookGrowthEntry[],
): readonly DigestStatisticLine[] {
  return [...entries]
    .sort((left, right) => compareCodeUnits(left.bookKey, right.bookKey))
    .map((entry) => ({
      label: entry.bookKey,
      value: String(entry.unitCount),
    }));
}

function statisticsFromEcosystemDrift(
  entries: readonly DigestEcosystemDriftEntry[],
): readonly DigestStatisticLine[] {
  return [...entries]
    .sort((left, right) => compareCodeUnits(left.label, right.label))
    .map((entry) => ({
      label: entry.label,
      value: String(entry.count),
    }));
}

function validateReferences(items: readonly DigestItemDraft[]): Result<void, AppError> {
  for (const item of items) {
    if (item.references.length === 0) {
      return err(
        appError('validation_failed', 'digest item must cite a unit, pull request, run or event', {
          itemId: item.id,
        }),
      );
    }
  }
  return ok(undefined);
}

function finalizeItem(draft: DigestItemDraft): DigestItem {
  const isProposal = draft.proposalId !== undefined;
  const actions = isProposal ? PROPOSAL_ACTIONS : STANDARD_ACTIONS;
  const item: DigestItem = {
    id: draft.id,
    statement: draft.statement,
    references: draft.references,
    actions,
  };
  if (isProposal) {
    return { ...item, proposalId: draft.proposalId };
  }
  return item;
}

function finalizeItems(drafts: readonly DigestItemDraft[]): readonly DigestItem[] {
  return sortItems(drafts.map(finalizeItem));
}

function proposalReferences(proposal: DreamProposal): readonly DigestReference[] {
  return proposal.units.map((unitRef) => ({ kind: 'unit' as const, ref: unitRef }));
}

function proposalStatement(proposal: DreamProposal): string {
  return `Dream proposal ${proposal.op} (class ${proposal.riskClass})`;
}

function finalizeDreamProposals(
  proposals: readonly DreamProposal[],
): Result<readonly DigestItem[], AppError> {
  const ordered: DigestItem[] = [];
  for (const riskClass of RISK_CLASS_ORDER) {
    const classProposals = proposals.filter((proposal) => proposal.riskClass === riskClass);
    const drafts: DigestItemDraft[] = classProposals.map((proposal) => ({
      id: proposal.id,
      statement: proposalStatement(proposal),
      references: proposalReferences(proposal),
      proposalId: proposal.id,
    }));
    const validation = validateReferences(drafts);
    if (!validation.ok) {
      return validation;
    }
    ordered.push(...sortItems(drafts.map(finalizeItem)));
  }
  return ok(ordered);
}

function dreamSectionItems(input: OvernightDigestInput): Result<
  {
    readonly items?: readonly DigestItem[];
    readonly statistics?: readonly DigestStatisticLine[];
  },
  AppError
> {
  const healthValidation = validateReferences(input.ambrosioHealth);
  if (!healthValidation.ok) {
    return healthValidation;
  }
  const healthItems = finalizeItems(input.ambrosioHealth);
  if (input.dream.shadow) {
    const statistics: DigestStatisticLine[] = [
      {
        label: 'Shadow mode proposals',
        value: String(input.dream.shadowProposalCount),
      },
    ];
    if (healthItems.length === 0) {
      return ok({ statistics });
    }
    return ok({ items: healthItems, statistics });
  }

  const proposalResult = finalizeDreamProposals(input.dream.proposals);
  if (!proposalResult.ok) {
    return proposalResult;
  }
  const proposalItems = proposalResult.value;
  if (healthItems.length === 0) {
    return ok({ items: proposalItems });
  }
  return ok({ items: [...healthItems, ...proposalItems] });
}

function sectionFromItems(
  key: DigestSectionKey,
  drafts: readonly DigestItemDraft[],
): Result<DigestSection | null, AppError> {
  const validation = validateReferences(drafts);
  if (!validation.ok) {
    return validation;
  }
  const items = finalizeItems(drafts);
  if (items.length === 0) {
    return ok(null);
  }
  return ok({ key, items });
}

function sectionFromStatistics(
  key: DigestSectionKey,
  statistics: readonly DigestStatisticLine[],
): DigestSection | null {
  if (statistics.length === 0) {
    return null;
  }
  return { key, statistics: [...statistics] };
}

function sectionFromMixed(
  key: DigestSectionKey,
  content: {
    readonly items?: readonly DigestItem[];
    readonly statistics?: readonly DigestStatisticLine[];
  },
): DigestSection | null {
  const hasItems = content.items !== undefined && content.items.length > 0;
  const hasStats = content.statistics !== undefined && content.statistics.length > 0;
  if (!hasItems && !hasStats) {
    return null;
  }
  if (hasItems && hasStats) {
    return {
      key,
      items: content.items,
      statistics: content.statistics,
    };
  }
  if (hasItems) {
    return { key, items: content.items };
  }
  return { key, statistics: content.statistics };
}

export function selectDailyLearningCardDrafts(
  cards: readonly DailyCardDraft[],
  now: Date,
): readonly DailyCardDraft[] {
  const due = cards
    .filter((card) => new Date(card.dueAt).getTime() <= now.getTime())
    .sort((left, right) => {
      const dueCompare = new Date(left.dueAt).getTime() - new Date(right.dueAt).getTime();
      if (dueCompare !== 0) {
        return dueCompare;
      }
      return compareCodeUnits(left.id, right.id);
    });
  if (due.length < DAILY_CARDS_MIN) {
    return due;
  }
  return due.slice(0, Math.min(DAILY_CARDS_MAX, due.length));
}

function composeOvernight(
  input: OvernightDigestInput,
  period: string,
): Result<DigestContent, AppError> {
  const dreamResult = dreamSectionItems(input);
  if (!dreamResult.ok) {
    return dreamResult;
  }
  const sections: DigestSection[] = [];
  const dreamSection = sectionFromMixed('dreamCycleResults', dreamResult.value);
  if (dreamSection !== null) {
    sections.push(dreamSection);
  }

  const itemSections: Array<Result<DigestSection | null, AppError>> = [
    sectionFromItems('codeDrift', input.codeDrift),
    sectionFromItems('conflictsAwaitingMe', input.conflictsAwaitingMe),
    sectionFromItems('preparationForToday', input.preparationForToday),
  ];
  for (const sectionResult of itemSections) {
    if (!sectionResult.ok) {
      return sectionResult;
    }
    if (sectionResult.value !== null) {
      sections.push(sectionResult.value);
    }
  }

  const costSection = sectionFromStatistics(
    'overnightCost',
    statisticsFromCostTotal(input.overnightCost),
  );
  if (costSection !== null) {
    sections.push(costSection);
  }

  return ok({
    kind: 'overnight',
    period,
    sections: orderSections('overnight', sections),
  });
}

function composeDaily(input: DailyDigestInput, period: string): Result<DigestContent, AppError> {
  const selectedCards = selectDailyLearningCardDrafts(input.dueLearningCards, input.asOf);

  const sectionEntries: Array<[DigestSectionKey, Result<DigestSection | null, AppError>]> = [
    [
      'mergedPrsInWatchedAreas',
      sectionFromItems('mergedPrsInWatchedAreas', input.mergedPrsInWatchedAreas),
    ],
    ['prGraph', sectionFromItems('prGraph', input.prGraph)],
    ['myRunsAndReviews', sectionFromItems('myRunsAndReviews', input.myRunsAndReviews)],
    [
      'ticketChangesOnMyTickets',
      sectionFromItems('ticketChangesOnMyTickets', input.ticketChangesOnMyTickets),
    ],
    ['notesIngested', sectionFromItems('notesIngested', input.notesIngested)],
    ['learningCards', sectionFromItems('learningCards', selectedCards)],
    [
      'suggestedResearchQuestions',
      sectionFromItems('suggestedResearchQuestions', input.suggestedResearchQuestions),
    ],
  ];

  const sections: DigestSection[] = [];
  for (const [, sectionResult] of sectionEntries) {
    if (!sectionResult.ok) {
      return sectionResult;
    }
    if (sectionResult.value !== null) {
      sections.push(sectionResult.value);
    }
  }

  return ok({
    kind: 'daily',
    period,
    sections: orderSections('daily', sections),
  });
}

function composeWeekly(input: WeeklyDigestInput, period: string): Result<DigestContent, AppError> {
  const sections: DigestSection[] = [];

  const themes = sectionFromItems('themesOfTheWeek', input.themesOfTheWeek);
  if (!themes.ok) {
    return themes;
  }
  if (themes.value !== null) {
    sections.push(themes.value);
  }

  const growth = sectionFromStatistics(
    'knowledgeGrowthByBook',
    statisticsFromBookGrowth(input.knowledgeGrowthByBook),
  );
  if (growth !== null) {
    sections.push(growth);
  }

  const itemSections: Array<[DigestSectionKey, readonly DigestItemDraft[]]> = [
    ['acceptedAndRejectedProposals', input.acceptedAndRejectedProposals],
    ['mostStaleAreas', input.mostStaleAreas],
    ['learningProgress', input.learningProgress],
    ['recommendedReading', input.recommendedReading],
    ['retrospectivePatterns', input.retrospectivePatterns],
  ];

  for (const [key, drafts] of itemSections) {
    const sectionResult = sectionFromItems(key, drafts);
    if (!sectionResult.ok) {
      return sectionResult;
    }
    if (sectionResult.value !== null) {
      sections.push(sectionResult.value);
    }
  }

  const drift = sectionFromStatistics(
    'ecosystemDrift',
    statisticsFromEcosystemDrift(input.ecosystemDrift),
  );
  if (drift !== null) {
    sections.push(drift);
  }
  const cost = sectionFromStatistics('weeklyCost', statisticsFromCostTotal(input.weeklyCost));
  if (cost !== null) {
    sections.push(cost);
  }

  return ok({
    kind: 'weekly',
    period,
    sections: orderSections('weekly', sections),
  });
}

function orderSections(
  kind: DigestKind,
  sections: readonly DigestSection[],
): readonly DigestSection[] {
  const order = DIGEST_SECTION_KEYS[kind];
  const byKey = new Map(sections.map((section) => [section.key, section]));
  const ordered: DigestSection[] = [];
  for (const key of order) {
    const section = byKey.get(key);
    if (section !== undefined) {
      ordered.push(section);
    }
  }
  return ordered;
}

function isOvernightDigestInput(input: ComposeDigestInput): input is OvernightDigestInput {
  return 'dream' in input;
}

function isDailyDigestInput(input: ComposeDigestInput): input is DailyDigestInput {
  return 'asOf' in input;
}

function isWeeklyDigestInput(input: ComposeDigestInput): input is WeeklyDigestInput {
  return 'themesOfTheWeek' in input && !('asOf' in input);
}

export function composeDigest(
  kind: DigestKind,
  input: ComposeDigestInput,
  period: string,
): Result<DigestContent, AppError> {
  if (period.length === 0) {
    return err(appError('validation_failed', 'digest period is required'));
  }
  switch (kind) {
    case 'overnight':
      if (!isOvernightDigestInput(input)) {
        return err(appError('validation_failed', 'overnight digest input shape is invalid'));
      }
      return composeOvernight(input, period);
    case 'daily':
      if (!isDailyDigestInput(input)) {
        return err(appError('validation_failed', 'daily digest input shape is invalid'));
      }
      return composeDaily(input, period);
    case 'weekly':
      if (!isWeeklyDigestInput(input)) {
        return err(appError('validation_failed', 'weekly digest input shape is invalid'));
      }
      return composeWeekly(input, period);
    default:
      return assertNever(kind);
  }
}

export function digestCanonicalJson(content: DigestContent): string {
  return canonicalJson(content);
}

function localDateParts(
  date: Date,
  timeZone: string,
): Result<{ readonly year: number; readonly month: number; readonly day: number }, AppError> {
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const parts = formatter.formatToParts(date);
    const year = Number(parts.find((part) => part.type === 'year')?.value);
    const month = Number(parts.find((part) => part.type === 'month')?.value);
    const day = Number(parts.find((part) => part.type === 'day')?.value);
    if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) {
      return err(appError('validation_failed', 'could not resolve local date for time zone'));
    }
    return ok({ year, month, day });
  } catch {
    return err(appError('validation_failed', 'time zone is not valid'));
  }
}

function isoWeekString(year: number, month: number, day: number): string {
  const anchor = new Date(Date.UTC(year, month - 1, day));
  const weekday = anchor.getUTCDay() || 7;
  anchor.setUTCDate(anchor.getUTCDate() + 4 - weekday);
  const weekYear = anchor.getUTCFullYear();
  const yearStart = new Date(Date.UTC(weekYear, 0, 1));
  const weekNumber = Math.ceil(((anchor.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${weekYear}-W${String(weekNumber).padStart(2, '0')}`;
}

export function periodFor(
  kind: DigestKind,
  date: Date,
  timeZone: string,
): Result<string, AppError> {
  const partsResult = localDateParts(date, timeZone);
  if (!partsResult.ok) {
    return partsResult;
  }
  const { year, month, day } = partsResult.value;
  if (kind === 'weekly') {
    return ok(isoWeekString(year, month, day));
  }
  const monthString = String(month).padStart(2, '0');
  const dayString = String(day).padStart(2, '0');
  return ok(`${year}-${monthString}-${dayString}`);
}
