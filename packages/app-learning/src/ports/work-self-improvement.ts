// SPDX-License-Identifier: Apache-2.0
// Ports of work self-improvement: activity reading, the drafting model, the skill quarantine gate,
// the sensor compiler, the approval-bound shell export and the automation circuit breaker.

import type { ApprovalGate, ApprovalReceipt, Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { ActivitySession, MinedPattern } from '@ambrosio/domain-learning';
import type { Iso8601, Result } from '@ambrosio/kernel';

export type SuggestionCategory =
  'suggestSkills' | 'suggestSensors' | 'suggestShellAliases' | 'suggestHooks';

/** `autoRunTier3Harbor` is not a category; it only changes how drafted skills and hooks are checked. */
export type SelfImprovementCheckbox = SuggestionCategory | 'autoRunTier3Harbor';

export type SelfImprovementMatrix = Readonly<Record<SelfImprovementCheckbox, boolean>>;

export interface SelfImprovementSettings {
  matrix(tx: Tx, ctx: UseCaseContext): Promise<Result<SelfImprovementMatrix>>;
}

export interface ActivityReader {
  sessions(tx: Tx, sinceIso: Iso8601): Promise<Result<readonly ActivitySession[]>>;
}

export type ShellAliasDraft = { readonly name: string; readonly body: string };

export type PatternDraft =
  | { readonly category: 'suggestSkills'; readonly manifestYaml: string }
  | { readonly category: 'suggestHooks'; readonly manifestYaml: string }
  | { readonly category: 'suggestSensors'; readonly rule: unknown }
  | { readonly category: 'suggestShellAliases'; readonly alias: ShellAliasDraft };

/** Model-backed drafting. The request names only the categories that are switched on. */
export interface PatternDrafter {
  draft(
    ctx: UseCaseContext,
    request: {
      readonly pattern: MinedPattern;
      readonly categories: readonly SuggestionCategory[];
    },
  ): Promise<Result<readonly PatternDraft[]>>;
}

export interface SkillGatePort {
  submitDraft(
    ctx: UseCaseContext,
    draft: {
      readonly kind: 'skill' | 'hook';
      readonly manifestYaml: string;
      readonly runTier3: boolean;
    },
  ): Promise<Result<{ readonly status: 'quarantined' | 'cleared' | 'rejected' }>>;
}

export interface SensorCandidatePort {
  stage(
    ctx: UseCaseContext,
    candidate: { readonly rule: unknown; readonly origin: 'self_improvement' },
  ): Promise<Result<{ readonly status: 'staged' | 'rejected' }>>;
}

export type StoredAliasProposal = {
  readonly proposalId: string;
  readonly workspaceSlug: string;
  readonly aliases: readonly ShellAliasDraft[];
};

/** Shell aliases only ever exist as proposals until an approved export stages them. */
export interface AliasProposalStore {
  stage(
    tx: Tx,
    ctx: UseCaseContext,
    input: { readonly patternKey: string; readonly aliases: readonly ShellAliasDraft[] },
  ): Promise<Result<{ readonly proposalId: string; readonly staged: boolean }>>;
  get(tx: Tx, ctx: UseCaseContext, proposalId: string): Promise<Result<StoredAliasProposal | null>>;
}

/** Stable keys for self-improvement drafts so background retries do not duplicate proposals. */
export interface SelfImprovementProposalKeys {
  has(tx: Tx, ctx: UseCaseContext, key: string): Promise<Result<boolean>>;
  remember(tx: Tx, ctx: UseCaseContext, key: string): Promise<Result<void>>;
}

/** The adapter behind this port owns the exports directory, the file mode and the realpath check. */
export interface ShellExportPort {
  stage(
    ctx: UseCaseContext,
    input: {
      readonly workspaceSlug: string;
      readonly proposalId: string;
      readonly aliases: readonly ShellAliasDraft[];
      readonly approvalReceipt: ApprovalReceipt;
    },
  ): Promise<Result<{ readonly relativePath: string; readonly sourceSnippet: string }>>;
}

export interface AutomationRegistry {
  recordFailure(tx: Tx, automationId: string, atIso: Iso8601): Promise<Result<void>>;
  failuresSince(tx: Tx, automationId: string, sinceIso: Iso8601): Promise<Result<number>>;
  suspend(tx: Tx, automationId: string, reason: string): Promise<Result<void>>;
}

export type DigestAlert = {
  readonly kind: 'automation_suspended';
  readonly automationId: string;
  readonly reason: string;
  readonly at: Iso8601;
};

export interface DigestAlerts {
  append(tx: Tx, ctx: UseCaseContext, alert: DigestAlert): Promise<Result<void>>;
}

export type WorkSelfImprovementPorts = {
  readonly approvals: ApprovalGate;
  readonly settings: SelfImprovementSettings;
  readonly activity: ActivityReader;
  readonly drafter: PatternDrafter;
  readonly skillGate: SkillGatePort;
  readonly sensors: SensorCandidatePort;
  readonly aliases: AliasProposalStore;
  readonly proposalKeys: SelfImprovementProposalKeys;
  readonly shellExport: ShellExportPort;
  readonly automations: AutomationRegistry;
  readonly alerts: DigestAlerts;
};
