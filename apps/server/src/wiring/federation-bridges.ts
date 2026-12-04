// SPDX-License-Identifier: Apache-2.0
// Bridge between the knowledge and federation contexts: the promotion gate that knowledge runs
// before a claim leaves a brain, backed by federation's four-stage rules.

import type { UseCaseContext } from '@ambrosio/app-kit';
import type { HumanActorPolicy, PromotionScreeningPort } from '@ambrosio/app-federation';
import type {
  PromotionGateAnswer,
  PromotionGatePort,
  PromotionGateRequest,
} from '@ambrosio/app-knowledge';
import {
  evaluatePromotion,
  parseBrainScope,
  promotionPayloadHash,
  type PromotionRequest,
} from '@ambrosio/domain-federation';
import { ok, type Result } from '@ambrosio/kernel';

import { callProvider } from './bridge-call.js';

/**
 * Runs the lineage, scrub and path stages of the promotion gate for a candidate claim without an
 * approval. A pass means those three stages passed and carries the hash an approval must bind to;
 * the sign-off stage is left to the promotion itself, which consumes the approval. A candidate
 * with no lineage, a scope that is not a brain, a machine actor or a secret scan that cannot run
 * does not pass.
 */
export class FederationPromotionGate implements PromotionGatePort {
  private readonly screening: PromotionScreeningPort;
  private readonly actors: HumanActorPolicy;

  constructor(screening: PromotionScreeningPort, actors: HumanActorPolicy) {
    this.screening = screening;
    this.actors = actors;
  }

  async check(
    ctx: UseCaseContext,
    request: PromotionGateRequest,
  ): Promise<Result<PromotionGateAnswer>> {
    const source = parseBrainScope(request.sourceBrainId);
    const target = parseBrainScope(request.targetBrainId);
    if (!source.ok || !target.ok) {
      return ok({ pass: false, reason: 'invalid_target' });
    }
    const payload = { statement: request.statement, body: request.body, tags: request.tags };
    const terms = await callProvider('the sensitive terms', () =>
      this.screening.sensitiveTerms(ctx),
    );
    if (!terms.ok) {
      return terms;
    }
    const scan = await callProvider('the external secret scan', () =>
      this.screening.externalSecretScan(ctx, payload),
    );
    const gateRequest: PromotionRequest = {
      sourceBrain: source.value,
      targetBrain: target.value,
      unitKey: request.unitKey,
      baseRev: request.baseRev,
      payload,
      rootLineageIds: request.lineage?.rootLineageIds ?? [],
      lineage: request.lineage?.nodes ?? [],
      trigger: 'human',
      actorIsHuman: this.actors.isHuman(ctx.actor),
      sensitiveTerms: terms.value,
      externalSecretScan: scan.ok ? scan.value : { status: 'unavailable' },
    };
    const verdict = evaluatePromotion(gateRequest);
    switch (verdict.kind) {
      case 'pass':
        return ok({ pass: true, payloadHash: verdict.payloadHash });
      case 'blocked':
        return verdict.reason === 'approval_missing'
          ? ok({ pass: true, payloadHash: promotionPayloadHash(payload) })
          : ok({ pass: false, reason: verdict.reason });
    }
  }
}

export type FederationBridgeDeps = {
  readonly screening: PromotionScreeningPort;
  readonly actors: HumanActorPolicy;
};

export type FederationBridges = {
  readonly promotionGate: PromotionGatePort;
};

export function createFederationBridges(deps: FederationBridgeDeps): FederationBridges {
  return { promotionGate: new FederationPromotionGate(deps.screening, deps.actors) };
}
