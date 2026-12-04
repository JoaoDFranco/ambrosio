// SPDX-License-Identifier: Apache-2.0
// Ports of the outcome use ledger: the ledger rows, the verification stamp, run proofs and the
// outcome-unit catalogue. No port carries a person identifier.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { Iso8601, Result } from '@ambrosio/kernel';
import type { ProposalV2, UseCheckKind, UseLedgerEntry, VerificationMode } from '@ambrosio/schemas';

import type { PathActivityReader } from './calibration';
import type { UnitRepository } from './knowledge';

/** One ledger row. It holds a unit, a work item, a run and a check; it never names a person. */
export type UseLedgerRowV2 = UseLedgerEntry;

export type IndependentCheckKind = UseCheckKind;

export interface UseLedgerRepository {
  /** Inserts the row unless one exists for the same unit and work item. */
  insertIfAbsent(tx: Tx, row: UseLedgerRowV2): Promise<Result<{ readonly inserted: boolean }>>;
  /** Number of passing rows for the unit recorded at or after `sinceIso`. */
  passesWithin(tx: Tx, unitId: string, sinceIso: Iso8601): Promise<Result<number>>;
}

/** Writes the last-verified stamp through the meta role; nothing else may move it. */
export interface VerifiedStampWriter {
  stampLastVerified(
    tx: Tx,
    unitId: string,
    at: Iso8601,
    proof: { readonly runId: string; readonly checkKind: IndependentCheckKind },
  ): Promise<Result<void>>;
}

export type RunProof = {
  readonly executed: boolean;
  readonly checkKind: IndependentCheckKind | null;
  readonly passed: boolean | null;
  readonly sha: string;
  /** Work item the run belongs to, so a proof cannot be reused for another work item. */
  readonly workItemId: string;
};

export interface RunProofReader {
  proofFor(tx: Tx, runId: string, stepId: string): Promise<Result<RunProof | null>>;
}

export type OutcomeUnitState = 'current' | 'stale' | 'disputed';

export type OutcomeUnitInfo = {
  readonly unitId: string;
  readonly flavour: string;
  readonly verificationMode: VerificationMode;
  readonly state: OutcomeUnitState;
  /** Half-life of the flavour in days; null when the flavour never decays. */
  readonly flavourHalfLifeDays: number | null;
  readonly repo: string | null;
  readonly anchoredPaths: readonly string[];
};

export interface OutcomeUnitCatalog {
  find(tx: Tx, ctx: UseCaseContext, unitId: string): Promise<Result<OutcomeUnitInfo | null>>;
  /** Every outcome-verified unit that is not already stale or disputed. */
  listOutcomeUnits(tx: Tx, ctx: UseCaseContext): Promise<Result<readonly OutcomeUnitInfo[]>>;
}

/** The review pool port that moves a unit to `disputed` or `stale`; the service never writes the brain itself. */
export interface OutcomeStateWriter {
  markState(
    tx: Tx,
    ctx: UseCaseContext,
    input: {
      readonly unitId: string;
      readonly state: 'disputed' | 'stale';
      readonly reason: string;
    },
  ): Promise<Result<void>>;
}

export type UseLedgerUnitReader = Pick<UnitRepository, 'getById' | 'listRevisions'>;

export type UseLedgerPorts = {
  readonly ledger: UseLedgerRepository;
  readonly stamps: VerifiedStampWriter;
  readonly runs: RunProofReader;
  readonly catalog: OutcomeUnitCatalog;
  readonly units: UseLedgerUnitReader;
  readonly review: OutcomeStateWriter;
  readonly activity: PathActivityReader;
  readonly pipeline: UseLedgerProposalStager;
};

/** The slice of the validated proposal pipeline that stages a derived proposal inside a transaction. */
export interface UseLedgerProposalStager {
  stageDerivedInTx(
    tx: Tx,
    ctx: UseCaseContext,
    input: { readonly proposal: ProposalV2; readonly originKey: string },
  ): Promise<
    Result<
      | { readonly status: 'staged'; readonly proposalId: string }
      | { readonly status: 'discarded'; readonly reasons: readonly string[] }
    >
  >;
}
