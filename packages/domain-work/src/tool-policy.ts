// SPDX-License-Identifier: Apache-2.0
// Tool policy derivation for intake and run steps; launch argument safety.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import {
  DEFAULT_TOOL_POLICY_NETWORK,
  FORBIDDEN_CLI_FLAGS,
  MANDATORY_DENIED_SHELL,
  withMandatoryDenials,
  type McpToolGrant,
  type ToolPolicy,
} from '@ambrosio/schemas';

import { type GateKind } from './gate';

export { FORBIDDEN_CLI_FLAGS };

/** Default chosen: read-only shell commands permitted during intake. */
export const INTAKE_SHELL_ALLOWLIST = [
  'rg',
  'git diff',
  'git log',
  'git show',
  'git status',
  'git rev-parse',
] as const;

/** Shell flags that turn read-only git commands into writes. */
const INTAKE_FORBIDDEN_SHELL_FLAGS = ['--output'] as const;

export type GatedCommand = {
  readonly command: string;
  readonly gateKind: GateKind;
};

const ALL_GATED_COMMANDS: readonly GatedCommand[] = [
  { command: 'git push', gateKind: 'pr_open' },
  { command: 'gh pr create', gateKind: 'pr_open' },
  { command: 'gh issue', gateKind: 'external_write' },
  { command: 'gh api', gateKind: 'external_write' },
  { command: 'curl -X POST', gateKind: 'external_write' },
  { command: 'curl -X PUT', gateKind: 'external_write' },
  { command: 'curl -X PATCH', gateKind: 'external_write' },
  { command: 'curl -X DELETE', gateKind: 'external_write' },
];

/** Gate-guarded shell commands unlocked when the matching gate passes. */
export const GATED_COMMANDS: readonly GatedCommand[] = ALL_GATED_COMMANDS;

export type ToolPolicyPhase = 'intake' | 'run';

export type IntakeToolEntry = {
  readonly server: string;
  readonly tool: string;
  readonly capability: 'read' | 'write' | 'unknown';
  readonly status: 'suggested' | 'approved' | 'denied';
  readonly profileKey: string;
};

export type ToolPolicyShellPolicy = {
  readonly allow: readonly string[];
  readonly deny: readonly string[];
};

export type ToolPolicyPermissionPolicy = {
  readonly shell: ToolPolicyShellPolicy;
  readonly mcp: readonly McpToolGrant[];
  readonly network: boolean;
};

export type ToolPolicyBlueprintTools = {
  readonly shell: ToolPolicyShellPolicy;
  readonly mcp: readonly McpToolGrant[];
  readonly network: boolean;
};

export type ToolPolicyInput = {
  readonly runId: string;
  readonly stepId: string;
  readonly phase: ToolPolicyPhase;
  readonly hasApprovedPlan: boolean;
  readonly worktreePath: string | null;
  readonly blueprint: ToolPolicyBlueprintTools | null;
  readonly lockedPolicy: ToolPolicyPermissionPolicy | null;
  readonly userAllowlists: ToolPolicyPermissionPolicy | null;
  readonly intakeTools: readonly IntakeToolEntry[] | null;
  readonly activeProfileKey: string;
  readonly passedGateKinds: readonly GateKind[];
};

function emptyToolPolicy(runId: string, stepId: string): ToolPolicy {
  return withMandatoryDenials({
    version: 1,
    runId,
    stepId,
    shell: { allow: [], deny: [] },
    mcp: { allow: [] },
    network: DEFAULT_TOOL_POLICY_NETWORK,
    writeRoots: [],
    forbiddenFlags: [],
  });
}

function isReadOnlyPolicyContext(input: ToolPolicyInput): boolean {
  return input.phase === 'intake' || !input.hasApprovedPlan;
}

function plainShellTokens(command: string): readonly string[] | null {
  const tokens = command
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) {
    return null;
  }
  const plain = /^[A-Za-z0-9_./:=,+@%-]+$/;
  return tokens.every((token) => plain.test(token)) ? tokens : null;
}

function isTokenPrefix(prefix: readonly string[], tokens: readonly string[]): boolean {
  return prefix.length <= tokens.length && prefix.every((token, index) => token === tokens[index]);
}

function shellAllowed(allow: readonly string[], command: readonly string[]): boolean {
  return allow.some((entry) => {
    const prefix = plainShellTokens(entry);
    return prefix !== null && isTokenPrefix(prefix, command);
  });
}

function shellDenied(deny: readonly string[], command: readonly string[]): boolean {
  return deny.some((entry) => {
    const denyTokens = plainShellTokens(entry);
    return denyTokens !== null && isTokenPrefix(denyTokens, command);
  });
}

function intersectShellAllow(
  requested: readonly string[],
  locked: ToolPolicyPermissionPolicy,
  allowlists: ToolPolicyPermissionPolicy,
): readonly string[] {
  const granted: string[] = [];
  for (const command of requested) {
    const tokens = plainShellTokens(command);
    if (tokens === null) {
      continue;
    }
    if (
      shellDenied(locked.shell.deny, tokens) ||
      shellDenied(allowlists.shell.deny, tokens) ||
      !shellAllowed(locked.shell.allow, tokens) ||
      !shellAllowed(allowlists.shell.allow, tokens)
    ) {
      continue;
    }
    granted.push(tokens.join(' '));
  }
  return granted;
}

function grantKey(grant: McpToolGrant): string {
  return `${grant.server}\0${grant.tool}`;
}

function intersectMcpGrants(
  requested: readonly McpToolGrant[],
  locked: ToolPolicyPermissionPolicy,
  allowlists: ToolPolicyPermissionPolicy,
): readonly McpToolGrant[] {
  const lockedSet = new Set(locked.mcp.map(grantKey));
  const allowSet = new Set(allowlists.mcp.map(grantKey));
  const granted: McpToolGrant[] = [];
  for (const grant of requested) {
    const key = grantKey(grant);
    if (lockedSet.has(key) && allowSet.has(key)) {
      granted.push(grant);
    }
  }
  return granted;
}

function intakeMcpAllowlist(input: ToolPolicyInput): readonly McpToolGrant[] {
  if (input.intakeTools === null) {
    return [];
  }
  const grants: McpToolGrant[] = [];
  for (const entry of input.intakeTools) {
    if (entry.profileKey !== input.activeProfileKey) {
      continue;
    }
    if (entry.status !== 'approved' || entry.capability !== 'read') {
      continue;
    }
    grants.push({ server: entry.server, tool: entry.tool });
  }
  return grants;
}

function gatedDenials(passedGateKinds: readonly GateKind[]): readonly string[] {
  const passed = new Set(passedGateKinds);
  return ALL_GATED_COMMANDS.filter((entry) => !passed.has(entry.gateKind)).map(
    (entry) => entry.command,
  );
}

function unlockedGatedCommands(passedGateKinds: readonly GateKind[]): ReadonlySet<string> {
  const passed = new Set(passedGateKinds);
  return new Set(
    ALL_GATED_COMMANDS.filter((entry) => passed.has(entry.gateKind)).map((entry) => entry.command),
  );
}

function withMandatoryDenialsRespectingGates(
  policy: ToolPolicy,
  passedGateKinds: readonly GateKind[],
): ToolPolicy {
  const unlocked = unlockedGatedCommands(passedGateKinds);
  const mandatory = MANDATORY_DENIED_SHELL.filter((command) => !unlocked.has(command));
  return {
    ...policy,
    shell: {
      allow: [...policy.shell.allow],
      deny: [...new Set([...policy.shell.deny, ...mandatory])],
    },
    forbiddenFlags: [...new Set([...policy.forbiddenFlags, ...FORBIDDEN_CLI_FLAGS])],
  };
}

function deriveRunShellAllow(input: ToolPolicyInput): readonly string[] {
  if (input.blueprint === null || input.lockedPolicy === null || input.userAllowlists === null) {
    return [];
  }
  return intersectShellAllow(input.blueprint.shell.allow, input.lockedPolicy, input.userAllowlists);
}

function deriveRunMcpAllow(input: ToolPolicyInput): readonly McpToolGrant[] {
  if (input.blueprint === null || input.lockedPolicy === null || input.userAllowlists === null) {
    return [];
  }
  return intersectMcpGrants(input.blueprint.mcp, input.lockedPolicy, input.userAllowlists);
}

function deriveRunNetwork(input: ToolPolicyInput): boolean {
  if (
    input.blueprint === null ||
    input.lockedPolicy === null ||
    input.userAllowlists === null ||
    !input.blueprint.network
  ) {
    return false;
  }
  return input.lockedPolicy.network && input.userAllowlists.network;
}

/** Derives the hook-enforced tool policy for a step (fail closed on missing inputs). */
export function deriveToolPolicy(input: ToolPolicyInput): ToolPolicy {
  if (input.runId.trim().length === 0 || input.stepId.trim().length === 0) {
    return emptyToolPolicy(input.runId, input.stepId);
  }

  switch (input.phase) {
    case 'intake': {
      if (isReadOnlyPolicyContext(input)) {
        const base = withMandatoryDenials({
          version: 1,
          runId: input.runId,
          stepId: input.stepId,
          shell: { allow: [...INTAKE_SHELL_ALLOWLIST], deny: [] },
          mcp: { allow: [...intakeMcpAllowlist(input)] },
          network: DEFAULT_TOOL_POLICY_NETWORK,
          writeRoots: [],
          forbiddenFlags: [...INTAKE_FORBIDDEN_SHELL_FLAGS],
        });
        return base;
      }
      return emptyToolPolicy(input.runId, input.stepId);
    }
    case 'run': {
      if (isReadOnlyPolicyContext(input)) {
        return emptyToolPolicy(input.runId, input.stepId);
      }
      const worktreePath = input.worktreePath?.trim() ?? '';
      const writeRoots = worktreePath.length > 0 ? [worktreePath] : [];
      const shellAllow = deriveRunShellAllow(input);
      const shellDeny = [
        ...new Set([
          ...(input.lockedPolicy?.shell.deny ?? []),
          ...(input.userAllowlists?.shell.deny ?? []),
          ...gatedDenials(input.passedGateKinds),
        ]),
      ];
      return withMandatoryDenialsRespectingGates(
        {
          version: 1,
          runId: input.runId,
          stepId: input.stepId,
          shell: { allow: [...shellAllow], deny: shellDeny },
          mcp: { allow: [...deriveRunMcpAllow(input)] },
          network: deriveRunNetwork(input),
          writeRoots,
          forbiddenFlags: [...INTAKE_FORBIDDEN_SHELL_FLAGS],
        },
        input.passedGateKinds,
      );
    }
    default:
      return emptyToolPolicy(input.runId, input.stepId);
  }
}

/** Rejects launch arguments that auto-approve MCP servers. */
export function assertLaunchArgsSafe(args: readonly string[]): Result<void, AppError> {
  for (const arg of args) {
    for (const flag of FORBIDDEN_CLI_FLAGS) {
      if (arg === flag || arg.startsWith(flag)) {
        return err(appError('forbidden', 'forbidden launch flag'));
      }
    }
  }
  return ok(undefined);
}
