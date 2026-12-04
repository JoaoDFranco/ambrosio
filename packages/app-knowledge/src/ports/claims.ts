// SPDX-License-Identifier: Apache-2.0
// Ports of the claim sweep, the library and the explainer services.

import type { Tx } from '@ambrosio/app-kit';
import type { BookAst, BookKind, BookShelf } from '@ambrosio/book-compiler';
import type {
  AnchorSnapshot,
  CodeAnchor,
  KnowledgeUnit,
  KuRevision,
} from '@ambrosio/domain-knowledge';
import type { Iso8601, Page, Result } from '@ambrosio/kernel';
import type { Classification } from '@ambrosio/schemas';

import type { UnitRepository } from './knowledge';
import type { ValidatedProposalPipeline } from '../validated-proposal-pipeline';

export type ClaimMethod = 'deterministic' | 'judge' | 'second_judge';
export type ClaimResult = 'verified' | 'contradicted' | 'inconclusive' | 'judge_unavailable';

/** What a document-backed claim quotes; its corrections go to the document owner as proposals. */
export type AnchorDocumentSource = {
  readonly sourceUri: string;
  readonly quote: string;
};

/** Deterministic expectations about the anchored code, checked before any model is asked. */
export type AnchorExpectations = {
  readonly symbolPresent: boolean;
  readonly patterns: readonly string[];
};

/** A code anchor bound to the unit whose claim it supports. */
export type ClaimAnchor = CodeAnchor & {
  readonly id: string;
  readonly unitId: string;
  readonly expectations: AnchorExpectations;
  readonly document: AnchorDocumentSource | null;
};

/** The anchored path as observed at a commit, with its text for the deterministic checks. */
export type AnchorObservation = AnchorSnapshot & {
  readonly content: string | null;
};

/** `sha` is null only for a recorded result that is not a verification. */
export type ClaimCheckRow = {
  readonly id: string;
  readonly unitId: string;
  readonly method: ClaimMethod;
  readonly sha: string | null;
  readonly result: ClaimResult;
  readonly verdictJson: unknown;
  readonly at: Iso8601;
};

export interface AnchorRepository {
  listForUnit(tx: Tx, unitId: string): Promise<Result<readonly ClaimAnchor[]>>;
  index(tx: Tx, repo: string): Promise<Result<readonly ClaimAnchor[]>>;
  /** Stores the anchor under an id the repository assigns and returns it. */
  register(tx: Tx, anchor: Omit<ClaimAnchor, 'id'>): Promise<Result<{ anchorId: string }>>;
}

export interface ClaimCheckRepository {
  insert(tx: Tx, row: ClaimCheckRow): Promise<Result<void>>;
  listForUnit(tx: Tx, unitId: string): Promise<Result<readonly ClaimCheckRow[]>>;
}

export type SweepRunRow = {
  readonly id: string;
  readonly repo: string;
  readonly fromSha: string | null;
  readonly toSha: string;
  readonly hits: number;
  readonly reportId: string;
};

export interface SweepRunRepository {
  lastWatermark(tx: Tx, repo: string): Promise<Result<string | null>>;
  complete(tx: Tx, row: SweepRunRow): Promise<Result<void>>;
}

export interface GitHistory {
  headSha(repo: string): Promise<Result<string>>;
  diffNameStatus(repo: string, fromSha: string | null, toSha: string): Promise<Result<string>>;
  /** Observes the anchored code at a commit; the first path that exists there wins. */
  snapshotAt(
    repo: string,
    sha: string,
    paths: readonly string[],
    anchor: CodeAnchor,
  ): Promise<Result<AnchorObservation>>;
}

export type CalibratedJudge = { readonly profileId: string; readonly modelClass: string };

/** Only profiles that passed the owner-precision gate are returned; an empty list is a valid answer. */
export interface CalibratedJudgeRegistry {
  eligibleJudges(
    tx: Tx,
    input: { modelClassExclude?: string },
  ): Promise<Result<readonly CalibratedJudge[]>>;
}

export type JudgeVerdict = {
  readonly verdict: 'holds' | 'contradicted' | 'unclear';
  readonly rationale: string;
  readonly observedBehaviour?: string;
};

export interface JudgeRequests {
  judge(input: {
    profileId: string;
    repo: string;
    sha: string;
    unitKey: string;
    statement: string;
    anchors: readonly CodeAnchor[];
  }): Promise<Result<JudgeVerdict>>;
}

/** Meta writes: verification stamps and anchor moves, never canonical content. */
export interface MetaWritePort {
  stampLastVerified(tx: Tx, unitId: string, at: Iso8601, sha: string): Promise<Result<void>>;
  moveAnchor(
    tx: Tx,
    anchorId: string,
    to: { path: string; startLine: number | null; endLine: number | null; snippetHash: string },
  ): Promise<Result<void>>;
}

export type ClaimPorts = {
  readonly anchors: AnchorRepository;
  readonly checks: ClaimCheckRepository;
  readonly sweeps: SweepRunRepository;
  readonly git: GitHistory;
  readonly judges: CalibratedJudgeRegistry;
  readonly judge: JudgeRequests;
  readonly meta: MetaWritePort;
  readonly units: UnitRepository;
  readonly pipeline: Pick<ValidatedProposalPipeline, 'stageDerivedInTx'>;
};

export type BookFacets = {
  readonly flavours: readonly string[];
  readonly domains: readonly string[];
};

export type LibraryBookRow = {
  readonly id: string;
  readonly workspaceId: string;
  readonly slug: string;
  readonly title: string;
  readonly shelf: BookShelf;
  readonly collections: readonly string[];
  readonly tags: readonly string[];
  readonly bookKind: BookKind;
  readonly ast: BookAst;
  readonly astSha256: string;
  readonly currentRev: number;
  readonly updatedAt: Iso8601;
};

export type LibraryBookWrite = Omit<LibraryBookRow, 'currentRev'>;

export type LibraryBookFilter = {
  readonly shelf?: BookShelf;
  readonly collection?: string;
  readonly tags?: readonly string[];
  readonly cursor?: string;
  readonly limit: number;
};

export type BookMount = {
  readonly projectId: string;
  readonly bookId: string;
  readonly slug: string;
  /** A null pin follows the latest revision of the book. */
  readonly pinnedRev: number | null;
};

export interface LibraryBookRepository {
  get(tx: Tx, workspaceId: string, id: string): Promise<Result<LibraryBookRow | null>>;
  getBySlug(tx: Tx, workspaceId: string, slug: string): Promise<Result<LibraryBookRow | null>>;
  /**
   * Writes the book at revision `expectedRev + 1` only when the stored revision equals
   * `expectedRev` (zero for a new book); any other stored revision returns `conflict`.
   */
  upsert(
    tx: Tx,
    workspaceId: string,
    book: LibraryBookWrite,
    expectedRev: number,
  ): Promise<Result<{ rev: number }>>;
  list(
    tx: Tx,
    workspaceId: string,
    filter: LibraryBookFilter,
  ): Promise<Result<Page<LibraryBookRow>>>;
  mount(tx: Tx, workspaceId: string, mount: BookMount): Promise<Result<void>>;
  unmount(tx: Tx, workspaceId: string, projectId: string, bookId: string): Promise<Result<void>>;
  mountsForProject(
    tx: Tx,
    workspaceId: string,
    projectId: string,
  ): Promise<Result<readonly BookMount[]>>;
}

/** A unit as the library sees it when computing facets and topic views. */
export type TopicUnit = {
  readonly unit: KnowledgeUnit;
  readonly revision: KuRevision;
};

export type TopicSource = {
  readonly title: string;
  readonly units: readonly TopicUnit[];
  readonly relations: readonly { readonly relation: string; readonly toKey: string }[];
  readonly backlinks: readonly string[];
};

/** The classification and withdrawal state of one evidence source behind a unit. */
export type UnitEvidenceClassification = {
  readonly classification: Classification;
  readonly withdrawn: boolean;
};

export interface TopicViewSource {
  /**
   * Evidence classifications by unit id. A unit absent from the map has evidence that could not
   * be read, and callers treat it as restricted.
   */
  evidenceClassifications(
    tx: Tx,
    workspaceId: string,
    unitIds: readonly string[],
  ): Promise<Result<ReadonlyMap<string, readonly UnitEvidenceClassification[]>>>;

  load(tx: Tx, workspaceId: string, key: string): Promise<Result<TopicSource | null>>;
  unitsByKeys(
    tx: Tx,
    workspaceId: string,
    keys: readonly string[],
  ): Promise<Result<readonly KnowledgeUnit[]>>;
}

export type BookHtmlStyle = 'explainer' | 'reader';

/** The adapter applies the content security policy that belongs to the style. */
export interface BookHtmlRenderer {
  render(ast: BookAst, options: { readonly csp: BookHtmlStyle }): Result<string>;
}

export type ExplainerRequest = {
  readonly subject: { readonly kind: string; readonly ref: string };
  readonly prompt: string;
  /** References the agent may cite; every citation must resolve to one of them. */
  readonly knownRefs: readonly string[];
  readonly freeform: boolean;
};

export interface ExplainerAgent {
  draft(request: ExplainerRequest): Promise<Result<unknown>>;
}

export interface ExplainerReviews {
  humanReviewRecorded(tx: Tx, workspaceId: string, explainerId: string): Promise<Result<boolean>>;
}

export type LibraryPorts = {
  readonly books: LibraryBookRepository;
  readonly topics: TopicViewSource;
  readonly renderer: BookHtmlRenderer;
};

export type ExplainerPorts = {
  readonly agent: ExplainerAgent;
  readonly reviews: ExplainerReviews;
  readonly renderer: BookHtmlRenderer;
  readonly pipeline: Pick<ValidatedProposalPipeline, 'submit'>;
};
