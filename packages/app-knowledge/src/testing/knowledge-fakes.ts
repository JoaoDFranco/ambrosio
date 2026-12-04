// SPDX-License-Identifier: Apache-2.0
// In-memory knowledge ports for deterministic tests.

import type { Tx } from '@ambrosio/app-kit';
import {
  effectiveClassification,
  type Classification,
  type KnowledgeUnit,
  type KuEvidence,
  type KuRevision,
} from '@ambrosio/domain-knowledge';
import {
  appError,
  canonicalJson,
  clampLimit,
  decodeCursor,
  encodeCursor,
  err,
  ok,
  type AppError,
  type Iso8601,
  type Page,
  type Result,
} from '@ambrosio/kernel';
import type { ProposalStatus } from '@ambrosio/schemas';

import type { AcceptLockedUnit, UnitIdentity } from '../ports/accept';
import type {
  EvidenceListOptions,
  MirrorCommit,
  MirrorCommitMeta,
  MirrorPort,
  NewRelation,
  ProposalListFilter,
  ProposalRepository,
  RevisionState,
  StoredEvidence,
  StoredProposal,
  StoredRevision,
  UnitRepository,
  UnitSearchQuery,
} from '../ports/knowledge';

/** A store that can capture its contents and later put them back, to emulate a rollback. */
export interface Snapshotable {
  /** Captures the current contents and returns the function that restores them. */
  snapshot(): () => void;
}

function unitMatchesScope(unit: KnowledgeUnit, scopeNeedle: string): boolean {
  const needle = scopeNeedle.toLowerCase();
  const inDomains = unit.scope.domains.some((domain) => domain.toLowerCase() === needle);
  const inConcepts = unit.scope.concepts.some((concept) => concept.toLowerCase() === needle);
  const inRepos = unit.scope.repos.some((repo) => repo.toLowerCase() === needle);
  const paths = unit.scope.paths ?? [];
  const inPaths = paths.some((path) => path.toLowerCase() === needle);
  const services = unit.scope.services ?? [];
  const inServices = services.some((service) => service.toLowerCase() === needle);
  return inDomains || inConcepts || inRepos || inPaths || inServices;
}

export function paginateUnits<T extends { readonly key: string }>(
  items: readonly T[],
  limit: number | undefined,
  cursor: string | undefined,
): Result<Page<T>, AppError> {
  const pageLimit = clampLimit(limit);
  let startIndex = 0;
  if (cursor !== undefined) {
    const decoded = decodeCursor(cursor);
    if (!decoded.ok) {
      return decoded;
    }
    const afterKey = decoded.value.key;
    if (typeof afterKey !== 'string') {
      return err(appError('validation_failed', 'cursor key missing'));
    }
    const index = items.findIndex((row) => row.key === afterKey);
    startIndex = index === -1 ? 0 : index + 1;
  }
  const slice = items.slice(startIndex, startIndex + pageLimit);
  const last = slice[slice.length - 1];
  const nextCursor =
    startIndex + pageLimit < items.length && last !== undefined
      ? encodeCursor({ key: last.key })
      : null;
  return ok({ items: slice, nextCursor });
}

export function filterUnits(
  units: readonly KnowledgeUnit[],
  workspaceId: string,
  query: UnitSearchQuery,
): KnowledgeUnit[] {
  return units.filter((unit) => {
    if (unit.workspaceId !== workspaceId) {
      return false;
    }
    if (query.flavour !== undefined && unit.flavour !== query.flavour) {
      return false;
    }
    if (query.status !== undefined && unit.status !== query.status) {
      return false;
    }
    if (
      query.scope !== undefined &&
      query.scope.length > 0 &&
      !unitMatchesScope(unit, query.scope)
    ) {
      return false;
    }
    if (query.q !== undefined && query.q.length > 0) {
      const needle = query.q.toLowerCase();
      if (!unit.key.toLowerCase().includes(needle)) {
        return false;
      }
    }
    return true;
  });
}

/** A source row as the review role sees it. */
export type FakeSource = {
  readonly id: string;
  readonly sourceKey: string;
  readonly classification: Classification;
  readonly deleted: boolean;
  readonly corrected: boolean;
  readonly synthetic: boolean;
  readonly groundTruthSha: string | null;
};

export type FakeChangeset = {
  readonly id: string;
  readonly batchHash: string;
  readonly proposalIds: readonly string[];
  readonly status: 'staged' | 'published' | 'blocked' | 'reverted' | 'abandoned';
  readonly gateVerdict: 'pass' | 'quality_block' | 'safety_block' | null;
  readonly gateRunId: string | null;
  readonly jevMinConf: number | null;
  readonly watermark: number | null;
  readonly revertWatermark: number | null;
  readonly stagedBy: string;
  readonly stagedAt: Iso8601;
  readonly leaseToken: string | null;
  readonly leaseUntil: Iso8601 | null;
  readonly lastPublishError: string | null;
  readonly overrideReason: string | null;
  readonly overrideApprovalId: string | null;
  readonly publishedAt: Iso8601 | null;
  readonly revertedAt: Iso8601 | null;
  readonly abandonedAt: Iso8601 | null;
  readonly abandonReason: string | null;
};

export type StoredRelation = NewRelation & { readonly status: 'accepted' };

export function defaultIdentity(unit: KnowledgeUnit): UnitIdentity {
  return {
    classification: unit.classification,
    flavour: unit.flavour,
    brainScope: 'personal',
    liftTier: 'T2',
    t3Meta: null,
    locked: false,
    orgRole: null,
  };
}

export function identitiesEqual(left: UnitIdentity, right: UnitIdentity): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function cloneListMap<T>(source: ReadonlyMap<string, readonly T[]>): Map<string, readonly T[]> {
  return new Map([...source].map(([key, value]) => [key, [...value]]));
}

/**
 * The brain tables shared by the unit repository, the changeset repository and the review
 * writer: units with their identity rows, revisions, evidence, relations, changesets and sources.
 * Every read goes through the visibility rule of the published watermark.
 */
export class BrainState implements Snapshotable {
  units = new Map<string, KnowledgeUnit>();
  identities = new Map<string, UnitIdentity>();
  keyIndex = new Map<string, string>();
  revisions = new Map<string, StoredRevision>();
  revisionIdsByUnit = new Map<string, readonly string[]>();
  evidence = new Map<string, readonly StoredEvidence[]>();
  relations: StoredRelation[] = [];
  changesets = new Map<string, FakeChangeset>();
  sources = new Map<string, FakeSource>();
  effective = new Map<string, Classification>();
  watermarkCounter = 0;
  visibilityEpoch = 0;
  writtenWatermark = 0;

  snapshot(): () => void {
    const units = new Map(this.units);
    const identities = new Map(this.identities);
    const keyIndex = new Map(this.keyIndex);
    const revisions = new Map(this.revisions);
    const revisionIdsByUnit = cloneListMap(this.revisionIdsByUnit);
    const evidence = cloneListMap(this.evidence);
    const relations = [...this.relations];
    const changesets = new Map(this.changesets);
    const sources = new Map(this.sources);
    const effective = new Map(this.effective);
    const watermarkCounter = this.watermarkCounter;
    const visibilityEpoch = this.visibilityEpoch;
    const writtenWatermark = this.writtenWatermark;
    return () => {
      this.units = new Map(units);
      this.identities = new Map(identities);
      this.keyIndex = new Map(keyIndex);
      this.revisions = new Map(revisions);
      this.revisionIdsByUnit = cloneListMap(revisionIdsByUnit);
      this.evidence = cloneListMap(evidence);
      this.relations = [...relations];
      this.changesets = new Map(changesets);
      this.sources = new Map(sources);
      this.effective = new Map(effective);
      this.watermarkCounter = watermarkCounter;
      this.visibilityEpoch = visibilityEpoch;
      this.writtenWatermark = writtenWatermark;
    };
  }

  seedUnit(unit: KnowledgeUnit, identity?: UnitIdentity): void {
    this.units.set(unit.id, unit);
    this.keyIndex.set(`${unit.workspaceId}\0${unit.key}`, unit.id);
    this.identities.set(unit.id, identity ?? defaultIdentity(unit));
  }

  seedRevision(revision: KuRevision, state: Partial<RevisionState> = {}): StoredRevision {
    const unit = this.units.get(revision.unitId);
    const unitStatus =
      unit !== undefined &&
      (unit.status === 'accepted' || unit.status === 'deprecated' || unit.status === 'superseded')
        ? unit.status
        : 'accepted';
    const stored: StoredRevision = Object.freeze({
      ...revision,
      changesetId: null,
      restoresChangesetId: null,
      unitStatus,
      supersededBy: unit?.supersededBy ?? null,
      humanConfirmed: unit?.humanConfirmed ?? false,
      validFrom: null,
      validTo: null,
      validFromPrecision: null,
      validToPrecision: null,
      ...state,
    });
    this.storeRevision(stored);
    return stored;
  }

  storeRevision(revision: StoredRevision): void {
    this.revisions.set(revision.id, revision);
    const ids = this.revisionIdsByUnit.get(revision.unitId) ?? [];
    if (!ids.includes(revision.id)) {
      this.revisionIdsByUnit.set(revision.unitId, [...ids, revision.id]);
    }
  }

  seedEvidence(row: KuEvidence, extra: Partial<StoredEvidence> = {}): StoredEvidence {
    const stored: StoredEvidence = Object.freeze({
      ...row,
      sourceKey: this.sources.get(row.sourceId)?.sourceKey ?? '',
      supportLabel: null,
      withdrawnAt: null,
      ...extra,
    });
    this.storeEvidence(stored);
    return stored;
  }

  storeEvidence(row: StoredEvidence): void {
    const rows = this.evidence.get(row.revisionId) ?? [];
    this.evidence.set(row.revisionId, [...rows, row]);
  }

  seedSource(source: Partial<FakeSource> & { readonly id: string }): FakeSource {
    const stored: FakeSource = Object.freeze({
      sourceKey: `sha256:${source.id}`,
      classification: 'internal' as const,
      deleted: false,
      corrected: false,
      synthetic: false,
      groundTruthSha: null,
      ...source,
    });
    this.sources.set(stored.id, stored);
    return stored;
  }

  /** Marks every evidence row of the source withdrawn and records a deletion event for it. */
  withdrawForSource(sourceId: string, at: Iso8601): void {
    for (const [revisionId, rows] of this.evidence) {
      this.evidence.set(
        revisionId,
        rows.map((row) =>
          row.sourceId === sourceId ? Object.freeze({ ...row, withdrawnAt: at }) : row,
        ),
      );
    }
    const source = this.sources.get(sourceId);
    if (source !== undefined) {
      this.sources.set(sourceId, Object.freeze({ ...source, deleted: true }));
    }
    this.visibilityEpoch += 1;
  }

  nextWatermark(): number {
    this.watermarkCounter += 1;
    return this.watermarkCounter;
  }

  revisionsOfUnit(unitId: string): readonly StoredRevision[] {
    const ids = this.revisionIdsByUnit.get(unitId) ?? [];
    return ids
      .map((id) => this.revisions.get(id))
      .filter((row): row is StoredRevision => row !== undefined);
  }

  isVisible(revision: StoredRevision, watermark: number = this.watermarkCounter): boolean {
    if (revision.restoresChangesetId !== null) {
      const reverted = this.changesets.get(revision.restoresChangesetId);
      return (
        reverted !== undefined &&
        reverted.status === 'reverted' &&
        reverted.revertWatermark !== null &&
        reverted.revertWatermark <= watermark
      );
    }
    if (revision.changesetId === null) {
      return true;
    }
    const changeset = this.changesets.get(revision.changesetId);
    return (
      changeset !== undefined &&
      (changeset.status === 'published' || changeset.status === 'reverted') &&
      changeset.watermark !== null &&
      changeset.watermark <= watermark
    );
  }

  visibleRevisionOf(unitId: string, watermark?: number): StoredRevision | undefined {
    let best: StoredRevision | undefined;
    for (const revision of this.revisionsOfUnit(unitId)) {
      if (this.isVisible(revision, watermark) && (best === undefined || revision.rev > best.rev)) {
        best = revision;
      }
    }
    return best;
  }

  visibleRevisions(unitId: string): readonly StoredRevision[] {
    return this.revisionsOfUnit(unitId)
      .filter((revision) => this.isVisible(revision))
      .sort((left, right) => left.rev - right.rev);
  }

  /** The unit as readers see it: status and current revision follow the visible revision. */
  projectUnit(unit: KnowledgeUnit): KnowledgeUnit {
    const visible = this.visibleRevisionOf(unit.id);
    if (visible === undefined) {
      return unit;
    }
    return Object.freeze({
      ...unit,
      status: visible.unitStatus,
      currentRevisionId: visible.id,
      supersededBy: visible.supersededBy,
      humanConfirmed: visible.humanConfirmed,
    });
  }

  hasStagedRevision(unitId: string): boolean {
    return this.revisionsOfUnit(unitId).some(
      (revision) =>
        revision.changesetId !== null &&
        this.changesets.get(revision.changesetId)?.status === 'staged',
    );
  }

  lockedView(unitId: string): AcceptLockedUnit | null {
    const unit = this.units.get(unitId);
    if (unit === undefined) {
      return null;
    }
    const visible = this.visibleRevisionOf(unitId);
    const all = this.revisionsOfUnit(unitId);
    return {
      unitId,
      key: unit.key,
      visibleRevisionId: visible?.id ?? null,
      visibleRev: visible?.rev ?? 0,
      visibleUnitStatus: visible?.unitStatus ?? null,
      maxRev: all.reduce((highest, revision) => Math.max(highest, revision.rev), 0),
      hasStagedRevision: this.hasStagedRevision(unitId),
      identity: this.identities.get(unitId) ?? defaultIdentity(unit),
    };
  }

  /** Recomputes the effective classification from the visible revision's live evidence. */
  syncEffectiveClassification(unitId: string): void {
    const unit = this.units.get(unitId);
    if (unit === undefined) {
      return;
    }
    const identity = this.identities.get(unitId) ?? defaultIdentity(unit);
    const visible = this.visibleRevisionOf(unitId);
    const rows = visible === undefined ? [] : (this.evidence.get(visible.id) ?? []);
    const items = rows.map((row) => ({
      classification: this.sources.get(row.sourceId)?.classification ?? 'internal',
      withdrawn: row.withdrawnAt !== null,
    }));
    const base = identity.classification as Classification;
    const next = effectiveClassification(base, items);
    if (this.effective.get(unitId) !== next) {
      this.effective.set(unitId, next);
      this.visibilityEpoch += 1;
    }
  }
}

export class InMemoryUnitRepository implements UnitRepository {
  readonly state: BrainState;
  insertUnitCalls = 0;
  updateUnitCalls = 0;

  constructor(state: BrainState = new BrainState()) {
    this.state = state;
  }

  seedUnit(unit: KnowledgeUnit, identity?: UnitIdentity): void {
    this.state.seedUnit(unit, identity);
  }

  seedRevision(revision: KuRevision, state: Partial<RevisionState> = {}): StoredRevision {
    return this.state.seedRevision(revision, state);
  }

  seedEvidence(row: KuEvidence, extra: Partial<StoredEvidence> = {}): StoredEvidence {
    return this.state.seedEvidence(row, extra);
  }

  /** Every revision of the unit, including staged and blocked ones; readers never see these. */
  allRevisions(unitId: string): readonly StoredRevision[] {
    return [...this.state.revisionsOfUnit(unitId)].sort((left, right) => left.rev - right.rev);
  }

  search(
    tx: Tx,
    workspaceId: string,
    query: UnitSearchQuery,
  ): Promise<Result<Page<KnowledgeUnit>, AppError>> {
    void tx;
    const all = [...this.state.units.values()]
      .filter((unit) => unit.workspaceId === workspaceId)
      .map((unit) => this.state.projectUnit(unit));
    const filtered = filterUnits(all, workspaceId, query);
    const sorted = [...filtered].sort((a, b) => a.key.localeCompare(b.key));
    return Promise.resolve(paginateUnits(sorted, query.limit, query.cursor));
  }

  getByKey(
    tx: Tx,
    workspaceId: string,
    key: string,
  ): Promise<Result<KnowledgeUnit | null, AppError>> {
    void tx;
    const id = this.state.keyIndex.get(`${workspaceId}\0${key}`);
    if (id === undefined) {
      return Promise.resolve(ok(null));
    }
    const unit = this.state.units.get(id);
    return Promise.resolve(ok(unit === undefined ? null : this.state.projectUnit(unit)));
  }

  getById(
    tx: Tx,
    workspaceId: string,
    unitId: string,
  ): Promise<Result<KnowledgeUnit | null, AppError>> {
    void tx;
    const unit = this.state.units.get(unitId);
    if (unit === undefined || unit.workspaceId !== workspaceId) {
      return Promise.resolve(ok(null));
    }
    return Promise.resolve(ok(this.state.projectUnit(unit)));
  }

  listRevisions(
    tx: Tx,
    workspaceId: string,
    unitId: string,
  ): Promise<Result<readonly StoredRevision[], AppError>> {
    void tx;
    const unit = this.state.units.get(unitId);
    if (unit === undefined || unit.workspaceId !== workspaceId) {
      return Promise.resolve(ok([]));
    }
    return Promise.resolve(ok(this.state.visibleRevisions(unitId)));
  }

  getRevisionById(
    tx: Tx,
    workspaceId: string,
    revisionId: string,
  ): Promise<Result<StoredRevision | null, AppError>> {
    void tx;
    const revision = this.state.revisions.get(revisionId);
    if (revision === undefined) {
      return Promise.resolve(ok(null));
    }
    const unit = this.state.units.get(revision.unitId);
    if (unit === undefined || unit.workspaceId !== workspaceId) {
      return Promise.resolve(ok(null));
    }
    return Promise.resolve(ok(revision));
  }

  listEvidenceForRevision(
    tx: Tx,
    workspaceId: string,
    revisionId: string,
    options: EvidenceListOptions = {},
  ): Promise<Result<readonly StoredEvidence[], AppError>> {
    void tx;
    const revision = this.state.revisions.get(revisionId);
    if (revision === undefined) {
      return Promise.resolve(ok([]));
    }
    const unit = this.state.units.get(revision.unitId);
    if (unit === undefined || unit.workspaceId !== workspaceId) {
      return Promise.resolve(ok([]));
    }
    const rows = this.state.evidence.get(revisionId) ?? [];
    const kept =
      options.includeWithdrawn === true ? rows : rows.filter((row) => row.withdrawnAt === null);
    return Promise.resolve(ok(kept));
  }

  maxRev(tx: Tx, unitId: string): Promise<Result<number, AppError>> {
    void tx;
    const highest = this.state
      .revisionsOfUnit(unitId)
      .reduce((value, revision) => Math.max(value, revision.rev), 0);
    return Promise.resolve(ok(highest));
  }

  insertUnit(tx: Tx, unit: KnowledgeUnit, identity: UnitIdentity): Promise<void> {
    void tx;
    this.insertUnitCalls += 1;
    this.state.seedUnit(unit, identity);
    return Promise.resolve();
  }

  insertRevision(tx: Tx, revision: StoredRevision): Promise<void> {
    void tx;
    if (!this.state.units.has(revision.unitId)) {
      throw new Error(`revision ${revision.id} references a unit that does not exist`);
    }
    const clash = this.state
      .revisionsOfUnit(revision.unitId)
      .some((existing) => existing.rev === revision.rev);
    if (clash) {
      throw new Error(`unit ${revision.unitId} already has revision ${revision.rev}`);
    }
    this.state.storeRevision(revision);
    return Promise.resolve();
  }

  updateUnit(tx: Tx, unit: KnowledgeUnit): Promise<void> {
    void tx;
    this.updateUnitCalls += 1;
    this.state.units.set(unit.id, unit);
    return Promise.resolve();
  }

  insertEvidence(tx: Tx, evidence: StoredEvidence): Promise<void> {
    void tx;
    if (!this.state.revisions.has(evidence.revisionId)) {
      throw new Error(`evidence ${evidence.id} references a revision that does not exist`);
    }
    this.state.storeEvidence(evidence);
    return Promise.resolve();
  }

  insertRelation(tx: Tx, relation: NewRelation): Promise<void> {
    void tx;
    this.state.relations.push(Object.freeze({ ...relation, status: 'accepted' as const }));
    return Promise.resolve();
  }
}

export class InMemoryProposalRepository implements ProposalRepository, Snapshotable {
  private proposals = new Map<string, StoredProposal>();

  snapshot(): () => void {
    const copy = new Map(this.proposals);
    return () => {
      this.proposals = new Map(copy);
    };
  }

  all(): readonly StoredProposal[] {
    return [...this.proposals.values()].map((row) => this.withSupersededBy(row));
  }

  private withSupersededBy(row: StoredProposal): StoredProposal {
    let newest: StoredProposal | null = null;
    for (const candidate of this.proposals.values()) {
      if (candidate.supersedesProposalId === row.id) {
        if (newest === null || candidate.version > newest.version) {
          newest = candidate;
        }
      }
    }
    return { ...row, supersededBy: newest === null ? null : newest.id };
  }

  insert(tx: Tx, proposal: StoredProposal): Promise<void> {
    void tx;
    this.proposals.set(proposal.id, { ...proposal, supersededBy: null });
    return Promise.resolve();
  }

  get(tx: Tx, workspaceId: string, id: string): Promise<Result<StoredProposal | null, AppError>> {
    void tx;
    const row = this.proposals.get(id);
    if (row === undefined || row.workspaceId !== workspaceId) {
      return Promise.resolve(ok(null));
    }
    return Promise.resolve(ok(this.withSupersededBy(row)));
  }

  list(
    tx: Tx,
    workspaceId: string,
    filter: ProposalListFilter,
  ): Promise<Result<Page<StoredProposal>, AppError>> {
    void tx;
    let rows = [...this.proposals.values()]
      .filter((row) => row.workspaceId === workspaceId)
      .map((row) => this.withSupersededBy(row))
      .filter((row) => row.supersededBy === null);
    if (filter.status !== undefined) {
      rows = rows.filter((row) => row.status === filter.status);
    }
    if (filter.kind !== undefined) {
      rows = rows.filter((row) => row.kind === filter.kind);
    }
    if (filter.dreamRunId !== undefined) {
      rows = rows.filter((row) => row.dreamRunId === filter.dreamRunId);
    }
    rows.sort((a, b) => a.id.localeCompare(b.id));
    const page = paginateUnits(
      rows.map((row) => ({ row, key: row.id })),
      filter.limit,
      filter.cursor,
    );
    if (!page.ok) {
      return Promise.resolve(page);
    }
    return Promise.resolve(
      ok({
        items: page.value.items.map((entry) => entry.row),
        nextCursor: page.value.nextCursor,
      }),
    );
  }

  listByPayloadKey(
    tx: Tx,
    workspaceId: string,
    key: string,
    value: string,
  ): Promise<Result<readonly StoredProposal[], AppError>> {
    void tx;
    const rows = [...this.proposals.values()]
      .filter((row) => {
        if (row.workspaceId !== workspaceId) {
          return false;
        }
        const payload = row.payload;
        return (
          typeof payload === 'object' &&
          payload !== null &&
          !Array.isArray(payload) &&
          (payload as Record<string, unknown>)[key] === value
        );
      })
      .map((row) => this.withSupersededBy(row))
      .sort((a, b) => a.id.localeCompare(b.id));
    return Promise.resolve(ok(rows));
  }

  updateStatus(
    tx: Tx,
    proposal: StoredProposal,
    status: ProposalStatus,
    decidedBy: string | null,
    decidedAt: string | null,
    changesetId: string | null,
  ): Promise<void> {
    void tx;
    const next: StoredProposal = {
      ...proposal,
      status,
      decidedBy,
      decidedAt,
      changesetId,
      supersededBy: null,
    };
    this.proposals.set(proposal.id, next);
    return Promise.resolve();
  }

  reopenForChangeset(tx: Tx, changesetId: string): Promise<Result<void, AppError>> {
    void tx;
    for (const [id, row] of this.proposals) {
      if (row.changesetId === changesetId) {
        this.proposals.set(id, {
          ...row,
          status: 'open',
          decidedBy: null,
          decidedAt: null,
          changesetId: null,
        });
      }
    }
    return Promise.resolve(ok(undefined));
  }
}

export type RecordedCommit = {
  readonly commit: MirrorCommit;
  readonly meta: MirrorCommitMeta;
};

export class RecordingMirrorPort implements MirrorPort {
  readonly files = new Map<string, string>();
  readonly commits: MirrorCommit[] = [];
  readonly commitCalls: RecordedCommit[] = [];
  private failNextCommit = false;
  private unchanged = false;
  private dirty = false;

  setFailNextCommit(value: boolean): void {
    this.failNextCommit = value;
  }

  setUnchanged(value: boolean): void {
    this.unchanged = value;
  }

  writeFile(path: string, content: string): Result<boolean, AppError> {
    const existing = this.files.get(path);
    if (existing === content) {
      return ok(false);
    }
    if (this.unchanged && existing !== undefined) {
      return ok(false);
    }
    this.files.set(path, content);
    this.dirty = true;
    return ok(true);
  }

  hasUncommittedChanges(): boolean {
    return this.dirty;
  }

  commit(message: string, meta: MirrorCommitMeta): Promise<Result<MirrorCommit, AppError>> {
    if (this.failNextCommit) {
      this.failNextCommit = false;
      return Promise.resolve(err(appError('external_failed', 'mirror commit failed')));
    }
    const commit: MirrorCommit = { sha: `sha-${this.commits.length + 1}`, message };
    this.commits.push(commit);
    this.commitCalls.push({ commit, meta });
    this.dirty = false;
    return Promise.resolve(ok(commit));
  }
}
