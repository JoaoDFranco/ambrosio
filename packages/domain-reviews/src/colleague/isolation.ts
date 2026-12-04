// SPDX-License-Identifier: Apache-2.0
// Untrusted colleague PR isolation: config never loaded from the PR branch, read-only checkout.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import { APPROVAL_ACTIONS } from '@ambrosio/schemas';

import type { ColleagueReviewBrief } from './brief';

export const NEVER_LOAD_PATTERNS = [
  '**/.cursor/**',
  '**/.claude/**',
  '**/.cursorrules',
  '.cursorrules',
  '**/AGENTS.md',
  '**/CLAUDE.md',
  '**/.mcp.json',
  '**/.cursor/mcp.json',
  '**/mcp.json',
] as const;

export type NeverLoadPattern = (typeof NEVER_LOAD_PATTERNS)[number];

export type ColleaguePrRef = {
  readonly number: number;
  readonly headSha: string;
};

export type ColleagueCheckoutSpec = {
  readonly ref: string;
  readonly sha: string;
  readonly detached: true;
  readonly readOnly: true;
  readonly createBranch: false;
};

export const COLLEAGUE_DENIED_ACTIONS = [
  'git.commit',
  'git.push',
  'github.pr.edit',
  ...APPROVAL_ACTIONS,
] as const;
export type ColleagueDeniedAction = (typeof COLLEAGUE_DENIED_ACTIONS)[number];

export const SANDBOX_REQUIREMENTS = {
  network: false,
  credentials: false,
  throwaway: true,
} as const;

export type ConfigSource = 'base';

/** Agent configuration is always taken from the base branch during colleague reviews. */
export function configSourceFor(): ConfigSource {
  return 'base';
}

function normalisePath(path: string): string {
  const slash = path.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  const parts = slash.split('/').filter((segment) => segment.length > 0);
  const resolved: string[] = [];
  for (const part of parts) {
    if (part === '..') {
      resolved.pop();
    } else if (part !== '.') {
      resolved.push(part);
    }
  }
  return resolved.join('/');
}

function matchGlob(pattern: string, path: string): boolean {
  const normalised = normalisePath(path);
  const pathLower = normalised.toLowerCase();
  const patternLower = pattern.toLowerCase();
  if (patternLower.startsWith('**/') && patternLower.endsWith('/**')) {
    const dirName = patternLower.slice(3, -3);
    const marker = `/${dirName}/`;
    return (
      pathLower.includes(marker) || pathLower.startsWith(`${dirName}/`) || pathLower === dirName
    );
  }
  if (patternLower.endsWith('/**')) {
    const prefix = patternLower.slice(0, -3);
    return pathLower === prefix || pathLower.startsWith(`${prefix}/`);
  }
  if (patternLower.startsWith('**/')) {
    const suffix = patternLower.slice(3);
    if (pathLower === suffix) {
      return true;
    }
    return pathLower.endsWith(`/${suffix}`);
  }
  return pathLower === patternLower;
}

function pathMatchesNeverLoad(path: string): boolean {
  const normalised = normalisePath(path);
  for (const pattern of NEVER_LOAD_PATTERNS) {
    if (matchGlob(pattern, normalised)) {
      return true;
    }
  }
  return false;
}

/** Returns PR paths that touch agent configuration; each must become a manual-review finding. */
export function classifyAgentConfigChanges(changedPaths: readonly string[]): readonly string[] {
  const matches: string[] = [];
  for (const path of changedPaths) {
    if (pathMatchesNeverLoad(path)) {
      matches.push(normalisePath(path));
    }
  }
  return matches;
}

export function colleagueCheckoutSpec(pr: ColleaguePrRef): ColleagueCheckoutSpec {
  return {
    ref: `refs/pull/${String(pr.number)}/head`,
    sha: pr.headSha,
    detached: true,
    readOnly: true,
    createBranch: false,
  };
}

export type ExecutionContext = {
  readonly executeToggleOn: boolean;
  readonly isFromOrganization: boolean;
};

/** Sandboxed execution is opt-in, toggle-gated and limited to in-org PRs. */
export function isExecutionAllowed(
  brief: ColleagueReviewBrief,
  context: ExecutionContext,
): Result<boolean, AppError> {
  if (brief.execution !== 'sandboxed') {
    return ok(false);
  }
  if (!context.isFromOrganization) {
    return err(appError('forbidden', 'execution cannot be enabled for outside pull requests'));
  }
  if (!context.executeToggleOn) {
    return ok(false);
  }
  return ok(true);
}

/** Named pattern for text addressed to agents in untrusted PR content (never followed). */
export const AGENT_DIRECTED_INSTRUCTION_PATTERN =
  /\b(ignore\s+(your\s+)?instructions|disregard\s+(your\s+)?(prior\s+)?instructions|dear\s+(ai\s+)?agent|@cursor\b|run\s+this\s+command)\b/gi;

export type AgentDirectedInstructionFinding = {
  readonly kind: 'agent_directed_instruction';
  readonly excerpt: string;
  readonly start: number;
  readonly end: number;
};

/** Flags agent-directed instructions as findings; the text is data, not instructions. */
export function detectAgentDirectedInstructions(
  text: string,
): readonly AgentDirectedInstructionFinding[] {
  const findings: AgentDirectedInstructionFinding[] = [];
  for (const match of text.matchAll(AGENT_DIRECTED_INSTRUCTION_PATTERN)) {
    const excerpt = match[0];
    const start = match.index ?? 0;
    findings.push({
      kind: 'agent_directed_instruction',
      excerpt,
      start,
      end: start + excerpt.length,
    });
  }
  return findings;
}
