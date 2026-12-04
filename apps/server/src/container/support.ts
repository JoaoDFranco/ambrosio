// SPDX-License-Identifier: Apache-2.0
// Small adapters the composition root needs between ports whose shapes differ slightly: a retrieval
// cache that keeps nothing, a cross-workspace policy that allows nothing, the eval unit of work seen
// as a plain unit of work, the sandbox directory operations and the drafted-probe lookup.

import { chmod, mkdir, rm } from 'node:fs/promises';

import type { WorkspaceBackup } from '@ambrosio/adapters/docker';
import { writeFileAtomic } from '@ambrosio/adapters/fs';
import type { SandboxFileSystem } from '@ambrosio/adapters/postgres';
import type { EvalTx, EvalUnitOfWork, GoldenQuestionRepository } from '@ambrosio/app-eval';
import type { Tx, UnitOfWork, UseCaseContext } from '@ambrosio/app-kit';
import type {
  BackupLister,
  BookHtmlRenderer,
  CachedRetrieval,
  CrossWorkspaceLinks,
  IngestDedupeLookup,
  NeighbourUnit,
  RetrievalCache,
} from '@ambrosio/app-knowledge';
import type {
  ModelEvalResults,
  ProfileEvalResult,
  VerifiedQueryExample,
  VerifiedQueryLookup,
} from '@ambrosio/app-platform';
import { ok, toIso, type Clock, type Iso8601, type Result } from '@ambrosio/kernel';
import type { WorkspaceSlug } from '@ambrosio/schemas';

import type { DraftedProbeLookup } from '../wiring/eval-bridges.js';

import { unavailableResult } from './unavailable.js';

const SANDBOX_DIRECTORY_MODE = 0o700;

/** A retrieval cache that holds nothing: lookups miss and writes are dropped. */
export class NoRetrievalCache implements RetrievalCache {
  get(): Promise<Result<CachedRetrieval | null>> {
    return Promise.resolve(ok(null));
  }

  put(): Promise<Result<void>> {
    return Promise.resolve(ok(undefined));
  }

  invalidateScopes(): Promise<Result<number>> {
    return Promise.resolve(ok(0));
  }
}

/** Verified query examples held so far: none, so a drafted question carries no examples. */
export class NoVerifiedQueryExamples implements VerifiedQueryLookup {
  similar(): Promise<readonly VerifiedQueryExample[]> {
    return Promise.resolve([]);
  }
}

/** No link between workspaces exists until the owner creates one, so none is ever allowed here. */
export class DenyCrossWorkspaceLinks implements CrossWorkspaceLinks {
  isAllowed(): Promise<Result<boolean>> {
    return Promise.resolve(ok(false));
  }
}

/** Model evaluation outcomes recorded so far: none, so no local model counts as having passed. */
export class NoRecordedModelEvals implements ModelEvalResults {
  forCandidate(): ProfileEvalResult | undefined {
    return undefined;
  }
}

/**
 * The eval pool's unit of work presented as a plain unit of work, so services written against
 * `UnitOfWork` run on the eval pool. Reads and writes both use the eval pool's transaction.
 */
export class EvalPoolAsUnitOfWork implements UnitOfWork {
  readonly inner: EvalUnitOfWork;

  constructor(inner: EvalUnitOfWork) {
    this.inner = inner;
  }

  run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.inner.run((tx: EvalTx) => fn(tx));
  }

  read<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.inner.run((tx: EvalTx) => fn(tx));
  }
}

/** Directory operations for evaluation scratch space, owner-only and replaced atomically. */
export const nodeSandboxFileSystem: SandboxFileSystem = {
  async mkdir0700(target: string): Promise<void> {
    await mkdir(target, { recursive: true, mode: SANDBOX_DIRECTORY_MODE });
    await chmod(target, SANDBOX_DIRECTORY_MODE);
  },
  async writeFileAtomic(target: string, text: string): Promise<void> {
    const written = await writeFileAtomic(target, text, { mode: 0o600 });
    if (!written.ok) {
      throw new Error(written.error.message);
    }
  },
  async removeTree(target: string): Promise<void> {
    await rm(target, { recursive: true, force: true });
  },
};

/** Tells whether an ingest probe was already drafted for a proposal, from the golden set. */
export class GoldenDraftedProbeLookup implements DraftedProbeLookup {
  readonly #uow: EvalUnitOfWork;
  readonly #questions: Pick<GoldenQuestionRepository, 'list'>;

  constructor(uow: EvalUnitOfWork, questions: Pick<GoldenQuestionRepository, 'list'>) {
    this.#uow = uow;
    this.#questions = questions;
  }

  async has(_ctx: UseCaseContext, proposalId: string): Promise<Result<boolean>> {
    const listed = await this.#uow.run((tx) =>
      this.#questions.list(tx, { origin: 'ingest-probe' }),
    );
    if (!listed.ok) {
      return listed;
    }
    return ok(listed.value.some((question) => question.sourceProposalId === proposalId));
  }
}

type BackupArchives = {
  list(input: { readonly workspaceSlug: string }): Promise<Result<readonly WorkspaceBackup[]>>;
};

/** Lists the backups of one workspace, which is how a purge learns which archives predate it. */
export class WorkspaceBackupLister implements BackupLister {
  readonly #archives: BackupArchives;
  readonly #slug: WorkspaceSlug;

  constructor(archives: BackupArchives, slug: WorkspaceSlug) {
    this.#archives = archives;
    this.#slug = slug;
  }

  async list(): Promise<Result<readonly { readonly id: string; readonly createdAt: Iso8601 }[]>> {
    const listed = await this.#archives.list({ workspaceSlug: this.#slug });
    if (!listed.ok) {
      return listed;
    }
    return ok(listed.value.map((backup) => ({ id: backup.id, createdAt: backup.createdAt })));
  }
}

/** The current UTC day as the window the model router budgets against. */
export function budgetWindowOf(clock: Pick<Clock, 'now'>): string {
  return toIso(clock.now()).slice(0, 10);
}

/**
 * Runs the dedupe lookup on the read pool whatever transaction the caller holds: the ingest role
 * has no right on the published revisions the lookup searches.
 */
export class ReadPoolDedupeLookup implements IngestDedupeLookup {
  readonly inner: IngestDedupeLookup;
  readonly uow: UnitOfWork;

  constructor(inner: IngestDedupeLookup, uow: UnitOfWork) {
    this.inner = inner;
    this.uow = uow;
  }

  neighbours(
    _tx: Tx,
    candidate: Parameters<IngestDedupeLookup['neighbours']>[1],
  ): Promise<Result<readonly NeighbourUnit[]>> {
    return this.uow.read((tx) => this.inner.neighbours(tx, candidate));
  }
}

/**
 * The registry the backup adapter consults for a workspace's owner login. The installation keeps
 * no owner credential per workspace, so every lookup finds nothing and backup operations refuse
 * instead of guessing a login.
 */
export const NO_OWNER_CREDENTIALS: { entryFor(slug: WorkspaceSlug): null } = {
  entryFor: (): null => null,
};

/** Book export refuses until an HTML renderer is composed; saving and reading books are unaffected. */
export class UnavailableBookRenderer implements BookHtmlRenderer {
  render(): Result<string> {
    return unavailableResult('Book HTML export', 'render');
  }
}
