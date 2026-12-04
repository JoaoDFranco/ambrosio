// SPDX-License-Identifier: Apache-2.0
// Digest section keys grouped by digest kind.

export const DIGEST_SECTION_KEYS = {
  overnight: [
    'dreamCycleResults',
    'codeDrift',
    'conflictsAwaitingMe',
    'preparationForToday',
    'overnightCost',
  ],
  daily: [
    'mergedPrsInWatchedAreas',
    'prGraph',
    'myRunsAndReviews',
    'ticketChangesOnMyTickets',
    'notesIngested',
    'learningCards',
    'suggestedResearchQuestions',
  ],
  weekly: [
    'themesOfTheWeek',
    'knowledgeGrowthByBook',
    'acceptedAndRejectedProposals',
    'mostStaleAreas',
    'learningProgress',
    'recommendedReading',
    'retrospectivePatterns',
    'ecosystemDrift',
    'weeklyCost',
  ],
} as const;

export type DigestKind = keyof typeof DIGEST_SECTION_KEYS;

export type DigestSectionKeyForKind<K extends DigestKind> = (typeof DIGEST_SECTION_KEYS)[K][number];
