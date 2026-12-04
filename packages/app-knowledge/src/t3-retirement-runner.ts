// SPDX-License-Identifier: Apache-2.0
// T3 retirement after a model-profile upgrade: a tier-3 appendix is retired only when all three of
// its probes pass zero-shot on the new profile. Tier-1 and tier-2 units are never probed.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import { t3RetirementDecision } from '@ambrosio/domain-knowledge';
import { hashPayload, ok, sha256Hex, type Page, type Result } from '@ambrosio/kernel';
import type { ProposalV2 } from '@ambrosio/schemas';

import type { T3ProbeRunner, T3UnitSource, T3UnitView } from './ports/dream-v2';
import type { ValidatedProposalPipeline } from './validated-proposal-pipeline';

export const T3_RETIREMENT_PAGE_SIZE = 50;
export const T3_RETIREMENT_BLUEPRINT_VERSION = 'dream-v2';

export type T3RetirementPorts = {
  readonly units: T3UnitSource;
  readonly probes: T3ProbeRunner;
  readonly pipeline: Pick<ValidatedProposalPipeline, 'submit'>;
};

export type T3RetirementSummary = {
  readonly evaluated: number;
  readonly staged: number;
  readonly retained: number;
};

type UnitOutcome = 'staged' | 'retained';

export class T3RetirementRunner {
  private readonly deps: AppDeps;
  private readonly ports: T3RetirementPorts;

  constructor(deps: AppDeps, ports: T3RetirementPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async onModelProfileUpgraded(
    ctx: UseCaseContext,
    input: { readonly fromProfile: string; readonly toProfile: string },
  ): Promise<Result<T3RetirementSummary>> {
    if (!this.deps.toggles.isOn('brain.t3AutoRetirementProbe')) {
      return ok({ evaluated: 0, staged: 0, retained: 0 });
    }
    let evaluated = 0;
    let staged = 0;
    let retained = 0;
    let cursor: string | null = null;
    do {
      const after: string | null = cursor;
      const page: Result<Page<T3UnitView>> = await this.deps.uow.read((tx) =>
        this.ports.units.list(tx, ctx.workspaceId, {
          cursor: after,
          limit: T3_RETIREMENT_PAGE_SIZE,
        }),
      );
      if (!page.ok) {
        return page;
      }
      for (const unit of page.value.items) {
        if (unit.tier !== 'T3' || unit.locked) {
          continue;
        }
        evaluated += 1;
        const outcome = await this.evaluate(ctx, unit, input);
        if (outcome === 'staged') {
          staged += 1;
        } else {
          retained += 1;
        }
      }
      cursor = page.value.nextCursor;
    } while (cursor !== null);
    return ok({ evaluated, staged, retained });
  }

  private async evaluate(
    ctx: UseCaseContext,
    unit: T3UnitView,
    input: { readonly fromProfile: string; readonly toProfile: string },
  ): Promise<UnitOutcome> {
    if (unit.probes.length !== 3) {
      this.deps.logger.warn('t3_probe_suite_incomplete', {
        unitId: unit.unitId,
        probes: unit.probes.length,
      });
      return 'retained';
    }
    const ran = await this.ports.probes.runZeroShot({
      unitId: unit.unitId,
      unitBody: unit.body,
      unitBodySha256: sha256Hex(unit.body),
      probes: unit.probes,
      modelProfile: input.toProfile,
    });
    if (!ran.ok) {
      this.deps.logger.warn('t3_probe_run_failed', { unitId: unit.unitId, code: ran.error.code });
      return 'retained';
    }
    const scoreById = new Map(ran.value.map((row) => [row.probeId, row.score]));
    const scores: number[] = [];
    for (const probe of unit.probes) {
      const score = scoreById.get(probe.id);
      if (score === undefined) {
        return 'retained';
      }
      scores.push(score);
    }
    if (t3RetirementDecision(scores) !== 'retire') {
      return 'retained';
    }
    const submitted = await this.ports.pipeline.submit(ctx, this.candidate(ctx, unit, input));
    if (!submitted.ok) {
      this.deps.logger.warn('t3_retirement_submit_failed', {
        unitId: unit.unitId,
        code: submitted.error.code,
      });
      return 'retained';
    }
    return submitted.value.status === 'staged' ? 'staged' : 'retained';
  }

  private candidate(
    ctx: UseCaseContext,
    unit: T3UnitView,
    input: { readonly fromProfile: string; readonly toProfile: string },
  ): { readonly origin: { readonly key: string }; readonly proposal: ProposalV2 } {
    const payload = {
      ...unit.payload,
      origin: 'machine' as const,
      blueprintVersion: T3_RETIREMENT_BLUEPRINT_VERSION,
      model: input.toProfile,
      rationale: `retire_t3: all probes passed zero-shot on ${input.toProfile} (was ${input.fromProfile})`,
    };
    const originKey = `dream:retire_t3:${unit.unitId}:${input.toProfile}`;
    return {
      origin: { key: originKey },
      proposal: {
        id: this.deps.ids.next(),
        workspaceId: ctx.workspaceId,
        kind: 'ku_deprecate',
        op: 'DEPRECATE',
        target: { unitId: unit.unitId, unitKey: unit.key },
        baseRev: unit.rev,
        payload,
        payloadHash: hashPayload(payload),
        authorityClass: 'run',
        validation: {
          schemaOk: true,
          citationSpansOk: true,
          classificationOk: true,
          scopeOk: true,
          flags: [],
        },
        riskClass: 'B',
        adaptationLocus: 'in-context',
        version: 1,
        supersedesProposalId: null,
        flags: ['retire_t3'],
        originKeys: [originKey],
      },
    };
  }
}
