// SPDX-License-Identifier: Apache-2.0
// Composes the three scan tiers in order and stops at the first block. Any tier that cannot run
// leaves the package quarantined.

import type { Tier1Scanner, Tier2Gate, Tier3Evaluator } from '@ambrosio/app-blueprints';

import {
  TIER2_DUPLICATE_THRESHOLD,
  TIER2_MAX_INSTRUCTION_TOKENS,
} from './tier2-token-and-dedup.js';
import { TIER3_MIN_LIFT, TIER3_MIN_PASS_AT_3 } from './harbor-skill-evaluator-tier3.js';

export type SkillGateTiers = {
  readonly tier1: Tier1Scanner;
  readonly tier2: Tier2Gate;
  readonly tier3: Tier3Evaluator;
};

export type SkillGateThresholds = {
  readonly maxInstructionTokens: number;
  readonly duplicateSimilarity: number;
  readonly minLift: number;
  readonly minPassAt3: number;
};

export type SkillGateStatus = 'verified' | 'quarantined' | 'blocked';

export type SkillGateVerdict = {
  readonly status: SkillGateStatus;
  readonly failedTier: 1 | 2 | 3 | null;
  /** Set when a tier could not run; the package stays quarantined. */
  readonly reason: string | null;
  readonly reports: readonly {
    readonly tier: 1 | 2 | 3;
    readonly passed: boolean;
    readonly report: unknown;
  }[];
};

export const DEFAULT_SKILL_GATE_THRESHOLDS: SkillGateThresholds = {
  maxInstructionTokens: TIER2_MAX_INSTRUCTION_TOKENS,
  duplicateSimilarity: TIER2_DUPLICATE_THRESHOLD,
  minLift: TIER3_MIN_LIFT,
  minPassAt3: TIER3_MIN_PASS_AT_3,
};

export class SkillGateAdapter {
  readonly #tiers: SkillGateTiers;
  readonly #thresholds: SkillGateThresholds;

  constructor(
    tiers: SkillGateTiers,
    thresholds: SkillGateThresholds = DEFAULT_SKILL_GATE_THRESHOLDS,
  ) {
    this.#tiers = tiers;
    this.#thresholds = thresholds;
  }

  /** The tier adapters, for wiring into the quarantine service. */
  get tiers(): SkillGateTiers {
    return this.#tiers;
  }

  async evaluate(
    target: { packageKey: string; version: string },
    options: { tiers: 'all' | 'static_only' } = { tiers: 'all' },
  ): Promise<SkillGateVerdict> {
    const reports: { tier: 1 | 2 | 3; passed: boolean; report: unknown }[] = [];

    const first = await this.#tiers.tier1.scan(target);
    if (!first.ok) {
      return { status: 'quarantined', failedTier: 1, reason: first.error.message, reports };
    }
    const blocking = first.value.findings.filter(
      (finding) => finding.severity === 'critical' || finding.severity === 'high',
    );
    const firstPassed = blocking.length === 0 && !first.value.declaredIntentMismatch;
    reports.push({
      tier: 1,
      passed: firstPassed,
      report: { sarif: first.value.sarif, blockingFindings: blocking },
    });
    if (!firstPassed) {
      return { status: 'blocked', failedTier: 1, reason: null, reports };
    }

    const second = await this.#tiers.tier2.check(target);
    if (!second.ok) {
      return { status: 'quarantined', failedTier: 2, reason: second.error.message, reports };
    }
    const nearest = second.value.nearest;
    const duplicate =
      nearest !== null && nearest.similarity >= this.#thresholds.duplicateSimilarity;
    const secondPassed =
      second.value.instructionTokens <= this.#thresholds.maxInstructionTokens && !duplicate;
    reports.push({
      tier: 2,
      passed: secondPassed,
      report: { instructionTokens: second.value.instructionTokens, nearest, duplicate },
    });
    if (!secondPassed) {
      return { status: 'blocked', failedTier: 2, reason: null, reports };
    }

    if (options.tiers === 'static_only') {
      return { status: 'quarantined', failedTier: null, reason: null, reports };
    }

    const third = await this.#tiers.tier3.evaluate(target);
    if (!third.ok) {
      return { status: 'quarantined', failedTier: 3, reason: third.error.message, reports };
    }
    const value = third.value;
    const thirdPassed =
      value.skillLift >= this.#thresholds.minLift &&
      value.securityRegressions === 0 &&
      value.passAt3 >= this.#thresholds.minPassAt3;
    reports.push({ tier: 3, passed: thirdPassed, report: value });
    if (!thirdPassed) {
      return { status: 'quarantined', failedTier: 3, reason: null, reports };
    }
    return { status: 'verified', failedTier: null, reason: null, reports };
  }
}
