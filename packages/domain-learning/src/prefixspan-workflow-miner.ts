// SPDX-License-Identifier: Apache-2.0
// Sequential-pattern mining over normalised activity tokens, plus the command normaliser that feeds it.

import { SECRET_PATTERNS, appError, err, ok, type Result } from '@ambrosio/kernel';

export const PREFIXSPAN_MIN_SUPPORT = 4;
export const PREFIXSPAN_MIN_DISTINCT_DAYS = 2;
export const PREFIXSPAN_MAX_PATTERN_LENGTH = 6;

export interface ActivityToken {
  readonly verb: string;
  readonly subcommand?: string;
  readonly toolKind: string;
  readonly repoRole?: string;
}

export interface ActivitySession {
  readonly sessionId: string;
  /** YYYY-MM-DD in the workspace timezone, computed by the caller. */
  readonly day: string;
  readonly tokens: readonly ActivityToken[];
}

export interface MinedPattern {
  readonly tokens: readonly string[];
  readonly support: number;
  readonly distinctDays: number;
  readonly sessionIds: readonly string[];
}

const VERB_PATTERN = /^[A-Za-z][A-Za-z0-9._+-]*$/;
const KNOWN_SUBCOMMAND_PATTERN = /^[a-z][a-z0-9-]*(:[a-z0-9-]+)?$/;
const ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SEGMENT_SEPARATOR = /&&|\|\||;|\|/;
const QUOTED_PATTERN = /"(?:[^"\\]|\\.)*"|'[^']*'/g;
const URL_PATTERN = /[A-Za-z][A-Za-z0-9+.-]*:\/\/\S*/g;
const EMAIL_LIKE_PATTERN = /[^\s@]+@[^\s@]+/;

const TOOL_KINDS: Readonly<Record<string, string>> = {
  git: 'vcs',
  gh: 'forge',
  pnpm: 'package-manager',
  npm: 'package-manager',
  yarn: 'package-manager',
  npx: 'package-manager',
  docker: 'container',
  kubectl: 'orchestrator',
  make: 'build',
  cargo: 'build',
  go: 'build',
  pytest: 'test-runner',
  vitest: 'test-runner',
};

function invalid(message: string): Result<ActivityToken> {
  return err(appError('validation_failed', message));
}

function hasResidualSensitiveText(text: string): boolean {
  if (EMAIL_LIKE_PATTERN.test(text)) {
    return true;
  }
  return SECRET_PATTERNS.some((pattern) =>
    new RegExp(pattern.regex.source, pattern.regex.flags.replace(/[gy]/g, '')).test(text),
  );
}

function firstCommandWords(raw: string): readonly string[] {
  const stripped = raw.replace(QUOTED_PATTERN, ' ').replace(URL_PATTERN, ' ');
  for (const segment of stripped.split(SEGMENT_SEPARATOR)) {
    const words = segment.split(/\s+/).filter((word) => word.length > 0);
    const remaining = words.filter(
      (word, index) => !(index === 0 && word === 'export') && !ASSIGNMENT_PATTERN.test(word),
    );
    const commandStart = words.findIndex(
      (word, index) => !(index === 0 && word === 'export') && !ASSIGNMENT_PATTERN.test(word),
    );
    if (remaining.length > 0 && commandStart >= 0) {
      return words.slice(commandStart);
    }
  }
  return [];
}

/**
 * Reduces one command line to its verb, first subcommand and tool kind. Flag values, assignments,
 * URLs, quoted strings and paths never survive; a token that still looks sensitive is refused.
 */
export function normalizeActivityCommand(raw: string): Result<ActivityToken> {
  const words = firstCommandWords(raw);
  const first = words[0];
  if (first === undefined) {
    return invalid('The command line contains no command to normalise.');
  }
  const verb = first.includes('/') ? (first.split('/').pop() ?? '') : first;
  if (!VERB_PATTERN.test(verb)) {
    return invalid('The command verb is not a plain tool name.');
  }
  const toolKind = TOOL_KINDS[verb] ?? 'shell';
  const next = words[1];
  const subcommand =
    toolKind !== 'shell' &&
    next !== undefined &&
  KNOWN_SUBCOMMAND_PATTERN.test(next) &&
    !next.startsWith('-')
      ? next
      : undefined;
  const token: ActivityToken = {
    verb,
    ...(subcommand === undefined ? {} : { subcommand }),
    toolKind,
  };
  if (hasResidualSensitiveText(`${verb} ${subcommand ?? ''}`)) {
    return invalid('The normalised command still contains sensitive text.');
  }
  return ok(token);
}

export function tokenKey(t: ActivityToken): string {
  return [t.verb, t.subcommand ?? '', t.toolKind, t.repoRole ?? ''].join('|');
}

interface Projection {
  readonly session: number;
  readonly from: number;
}

function compareKeys(left: readonly string[], right: readonly string[]): number {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const a = left[index] ?? '';
    const b = right[index] ?? '';
    if (a !== b) {
      return a < b ? -1 : 1;
    }
  }
  return left.length - right.length;
}

/**
 * PrefixSpan over projected databases. Support counts distinct sessions containing the pattern as a
 * gapped subsequence, and a pattern must span enough distinct days. Input order never matters.
 */
export function mineWorkflowPatterns(
  sessions: readonly ActivitySession[],
  opts?: { minSupport?: number; minDistinctDays?: number; maxLength?: number },
): readonly MinedPattern[] {
  const minSupport = opts?.minSupport ?? PREFIXSPAN_MIN_SUPPORT;
  const minDays = opts?.minDistinctDays ?? PREFIXSPAN_MIN_DISTINCT_DAYS;
  const maxLength = opts?.maxLength ?? PREFIXSPAN_MAX_PATTERN_LENGTH;

  const uniqueById = new Map<string, ActivitySession>();
  for (const session of sessions) {
    if (!uniqueById.has(session.sessionId)) {
      uniqueById.set(session.sessionId, session);
    }
  }
  const ordered = [...uniqueById.values()].sort((a, b) =>
    a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0,
  );
  const sequences = ordered.map((session) => session.tokens.map(tokenKey));
  const found: MinedPattern[] = [];

  const grow = (prefix: readonly string[], projections: readonly Projection[]): void => {
    if (prefix.length >= maxLength) {
      return;
    }
    const firstSeen = new Map<string, Map<number, number>>();
    for (const projection of projections) {
      const sequence = sequences[projection.session] ?? [];
      for (let position = projection.from; position < sequence.length; position += 1) {
        const key = sequence[position] ?? '';
        let perSession = firstSeen.get(key);
        if (perSession === undefined) {
          perSession = new Map();
          firstSeen.set(key, perSession);
        }
        if (!perSession.has(projection.session)) {
          perSession.set(projection.session, position + 1);
        }
      }
    }
    for (const key of [...firstSeen.keys()].sort()) {
      const perSession = firstSeen.get(key);
      if (perSession === undefined || perSession.size < minSupport) {
        continue;
      }
      const sessionIndexes = [...perSession.keys()];
      const days = new Set(sessionIndexes.map((index) => ordered[index]?.day ?? ''));
      if (days.size < minDays) {
        continue;
      }
      const extended = [...prefix, key];
      if (extended.length >= 2) {
        found.push({
          tokens: extended,
          support: perSession.size,
          distinctDays: days.size,
          sessionIds: sessionIndexes.map((index) => ordered[index]?.sessionId ?? '').sort(),
        });
      }
      grow(
        extended,
        sessionIndexes.map((session) => ({ session, from: perSession.get(session) ?? 0 })),
      );
    }
  };

  grow(
    [],
    ordered.map((_, session) => ({ session, from: 0 })),
  );

  return found.sort((a, b) => {
    if (a.support !== b.support) {
      return b.support - a.support;
    }
    if (a.tokens.length !== b.tokens.length) {
      return b.tokens.length - a.tokens.length;
    }
    return compareKeys(a.tokens, b.tokens);
  });
}
