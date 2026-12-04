// SPDX-License-Identifier: Apache-2.0
// Script trust and agent run eligibility for installed packages.

import { appError, assertNever, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import { isToggleModeOn, type ToggleKey, type ToggleMode } from '@ambrosio/schemas';

import type { AgentInstall, AgentInstallStatus } from './agent-package';

export type AgentToggleState = Partial<Record<ToggleKey, ToggleMode>>;

export type PromotionEvalSummary = {
  readonly passed: boolean;
};

export type TrustVersionApproval = {
  readonly id: string;
  readonly action: string;
};

export type TrustVersionInput = {
  readonly version: string;
  readonly evalSummary: PromotionEvalSummary;
  readonly approval: TrustVersionApproval | null;
  readonly decidedBy: string;
};

export type CanRunAgentInput = {
  readonly namedByUser: boolean;
  readonly shadow: boolean;
};

export type CanRunAgentDecision = {
  readonly allowed: boolean;
  readonly shadowOutputNotUsed: boolean;
};

function isScriptsToggleOn(toggles: AgentToggleState): boolean {
  const mode = toggles['agents.scripts'];
  if (mode === undefined) {
    return false;
  }
  return isToggleModeOn(mode);
}

/** True only when the scripts toggle is on and this exact version is script-trusted. */
export function isScriptsEnabled(install: AgentInstall, toggles: AgentToggleState): boolean {
  if (!isScriptsToggleOn(toggles)) {
    return false;
  }
  if (install.scriptsTrusted !== true) {
    return false;
  }
  return (
    install.agentKey === install.package.manifest.metadata.key &&
    install.version.length > 0 &&
    install.package.manifest.metadata.version === install.version
  );
}

/** Promotes a trial install to trusted after eval pass and an agent.trust approval. */
export function trustVersion(
  install: AgentInstall,
  input: TrustVersionInput,
): Result<AgentInstall, AppError> {
  if (input.version !== install.version) {
    return err(
      appError('precondition_failed', 'Trust applies only to the currently installed version', {
        installedVersion: install.version,
        requestedVersion: input.version,
      }),
    );
  }
  if (install.status !== 'trial') {
    return err(
      appError('precondition_failed', 'Only trial agents can be promoted to trusted', {
        status: install.status,
      }),
    );
  }
  if (!input.evalSummary.passed) {
    return err(appError('precondition_failed', 'Promotion eval summary did not pass'));
  }
  if (input.approval === null || input.approval.id.length === 0) {
    return err(
      appError('approval_required', 'Agent trust requires an approval id for agent.trust'),
    );
  }
  if (input.approval.action !== 'agent.trust') {
    return err(appError('approval_required', 'Agent trust requires an approval for agent.trust'));
  }

  return ok(
    Object.freeze({
      ...install,
      status: 'trusted' as const,
      scriptsTrusted: install.scriptsTrusted,
    }),
  );
}

/** Decides whether an installed agent may run under discovery rules. */
export function canRunAgent(install: AgentInstall, input: CanRunAgentInput): CanRunAgentDecision {
  switch (install.status) {
    case 'trusted':
      return Object.freeze({ allowed: true, shadowOutputNotUsed: false });
    case 'trial':
      if (input.namedByUser || input.shadow) {
        return Object.freeze({ allowed: true, shadowOutputNotUsed: input.shadow });
      }
      return Object.freeze({ allowed: false, shadowOutputNotUsed: false });
    case 'disabled':
      return Object.freeze({ allowed: false, shadowOutputNotUsed: false });
    default:
      return assertNever(install.status);
  }
}

/** Exhaustiveness helper for install status switches in sibling modules. */
export function assertAgentInstallStatus(status: AgentInstallStatus): void {
  switch (status) {
    case 'trial':
    case 'trusted':
    case 'disabled':
      return;
    default:
      assertNever(status);
  }
}
