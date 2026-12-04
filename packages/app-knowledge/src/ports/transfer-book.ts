// SPDX-License-Identifier: Apache-2.0
// Consumer-owned ports for transfer books, their review bundles and injection targets.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { BookAst, BookShelf } from '@ambrosio/book-compiler';
import type {
  TransferBookDraft,
  TransferEdge,
  TransferSourceUnit,
} from '@ambrosio/domain-knowledge';
import type { Result } from '@ambrosio/kernel';
import type { BrainScopeValue, Classification, TransferMode } from '@ambrosio/schemas';

export type TransferBrain = {
  readonly brainId: BrainScopeValue;
  readonly classificationCeiling: Classification;
};

export interface TransferBrainDirectory {
  brain(tx: Tx, brainId: BrainScopeValue): Promise<Result<TransferBrain | null>>;
  /** The most the calling person may see across brains. */
  callerCeiling(ctx: UseCaseContext): Promise<Result<Classification>>;
}

export type TransferCandidates = {
  readonly seeds: readonly string[];
  readonly units: readonly TransferSourceUnit[];
  readonly edges: readonly TransferEdge[];
};

export interface TransferSourceReader {
  candidates(
    ctx: UseCaseContext,
    input: { readonly sourceBrainId: BrainScopeValue; readonly topicQuery: string },
  ): Promise<Result<TransferCandidates>>;
}

/** Writes prose for the selected units; every paragraph must cite a pinned quote. */
export interface TransferBookDrafter {
  draft(
    ctx: UseCaseContext,
    input: {
      readonly units: readonly TransferSourceUnit[];
      readonly mode: TransferMode;
      readonly topicQuery: string;
    },
  ): Promise<Result<TransferBookDraft>>;
}

export type TransferLibraryBookRow = {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly bookKind: 'transfer-book';
  readonly shelf: BookShelf;
  readonly ast: BookAst;
  readonly astSha256: string;
};

export interface TransferLibraryBooks {
  insert(tx: Tx, row: TransferLibraryBookRow): Promise<Result<void>>;
  getAst(tx: Tx, bookId: string): Promise<Result<BookAst | null>>;
  mountOnShelf(tx: Tx, bookId: string, shelf: BookShelf): Promise<Result<void>>;
}

export type TransferDecision = 'inject' | 'skip' | 'adapt';

export type TransferSelection = {
  /** `origin_brain_id:unit_key@rN` of a cited unit. */
  readonly unitRef: string;
  readonly decision: TransferDecision;
  readonly adaptedStatement?: string;
};

/** What a transfer keeps about each cited unit so later steps never re-read the source. */
export type TransferUnitSnapshot = {
  readonly unitRef: string;
  readonly originBrainId: BrainScopeValue;
  readonly unitKey: string;
  readonly rev: number;
  readonly statement: string;
  readonly statementHash: string;
  readonly originKeys: readonly string[];
};

export type TransferBundleStatus = 'draft' | 'reviewed' | 'injected';

export type TransferBundleRow = {
  readonly transferId: string;
  readonly sourceBrainId: BrainScopeValue;
  readonly targetBrainId: BrainScopeValue;
  readonly transferMode: TransferMode;
  readonly topicQuery: string;
  readonly bookId: string;
  readonly bookSlug: string;
  readonly draftBookAstSha256: string;
  readonly reviewedBookAstSha256: string | null;
  readonly chapters: readonly string[];
  readonly citedUnitRevs: readonly string[];
  readonly units: readonly TransferUnitSnapshot[];
  readonly selections: readonly TransferSelection[];
  /** Revision the target held for each cited unit when the book was reviewed. */
  readonly targetBaseRevisions: Readonly<Record<string, number | null>>;
  readonly generateOnboardingFsrsCards: boolean;
  readonly status: TransferBundleStatus;
};

export interface TransferBundleRepository {
  insert(tx: Tx, row: TransferBundleRow): Promise<Result<void>>;
  get(tx: Tx, transferId: string): Promise<Result<TransferBundleRow | null>>;
  update(tx: Tx, row: TransferBundleRow): Promise<Result<void>>;
}

export type TargetUnitState = {
  readonly originBrainId: BrainScopeValue;
  readonly unitKey: string;
  readonly rev: number | null;
  readonly statementHash: string | null;
  readonly originKeys: readonly string[];
};

export interface TransferTargetReader {
  lookup(
    tx: Tx,
    targetBrainId: BrainScopeValue,
    units: readonly { readonly originBrainId: BrainScopeValue; readonly unitKey: string }[],
  ): Promise<Result<readonly TargetUnitState[]>>;
}

export type UpdateClassPreview = 'ADD' | 'DUPLICATE' | 'CORROBORATE' | 'CONTEST';

export type InjectionItem = {
  readonly originBrainId: BrainScopeValue;
  readonly unitKey: string;
  readonly rev: number;
  readonly originKeys: readonly string[];
  readonly statement: string;
  readonly updateClass: UpdateClassPreview;
  readonly payloadHash: string | null;
};

export interface TransferInjectionPort {
  stagePersonalProposals(
    tx: Tx,
    input: {
      readonly transferId: string;
      readonly reviewedBookAstSha256: string;
      readonly items: readonly InjectionItem[];
    },
  ): Promise<Result<{ readonly proposalIds: readonly string[] }>>;
  stageTeamChangeset(
    tx: Tx,
    input: {
      readonly transferId: string;
      readonly targetBrainId: BrainScopeValue;
      readonly reviewedBookAstSha256: string;
      readonly items: readonly InjectionItem[];
    },
  ): Promise<Result<{ readonly changesetId: string }>>;
  scheduleOnboardingCards(
    tx: Tx,
    cards: readonly { readonly unitKey: string; readonly rev: number }[],
  ): Promise<Result<void>>;
}
