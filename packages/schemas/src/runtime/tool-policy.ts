// SPDX-License-Identifier: Apache-2.0
// Per-step tool policy written to the run directory and enforced by agent hooks and PATH shims.

import { Type, type Static } from '@sinclair/typebox';

const objectOptions = { additionalProperties: false as const };

/** CLI flags that must never appear on shell commands (--approve-mcps widens MCP without approval). */
export const FORBIDDEN_CLI_FLAGS = ['--approve-mcps'] as const;
export type ForbiddenCliFlag = (typeof FORBIDDEN_CLI_FLAGS)[number];

/**
 * Always-denied shell command prefixes (tokenized argv match from index 0).
 * Remote git writes, GitHub CLI writes, non-GET curl and wget forms, ssh and psql are always denied.
 */
export const MANDATORY_DENIED_SHELL = [
  'git push',
  'git send-pack',
  'git send-email',
  'git http-push',
  'git config core.hooksPath',
  'gh pr create',
  'gh pr edit',
  'gh pr merge',
  'gh pr review',
  'gh pr comment',
  'gh pr close',
  'gh pr ready',
  'gh issue',
  'gh api',
  'gh release',
  'curl -X POST',
  'curl -X PUT',
  'curl -X PATCH',
  'curl -X DELETE',
  'curl -XPOST',
  'curl -XPUT',
  'curl -XPATCH',
  'curl -XDELETE',
  'curl --request POST',
  'curl --request PUT',
  'curl --request PATCH',
  'curl --request DELETE',
  'curl --data',
  'curl -d',
  'curl --json',
  'curl --form',
  'curl -F',
  'curl -T',
  'curl --upload-file',
  'wget --post-data',
  'wget --post-file',
  'wget --body-data',
  'wget --body-file',
  'ssh',
  'psql',
] as const;
export type MandatoryDeniedShell = (typeof MANDATORY_DENIED_SHELL)[number];

/** Default chosen: outbound network off unless a blueprint explicitly allows it. */
export const DEFAULT_TOOL_POLICY_NETWORK = false as const;

const noWildcardPattern = '^[^*]+$';

export const McpToolGrant = Type.Object(
  {
    server: Type.String({ minLength: 1, pattern: noWildcardPattern }),
    tool: Type.String({ minLength: 1, pattern: noWildcardPattern }),
  },
  objectOptions,
);
export type McpToolGrant = Static<typeof McpToolGrant>;

export const ToolPolicy = Type.Object(
  {
    version: Type.Literal(1),
    runId: Type.String({ minLength: 1 }),
    stepId: Type.String({ minLength: 1 }),
    shell: Type.Object(
      {
        allow: Type.Array(Type.String()),
        deny: Type.Array(Type.String()),
      },
      objectOptions,
    ),
    mcp: Type.Object(
      {
        allow: Type.Array(McpToolGrant),
      },
      objectOptions,
    ),
    network: Type.Boolean(),
    writeRoots: Type.Array(Type.String()),
    forbiddenFlags: Type.Array(Type.String()),
    /** Lower-case name fragments of MCP servers that write to an external system. */
    writeServers: Type.Optional(Type.Array(Type.String())),
  },
  objectOptions,
);
export type ToolPolicy = Static<typeof ToolPolicy>;

/**
 * Hook evaluation semantics:
 * - Deny wins over allow.
 * - Anything not explicitly allowed is denied (fail closed).
 * - An unparsable policy file means deny everything.
 * - An empty allow list means nothing is allowed.
 * - Shell deny/allow entries match by tokenized argv prefix from the start of the command
 *   after trimming and collapsing internal whitespace (see {@link normalizeShellCommand} and
 *   {@link matchesShellDenyPrefix}).
 */
export function normalizeShellCommand(command: string): readonly string[] {
  return command
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

/** True when `command` token prefix equals `denyEntry` (post-normalisation). */
export function matchesShellDenyPrefix(command: string, denyEntry: string): boolean {
  const commandTokens = normalizeShellCommand(command);
  const denyTokens = normalizeShellCommand(denyEntry);
  if (denyTokens.length === 0 || commandTokens.length < denyTokens.length) {
    return false;
  }
  return denyTokens.every((token, index) => commandTokens[index] === token);
}

/** Adds mandatory shell denials and forbidden flags without removing existing entries or changing allows. */
export function withMandatoryDenials(policy: ToolPolicy): ToolPolicy {
  return {
    ...policy,
    shell: {
      allow: [...policy.shell.allow],
      deny: [...new Set([...policy.shell.deny, ...MANDATORY_DENIED_SHELL])],
    },
    forbiddenFlags: [...new Set([...policy.forbiddenFlags, ...FORBIDDEN_CLI_FLAGS])],
  };
}
