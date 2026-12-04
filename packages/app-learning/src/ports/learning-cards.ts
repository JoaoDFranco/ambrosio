// SPDX-License-Identifier: Apache-2.0
// Ports for revision-bound learning cards. Only the learning card table is written; no port
// reaches verification state, confidence, half-life or value score of a knowledge unit.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { AppError, Iso8601, Result } from '@ambrosio/kernel';
import type { FsrsState } from '@ambrosio/domain-learning';

export type CardFront = {
  readonly mode: 'active-recall';
  readonly prompt: string;
  readonly answer: string;
};

export type StoredCardV2 = {
  readonly id: string;
  readonly workspaceId: string;
  readonly unitId: string;
  readonly unitRevisionId: string;
  readonly unitKey: string;
  readonly rev: number;
  readonly studyProjectId: string | null;
  readonly front: CardFront;
  readonly fsrsState: FsrsState;
  readonly dueAt: string;
  readonly suspendedAt: string | null;
};

export type EnsureCardInput = {
  readonly workspaceId: string;
  readonly unitId: string;
  readonly unitRevisionId: string;
  readonly unitKey: string;
  readonly rev: number;
  readonly studyProjectId: string | null;
  readonly front: CardFront;
};

export interface LearningCardV2Repository {
  /** Idempotent per active unit: an existing active card for the unit is returned unchanged. */
  ensureCard(tx: Tx, c: EnsureCardInput): Promise<Result<StoredCardV2, AppError>>;
  /** Suspends every active card of the unit and returns the suspended card ids. */
  suspendForUnit(tx: Tx, unitId: string, at: Iso8601): Promise<Result<readonly string[], AppError>>;
  /** Cards that are not suspended and due at or before now, by due date then id. */
  due(
    tx: Tx,
    workspaceId: string,
    now: Date,
    limit: number,
    studyProjectId?: string,
  ): Promise<Result<readonly StoredCardV2[], AppError>>;
  /** Writes scheduling columns only. */
  review(tx: Tx, id: string, fsrsState: FsrsState, dueAt: Date): Promise<Result<void, AppError>>;
  get(tx: Tx, id: string): Promise<Result<StoredCardV2 | null, AppError>>;
}

/** A unit that should have a card: its current revision and the recall prompt material. */
export type CardUnitInput = {
  readonly unitId: string;
  readonly unitRevisionId: string;
  readonly unitKey: string;
  readonly revision: number;
  readonly studyProjectId: string | null;
  readonly scope: string;
  readonly assertion: string;
  readonly target: string;
};

export interface LearningCardV2Sources {
  /** Units that are eligible for cards; eligibility is decided by the source. */
  loadCardUnits(tx: Tx, ctx: UseCaseContext): Promise<Result<readonly CardUnitInput[], AppError>>;
  /** Resolves a study project slug to its id; null when the slug is unknown. */
  resolveStudyProjectId(
    tx: Tx,
    ctx: UseCaseContext,
    slug: string,
  ): Promise<Result<string | null, AppError>>;
}

export type LearningCardV2Ports = {
  readonly repo: LearningCardV2Repository;
  readonly sources: LearningCardV2Sources;
};
