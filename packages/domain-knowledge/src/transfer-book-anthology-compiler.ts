// SPDX-License-Identifier: Apache-2.0
// Transfer-book anthology: eligible-unit selection, lens planning, citation pinning and
// BookAST assembly for moving knowledge between brains.

import {
  compileBookToMarkdown,
  normalizeBookAst,
  parseMarkdownToBook,
  type Block,
  type BookAst,
  type Chapter,
} from '@ambrosio/book-compiler';
import {
  appError,
  canonicalJson,
  err,
  normaliseWhitespace,
  ok,
  sha256Hex,
  type Result,
} from '@ambrosio/kernel';
import type { BrainScopeValue, Classification, TransferMode } from '@ambrosio/schemas';

import { CLASSIFICATION_RANK } from './effective-classification';

export const TRANSFER_LENSES = [
  'architecture_positions',
  'decisions_causal_why',
  'runbooks_pitfalls',
  'contracts_glossary_unknowns',
] as const;
export type TransferLens = (typeof TRANSFER_LENSES)[number];

export const TRANSFER_LENS_TITLES: Readonly<Record<TransferLens, string>> = {
  architecture_positions: 'Architecture & Positions',
  decisions_causal_why: 'Decisions & Causal Why',
  runbooks_pitfalls: 'Runbooks & Pitfalls',
  contracts_glossary_unknowns: 'Contracts, Glossary & Unknown Unknowns',
};

export interface TransferEvidence {
  readonly originKey: string;
  readonly synthetic: boolean;
  readonly quote: string;
  readonly quoteHash: string;
}

export interface TransferSourceUnit {
  readonly originBrainId: BrainScopeValue;
  readonly unitKey: string;
  readonly rev: number;
  readonly flavour: string;
  readonly orgRole?: string;
  readonly status: string;
  readonly withdrawn: boolean;
  readonly effectiveClassification: Classification;
  readonly statement: string;
  readonly evidence: readonly TransferEvidence[];
}

export interface TransferEdge {
  readonly fromKey: string;
  readonly toKey: string;
  readonly kind: 'CAUSED' | 'INFLUENCED' | 'PRECEDENT_FOR';
}

const MAX_EXPANSION_HOPS = 2;

function compareText(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

function compareUnits(a: TransferSourceUnit, b: TransferSourceUnit): number {
  return compareText(a.unitKey, b.unitKey) || a.rev - b.rev;
}

function isEligible(unit: TransferSourceUnit, ceiling: Classification): boolean {
  return (
    unit.status === 'accepted' &&
    !unit.withdrawn &&
    unit.effectiveClassification !== 'restricted' &&
    CLASSIFICATION_RANK[unit.effectiveClassification] <= CLASSIFICATION_RANK[ceiling]
  );
}

/** Seeds plus up to two hops over causal and precedent edges, under the stricter ceiling. */
export function selectTransferUnits(input: {
  readonly seeds: readonly string[];
  readonly units: readonly TransferSourceUnit[];
  readonly edges: readonly TransferEdge[];
  readonly callerCeiling: Classification;
  readonly targetCeiling: Classification;
}): readonly TransferSourceUnit[] {
  const ceiling =
    CLASSIFICATION_RANK[input.callerCeiling] <= CLASSIFICATION_RANK[input.targetCeiling]
      ? input.callerCeiling
      : input.targetCeiling;
  const byKey = new Map<string, TransferSourceUnit>();
  for (const unit of input.units) {
    const existing = byKey.get(unit.unitKey);
    if (existing === undefined || existing.rev < unit.rev) {
      byKey.set(unit.unitKey, unit);
    }
  }
  const neighbours = new Map<string, Set<string>>();
  for (const edge of input.edges) {
    if (edge.kind !== 'CAUSED' && edge.kind !== 'PRECEDENT_FOR') {
      continue;
    }
    for (const [from, to] of [
      [edge.fromKey, edge.toKey],
      [edge.toKey, edge.fromKey],
    ] as const) {
      const set = neighbours.get(from) ?? new Set<string>();
      set.add(to);
      neighbours.set(from, set);
    }
  }
  const selected = new Set<string>();
  let frontier: string[] = [];
  for (const seed of input.seeds) {
    const unit = byKey.get(seed);
    if (unit !== undefined && isEligible(unit, ceiling) && !selected.has(seed)) {
      selected.add(seed);
      frontier.push(seed);
    }
  }
  for (let hop = 0; hop < MAX_EXPANSION_HOPS; hop += 1) {
    const next: string[] = [];
    for (const key of frontier) {
      for (const neighbour of neighbours.get(key) ?? []) {
        const unit = byKey.get(neighbour);
        if (unit !== undefined && !selected.has(neighbour) && isEligible(unit, ceiling)) {
          selected.add(neighbour);
          next.push(neighbour);
        }
      }
    }
    frontier = next;
  }
  const result: TransferSourceUnit[] = [];
  for (const key of selected) {
    const unit = byKey.get(key);
    if (unit !== undefined) {
      result.push(unit);
    }
  }
  return result.sort(compareUnits);
}

const ARCHITECTURE_FLAVOURS: ReadonlySet<string> = new Set([
  'architecture',
  'position',
  'service',
  'component',
  'system',
]);
const DECISION_FLAVOURS: ReadonlySet<string> = new Set(['decision', 'decision-record']);
const RUNBOOK_FLAVOURS: ReadonlySet<string> = new Set(['runbook', 'pitfall', 'incident']);
const CONTRACT_FLAVOURS: ReadonlySet<string> = new Set([
  'data-asset',
  'metric-definition',
  'taxonomy',
  'glossary',
  'question',
]);

/** Picks the lens that frames a unit; units on a causal edge belong with the decisions. */
export function assignLens(
  unit: TransferSourceUnit,
  causalUnitKeys: ReadonlySet<string> = new Set<string>(),
): TransferLens {
  if (unit.orgRole === 'position' || ARCHITECTURE_FLAVOURS.has(unit.flavour)) {
    return 'architecture_positions';
  }
  if (DECISION_FLAVOURS.has(unit.flavour) || causalUnitKeys.has(unit.unitKey)) {
    return 'decisions_causal_why';
  }
  if (RUNBOOK_FLAVOURS.has(unit.flavour)) {
    return 'runbooks_pitfalls';
  }
  if (CONTRACT_FLAVOURS.has(unit.flavour)) {
    return 'contracts_glossary_unknowns';
  }
  return 'architecture_positions';
}

export const TRANSFER_CITATION_PATTERN =
  /^(?:personal|team:[a-z0-9][a-z0-9-]{1,30}|company:[a-z0-9][a-z0-9-]{1,30}):[^\s@]+@r[0-9]+$/;

/** Stable reference for one unit revision in one brain. */
export function formatTransferCitation(
  unit: Pick<TransferSourceUnit, 'originBrainId' | 'unitKey' | 'rev'>,
): string {
  return `${unit.originBrainId}:${unit.unitKey}@r${unit.rev}`;
}

export interface TransferDraftCitation {
  readonly ref: string;
  readonly quoteHash: string;
}

export interface TransferDraftParagraph {
  readonly kind: 'paragraph' | 'callout';
  readonly text: string;
  readonly citations: readonly TransferDraftCitation[];
}

export interface TransferDraftChapter {
  readonly lens: TransferLens;
  readonly paragraphs: readonly TransferDraftParagraph[];
}

export interface TransferBookDraft {
  readonly chapters: readonly TransferDraftChapter[];
}

function indexEligible(units: readonly TransferSourceUnit[]): Map<string, TransferSourceUnit> {
  return new Map(units.map((unit) => [formatTransferCitation(unit), unit] as const));
}

function pinnedEvidence(unit: TransferSourceUnit, quoteHash: string): TransferEvidence | undefined {
  return unit.evidence.find((item) => !item.synthetic && item.quoteHash === quoteHash);
}

/** Every paragraph must cite eligible units and pin a quote from independent evidence. */
export function validateTransferDraft(
  draft: TransferBookDraft,
  eligibleUnits: readonly TransferSourceUnit[],
): Result<void> {
  const index = indexEligible(eligibleUnits);
  const unpinned: { chapter: number; paragraph: number }[] = [];
  draft.chapters.forEach((chapter, chapterIndex) => {
    chapter.paragraphs.forEach((paragraph, paragraphIndex) => {
      const grounded =
        paragraph.citations.length > 0 &&
        paragraph.citations.every((citation) => {
          const unit = index.get(citation.ref);
          return unit !== undefined && pinnedEvidence(unit, citation.quoteHash) !== undefined;
        });
      if (!grounded) {
        unpinned.push({ chapter: chapterIndex, paragraph: paragraphIndex });
      }
    });
  });
  if (unpinned.length > 0) {
    return err(appError('validation_failed', 'transfer draft has ungrounded prose', { unpinned }));
  }
  return ok(undefined);
}

export interface TransferLineage {
  readonly originBrainId: BrainScopeValue;
  readonly unitKey: string;
  readonly rev: number;
  readonly originKeys: readonly string[];
}

function citeBlocks(
  paragraph: TransferDraftParagraph,
  index: ReadonlyMap<string, TransferSourceUnit>,
): Block[] {
  const blocks: Block[] = [];
  for (const citation of paragraph.citations) {
    const unit = index.get(citation.ref);
    const evidence = unit === undefined ? undefined : pinnedEvidence(unit, citation.quoteHash);
    if (unit !== undefined && evidence !== undefined) {
      blocks.push({
        kind: 'claim_cite',
        unitKey: `${unit.originBrainId}:${unit.unitKey}`,
        revision: unit.rev,
        quote: normaliseWhitespace(evidence.quote),
      });
    }
  }
  return blocks;
}

function paragraphBlocks(
  paragraph: TransferDraftParagraph,
  index: ReadonlyMap<string, TransferSourceUnit>,
): Block[] {
  const text: Block = { kind: 'paragraph', children: [{ kind: 'text', value: paragraph.text }] };
  const cites = citeBlocks(paragraph, index);
  if (paragraph.kind === 'callout') {
    return [{ kind: 'callout', tone: 'note', title: 'Note', children: [text, ...cites] }];
  }
  return [text, ...cites];
}

function astHash(ast: BookAst): string {
  return sha256Hex(canonicalJson(ast));
}

/** Builds the book tree, its content hash and the original lineage of everything it cites. */
export function compileTransferBookAst(input: {
  readonly draft: TransferBookDraft;
  readonly eligibleUnits: readonly TransferSourceUnit[];
  readonly transferMode: TransferMode;
  readonly slug: string;
  readonly title: string;
}): Result<{ ast: BookAst; bookAstSha256: string; lineage: TransferLineage[] }> {
  const validated = validateTransferDraft(input.draft, input.eligibleUnits);
  if (!validated.ok) {
    return validated;
  }
  const index = indexEligible(input.eligibleUnits);
  const chapters: Chapter[] = [];
  const cited = new Map<string, TransferSourceUnit>();
  for (const lens of TRANSFER_LENSES) {
    const children: Block[] = [];
    for (const chapter of input.draft.chapters) {
      if (chapter.lens !== lens) {
        continue;
      }
      for (const paragraph of chapter.paragraphs) {
        children.push(...paragraphBlocks(paragraph, index));
        for (const citation of paragraph.citations) {
          const unit = index.get(citation.ref);
          if (unit !== undefined) {
            cited.set(citation.ref, unit);
          }
        }
      }
    }
    if (children.length > 0) {
      chapters.push({ kind: 'chapter', title: TRANSFER_LENS_TITLES[lens], children });
    }
  }
  const built: BookAst = {
    kind: 'book',
    frontmatter: {
      slug: input.slug,
      title: input.title,
      shelf:
        input.transferMode === 'team_to_personal_onboarding'
          ? 'Study & Mastery'
          : 'Architecture & Systems',
      collections: [],
      tags: [],
      book_kind: 'transfer',
      current_rev: 0,
    },
    children: chapters,
  };
  const ast = normalizeBookAst(built);
  const hash = astHash(ast);
  const reparsed = parseMarkdownToBook(compileBookToMarkdown(ast));
  if (!reparsed.ok) {
    return err(
      appError('invariant_violated', 'transfer book does not survive a markdown round trip', {
        reason: 'round_trip_parse_failed',
      }),
    );
  }
  if (astHash(normalizeBookAst(reparsed.value)) !== hash) {
    return err(
      appError('invariant_violated', 'transfer book hash changed across a markdown round trip', {
        reason: 'round_trip_hash_mismatch',
      }),
    );
  }
  const lineage = [...cited.values()]
    .sort(
      (a, b) =>
        compareText(a.originBrainId, b.originBrainId) ||
        compareText(a.unitKey, b.unitKey) ||
        a.rev - b.rev,
    )
    .map((unit) => ({
      originBrainId: unit.originBrainId,
      unitKey: unit.unitKey,
      rev: unit.rev,
      originKeys: [...new Set(unit.evidence.map((item) => item.originKey))].sort(compareText),
    }));
  return ok({ ast, bookAstSha256: `sha256:${hash}`, lineage });
}
