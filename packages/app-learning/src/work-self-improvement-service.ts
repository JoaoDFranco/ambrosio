// SPDX-License-Identifier: Apache-2.0
// Work self-improvement: repeated workflows become reviewable proposals. Everything is gated by the
// master toggle and a per-category checkbox matrix; drafted skills, hooks and sensors go through
// their own gates, and shell aliases leave the system only through an approved export.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  mineWorkflowPatterns,
  normalizeActivityCommand,
  type ActivitySession,
} from '@ambrosio/domain-learning';
import {
  appError,
  assertNever,
  err,
  hashPayload,
  ok,
  parseIso,
  toIso,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';

import type {
  PatternDraft,
  ShellAliasDraft,
  SuggestionCategory,
  WorkSelfImprovementPorts,
} from './ports/work-self-improvement';
import { runOrRollback } from './tx-abort';

export const SELF_IMPROVEMENT_CHECKBOXES = [
  'suggestSkills',
  'suggestSensors',
  'suggestShellAliases',
  'suggestHooks',
  'autoRunTier3Harbor',
] as const;
export const CIRCUIT_BREAKER_WINDOW_DAYS = 7;
export const CIRCUIT_BREAKER_FAILURES = 2;
export const MINING_WINDOW_DAYS = 30;
export const MAX_PATTERNS_PER_RUN = 10;

export const SHELL_ALIAS_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const MAX_ALIAS_BODY_CHARS = 500;
const MS_PER_DAY = 86_400_000;

const CATEGORY_ORDER: readonly SuggestionCategory[] = [
  'suggestSkills',
  'suggestSensors',
  'suggestShellAliases',
  'suggestHooks',
];

export type MineAndProposeResult = {
  readonly patterns: number;
  readonly proposals: number;
  readonly skippedCategories: readonly string[];
};

/** An alias name is a short lowercase word; the body is one line with no command substitution. */
export function validateShellAlias(alias: ShellAliasDraft): Result<ShellAliasDraft> {
  if (!SHELL_ALIAS_NAME_PATTERN.test(alias.name)) {
    return err(
      appError('validation_failed', 'alias name must match ^[a-z][a-z0-9_-]{0,31}$', {
        name: alias.name,
      }),
    );
  }
  const body = alias.body;
  if (
    body.trim().length === 0 ||
    body.length > MAX_ALIAS_BODY_CHARS ||
    /[\r\n\u2028\u2029]/.test(body) ||
    body.includes('`') ||
    body.includes('$(')
  ) {
    return err(
      appError(
        'validation_failed',
        'alias body must be one non-empty line without backticks or command substitution',
        { name: alias.name },
      ),
    );
  }
  return ok(alias);
}

function patternKey(tokens: readonly string[]): string {
  return tokens.join(' > ');
}

function proposalDedupeKey(pattern: string, category: string, fingerprint: unknown): string {
  return `${pattern}:${category}:${hashPayload(fingerprint)}`;
}

function normalizeSessions(sessions: readonly ActivitySession[]): readonly ActivitySession[] {
  return sessions.map((session) => ({
    ...session,
    tokens: session.tokens.flatMap((token) => {
      const raw = `${token.verb} ${token.subcommand ?? ''}`.trim();
      const normalized = normalizeActivityCommand(raw);
      return normalized.ok ? [normalized.value] : [];
    }),
  }));
}

export class WorkSelfImprovementService {
  private readonly deps: AppDeps;
  private readonly ports: WorkSelfImprovementPorts;

  constructor(deps: AppDeps, ports: WorkSelfImprovementPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async mineAndPropose(
    ctx: UseCaseContext,
    nowIso: Iso8601,
  ): Promise<Result<MineAndProposeResult>> {
    if (!this.deps.toggles.isOn('selfImprovement.enabled')) {
      return ok({ patterns: 0, proposals: 0, skippedCategories: [] });
    }
    const parsed = parseIso(nowIso);
    if (!parsed.ok) {
      return parsed;
    }
    const matrix = await this.deps.uow.read((tx) => this.ports.settings.matrix(tx, ctx));
    if (!matrix.ok) {
      return matrix;
    }
    const enabled = CATEGORY_ORDER.filter((category) => matrix.value[category]);
    const skippedCategories = CATEGORY_ORDER.filter((category) => !matrix.value[category]);
    if (enabled.length === 0) {
      return ok({ patterns: 0, proposals: 0, skippedCategories });
    }
    const since = toIso(new Date(parsed.value.getTime() - MINING_WINDOW_DAYS * MS_PER_DAY));
    const sessions = await this.deps.uow.read((tx) => this.ports.activity.sessions(tx, since));
    if (!sessions.ok) {
      return sessions;
    }
    const patterns = mineWorkflowPatterns(normalizeSessions(sessions.value)).slice(
      0,
      MAX_PATTERNS_PER_RUN,
    );
    let proposals = 0;
    const patternKeysSeen = new Set<string>();
    for (const pattern of patterns) {
      const keyBase = patternKey(pattern.tokens);
      if (patternKeysSeen.has(keyBase)) {
        continue;
      }
      patternKeysSeen.add(keyBase);
      const drafted = await this.ports.drafter.draft(ctx, { pattern, categories: enabled });
      if (!drafted.ok) {
        this.deps.logger.warn('self-improvement draft failed', { code: drafted.error.code });
        continue;
      }
      const aliases: ShellAliasDraft[] = [];
      for (const draft of drafted.value) {
        if (!enabled.includes(draft.category)) {
          continue;
        }
        if (draft.category === 'suggestShellAliases') {
          const checked = validateShellAlias(draft.alias);
          if (checked.ok) {
            aliases.push(checked.value);
          } else {
            this.deps.logger.warn('self-improvement alias dropped', { name: draft.alias.name });
          }
          continue;
        }
        const staged = await runOrRollback(this.deps.uow, (tx) =>
          this.submitDeduped(tx, ctx, draft, matrix.value.autoRunTier3Harbor, keyBase),
        );
        if (!staged.ok) {
          return staged;
        }
        if (staged.value) {
          proposals += 1;
        }
      }
      if (aliases.length > 0) {
        const staged = await runOrRollback(this.deps.uow, (tx) =>
          this.stageAliasesDeduped(tx, ctx, patternKey(pattern.tokens), aliases),
        );
        if (!staged.ok) {
          return staged;
        }
        if (staged.value) {
          proposals += 1;
        }
      }
    }
    return ok({ patterns: patternKeysSeen.size, proposals, skippedCategories });
  }

  /**
   * Stages an alias proposal through the export port after consuming a `shell.export` approval
   * bound to the proposal id and the exact aliases. The caller never supplies a path.
   */
  async exportShellAliases(
    ctx: UseCaseContext,
    input: { readonly proposalId: string; readonly approvalId: string },
  ): Promise<Result<{ relativePath: string; sourceSnippet: string }>> {
    return runOrRollback(this.deps.uow, async (tx) => {
      const proposal = await this.ports.aliases.get(tx, ctx, input.proposalId);
      if (!proposal.ok) {
        return proposal;
      }
      if (proposal.value === null) {
        return err(appError('not_found', 'alias proposal not found'));
      }
      for (const alias of proposal.value.aliases) {
        const checked = validateShellAlias(alias);
        if (!checked.ok) {
          return checked;
        }
      }
      const receipt = await this.ports.approvals.consume(tx, {
        approvalId: input.approvalId.length === 0 ? undefined : input.approvalId,
        action: 'shell.export',
        payload: { proposalId: input.proposalId, aliases: proposal.value.aliases },
      });
      if (!receipt.ok) {
        return receipt;
      }
      return this.ports.shellExport.stage(ctx, {
        workspaceSlug: proposal.value.workspaceSlug,
        proposalId: input.proposalId,
        aliases: proposal.value.aliases,
        approvalReceipt: receipt.value,
      });
    });
  }

  /** Records a failed automation run and suspends it on the second failure inside the window. */
  async recordAutomationFailure(
    ctx: UseCaseContext,
    automationId: string,
    nowIso: Iso8601,
  ): Promise<Result<{ suspended: boolean }>> {
    const parsed = parseIso(nowIso);
    if (!parsed.ok) {
      return parsed;
    }
    const since = toIso(
      new Date(parsed.value.getTime() - CIRCUIT_BREAKER_WINDOW_DAYS * MS_PER_DAY),
    );
    return runOrRollback<{ suspended: boolean }>(this.deps.uow, async (tx) => {
      const recorded = await this.ports.automations.recordFailure(tx, automationId, nowIso);
      if (!recorded.ok) {
        return recorded;
      }
      const failures = await this.ports.automations.failuresSince(tx, automationId, since);
      if (!failures.ok) {
        return failures;
      }
      if (failures.value < CIRCUIT_BREAKER_FAILURES) {
        return ok({ suspended: false });
      }
      if (failures.value > CIRCUIT_BREAKER_FAILURES) {
        return ok({ suspended: false });
      }
      const reason = `failed ${String(failures.value)} times within ${String(CIRCUIT_BREAKER_WINDOW_DAYS)} days`;
      const suspended = await this.ports.automations.suspend(tx, automationId, reason);
      if (!suspended.ok) {
        return suspended;
      }
      const alerted = await this.ports.alerts.append(tx, ctx, {
        kind: 'automation_suspended',
        automationId,
        reason,
        at: nowIso,
      });
      if (!alerted.ok) {
        return alerted;
      }
      return ok({ suspended: true });
    });
  }

  private async submitDeduped(
    tx: Tx,
    ctx: UseCaseContext,
    draft: Exclude<PatternDraft, { category: 'suggestShellAliases' }>,
    runTier3: boolean,
    pattern: string,
  ): Promise<Result<boolean>> {
    const dedupeKey = proposalDedupeKey(pattern, draft.category, draft);
    const seen = await this.ports.proposalKeys.has(tx, ctx, dedupeKey);
    if (!seen.ok) {
      return seen;
    }
    if (seen.value) {
      return ok(false);
    }
    const submitted = await this.submit(ctx, draft, runTier3);
    if (!submitted.ok) {
      return submitted;
    }
    if (!submitted.value) {
      return submitted;
    }
    const remembered = await this.ports.proposalKeys.remember(tx, ctx, dedupeKey);
    if (!remembered.ok) {
      return remembered;
    }
    return ok(true);
  }

  private async stageAliasesDeduped(
    tx: Tx,
    ctx: UseCaseContext,
    pattern: string,
    aliases: readonly ShellAliasDraft[],
  ): Promise<Result<boolean>> {
    const dedupeKey = proposalDedupeKey(pattern, 'suggestShellAliases', aliases);
    const seen = await this.ports.proposalKeys.has(tx, ctx, dedupeKey);
    if (!seen.ok) {
      return seen;
    }
    if (seen.value) {
      return ok(false);
    }
    const staged = await this.ports.aliases.stage(tx, ctx, { patternKey: pattern, aliases });
    if (!staged.ok) {
      return staged;
    }
    if (!staged.value.staged) {
      return ok(false);
    }
    const remembered = await this.ports.proposalKeys.remember(tx, ctx, dedupeKey);
    if (!remembered.ok) {
      return remembered;
    }
    return ok(true);
  }

  private async submit(
    ctx: UseCaseContext,
    draft: Exclude<PatternDraft, { category: 'suggestShellAliases' }>,
    runTier3: boolean,
  ): Promise<Result<boolean>> {
    switch (draft.category) {
      case 'suggestSkills':
      case 'suggestHooks': {
        const gated = await this.ports.skillGate.submitDraft(ctx, {
          kind: draft.category === 'suggestSkills' ? 'skill' : 'hook',
          manifestYaml: draft.manifestYaml,
          runTier3,
        });
        return gated.ok ? ok(gated.value.status !== 'rejected') : gated;
      }
      case 'suggestSensors': {
        const staged = await this.ports.sensors.stage(ctx, {
          rule: draft.rule,
          origin: 'self_improvement',
        });
        return staged.ok ? ok(staged.value.status === 'staged') : staged;
      }
      default:
        return assertNever(draft);
    }
  }
}
