// SPDX-License-Identifier: Apache-2.0
// Ports of retrieval and context compilation: the candidate index, the retrieval cache, the
// reranker, bag lookup, the prompt classification gate, the block renderer, the blob anchor
// checker and the pack-use store.

import type { Tx } from '@ambrosio/app-kit';
import type {
  ChangeRecord,
  Classification,
  FilterableTime,
  HardFilterSpec,
  RelationKind,
  ScoreTrace,
  ShapedQuery,
  UnitStatus,
} from '@ambrosio/domain-knowledge';
import type { Iso8601, Result } from '@ambrosio/kernel';

import type { ValidatedProposalPipeline } from '../validated-proposal-pipeline';

export type HardFilters = HardFilterSpec;

/** A code anchor of a unit: the path and the blob the unit was last checked against. */
export type UnitAnchor = { readonly path: string; readonly blobSha: string };

/** Everything the service reads about one unit at the revision the index would serve. */
export type IndexUnit = {
  readonly unitId: string;
  readonly unitKey: string;
  readonly rev: number;
  readonly workspaceId: string;
  readonly brainScope: string;
  /** The stricter of the unit's cached classification and its evidence rank; unrecognised values are never served. */
  readonly classification: string;
  readonly unitStatus: UnitStatus;
  readonly confidence: string;
  readonly machineOnly: boolean;
  readonly disputed: boolean;
  readonly stale: boolean;
  readonly flags: readonly string[];
  readonly changeset: { readonly published: boolean; readonly watermark: number } | null;
  readonly validFrom: FilterableTime | null;
  readonly validTo: FilterableTime | null;
  readonly statement: string;
  readonly concepts: readonly string[];
  readonly successor: { readonly key: string; readonly revision: number } | null;
  readonly originBrain: string | null;
  readonly anchors: readonly UnitAnchor[];
  readonly activityFactor: number;
  readonly anchoredCommitCount28d: number;
  readonly confidenceMethod: ScoreTrace['confidenceMethod'];
  readonly calibrationVersion: number;
};

/** A ranked candidate; the position in the returned list is the rank in its channel. */
export type IndexCandidate = IndexUnit;

export type RelationEdge = {
  readonly from: string;
  readonly to: string;
  readonly kind: RelationKind;
  /** The neighbour as the index would serve it, so hard filters can be applied at every hop. */
  readonly neighbour: IndexUnit;
};

/** A shaped query together with the structural inputs and the hard filters every channel honours. */
export type ShapedRetrievalQuery = {
  readonly shaped: ShapedQuery;
  readonly touchedPaths: readonly string[];
  readonly symbols: readonly string[];
  readonly filters: HardFilterSpec;
  readonly limit: number;
};

/** The current policy state of a unit, read again whenever cached hits are served. */
export type UnitPolicyState = {
  readonly workspaceId: string;
  readonly classification: string;
  readonly unitStatus: UnitStatus;
};

export interface RetrievalIndex {
  /** Code anchors on touched paths and symbols. */
  structural(tx: Tx, q: ShapedRetrievalQuery): Promise<Result<readonly IndexCandidate[]>>;
  /** Full-text and trigram matches. */
  lexical(tx: Tx, q: ShapedRetrievalQuery): Promise<Result<readonly IndexCandidate[]>>;
  /** Vector matches; only called while semantic retrieval is on. */
  semantic(tx: Tx, q: ShapedRetrievalQuery): Promise<Result<readonly IndexCandidate[]>>;
  /** Accepted relations only, with the hard filters applied in the query. */
  relations(
    tx: Tx,
    seeds: readonly string[],
    filters: HardFilterSpec,
  ): Promise<Result<readonly RelationEdge[]>>;
  degrees(tx: Tx, unitIds: readonly string[]): Promise<Result<ReadonlyMap<string, number>>>;
  /** The visibility epoch of the workspace. */
  currentEpoch(tx: Tx, workspaceId: string): Promise<Result<number>>;
  /** The newest published changeset watermark of the workspace. */
  currentWatermark(tx: Tx, workspaceId: string): Promise<Result<number>>;
  /** Current policy state per unit id; units the index cannot see are absent from the map. */
  policyOf(
    tx: Tx,
    unitIds: readonly string[],
  ): Promise<Result<ReadonlyMap<string, UnitPolicyState>>>;
  /** Revision changes published after `fromWatermark` up to and including `toWatermark`. */
  changesBetween(
    tx: Tx,
    input: {
      readonly workspaceId: string;
      readonly fromWatermark: number;
      readonly toWatermark: number;
    },
  ): Promise<Result<readonly ChangeRecord[]>>;
}

export type CachedRetrieval = {
  readonly keyHash: string;
  readonly workspaceId: string;
  /** Workspace-qualified scope keys, `<workspaceId>:<scope>`; `<workspaceId>:*` when the query named none. */
  readonly scopes: readonly string[];
  readonly watermark: number;
  readonly epoch: number;
  readonly hits: readonly CachedHit[];
  readonly cachedAt: Iso8601;
};

export type CachedHit = {
  readonly unitId: string;
  readonly unitKey: string;
  readonly rev: number;
  readonly confidence: string;
  readonly machineOnly: boolean;
  readonly disputed: boolean;
  readonly stale: boolean;
  readonly contradictsLabel: boolean;
  readonly statement: string;
  readonly concepts: readonly string[];
  readonly successor: { readonly key: string; readonly revision: number } | null;
  readonly originBrain: string | null;
  readonly anchors: readonly UnitAnchor[];
  readonly scoreTrace: ScoreTrace;
};

export interface RetrievalCache {
  get(tx: Tx, keyHash: string): Promise<Result<CachedRetrieval | null>>;
  put(tx: Tx, entry: CachedRetrieval): Promise<Result<void>>;
  /**
   * Removes the entries whose scopes overlap. A scope is `<workspaceId>:<scope>`; the scope
   * `<workspaceId>:*` covers the whole workspace and a bare `*` covers every entry.
   */
  invalidateScopes(tx: Tx, scopes: readonly string[]): Promise<Result<number>>;
}

export interface Reranker {
  rerank(input: {
    readonly query: string;
    readonly items: readonly { readonly id: string; readonly text: string }[];
  }): Promise<Result<ReadonlyMap<string, number>>>;
}

export type BagReferenceItem = {
  readonly ref: string;
  readonly text: string;
  readonly tokens: number;
  readonly unconfirmed: boolean;
};

export interface BagLookup {
  forStep(
    tx: Tx,
    input: {
      readonly agentKey: string;
      readonly scope: string;
      readonly includeCandidates: boolean;
    },
  ): Promise<
    Result<{ readonly references: readonly BagReferenceItem[]; readonly snapshotHash: string }>
  >;
}

export interface PromptClassificationGate {
  check(item: {
    readonly ref: string;
    readonly text: string;
    readonly declared: Classification | null;
  }): Result<{ readonly allowed: boolean; readonly classification: Classification }>;
}

export type PackBlockKind =
  'policy' | 't1' | 'scope' | 'unit' | 'bag' | 'spec' | 'dossier' | 'changes' | 'coverage';

export type PackBlock = {
  readonly kind: PackBlockKind;
  readonly ref: string;
  readonly flags: readonly string[];
  readonly text: string;
};

export interface ContextBlockRenderer {
  render(blocks: readonly PackBlock[]): string;
}

export interface BlobAnchorChecker {
  /** One batched call; returns the ids of the units whose anchored blob changed. */
  check(input: {
    readonly repo: string;
    readonly baseCommit: string;
    readonly anchors: readonly {
      readonly unitId: string;
      readonly path: string;
      readonly blobSha: string;
    }[];
  }): Promise<Result<ReadonlySet<string>>>;
}

export interface PackUseRatioStore {
  record(
    tx: Tx,
    row: { readonly stepId: string; readonly at: Iso8601; readonly ratio: number },
  ): Promise<Result<void>>;
  /** Median ratio of rows recorded at or after `sinceIso` and, when given, before `untilIso`. */
  medianSince(tx: Tx, sinceIso: Iso8601, untilIso?: Iso8601): Promise<Result<number | null>>;
}

export interface CrossWorkspaceLinks {
  isAllowed(tx: Tx, fromWorkspaceId: string, unitWorkspaceId: string): Promise<Result<boolean>>;
}

export type RetrievalPorts = {
  readonly index: RetrievalIndex;
  readonly cache: RetrievalCache;
  readonly reranker: Reranker;
  readonly links: CrossWorkspaceLinks;
};

export type ContextPorts = RetrievalPorts & {
  readonly bags: BagLookup;
  readonly gate: PromptClassificationGate;
  readonly renderer: ContextBlockRenderer;
  readonly anchors: BlobAnchorChecker;
  readonly packUse: PackUseRatioStore;
  readonly pipeline: Pick<ValidatedProposalPipeline, 'submit'>;
};
