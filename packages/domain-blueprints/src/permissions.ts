// SPDX-License-Identifier: Apache-2.0
// Permission grants for agent packages: fail closed, never exceed locked policy or allowlists.

import { invariant } from '@ambrosio/kernel';
import type { AgentPermissions } from '@ambrosio/schemas';

const PERMISSION_CATEGORIES = ['shell', 'mcp', 'network', 'scripts'] as const;
type PermissionCategory = (typeof PERMISSION_CATEGORIES)[number];

export type DeniedPermissionCategory = PermissionCategory | 'unknown';

export type PermissionRequest = {
  readonly shell?: readonly string[];
  readonly mcp?: readonly string[];
  readonly network?: boolean;
  readonly scripts?: readonly string[];
};

export type PermissionPolicy = {
  readonly shell: {
    readonly allow: readonly string[];
    readonly deny: readonly string[];
  };
  readonly mcp: readonly string[];
  readonly network: boolean;
  readonly scripts: readonly string[];
};

export type DeniedPermission = {
  readonly category: DeniedPermissionCategory;
  readonly value: string;
  readonly reason: 'denied' | 'unrecognised' | 'policy' | 'allowlist';
};

export type PermissionCategoryDiff = {
  readonly requested: readonly string[];
  readonly granted: readonly string[];
};

export type PermissionGrant = {
  readonly granted: AgentPermissions;
  readonly denied: readonly DeniedPermission[];
  readonly diff: {
    readonly shell: PermissionCategoryDiff;
    readonly mcp: PermissionCategoryDiff;
    readonly network: PermissionCategoryDiff;
    readonly scripts: PermissionCategoryDiff;
  };
};

// Only plain words are matchable. Quoting, escapes, expansion, globbing and control syntax can make
// two different strings run the same command, so any other character makes a command unrecognised.
const PLAIN_SHELL_TOKEN_PATTERN = /^[A-Za-z0-9_./:=,+@%-]+$/;
const SHELL_SEPARATOR_PATTERN = /[ \t]+/;

/** Splits a command into plain tokens, or returns null when it cannot be matched safely. */
function plainShellTokens(command: string): readonly string[] | null {
  const tokens = command.split(SHELL_SEPARATOR_PATTERN).filter((token) => token.length > 0);
  if (tokens.length === 0) {
    return null;
  }
  return tokens.every((token) => PLAIN_SHELL_TOKEN_PATTERN.test(token)) ? tokens : null;
}

function denyEntryTokens(entry: string): readonly string[] {
  return entry.split(/\s+/).filter((token) => token.length > 0);
}

function isTokenPrefix(prefix: readonly string[], tokens: readonly string[]): boolean {
  return prefix.length <= tokens.length && prefix.every((token, index) => token === tokens[index]);
}

function matchesDenyEntry(denyEntry: string, command: readonly string[]): boolean {
  const deny = denyEntryTokens(denyEntry);
  return isTokenPrefix(deny, command) || isTokenPrefix(command, deny);
}

function isShellDeniedByList(deny: readonly string[], command: readonly string[]): boolean {
  return deny.some((entry) => matchesDenyEntry(entry, command));
}

function isShellAllowedByList(allow: readonly string[], command: readonly string[]): boolean {
  return allow.some((entry) => {
    const prefix = plainShellTokens(entry);
    return prefix !== null && isTokenPrefix(prefix, command);
  });
}

function mcpInList(list: readonly string[], server: string): boolean {
  return list.includes(server);
}

function subsetShell(granted: readonly string[], policy: PermissionPolicy): boolean {
  return granted.every((command) => {
    const tokens = plainShellTokens(command);
    return (
      tokens !== null &&
      isShellAllowedByList(policy.shell.allow, tokens) &&
      !isShellDeniedByList(policy.shell.deny, tokens)
    );
  });
}

function subsetMcp(granted: readonly string[], policy: PermissionPolicy): boolean {
  return granted.every((server) => mcpInList(policy.mcp, server));
}

function subsetScripts(granted: readonly string[], policy: PermissionPolicy): boolean {
  return granted.every((script) => policy.scripts.includes(script));
}

function assertGrantSubset(
  granted: AgentPermissions,
  lockedPolicy: PermissionPolicy,
  allowlists: PermissionPolicy,
): void {
  invariant(subsetShell(granted.shell, lockedPolicy), 'granted shell exceeds locked policy');
  invariant(subsetShell(granted.shell, allowlists), 'granted shell exceeds allowlists');
  invariant(subsetMcp(granted.mcp, lockedPolicy), 'granted mcp exceeds locked policy');
  invariant(subsetMcp(granted.mcp, allowlists), 'granted mcp exceeds allowlists');
  if (granted.network) {
    invariant(lockedPolicy.network, 'granted network exceeds locked policy');
    invariant(allowlists.network, 'granted network exceeds allowlists');
  }
  invariant(subsetScripts(granted.scripts, lockedPolicy), 'granted scripts exceed locked policy');
  invariant(subsetScripts(granted.scripts, allowlists), 'granted scripts exceed allowlists');
}

function diffStrings(
  requested: readonly string[],
  granted: readonly string[],
): PermissionCategoryDiff {
  return Object.freeze({
    requested: Object.freeze([...requested]),
    granted: Object.freeze([...granted]),
  });
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function validListEntries(
  raw: Record<string, unknown>,
  category: 'shell' | 'mcp' | 'scripts',
  denied: DeniedPermission[],
): readonly string[] {
  const value = raw[category];
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    denied.push(Object.freeze({ category, value: category, reason: 'unrecognised' }));
    return [];
  }
  const entries: string[] = [];
  for (const entry of value as readonly unknown[]) {
    if (isNonEmptyString(entry)) {
      entries.push(entry);
    } else {
      denied.push(Object.freeze({ category, value: String(entry), reason: 'unrecognised' }));
    }
  }
  return entries;
}

function collectUnknownKeyDenials(raw: Record<string, unknown>, denied: DeniedPermission[]): void {
  for (const key of Object.keys(raw)) {
    if (!PERMISSION_CATEGORIES.includes(key as PermissionCategory)) {
      denied.push(Object.freeze({ category: 'unknown', value: key, reason: 'unrecognised' }));
    }
  }
  if (raw['network'] !== undefined && typeof raw['network'] !== 'boolean') {
    denied.push(Object.freeze({ category: 'network', value: 'network', reason: 'unrecognised' }));
  }
}

/** Computes granted permissions as the intersection of request, locked policy and allowlists. */
export function computePermissionGrant(
  requested: PermissionRequest,
  lockedPolicy: PermissionPolicy,
  allowlists: PermissionPolicy,
): PermissionGrant {
  const denied: DeniedPermission[] = [];
  const raw = requested as Record<string, unknown>;
  collectUnknownKeyDenials(raw, denied);
  const shellRequests = validListEntries(raw, 'shell', denied);
  const mcpRequests = validListEntries(raw, 'mcp', denied);
  const scriptRequests = validListEntries(raw, 'scripts', denied);
  const grantedShell: string[] = [];
  const grantedMcp: string[] = [];
  const grantedScripts: string[] = [];
  let grantedNetwork = false;

  for (const command of shellRequests) {
    const tokens = plainShellTokens(command);
    if (tokens === null) {
      denied.push(Object.freeze({ category: 'shell', value: command, reason: 'unrecognised' }));
      continue;
    }
    if (
      isShellDeniedByList(lockedPolicy.shell.deny, tokens) ||
      isShellDeniedByList(allowlists.shell.deny, tokens)
    ) {
      denied.push(Object.freeze({ category: 'shell', value: command, reason: 'denied' }));
      continue;
    }
    if (!isShellAllowedByList(lockedPolicy.shell.allow, tokens)) {
      denied.push(Object.freeze({ category: 'shell', value: command, reason: 'policy' }));
      continue;
    }
    if (!isShellAllowedByList(allowlists.shell.allow, tokens)) {
      denied.push(Object.freeze({ category: 'shell', value: command, reason: 'allowlist' }));
      continue;
    }
    grantedShell.push(tokens.join(' '));
  }

  for (const server of mcpRequests) {
    if (!mcpInList(lockedPolicy.mcp, server)) {
      denied.push(Object.freeze({ category: 'mcp', value: server, reason: 'policy' }));
      continue;
    }
    if (!mcpInList(allowlists.mcp, server)) {
      denied.push(Object.freeze({ category: 'mcp', value: server, reason: 'allowlist' }));
      continue;
    }
    grantedMcp.push(server);
  }

  if (requested.network === true) {
    if (!lockedPolicy.network) {
      denied.push(Object.freeze({ category: 'network', value: 'true', reason: 'policy' }));
    } else if (!allowlists.network) {
      denied.push(Object.freeze({ category: 'network', value: 'true', reason: 'allowlist' }));
    } else {
      grantedNetwork = true;
    }
  }

  for (const script of scriptRequests) {
    if (!lockedPolicy.scripts.includes(script)) {
      denied.push(Object.freeze({ category: 'scripts', value: script, reason: 'policy' }));
      continue;
    }
    if (!allowlists.scripts.includes(script)) {
      denied.push(Object.freeze({ category: 'scripts', value: script, reason: 'allowlist' }));
      continue;
    }
    grantedScripts.push(script);
  }

  const granted = Object.freeze({
    shell: [...grantedShell],
    mcp: [...grantedMcp],
    network: grantedNetwork,
    scripts: [...grantedScripts],
  }) satisfies AgentPermissions;

  assertGrantSubset(granted, lockedPolicy, allowlists);

  const networkRequested = requested.network === true ? (['true'] as const) : (['false'] as const);
  const networkGranted = grantedNetwork ? (['true'] as const) : (['false'] as const);

  return Object.freeze({
    granted,
    denied: Object.freeze(denied),
    diff: Object.freeze({
      shell: diffStrings(shellRequests, grantedShell),
      mcp: diffStrings(mcpRequests, grantedMcp),
      network: diffStrings(networkRequested, networkGranted),
      scripts: diffStrings([...scriptRequests], grantedScripts),
    }),
  });
}

/** Converts a flat agent manifest permission block into a grant request. */
export function permissionRequestFromManifest(permissions: AgentPermissions): PermissionRequest {
  return Object.freeze({
    shell: permissions.shell,
    mcp: permissions.mcp,
    network: permissions.network,
    scripts: permissions.scripts,
  });
}
