// SPDX-License-Identifier: Apache-2.0
// The port binding ledger. Every port the composition root binds to an implementation is recorded
// here with the pool role its owning service runs it on, derived from the unit of work that service
// received. The ledger rejects a second binding of the same port, so each port has exactly one
// implementation in a workspace.

import type { HandleRole } from '@ambrosio/adapters/postgres';
import type { EvalUnitOfWork } from '@ambrosio/app-eval';
import type { UnitOfWork } from '@ambrosio/app-kit';
import type { PoolUnitOfWork } from '@ambrosio/app-knowledge';
import { invariant } from '@ambrosio/kernel';

import type { WorkspacePools } from './pools.js';
import { EvalPoolAsUnitOfWork } from './support.js';

export const BINDING_ROWS = [
  'AcceptanceFileSource',
  'ModelProfileAvailability',
  'ProbeRunner',
  'ValidatorContextPort',
  'RepairPort',
  'SkippedStepCollector',
  'DigestAlertSink',
  'ArmContextPort.treatmentForGate',
  'ArmContextPort.treatment',
  'EvalUnitOfWork',
  'CanaryCorpusPort',
  'QmdControlPort',
  'ProbeRetrievalPort',
  'EvalTuningSink',
  'ConvertedMarkdownStore',
  'IngestProposalReader',
  'ProposalRejector',
  'RetractionCascadePort',
  'ContestRecheckReader',
  'ContestRecheckPort',
  'BackupLister',
  'SourceStore',
  'PrivacyPurgePort',
  'UnitStatePort',
  'DreamDirtySet',
  'IngestDedupeLookup',
  'ExtractionCache',
  'DocumentConverter',
  'SourceFileEraser',
  'ClassificationScanner',
  'ModelJobs',
  'ContestRegistrar',
  'PoolUnitsOfWork',
  'ApprovalRepository',
  'GateViewReader',
  'JudgePort',
  'EvalAnswerModel',
  'T3ProbeRunner',
  'LocalRuntimeAdmission',
  'ReadOnlySqlExecutor',
  'DreamRunRepository',
] as const;

export type BindingRow = (typeof BINDING_ROWS)[number];

/** `none` marks an implementation that talks to no database pool; `all` one built over every pool. */
export type PoolName = HandleRole | 'none' | 'all';

export type PortBinding = {
  readonly row: BindingRow;
  readonly implementation: object;
  readonly pool: PoolName;
};

/** What a service runs a port on: a unit of work, or the `sql_ro` connection source. */
export type RunsOn =
  | UnitOfWork
  | EvalUnitOfWork
  | PoolUnitOfWork<'ingest' | 'review' | 'privacy'>
  | WorkspacePools['sqlRo'];

function poolRolesOf(pools: WorkspacePools): ReadonlyMap<object, HandleRole> {
  return new Map<object, HandleRole>([
    [pools.uows.app, 'app'],
    [pools.uows.read, 'read'],
    [pools.uows.review, 'review'],
    [pools.uows.ingest, 'ingest'],
    [pools.uows.dream, 'dream'],
    [pools.uows.meta, 'meta'],
    [pools.uows.privacy, 'privacy'],
    [pools.evalUow, 'eval'],
    [pools.ingestUow, 'ingest'],
    [pools.reviewUow, 'review'],
    [pools.privacyUow, 'privacy'],
    [pools.sqlRo, 'sql_ro'],
  ]);
}

export class BindingLedger {
  readonly #roles: ReadonlyMap<object, HandleRole>;
  readonly #bindings = new Map<BindingRow, PortBinding>();

  constructor(pools: WorkspacePools) {
    this.#roles = poolRolesOf(pools);
  }

  /**
   * Records `implementation` as the one binding of `row` and returns it unchanged. `runsOn` is the
   * unit of work, or for the read-only SQL executor the `sql_ro` connection source, the owning
   * service runs the port on; `null` records a port with no pool and `'all'` one that spans every
   * pool.
   */
  bind<T extends object>(row: BindingRow, implementation: T, runsOn: RunsOn | 'all' | null): T {
    invariant(!this.#bindings.has(row), `port ${row} is bound twice`);
    let pool: PoolName;
    if (runsOn === null) {
      pool = 'none';
    } else if (runsOn === 'all') {
      pool = 'all';
    } else {
      const role = this.roleOf(runsOn);
      invariant(role !== undefined, `port ${row} runs on a unit of work this workspace did not open`);
      pool = role;
    }
    this.#bindings.set(row, { row, implementation, pool });
    return implementation;
  }

  /** The pool role a unit of work belongs to, or `undefined` for one this workspace did not open. */
  roleOf(uow: object): HandleRole | undefined {
    return this.#roles.get(uow instanceof EvalPoolAsUnitOfWork ? uow.inner : uow);
  }

  get(row: BindingRow): PortBinding | undefined {
    return this.#bindings.get(row);
  }

  entries(): readonly PortBinding[] {
    return [...this.#bindings.values()];
  }
}
