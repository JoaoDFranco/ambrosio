// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { KuRevision } from './revision';
import type { KnowledgeUnit } from './unit';
import {
  TOPIC_SECTIONS,
  assembleTopicPage,
  isTopicPageStale,
  topicPageSourceHash,
  type TopicUnitRevision,
} from './topic';

const assembledAt = '2026-06-01T00:00:00.000Z';

function unit(overrides: Partial<KnowledgeUnit>): KnowledgeUnit {
  return {
    id: 'unit-1',
    workspaceId: 'ws-work',
    key: 'acme/topic/one',
    flavour: 'business-rule',
    status: 'accepted',
    currentRevisionId: 'rev-1',
    dok: 1,
    confidence: 'supported',
    humanConfirmed: true,
    classification: 'internal',
    halfLife: 'short',
    scope: { domains: ['analytics'], concepts: ['email'], repos: [] },
    validFrom: null,
    validTo: null,
    lastVerifiedAt: null,
    supersededBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function revision(overrides: Partial<KuRevision>): KuRevision {
  return {
    id: 'rev-1',
    unitId: 'unit-1',
    rev: 1,
    schemaId: 'ambrosio.ku/business-rule@1',
    body: {},
    statement: 'Rule statement.',
    humanStatement: 'Rule statement.',
    machineStatement: null,
    origin: 'human',
    actor: 'jane.doe',
    runId: null,
    blueprintVersion: null,
    model: null,
    changeKind: 'create',
    changeReason: 'initial',
    parentRevId: null,
    reviewStatus: 'accepted',
    reviewedBy: 'jane.doe',
    reviewedAt: '2026-01-02T00:00:00.000Z',
    createdAt: '2026-01-02T00:00:00.000Z',
    ...overrides,
  };
}

describe('assembleTopicPage', () => {
  it('assembles sections in summary, rules, decisions, codeMap, pitfalls, openQuestions, sources order with key@rN citations', () => {
    const units: KnowledgeUnit[] = [
      unit({
        id: 'u-summary',
        key: 'acme/topic/summary',
        flavour: 'concept',
      }),
      unit({
        id: 'u-rule',
        key: 'acme/topic/rule',
        flavour: 'business-rule',
      }),
      unit({
        id: 'u-decision',
        key: 'acme/topic/decision',
        flavour: 'decision',
      }),
      unit({
        id: 'u-map',
        key: 'acme/topic/map',
        flavour: 'code-map',
      }),
      unit({
        id: 'u-pitfall',
        key: 'acme/topic/pitfall',
        flavour: 'pitfall',
      }),
      unit({
        id: 'u-question',
        key: 'acme/topic/question',
        flavour: 'question',
      }),
      unit({
        id: 'u-source',
        key: 'acme/topic/source',
        flavour: 'literature-note',
      }),
    ];
    const revisions = new Map<string, KuRevision>(
      units.map((entry, index) => [
        entry.id,
        revision({
          id: `rev-${index}`,
          unitId: entry.id,
          rev: index + 1,
          statement: `${entry.flavour} statement`,
        }),
      ]),
    );
    const unitsWithRevisions = units.map((entry, index) => ({
      ...entry,
      currentRevisionId: `rev-${index}`,
    }));

    const page = assembleTopicPage({
      key: 'acme/topic/email',
      workspaceId: 'ws-work',
      title: 'Email topic',
      units: unitsWithRevisions,
      revisions,
      templateVersion: 'topic-v1',
      assembledAt,
    });

    expect(TOPIC_SECTIONS).toEqual([
      'summary',
      'rules',
      'decisions',
      'codeMap',
      'pitfalls',
      'openQuestions',
      'sources',
    ]);
    expect(page.sections.summary[0]?.citation).toBe('acme/topic/summary@r1');
    expect(page.sections.rules[0]?.citation).toBe('acme/topic/rule@r2');
    expect(page.sections.decisions[0]?.citation).toBe('acme/topic/decision@r3');
    expect(page.sections.codeMap[0]?.citation).toBe('acme/topic/map@r4');
    expect(page.sections.pitfalls[0]?.citation).toBe('acme/topic/pitfall@r5');
    expect(page.sections.openQuestions[0]?.citation).toBe('acme/topic/question@r6');
    expect(page.sections.sources[0]?.citation).toBe('acme/topic/source@r7');
  });

  it('excludes proposed, deprecated and superseded units and marks unconfirmed machine units', () => {
    const accepted = unit({ id: 'accepted', key: 'acme/topic/accepted' });
    const proposed = unit({
      id: 'proposed',
      key: 'acme/topic/proposed',
      status: 'proposed',
    });
    const deprecated = unit({
      id: 'deprecated',
      key: 'acme/topic/deprecated',
      status: 'deprecated',
    });
    const superseded = unit({
      id: 'superseded',
      key: 'acme/topic/superseded',
      status: 'superseded',
    });
    const machine = unit({
      id: 'machine',
      key: 'acme/topic/machine',
      humanConfirmed: false,
    });
    const otherWorkspace = unit({
      id: 'other',
      workspaceId: 'ws-other',
      key: 'literature/other',
    });
    const revisions = new Map<string, KuRevision>([
      ['accepted', revision({ unitId: 'accepted', statement: 'Accepted.' })],
      ['proposed', revision({ unitId: 'proposed', statement: 'Proposed.' })],
      ['deprecated', revision({ unitId: 'deprecated', statement: 'Deprecated.' })],
      ['superseded', revision({ unitId: 'superseded', statement: 'Superseded.' })],
      ['machine', revision({ unitId: 'machine', statement: 'Machine only.' })],
      ['other', revision({ unitId: 'other', statement: 'Other workspace.' })],
    ]);

    const page = assembleTopicPage({
      key: 'acme/topic/email',
      workspaceId: 'ws-work',
      title: 'Email topic',
      units: [accepted, proposed, deprecated, superseded, machine, otherWorkspace],
      revisions,
      templateVersion: 'topic-v1',
      assembledAt,
    });

    const citations = TOPIC_SECTIONS.flatMap((section) =>
      page.sections[section].map((item) => item.citation),
    );
    expect(citations).toEqual(['acme/topic/accepted@r1', 'acme/topic/machine@r1']);
    const machineItem = page.sections.rules.find((item) =>
      item.citation.startsWith('acme/topic/machine'),
    );
    expect(machineItem?.machineOnly).toBe(true);
  });

  it('skips units whose revision is not the accepted current revision', () => {
    const accepted = unit({ id: 'accepted', key: 'acme/topic/accepted' });
    const staleRevision = unit({
      id: 'stale-rev',
      key: 'acme/topic/stale-rev',
      currentRevisionId: 'rev-current',
    });
    const revisions = new Map<string, KuRevision>([
      ['accepted', revision({ unitId: 'accepted', statement: 'Accepted.' })],
      [
        'stale-rev',
        revision({
          id: 'rev-old',
          unitId: 'stale-rev',
          reviewStatus: 'proposed',
          statement: 'Proposed revision.',
        }),
      ],
    ]);
    const page = assembleTopicPage({
      key: 'acme/topic/email',
      workspaceId: 'ws-work',
      title: 'Email topic',
      units: [accepted, staleRevision],
      revisions,
      templateVersion: 'topic-v1',
      assembledAt,
    });
    const citations = TOPIC_SECTIONS.flatMap((section) =>
      page.sections[section].map((item) => item.citation),
    );
    expect(citations).toEqual(['acme/topic/accepted@r1']);
  });
});

describe('topic page staleness', () => {
  it('becomes stale when an underlying unit revision changes and the source hash changes', () => {
    const units = [unit({ id: 'unit-a', key: 'acme/topic/a' })];
    const revisions = new Map([
      ['unit-a', revision({ unitId: 'unit-a', rev: 2, statement: 'First.' })],
    ]);
    const page = assembleTopicPage({
      key: 'acme/topic/email',
      workspaceId: 'ws-work',
      title: 'Email topic',
      units,
      revisions,
      templateVersion: 'topic-v1',
      assembledAt,
    });
    const initialHash = page.sourceHash;
    expect(
      isTopicPageStale(page, {
        'acme/topic/a': 2,
      }),
    ).toBe(false);
    expect(
      isTopicPageStale(page, {
        'acme/topic/a': 3,
      }),
    ).toBe(true);
    const changedHash = topicPageSourceHash([{ unitKey: 'acme/topic/a', revision: 3 }], 'topic-v1');
    expect(changedHash).not.toBe(initialHash);
  });

  it('is stale when a unit was added or removed from the workspace revision set', () => {
    const units = [
      unit({ id: 'unit-a', key: 'acme/topic/a' }),
      unit({ id: 'unit-b', key: 'acme/topic/b' }),
    ];
    const revisions = new Map([
      ['unit-a', revision({ unitId: 'unit-a', rev: 1, statement: 'A.' })],
      ['unit-b', revision({ unitId: 'unit-b', rev: 1, statement: 'B.' })],
    ]);
    const page = assembleTopicPage({
      key: 'acme/topic/email',
      workspaceId: 'ws-work',
      title: 'Email topic',
      units,
      revisions,
      templateVersion: 'topic-v1',
      assembledAt,
    });
    expect(
      isTopicPageStale(page, {
        'acme/topic/a': 1,
        'acme/topic/b': 1,
      }),
    ).toBe(false);
    expect(
      isTopicPageStale(page, {
        'acme/topic/a': 1,
      }),
    ).toBe(true);
    expect(
      isTopicPageStale(page, {
        'acme/topic/a': 1,
        'acme/topic/b': 1,
        'acme/topic/c': 1,
      }),
    ).toBe(true);
  });

  it('computes the same source hash regardless of unit revision input order', () => {
    const entries: TopicUnitRevision[] = [
      { unitKey: 'acme/topic/b', revision: 2 },
      { unitKey: 'acme/topic/a', revision: 1 },
    ];
    const permuted: TopicUnitRevision[] = [
      { unitKey: 'acme/topic/a', revision: 1 },
      { unitKey: 'acme/topic/b', revision: 2 },
    ];
    expect(topicPageSourceHash(entries, 'topic-v1')).toBe(
      topicPageSourceHash(permuted, 'topic-v1'),
    );
  });
});
