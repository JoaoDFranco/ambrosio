// SPDX-License-Identifier: Apache-2.0
// Admission control: the firewall, dual-horizon scoring and the air-gapped team minimiser.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  admissionCandidateHash,
  buildAdmissionAuditRecord,
  buildMinimizerInput,
  evaluateAdmission,
  evaluateStage0,
  verifyMinimizerOutput,
  type AdmissionCandidate,
  type AdmissionScoringInput,
  type Stage0Category,
} from '@ambrosio/domain-knowledge';
import { appError, err, ok, toIso, type Result } from '@ambrosio/kernel';
import type {
  AdmissionVerdict,
  BrainScopeValue,
  RoutedProjectBrainEnvelope,
} from '@ambrosio/schemas';

import type {
  AdmissionAuditRepository,
  AdmissionHorizon,
  AdmissionScoringModels,
  AirGapTeamMinimizer,
  GateLineageNode,
  PersonalProposalSubmitter,
  PromotionGatePort,
  TeamCharterSource,
  TeamOutboxRepository,
  TeamOutboxRow,
} from './ports/admission';
import { runOrRollback } from './tx-abort';

export type AdmissionPorts = {
  readonly audit: AdmissionAuditRepository;
  readonly outbox: TeamOutboxRepository;
  readonly models: AdmissionScoringModels;
  readonly charters: TeamCharterSource;
  readonly minimizer: AirGapTeamMinimizer;
  readonly gate: PromotionGatePort;
  readonly proposals: PersonalProposalSubmitter;
};

export type AdmissionConfig = {
  readonly personalLifeTerms: readonly string[];
};

export type AdmissionRequest = {
  readonly candidate: AdmissionCandidate;
  /** The distilled claim; only this, never the candidate text, reaches a team minimiser. */
  readonly claim: string;
  readonly evidenceLocator: string;
  /** Ancestry of the candidate's evidence, resolved by the caller from stored sources. */
  readonly lineage: readonly GateLineageNode[];
};

export type WithheldTeam = {
  readonly brainId: BrainScopeValue;
  readonly reason: string;
};

export type AdmissionOutcome = {
  readonly verdict: AdmissionVerdict;
  readonly proposalId: string | null;
  readonly staged: readonly {
    readonly brainId: BrainScopeValue;
    readonly outboxId: string;
    readonly payloadHash: string;
  }[];
  readonly withheld: readonly WithheldTeam[];
};

type Minimised = {
  readonly brainId: BrainScopeValue;
  readonly statement: string;
  readonly payloadHash: string;
};

export class AdmissionControlAndMinimizerService {
  private readonly deps: AppDeps;
  private readonly ports: AdmissionPorts;
  private readonly config: AdmissionConfig;

  constructor(
    deps: AppDeps,
    ports: AdmissionPorts,
    config: AdmissionConfig = { personalLifeTerms: [] },
  ) {
    this.deps = deps;
    this.ports = ports;
    this.config = config;
  }

  async admit(
    ctx: UseCaseContext,
    request: AdmissionRequest,
    envelope: RoutedProjectBrainEnvelope,
  ): Promise<Result<AdmissionOutcome>> {
    if (!envelope.personalWriteEnabled) {
      return err(
        appError('forbidden', 'target outside the project brain routing envelope', {
          code: 'envelope_scope_violation',
        }),
      );
    }
    const { candidate } = request;
    const targets = [...new Set(envelope.targetTeamBrains.map((target) => target.brainId))].sort();

    const category = this.firewallCategory(request);
    if (category !== null) {
      return this.recordRejection(ctx, request, targets, category);
    }

    const scoring = await this.score(ctx, candidate.text, targets);
    if (!scoring.ok) {
      return scoring;
    }
    const verdict = evaluateAdmission(
      candidate,
      { ...scoring.value, boundTeamTargets: targets },
      this.config,
    );

    const withheld: WithheldTeam[] = [];
    const minimised: Minimised[] = [];
    if (verdict.admittedPersonal) {
      for (const brainId of verdict.admittedTeams) {
        const result = await this.minimise(ctx, request, brainId);
        if (!result.ok) {
          return result;
        }
        if ('reason' in result.value) {
          withheld.push({ brainId, reason: result.value.reason });
        } else {
          minimised.push(result.value);
        }
      }
    }

    return runOrRollback(this.deps.uow, async (tx) => {
      const at = toIso(this.deps.clock.now());
      const audit = await this.ports.audit.insert(tx, {
        ...buildAdmissionAuditRecord(candidate, verdict),
        id: this.deps.ids.next(),
        workspaceId: ctx.workspaceId,
        createdAt: at,
      });
      if (!audit.ok) {
        return audit;
      }
      let proposalId: string | null = null;
      if (verdict.admittedPersonal) {
        const submitted = await this.ports.proposals.submit(tx, ctx, {
          candidateSha256: verdict.candidateSha256,
          claim: request.claim,
          evidenceLocator: request.evidenceLocator,
          contentCategory: verdict.contentCategory,
        });
        if (!submitted.ok) {
          return submitted;
        }
        proposalId = submitted.value.proposalId;
      }
      const staged: { brainId: BrainScopeValue; outboxId: string; payloadHash: string }[] = [];
      for (const item of minimised) {
        const row: TeamOutboxRow = {
          id: this.deps.ids.next(),
          workspaceId: ctx.workspaceId,
          candidateSha256: verdict.candidateSha256,
          targetBrainId: item.brainId,
          statement: item.statement,
          payloadHash: item.payloadHash,
          status: 'staged',
          stagedAt: at,
        };
        const inserted = await this.ports.outbox.insert(tx, row);
        if (!inserted.ok) {
          return inserted;
        }
        staged.push({ brainId: item.brainId, outboxId: row.id, payloadHash: item.payloadHash });
      }
      return ok({ verdict, proposalId, staged, withheld });
    });
  }

  private firewallCategory(request: AdmissionRequest): Stage0Category | null {
    for (const text of [request.candidate.text, request.claim]) {
      const result = evaluateStage0({ ...request.candidate, text }, this.config);
      if (result.verdict === 'rejected_firewall') {
        return result.category;
      }
    }
    return null;
  }

  private async recordRejection(
    ctx: UseCaseContext,
    request: AdmissionRequest,
    targets: readonly BrainScopeValue[],
    category: Stage0Category,
  ): Promise<Result<AdmissionOutcome>> {
    const verdict: AdmissionVerdict = {
      candidateSha256: admissionCandidateHash(request.candidate),
      stage0Verdict: 'rejected_firewall',
      stage0Category: category,
      contentCategory: request.candidate.contentCategory,
      scorePersonal: 0,
      scoresTeam: Object.fromEntries(targets.map((target) => [target, 0])),
      admittedPersonal: false,
      admittedTeams: [],
    };
    return runOrRollback(this.deps.uow, async (tx) => {
      const audit = await this.ports.audit.insert(tx, {
        ...buildAdmissionAuditRecord(request.candidate, verdict),
        id: this.deps.ids.next(),
        workspaceId: ctx.workspaceId,
        createdAt: toIso(this.deps.clock.now()),
      });
      if (!audit.ok) {
        return audit;
      }
      return ok({ verdict, proposalId: null, staged: [], withheld: [] });
    });
  }

  private async score(
    ctx: UseCaseContext,
    text: string,
    targets: readonly BrainScopeValue[],
  ): Promise<Result<Omit<AdmissionScoringInput, 'boundTeamTargets'>>> {
    const horizons: AdmissionHorizon[] = ['personal', ...targets];
    const utility: { personal?: number; teams: Record<string, number> } = { teams: {} };
    const similarity: { personal?: number; teams: Record<string, number> } = { teams: {} };
    for (const horizon of horizons) {
      const u = await this.ports.models.utility(ctx, { text, horizon });
      if (!u.ok) {
        return err(appError('unavailable', 'admission scoring is unavailable', { horizon }));
      }
      const s = await this.ports.models.similarity(ctx, { text, horizon });
      if (!s.ok) {
        return err(appError('unavailable', 'admission scoring is unavailable', { horizon }));
      }
      if (horizon === 'personal') {
        utility.personal = u.value;
        similarity.personal = s.value;
      } else {
        utility.teams[horizon] = u.value;
        similarity.teams[horizon] = s.value;
      }
    }
    return ok({ utility, similarity });
  }

  private async minimise(
    ctx: UseCaseContext,
    request: AdmissionRequest,
    brainId: BrainScopeValue,
  ): Promise<Result<Minimised | { readonly reason: string }>> {
    const charter = await this.ports.charters.charter(ctx, brainId);
    if (!charter.ok) {
      return charter;
    }
    const input = buildMinimizerInput(request.claim, request.evidenceLocator, charter.value);
    const output = await this.ports.minimizer.minimize(ctx, input);
    if (!output.ok) {
      return ok({ reason: 'minimizer_unavailable' });
    }
    const verified = verifyMinimizerOutput(output.value, input);
    if (!verified.ok) {
      const detail = verified.error.details?.['reason'];
      return ok({ reason: typeof detail === 'string' ? detail : 'minimizer_output_rejected' });
    }
    const gate = await this.ports.gate.check(ctx, {
      sourceBrainId: 'personal',
      targetBrainId: brainId,
      unitKey: admissionCandidateHash(request.candidate),
      lineage: {
        rootLineageIds: request.candidate.evidence.map((item) => item.originKey),
        nodes: request.lineage,
      },
      baseRev: 0,
      statement: output.value,
      body: output.value,
      tags: [],
    });
    if (!gate.ok) {
      return ok({ reason: 'promotion_gate_unavailable' });
    }
    if (!gate.value.pass) {
      return ok({ reason: gate.value.reason });
    }
    return ok({ brainId, statement: output.value, payloadHash: gate.value.payloadHash });
  }
}
