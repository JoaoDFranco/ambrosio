// SPDX-License-Identifier: Apache-2.0
// Three-tier skill quarantine gate. A package leaves quarantine only when a static scan, a
// size and duplicate check and a sandboxed lift evaluation all pass; anything else stays unmountable.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  appError,
  assertNever,
  err,
  ok,
  type AppError,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';

import type { PackageRepository, PackageRow } from './ports/packages-v2.js';

export const TIER2_MAX_TOKENS = 800;
export const TIER2_DUPLICATE_SIMILARITY = 0.85;
export const TIER3_MIN_LIFT = 0.05;
export const TIER3_MIN_PASS_AT_3 = 0.8;

export type ScanSeverity = 'critical' | 'high' | 'medium' | 'low';

export interface Tier1Scanner {
  scan(input: { packageKey: string; version: string }): Promise<
    Result<{
      sarif: unknown;
      findings: readonly { ruleId: string; severity: ScanSeverity }[];
      declaredIntentMismatch: boolean;
    }>
  >;
}

export interface Tier2Gate {
  check(input: { packageKey: string; version: string }): Promise<
    Result<{
      instructionTokens: number;
      nearest: { key: string; similarity: number } | null;
    }>
  >;
}

export interface Tier3Evaluator {
  evaluate(input: {
    packageKey: string;
    version: string;
  }): Promise<Result<{ skillLift: number; securityRegressions: number; passAt3: number }>>;
}

export interface ScanRepository {
  record(
    tx: Tx,
    row: {
      id: string;
      packageId: string;
      tier: 1 | 2 | 3;
      passed: boolean;
      report: unknown;
      at: Iso8601;
    },
  ): Promise<Result<void>>;
}

export interface FlavourMergeProposals {
  proposeMergeOrFlavour(
    ctx: UseCaseContext,
    input: { packageKey: string; nearestKey: string; similarity: number },
  ): Promise<Result<{ proposalId: string }>>;
}

export type SkillQuarantineGatePorts = {
  readonly packages: PackageRepository;
  readonly tier1: Tier1Scanner;
  readonly tier2: Tier2Gate;
  readonly tier3: Tier3Evaluator;
  readonly scans: ScanRepository;
  readonly proposals: FlavourMergeProposals;
};

export type ScanOutcome = {
  readonly status: PackageRow['quarantineStatus'];
  readonly failedTier: 1 | 2 | 3 | null;
};

type TierVerdict = { readonly passed: boolean; readonly report: unknown };

/** Graduates packages from quarantined to verified, failing closed on every doubt. */
export class SkillQuarantineGateService {
  private readonly deps: AppDeps;
  private readonly ports: SkillQuarantineGatePorts;

  constructor(deps: AppDeps, ports: SkillQuarantineGatePorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async scan(
    ctx: UseCaseContext,
    packageKey: string,
    input: { tiers?: 'all' | 'static_only' },
  ): Promise<Result<ScanOutcome, AppError>> {
    const staticOnly = input.tiers === 'static_only';
    const loaded = await this.deps.uow.read((tx) => this.ports.packages.get(tx, packageKey));
    if (!loaded.ok) {
      return err(loaded.error);
    }
    const row = loaded.value;
    if (row === null) {
      return err(appError('not_found', 'package not found', { key: packageKey }));
    }
    const marked = await this.setStatus(row.id, 'scanning');
    if (!marked.ok) {
      return err(marked.error);
    }
    const target = { packageKey: row.key, version: row.version };
    const tiers: readonly (1 | 2 | 3)[] = staticOnly ? [1, 2] : [1, 2, 3];
    for (const tier of tiers) {
      const verdict = await this.runTier(ctx, tier, target);
      if (!verdict.ok) {
        await this.setStatus(row.id, 'quarantined');
        return err(verdict.error);
      }
      const recorded = await this.deps.uow.run((tx) =>
        this.ports.scans.record(tx, {
          id: this.deps.ids.next(),
          packageId: row.id,
          tier,
          passed: verdict.value.passed,
          report: verdict.value.report,
          at: this.deps.clock.now().toISOString(),
        }),
      );
      if (!recorded.ok) {
        await this.setStatus(row.id, 'quarantined');
        return err(recorded.error);
      }
      if (!verdict.value.passed) {
        const blocked = await this.setStatus(row.id, 'blocked');
        if (!blocked.ok) {
          return err(blocked.error);
        }
        return ok({ status: 'blocked', failedTier: tier });
      }
    }
    if (staticOnly && row.source !== 'core') {
      const reverted = await this.setStatus(row.id, 'quarantined');
      if (!reverted.ok) {
        return err(reverted.error);
      }
      return ok({ status: 'quarantined', failedTier: null });
    }
    const verified = await this.setStatus(row.id, 'verified');
    if (!verified.ok) {
      return err(verified.error);
    }
    return ok({ status: 'verified', failedTier: null });
  }

  private setStatus(
    id: string,
    status: PackageRow['quarantineStatus'],
  ): Promise<Result<void, AppError>> {
    return this.deps.uow.run((tx) => this.ports.packages.setStatus(tx, id, status));
  }

  private async runTier(
    ctx: UseCaseContext,
    tier: 1 | 2 | 3,
    target: { packageKey: string; version: string },
  ): Promise<Result<TierVerdict, AppError>> {
    switch (tier) {
      case 1: {
        const scanned = await this.ports.tier1.scan(target);
        if (!scanned.ok) {
          return err(scanned.error);
        }
        const blocking = scanned.value.findings.filter(
          (finding) => finding.severity === 'critical' || finding.severity === 'high',
        );
        return ok({
          passed: blocking.length === 0 && !scanned.value.declaredIntentMismatch,
          report: {
            sarif: scanned.value.sarif,
            blockingFindings: blocking,
            declaredIntentMismatch: scanned.value.declaredIntentMismatch,
          },
        });
      }
      case 2: {
        const checked = await this.ports.tier2.check(target);
        if (!checked.ok) {
          return err(checked.error);
        }
        const nearest = checked.value.nearest;
        const duplicate = nearest !== null && nearest.similarity >= TIER2_DUPLICATE_SIMILARITY;
        if (duplicate) {
          const proposed = await this.ports.proposals.proposeMergeOrFlavour(ctx, {
            packageKey: target.packageKey,
            nearestKey: nearest.key,
            similarity: nearest.similarity,
          });
          if (!proposed.ok) {
            return err(proposed.error);
          }
        }
        return ok({
          passed: checked.value.instructionTokens <= TIER2_MAX_TOKENS && !duplicate,
          report: {
            instructionTokens: checked.value.instructionTokens,
            nearest,
            duplicate,
          },
        });
      }
      case 3: {
        const evaluated = await this.ports.tier3.evaluate(target);
        if (!evaluated.ok) {
          return err(evaluated.error);
        }
        const value = evaluated.value;
        return ok({
          passed:
            value.skillLift >= TIER3_MIN_LIFT &&
            value.securityRegressions === 0 &&
            value.passAt3 >= TIER3_MIN_PASS_AT_3,
          report: value,
        });
      }
      default:
        return assertNever(tier);
    }
  }
}
