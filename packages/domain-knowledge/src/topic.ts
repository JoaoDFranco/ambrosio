// SPDX-License-Identifier: Apache-2.0
// Derived topic pages compiled from accepted knowledge units with traced citations.
// Topic pages are read-only aggregates; edit the underlying units instead.

import { hashPayload, type Iso8601 } from '@ambrosio/kernel';

import type { KuRevision } from './revision';
import type { KnowledgeUnit } from './unit';

export const TOPIC_SECTIONS = [
  'summary',
  'rules',
  'decisions',
  'codeMap',
  'pitfalls',
  'openQuestions',
  'sources',
] as const;
export type TopicSection = (typeof TOPIC_SECTIONS)[number];

/** Default chosen: map unit flavours to topic page sections when assembling content. Unlisted flavours use summary. */
export const TOPIC_SECTION_FLAVOURS: Readonly<Record<string, TopicSection>> = {
  concept: 'summary',
  'system-component': 'summary',
  'point-of-view': 'summary',
  'metric-definition': 'summary',
  dependency: 'summary',
  'data-flow': 'summary',
  'query-example': 'summary',
  'meeting-note': 'summary',
  'business-rule': 'rules',
  decision: 'decisions',
  'code-map': 'codeMap',
  pitfall: 'pitfalls',
  question: 'openQuestions',
  'literature-note': 'sources',
  insight: 'sources',
  finding: 'sources',
};

export type TopicSectionItem = {
  readonly text: string;
  readonly citation: string;
  readonly machineOnly: boolean;
};

export type TopicUnitRevision = {
  readonly unitKey: string;
  readonly revision: number;
};

export type TopicPage = {
  readonly key: string;
  readonly workspaceId: string;
  readonly title: string;
  readonly sections: Readonly<Record<TopicSection, readonly TopicSectionItem[]>>;
  readonly unitRevisions: readonly TopicUnitRevision[];
  readonly sourceHash: string;
  readonly templateVersion: string;
  readonly assembledAt: Iso8601;
};

export type AssembleTopicPageInput = {
  readonly key: string;
  readonly workspaceId: string;
  readonly title: string;
  readonly units: readonly KnowledgeUnit[];
  readonly revisions: ReadonlyMap<string, KuRevision>;
  readonly templateVersion: string;
  readonly assembledAt: Iso8601;
};

function emptySections(): Record<TopicSection, TopicSectionItem[]> {
  return {
    summary: [],
    rules: [],
    decisions: [],
    codeMap: [],
    pitfalls: [],
    openQuestions: [],
    sources: [],
  };
}

function citationForUnit(unit: KnowledgeUnit, revision: KuRevision): string {
  return `${unit.key}@r${revision.rev}`;
}

function compareCodeUnits(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function sectionForFlavour(flavour: string): TopicSection {
  return TOPIC_SECTION_FLAVOURS[flavour] ?? 'summary';
}

function revisionAcceptedForUnit(unit: KnowledgeUnit, revision: KuRevision): boolean {
  return (
    revision.unitId === unit.id &&
    revision.reviewStatus === 'accepted' &&
    revision.id === unit.currentRevisionId
  );
}

export function assembleTopicPage(input: AssembleTopicPageInput): TopicPage {
  const sections = emptySections();
  const unitRevisions: TopicUnitRevision[] = [];

  const accepted = input.units
    .filter((unit) => unit.workspaceId === input.workspaceId && unit.status === 'accepted')
    .sort((left, right) => compareCodeUnits(left.key, right.key));

  for (const unit of accepted) {
    const revision = input.revisions.get(unit.id);
    if (revision === undefined || !revisionAcceptedForUnit(unit, revision)) {
      continue;
    }
    const section = sectionForFlavour(unit.flavour);
    const machineOnly = !unit.humanConfirmed;
    sections[section].push({
      text: revision.statement,
      citation: citationForUnit(unit, revision),
      machineOnly,
    });
    unitRevisions.push({ unitKey: unit.key, revision: revision.rev });
  }

  const sourceHash = topicPageSourceHash(unitRevisions, input.templateVersion);

  return {
    key: input.key,
    workspaceId: input.workspaceId,
    title: input.title,
    sections,
    unitRevisions,
    sourceHash,
    templateVersion: input.templateVersion,
    assembledAt: input.assembledAt,
  };
}

export function topicPageSourceHash(
  unitRevisions: readonly TopicUnitRevision[],
  templateVersion: string,
): string {
  const sorted = [...unitRevisions].sort((left, right) =>
    compareCodeUnits(left.unitKey, right.unitKey),
  );
  return hashPayload({ unitRevisions: sorted, templateVersion });
}

export function isTopicPageStale(
  page: TopicPage,
  currentRevisions: Readonly<Record<string, number>>,
): boolean {
  const pageKeys = new Set(page.unitRevisions.map((entry) => entry.unitKey));
  if (pageKeys.size !== Object.keys(currentRevisions).length) {
    return true;
  }
  for (const entry of page.unitRevisions) {
    const current = currentRevisions[entry.unitKey];
    if (current === undefined || current !== entry.revision) {
      return true;
    }
  }
  return false;
}
