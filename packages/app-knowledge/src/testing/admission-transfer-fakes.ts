// SPDX-License-Identifier: Apache-2.0
// Fakes for the admission gate and the transfer-book services.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { BookAst } from '@ambrosio/book-compiler';
import type {
  MinimizerInput,
  TransferBookDraft,
  TransferDraftParagraph,
  TransferSourceUnit,
} from '@ambrosio/domain-knowledge';
import { appError, err, hashPayload, ok, type Result } from '@ambrosio/kernel';
import type { BrainScopeValue, Classification, TransferMode } from '@ambrosio/schemas';

import type {
  AdmissionAuditRepository,
  AdmissionAuditRow,
  AdmissionHorizon,
  AdmissionScoringModels,
  AirGapTeamMinimizer,
  PersonalAdmissionSubmission,
  PersonalProposalSubmitter,
  PromotionGateAnswer,
  PromotionGatePort,
  PromotionGateRequest,
  TeamCharter,
  TeamCharterSource,
  TeamOutboxRepository,
  TeamOutboxRow,
} from '../ports/admission';
import type {
  InjectionItem,
  TargetUnitState,
  TransferBookDrafter,
  TransferBrain,
  TransferBrainDirectory,
  TransferBundleRepository,
  TransferBundleRow,
  TransferCandidates,
  TransferInjectionPort,
  TransferLibraryBookRow,
  TransferLibraryBooks,
  TransferSourceReader,
  TransferTargetReader,
} from '../ports/transfer-book';
import type { Snapshotable } from './knowledge-fakes';

export class InMemoryAdmissionAudit implements AdmissionAuditRepository, Snapshotable {
  rows: AdmissionAuditRow[] = [];

  insert(tx: Tx, row: AdmissionAuditRow): Promise<Result<void>> {
    void tx;
    this.rows.push(row);
    return Promise.resolve(ok(undefined));
  }

  snapshot(): () => void {
    const copy = [...this.rows];
    return () => {
      this.rows = copy;
    };
  }
}

export class InMemoryTeamOutboxRows implements TeamOutboxRepository, Snapshotable {
  rows: TeamOutboxRow[] = [];

  insert(tx: Tx, row: TeamOutboxRow): Promise<Result<void>> {
    void tx;
    this.rows.push(row);
    return Promise.resolve(ok(undefined));
  }

  snapshot(): () => void {
    const copy = [...this.rows];
    return () => {
      this.rows = copy;
    };
  }
}

type HorizonScores = {
  personal: number;
  teams: Record<string, number>;
};

/** Scores per horizon; unknown horizons score zero. Counts calls to prove a stage never ran. */
export class ScriptedScoringModels implements AdmissionScoringModels {
  utilityScores: HorizonScores = { personal: 0, teams: {} };
  similarityScores: HorizonScores = { personal: 1, teams: {} };
  calls = 0;
  failing = false;

  private pick(scores: HorizonScores, horizon: AdmissionHorizon, fallback: number): number {
    return horizon === 'personal' ? scores.personal : (scores.teams[horizon] ?? fallback);
  }

  utility(
    ctx: UseCaseContext,
    input: { text: string; horizon: AdmissionHorizon },
  ): Promise<Result<number>> {
    void ctx;
    this.calls += 1;
    if (this.failing) {
      return Promise.resolve(err(appError('unavailable', 'model down')));
    }
    return Promise.resolve(ok(this.pick(this.utilityScores, input.horizon, 0)));
  }

  similarity(
    ctx: UseCaseContext,
    input: { text: string; horizon: AdmissionHorizon },
  ): Promise<Result<number>> {
    void ctx;
    this.calls += 1;
    return Promise.resolve(ok(this.pick(this.similarityScores, input.horizon, 1)));
  }
}

export class StaticTeamCharters implements TeamCharterSource {
  charter(ctx: UseCaseContext, brainId: BrainScopeValue): Promise<Result<TeamCharter>> {
    void ctx;
    return Promise.resolve(
      ok({ teamCharter: `Charter of ${brainId}`, transmissionNorm: 'Share rules, not people.' }),
    );
  }
}

/** Records exactly what the minimiser is handed. */
export class RecordingMinimizer implements AirGapTeamMinimizer {
  readonly inputs: MinimizerInput[] = [];
  respond: (input: MinimizerInput) => Result<string> = (input) => ok(input.claim);

  minimize(ctx: UseCaseContext, input: MinimizerInput): Promise<Result<string>> {
    void ctx;
    this.inputs.push(input);
    return Promise.resolve(this.respond(input));
  }
}

export class ScriptedPromotionGate implements PromotionGatePort {
  readonly requests: PromotionGateRequest[] = [];
  blocked = new Map<string, string>();

  check(ctx: UseCaseContext, request: PromotionGateRequest): Promise<Result<PromotionGateAnswer>> {
    void ctx;
    this.requests.push(request);
    const unsafe = request.lineage?.nodes.find(
      (node) => node.visibility === 'private' || node.classification === 'restricted',
    );
    const reason =
      this.blocked.get(request.unitKey) ??
      (unsafe === undefined
        ? undefined
        : unsafe.visibility === 'private'
          ? 'lineage_private'
          : 'lineage_restricted');
    if (reason !== undefined) {
      return Promise.resolve(ok({ pass: false, reason }));
    }
    return Promise.resolve(
      ok({
        pass: true,
        payloadHash: hashPayload({
          statement: request.statement,
          body: request.body,
          tags: [...request.tags],
        }),
      }),
    );
  }
}

export class RecordingPersonalProposals implements PersonalProposalSubmitter, Snapshotable {
  submissions: PersonalAdmissionSubmission[] = [];
  failing = false;

  submit(
    tx: Tx,
    ctx: UseCaseContext,
    submission: PersonalAdmissionSubmission,
  ): Promise<Result<{ readonly proposalId: string }>> {
    void tx;
    void ctx;
    if (this.failing) {
      return Promise.resolve(err(appError('unavailable', 'pipeline down')));
    }
    this.submissions.push(submission);
    return Promise.resolve(ok({ proposalId: `proposal-${this.submissions.length}` }));
  }

  snapshot(): () => void {
    const copy = [...this.submissions];
    return () => {
      this.submissions = copy;
    };
  }
}

export class StaticTransferBrains implements TransferBrainDirectory {
  private readonly brains: ReadonlyMap<string, TransferBrain>;
  caller: Classification;

  constructor(brains: readonly TransferBrain[], caller: Classification = 'confidential') {
    this.brains = new Map(brains.map((brain) => [brain.brainId, brain] as const));
    this.caller = caller;
  }

  brain(tx: Tx, brainId: BrainScopeValue): Promise<Result<TransferBrain | null>> {
    void tx;
    return Promise.resolve(ok(this.brains.get(brainId) ?? null));
  }

  callerCeiling(ctx: UseCaseContext): Promise<Result<Classification>> {
    void ctx;
    return Promise.resolve(ok(this.caller));
  }
}

export class StaticTransferSource implements TransferSourceReader {
  candidatesValue: TransferCandidates;

  constructor(candidates: TransferCandidates) {
    this.candidatesValue = candidates;
  }

  candidates(
    ctx: UseCaseContext,
    input: { readonly sourceBrainId: BrainScopeValue; readonly topicQuery: string },
  ): Promise<Result<TransferCandidates>> {
    void ctx;
    void input;
    return Promise.resolve(ok(this.candidatesValue));
  }
}

function pinnedParagraph(unit: TransferSourceUnit, text: string): TransferDraftParagraph {
  const evidence = unit.evidence.find((item) => !item.synthetic);
  return {
    kind: 'paragraph',
    text,
    citations: [
      {
        ref: `${unit.originBrainId}:${unit.unitKey}@r${unit.rev}`,
        quoteHash: evidence?.quoteHash ?? 'missing',
      },
    ],
  };
}

/** Writes one pinned paragraph per unit unless a test replaces the draft. */
export class ScriptedTransferDrafter implements TransferBookDrafter {
  readonly requests: { units: readonly TransferSourceUnit[]; mode: TransferMode }[] = [];
  override: ((units: readonly TransferSourceUnit[]) => TransferBookDraft) | null = null;

  draft(
    ctx: UseCaseContext,
    input: {
      readonly units: readonly TransferSourceUnit[];
      readonly mode: TransferMode;
      readonly topicQuery: string;
    },
  ): Promise<Result<TransferBookDraft>> {
    void ctx;
    this.requests.push({ units: input.units, mode: input.mode });
    if (this.override !== null) {
      return Promise.resolve(ok(this.override(input.units)));
    }
    return Promise.resolve(
      ok({
        chapters: [
          {
            lens: 'architecture_positions',
            paragraphs: input.units.map((unit) => pinnedParagraph(unit, `About ${unit.unitKey}.`)),
          },
        ],
      }),
    );
  }
}

export class InMemoryTransferBooks implements TransferLibraryBooks, Snapshotable {
  rows = new Map<string, TransferLibraryBookRow>();
  shelves = new Map<string, string>();

  insert(tx: Tx, row: TransferLibraryBookRow): Promise<Result<void>> {
    void tx;
    this.rows.set(row.id, row);
    return Promise.resolve(ok(undefined));
  }

  getAst(tx: Tx, bookId: string): Promise<Result<BookAst | null>> {
    void tx;
    return Promise.resolve(ok(this.rows.get(bookId)?.ast ?? null));
  }

  mountOnShelf(tx: Tx, bookId: string, shelf: string): Promise<Result<void>> {
    void tx;
    this.shelves.set(bookId, shelf);
    return Promise.resolve(ok(undefined));
  }

  tamper(bookId: string, ast: BookAst): void {
    const row = this.rows.get(bookId);
    if (row !== undefined) {
      this.rows.set(bookId, { ...row, ast });
    }
  }

  snapshot(): () => void {
    const rows = new Map(this.rows);
    const shelves = new Map(this.shelves);
    return () => {
      this.rows = rows;
      this.shelves = shelves;
    };
  }
}

export class InMemoryTransferBundles implements TransferBundleRepository, Snapshotable {
  rows = new Map<string, TransferBundleRow>();

  insert(tx: Tx, row: TransferBundleRow): Promise<Result<void>> {
    void tx;
    this.rows.set(row.transferId, row);
    return Promise.resolve(ok(undefined));
  }

  get(tx: Tx, transferId: string): Promise<Result<TransferBundleRow | null>> {
    void tx;
    return Promise.resolve(ok(this.rows.get(transferId) ?? null));
  }

  update(tx: Tx, row: TransferBundleRow): Promise<Result<void>> {
    void tx;
    this.rows.set(row.transferId, row);
    return Promise.resolve(ok(undefined));
  }

  snapshot(): () => void {
    const rows = new Map(this.rows);
    return () => {
      this.rows = rows;
    };
  }
}

export class StaticTransferTargets implements TransferTargetReader {
  states = new Map<string, TargetUnitState>();

  set(state: TargetUnitState): void {
    this.states.set(`${state.originBrainId}:${state.unitKey}`, state);
  }

  lookup(
    tx: Tx,
    targetBrainId: BrainScopeValue,
    units: readonly { readonly originBrainId: BrainScopeValue; readonly unitKey: string }[],
  ): Promise<Result<readonly TargetUnitState[]>> {
    void tx;
    void targetBrainId;
    const found: TargetUnitState[] = [];
    for (const unit of units) {
      const state = this.states.get(`${unit.originBrainId}:${unit.unitKey}`);
      if (state !== undefined) {
        found.push(state);
      }
    }
    return Promise.resolve(ok(found));
  }
}

export class RecordingTransferInjection implements TransferInjectionPort, Snapshotable {
  personal: {
    transferId: string;
    reviewedBookAstSha256: string;
    items: readonly InjectionItem[];
  }[] = [];
  teams: {
    transferId: string;
    targetBrainId: BrainScopeValue;
    reviewedBookAstSha256: string;
    items: readonly InjectionItem[];
  }[] = [];
  cards: { unitKey: string; rev: number }[] = [];

  stagePersonalProposals(
    tx: Tx,
    input: {
      readonly transferId: string;
      readonly reviewedBookAstSha256: string;
      readonly items: readonly InjectionItem[];
    },
  ): Promise<Result<{ readonly proposalIds: readonly string[] }>> {
    void tx;
    this.personal.push(input);
    return Promise.resolve(
      ok({ proposalIds: input.items.map((item) => `proposal-${item.unitKey}`) }),
    );
  }

  stageTeamChangeset(
    tx: Tx,
    input: {
      readonly transferId: string;
      readonly targetBrainId: BrainScopeValue;
      readonly reviewedBookAstSha256: string;
      readonly items: readonly InjectionItem[];
    },
  ): Promise<Result<{ readonly changesetId: string }>> {
    void tx;
    this.teams.push(input);
    return Promise.resolve(ok({ changesetId: `changeset-${this.teams.length}` }));
  }

  scheduleOnboardingCards(
    tx: Tx,
    cards: readonly { readonly unitKey: string; readonly rev: number }[],
  ): Promise<Result<void>> {
    void tx;
    this.cards.push(...cards);
    return Promise.resolve(ok(undefined));
  }

  snapshot(): () => void {
    const personal = [...this.personal];
    const teams = [...this.teams];
    const cards = [...this.cards];
    return () => {
      this.personal = personal;
      this.teams = teams;
      this.cards = cards;
    };
  }
}
