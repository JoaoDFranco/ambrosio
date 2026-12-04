// SPDX-License-Identifier: Apache-2.0
// Deterministic rollout-and-feature-flag checks over a parsed diff.

import type { OrchestrationPlan } from '@ambrosio/schemas';

export const FLAG_CHECK_IDS = [
  'flag-doc-comment',
  'flag-sorted',
  'flag-not-renamed',
  'flag-check-called',
  'tests-enable-flag',
  'cleanup-ticket',
] as const;

export type FlagCheckId = (typeof FLAG_CHECK_IDS)[number];

export type FlagCheckStatus = 'pass' | 'fail' | 'not_applicable' | 'unknown';

export type FlagCheckEvidence = {
  readonly path: string;
  readonly line: number;
};

export type FlagCheckResult = {
  readonly check: FlagCheckId;
  readonly status: FlagCheckStatus;
  readonly message: string;
  readonly evidence: readonly FlagCheckEvidence[];
};

export type FlagCheckReport = {
  readonly dimension: 'rollout-flags';
  readonly results: readonly FlagCheckResult[];
};

export type ParsedDiffLine = {
  readonly kind: 'add' | 'del' | 'context';
  readonly text: string;
  readonly newLine?: number;
  readonly oldLine?: number;
};

export type ParsedDiffHunk = {
  readonly lines: readonly ParsedDiffLine[];
};

export type ParsedDiffFile = {
  readonly path: string;
  readonly oldPath?: string;
  readonly status: 'added' | 'modified' | 'renamed' | 'deleted';
  readonly hunks: readonly ParsedDiffHunk[];
};

export type ParsedDiff = {
  readonly files: readonly ParsedDiffFile[];
};

export type FlagCheckConfig = {
  readonly declarationPathGlob: string;
  /** Must include exactly one capturing group for the flag name. */
  readonly declarationPattern: string;
  /** Must include the literal `{flag}` placeholder; it is replaced with an escaped flag name. */
  readonly flagCheckCallPattern: string;
  readonly testPathGlob: string;
  /** Must include the literal `{flag}` placeholder; it is replaced with an escaped flag name. */
  readonly testEnablePattern: string;
  readonly cleanupTicketPattern: string;
};

export type FlagCheckContext = {
  readonly featureFlagPlan?: OrchestrationPlan['featureFlagPlan'];
  readonly prBody?: string;
};

/** Default chosen: lexicographic order on the captured flag name. */
export const FLAG_NAME_COMPARATOR: (left: string, right: string) => number = (left, right) => {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
};

const DOC_COMMENT_LINE = /^\s*(\/\*\*|\*|\/\/|#)/;

type ParsedConfig = {
  readonly declarationPattern: RegExp;
  readonly flagCheckCallPattern: string;
  readonly testEnablePattern: string;
  readonly cleanupTicketPattern: RegExp;
  readonly declarationPathGlob: string;
  readonly testPathGlob: string;
};

type FlagDeclarationHit = {
  readonly name: string;
  readonly path: string;
  readonly line: number;
  readonly isNew: boolean;
};

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function globToRegExp(glob: string): RegExp {
  let pattern = '^';
  for (let index = 0; index < glob.length; index += 1) {
    const character = glob[index];
    if (character === undefined) {
      break;
    }
    if (character === '*') {
      const next = glob[index + 1];
      if (next === '*') {
        const slash = glob[index + 2];
        if (slash === '/') {
          pattern += '(?:.*/)?';
          index += 2;
        } else {
          pattern += '.*';
          index += 1;
        }
      } else {
        pattern += '[^/]*';
      }
      continue;
    }
    if (character === '?') {
      pattern += '[^/]';
      continue;
    }
    pattern += escapeRegExp(character);
  }
  pattern += '$';
  return new RegExp(pattern);
}

function matchesGlob(path: string, glob: string): boolean {
  return globToRegExp(glob).test(path);
}

function patternWithFlag(patternTemplate: string, flagName: string): RegExp {
  const escaped = escapeRegExp(flagName);
  const source = patternTemplate.split('{flag}').join(escaped);
  return new RegExp(source);
}

const CONFIG_PROBE_FLAG = 'SampleFlag';

function declarationPatternHasCaptureGroup(source: string): boolean {
  try {
    const withEmptyAlt = new RegExp(`${source}|`);
    const match = withEmptyAlt.exec('');
    return match !== null && match.length >= 2;
  } catch {
    return false;
  }
}

function compileConfig(config: FlagCheckConfig | undefined): ParsedConfig | null {
  if (config === undefined) {
    return null;
  }
  const fields = [
    config.declarationPathGlob,
    config.declarationPattern,
    config.flagCheckCallPattern,
    config.testPathGlob,
    config.testEnablePattern,
    config.cleanupTicketPattern,
  ];
  if (fields.some((value) => value.trim().length === 0)) {
    return null;
  }
  if (
    !config.flagCheckCallPattern.includes('{flag}') ||
    !config.testEnablePattern.includes('{flag}')
  ) {
    return null;
  }
  if (!declarationPatternHasCaptureGroup(config.declarationPattern)) {
    return null;
  }
  try {
    const declarationPattern = new RegExp(config.declarationPattern);
    const cleanupTicketPattern = new RegExp(config.cleanupTicketPattern);
    patternWithFlag(config.flagCheckCallPattern, CONFIG_PROBE_FLAG);
    patternWithFlag(config.testEnablePattern, CONFIG_PROBE_FLAG);
    return {
      declarationPathGlob: config.declarationPathGlob,
      declarationPattern,
      flagCheckCallPattern: config.flagCheckCallPattern,
      testPathGlob: config.testPathGlob,
      testEnablePattern: config.testEnablePattern,
      cleanupTicketPattern,
    };
  } catch {
    return null;
  }
}

function sortEvidence(evidence: readonly FlagCheckEvidence[]): FlagCheckEvidence[] {
  return [...evidence].sort((left, right) => {
    if (left.path < right.path) {
      return -1;
    }
    if (left.path > right.path) {
      return 1;
    }
    return left.line - right.line;
  });
}

function unknownResults(message: string): FlagCheckResult[] {
  return FLAG_CHECK_IDS.map((check) => ({
    check,
    status: 'unknown',
    message,
    evidence: [],
  }));
}

function notApplicableResults(message: string): FlagCheckResult[] {
  return FLAG_CHECK_IDS.map((check) => ({
    check,
    status: 'not_applicable',
    message,
    evidence: [],
  }));
}

function lineNumber(line: ParsedDiffLine): number {
  if (line.kind === 'del') {
    return line.oldLine ?? 0;
  }
  return line.newLine ?? line.oldLine ?? 0;
}

function isDocCommentLine(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && DOC_COMMENT_LINE.test(trimmed);
}

function extractFlagName(text: string, pattern: RegExp): string | null {
  const match = pattern.exec(text);
  if (match === null || match[1] === undefined) {
    return null;
  }
  return match[1];
}

function touchesDeclarationPath(file: ParsedDiffFile, declarationPathGlob: string): boolean {
  if (file.status === 'deleted') {
    return false;
  }
  if (matchesGlob(file.path, declarationPathGlob)) {
    return true;
  }
  if (file.oldPath !== undefined && matchesGlob(file.oldPath, declarationPathGlob)) {
    return true;
  }
  return false;
}

function namesMovedWithinHunk(hunk: ParsedDiffHunk, parsed: ParsedConfig): Set<string> {
  const delNames = new Set<string>();
  const addNames = new Set<string>();
  for (const line of hunk.lines) {
    const name = extractFlagName(line.text, parsed.declarationPattern);
    if (name === null) {
      continue;
    }
    if (line.kind === 'del') {
      delNames.add(name);
    } else if (line.kind === 'add') {
      addNames.add(name);
    }
  }
  const moved = new Set<string>();
  for (const name of delNames) {
    if (addNames.has(name)) {
      moved.add(name);
    }
  }
  return moved;
}

function collectDeclarationHits(diff: ParsedDiff, parsed: ParsedConfig): FlagDeclarationHit[] {
  const hits: FlagDeclarationHit[] = [];
  for (const file of diff.files) {
    if (!touchesDeclarationPath(file, parsed.declarationPathGlob)) {
      continue;
    }
    for (const hunk of file.hunks) {
      const movedWithinHunk = namesMovedWithinHunk(hunk, parsed);
      for (const line of hunk.lines) {
        if (line.kind === 'del') {
          continue;
        }
        const name = extractFlagName(line.text, parsed.declarationPattern);
        if (name === null) {
          continue;
        }
        hits.push({
          name,
          path: file.path,
          line: lineNumber(line),
          isNew: line.kind === 'add' && !movedWithinHunk.has(name),
        });
      }
    }
  }
  return hits;
}

function collectNewFlagNames(hits: readonly FlagDeclarationHit[]): string[] {
  const names = new Set<string>();
  for (const hit of hits) {
    if (hit.isNew) {
      names.add(hit.name);
    }
  }
  return [...names].sort(FLAG_NAME_COMPARATOR);
}

function visibleHunkLines(hunk: ParsedDiffHunk): ParsedDiffLine[] {
  return hunk.lines.filter((line) => line.kind !== 'del');
}

function checkDocComment(
  diff: ParsedDiff,
  parsed: ParsedConfig,
  newFlags: readonly string[],
): FlagCheckResult {
  if (newFlags.length === 0) {
    return {
      check: 'flag-doc-comment',
      status: 'not_applicable',
      message: 'No new flag declarations in the diff.',
      evidence: [],
    };
  }
  const evidence: FlagCheckEvidence[] = [];
  for (const file of diff.files) {
    if (file.status === 'deleted' || !touchesDeclarationPath(file, parsed.declarationPathGlob)) {
      continue;
    }
    for (const hunk of file.hunks) {
      const visible = visibleHunkLines(hunk);
      for (let index = 0; index < visible.length; index += 1) {
        const line = visible[index];
        if (line === undefined || line.kind !== 'add') {
          continue;
        }
        const name = extractFlagName(line.text, parsed.declarationPattern);
        if (name === null || !newFlags.includes(name)) {
          continue;
        }
        const previous = index > 0 ? visible[index - 1] : undefined;
        if (previous === undefined || !isDocCommentLine(previous.text)) {
          evidence.push({ path: file.path, line: lineNumber(line) });
        }
      }
    }
  }
  if (evidence.length > 0) {
    return {
      check: 'flag-doc-comment',
      status: 'fail',
      message: 'A new flag declaration lacks a doc comment on the preceding line.',
      evidence: sortEvidence(evidence),
    };
  }
  return {
    check: 'flag-doc-comment',
    status: 'pass',
    message: 'Every new flag declaration is preceded by a doc comment.',
    evidence: [],
  };
}

function orderedDeclarationsInHunk(
  hunk: ParsedDiffHunk,
  parsed: ParsedConfig,
): { readonly name: string; readonly line: number; readonly isNew: boolean }[] {
  const entries: { name: string; line: number; isNew: boolean }[] = [];
  for (const line of visibleHunkLines(hunk)) {
    const name = extractFlagName(line.text, parsed.declarationPattern);
    if (name === null) {
      continue;
    }
    entries.push({ name, line: lineNumber(line), isNew: line.kind === 'add' });
  }
  return entries;
}

function checkSorted(
  diff: ParsedDiff,
  parsed: ParsedConfig,
  newFlags: readonly string[],
): FlagCheckResult {
  if (newFlags.length === 0) {
    return {
      check: 'flag-sorted',
      status: 'not_applicable',
      message: 'No new flag declarations in the diff.',
      evidence: [],
    };
  }
  const evidence: FlagCheckEvidence[] = [];
  for (const file of diff.files) {
    if (file.status === 'deleted' || !touchesDeclarationPath(file, parsed.declarationPathGlob)) {
      continue;
    }
    for (const hunk of file.hunks) {
      const declarations = orderedDeclarationsInHunk(hunk, parsed);
      for (let index = 0; index < declarations.length; index += 1) {
        const current = declarations[index];
        if (current === undefined || !current.isNew) {
          continue;
        }
        const previous = index > 0 ? declarations[index - 1] : undefined;
        const next = index + 1 < declarations.length ? declarations[index + 1] : undefined;
        if (previous !== undefined && FLAG_NAME_COMPARATOR(current.name, previous.name) < 0) {
          evidence.push({ path: file.path, line: current.line });
          continue;
        }
        if (next !== undefined && FLAG_NAME_COMPARATOR(current.name, next.name) > 0) {
          evidence.push({ path: file.path, line: current.line });
        }
      }
    }
  }
  if (evidence.length > 0) {
    return {
      check: 'flag-sorted',
      status: 'fail',
      message: 'A new flag declaration is out of sorted order in the hunk.',
      evidence: sortEvidence(evidence),
    };
  }
  return {
    check: 'flag-sorted',
    status: 'pass',
    message: 'New flag declarations remain in sorted order.',
    evidence: [],
  };
}

function checkNotRenamed(diff: ParsedDiff, parsed: ParsedConfig): FlagCheckResult {
  const evidence: FlagCheckEvidence[] = [];
  const removalMessages: string[] = [];
  for (const file of diff.files) {
    if (!touchesDeclarationPath(file, parsed.declarationPathGlob)) {
      continue;
    }
    const evidencePath = matchesGlob(file.path, parsed.declarationPathGlob)
      ? file.path
      : (file.oldPath ?? file.path);
    for (const hunk of file.hunks) {
      const movedWithinHunk = namesMovedWithinHunk(hunk, parsed);
      const removed: string[] = [];
      const added: { name: string; line: number }[] = [];
      for (const line of hunk.lines) {
        const name = extractFlagName(line.text, parsed.declarationPattern);
        if (name === null) {
          continue;
        }
        if (line.kind === 'del' && !movedWithinHunk.has(name)) {
          removed.push(name);
        } else if (line.kind === 'add' && !movedWithinHunk.has(name)) {
          added.push({ name, line: lineNumber(line) });
        }
      }
      for (const removedName of removed) {
        const replacement = added.find((entry) => entry.name !== removedName);
        if (replacement === undefined) {
          removalMessages.push(
            `Flag ${removedName} was removed without a replacement in ${evidencePath}.`,
          );
          continue;
        }
        if (replacement.name !== removedName) {
          evidence.push({ path: evidencePath, line: replacement.line });
        }
      }
    }
    if (file.status === 'renamed' && file.oldPath !== undefined) {
      const oldNames = new Set<string>();
      const newNames = new Set<string>();
      for (const hunk of file.hunks) {
        for (const line of hunk.lines) {
          const name = extractFlagName(line.text, parsed.declarationPattern);
          if (name === null) {
            continue;
          }
          if (line.kind === 'del') {
            oldNames.add(name);
          } else if (line.kind === 'add') {
            newNames.add(name);
          } else if (line.kind === 'context') {
            if (line.oldLine !== undefined) {
              oldNames.add(name);
            }
            if (line.newLine !== undefined) {
              newNames.add(name);
            }
          }
        }
      }
      const removedOnly = [...oldNames].filter((name) => !newNames.has(name));
      const addedOnly = [...newNames].filter((name) => !oldNames.has(name));
      if (removedOnly.length > 0 && addedOnly.length > 0) {
        for (const entry of addedOnly) {
          const firstLine = file.hunks
            .flatMap((hunk) => hunk.lines)
            .find(
              (line) =>
                line.kind === 'add' &&
                extractFlagName(line.text, parsed.declarationPattern) === entry,
            );
          evidence.push({
            path: evidencePath,
            line: firstLine === undefined ? 0 : lineNumber(firstLine),
          });
        }
      }
    }
  }

  if (evidence.length > 0) {
    return {
      check: 'flag-not-renamed',
      status: 'fail',
      message: 'An existing flag appears renamed rather than added anew.',
      evidence: sortEvidence(evidence),
    };
  }
  const message =
    removalMessages.length > 0 ? removalMessages.join(' ') : 'No forbidden flag renames detected.';
  return {
    check: 'flag-not-renamed',
    status: 'pass',
    message,
    evidence: [],
  };
}

function changedNonTestNonDeclarationFiles(
  diff: ParsedDiff,
  parsed: ParsedConfig,
): ParsedDiffFile[] {
  return diff.files.filter((file) => {
    if (file.status === 'deleted') {
      return false;
    }
    if (matchesGlob(file.path, parsed.declarationPathGlob)) {
      return false;
    }
    if (matchesGlob(file.path, parsed.testPathGlob)) {
      return false;
    }
    return file.status === 'added' || file.status === 'modified' || file.status === 'renamed';
  });
}

function changedTestFiles(diff: ParsedDiff, parsed: ParsedConfig): ParsedDiffFile[] {
  return diff.files.filter((file) => {
    if (file.status === 'deleted') {
      return false;
    }
    if (!matchesGlob(file.path, parsed.testPathGlob)) {
      return false;
    }
    return file.status === 'added' || file.status === 'modified' || file.status === 'renamed';
  });
}

function fileReferencesFlag(file: ParsedDiffFile, pattern: RegExp): boolean {
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.kind !== 'add') {
        continue;
      }
      if (pattern.test(line.text)) {
        return true;
      }
    }
  }
  return false;
}

function diffReferencesFlag(diff: ParsedDiff, parsed: ParsedConfig, flagName: string): boolean {
  const callPattern = patternWithFlag(parsed.flagCheckCallPattern, flagName);
  const enablePattern = patternWithFlag(parsed.testEnablePattern, flagName);
  const declPattern = parsed.declarationPattern;
  for (const file of diff.files) {
    if (file.status === 'deleted') {
      continue;
    }
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.kind === 'add' || line.kind === 'context') {
          if (callPattern.test(line.text) || enablePattern.test(line.text)) {
            return true;
          }
          const declared = extractFlagName(line.text, declPattern);
          if (declared === flagName) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

function checkFlagCheckCalled(
  diff: ParsedDiff,
  parsed: ParsedConfig,
  newFlags: readonly string[],
  context: FlagCheckContext,
): FlagCheckResult {
  const plannedFlag = context.featureFlagPlan?.flagName;
  const targets = [...newFlags];
  if (plannedFlag !== undefined && !targets.includes(plannedFlag)) {
    targets.push(plannedFlag);
  }
  targets.sort(FLAG_NAME_COMPARATOR);

  if (targets.length === 0) {
    return {
      check: 'flag-check-called',
      status: 'not_applicable',
      message: 'No new flags or orchestration plan flag to verify.',
      evidence: [],
    };
  }

  const evidence: FlagCheckEvidence[] = [];
  const advisory: FlagCheckEvidence[] = [];
  const changedFiles = changedNonTestNonDeclarationFiles(diff, parsed);

  for (const flagName of targets) {
    if (
      plannedFlag === flagName &&
      !newFlags.includes(flagName) &&
      !diffReferencesFlag(diff, parsed, flagName)
    ) {
      evidence.push({ path: '(plan)', line: 0 });
      continue;
    }
    if (newFlags.includes(flagName)) {
      const callPattern = patternWithFlag(parsed.flagCheckCallPattern, flagName);
      let foundCall = false;
      for (const file of changedFiles) {
        if (fileReferencesFlag(file, callPattern)) {
          foundCall = true;
          break;
        }
      }
      if (!foundCall) {
        const firstDecl = collectDeclarationHits(diff, parsed).find(
          (hit) => hit.isNew && hit.name === flagName,
        );
        evidence.push({
          path: firstDecl?.path ?? changedFiles[0]?.path ?? '(diff)',
          line: firstDecl?.line ?? 0,
        });
      }
      for (const file of changedFiles) {
        if (!fileReferencesFlag(file, callPattern)) {
          const firstLine =
            file.hunks[0]?.lines.find((line) => line.kind === 'add') ?? file.hunks[0]?.lines[0];
          advisory.push({
            path: file.path,
            line: firstLine === undefined ? 0 : lineNumber(firstLine),
          });
        }
      }
    }
  }

  if (evidence.some((entry) => entry.path === '(plan)')) {
    return {
      check: 'flag-check-called',
      status: 'fail',
      message: 'The orchestration plan names a flag that the diff never declares or references.',
      evidence: sortEvidence(evidence.filter((entry) => entry.path !== '(plan)')),
    };
  }

  if (evidence.length > 0) {
    return {
      check: 'flag-check-called',
      status: 'fail',
      message:
        'No changed production file adds a flag check call for the new flag; unchanged files are listed as advisory evidence.',
      evidence: sortEvidence([...evidence, ...advisory]),
    };
  }

  return {
    check: 'flag-check-called',
    status: 'pass',
    message: 'Changed production paths call the flag check for each new flag.',
    evidence: sortEvidence(advisory),
  };
}

function checkTestsEnableFlag(
  diff: ParsedDiff,
  parsed: ParsedConfig,
  newFlags: readonly string[],
): FlagCheckResult {
  if (newFlags.length === 0) {
    return {
      check: 'tests-enable-flag',
      status: 'not_applicable',
      message: 'No new flag declarations in the diff.',
      evidence: [],
    };
  }
  const evidence: FlagCheckEvidence[] = [];
  const testFiles = changedTestFiles(diff, parsed);
  for (const flagName of newFlags) {
    const enablePattern = patternWithFlag(parsed.testEnablePattern, flagName);
    let enabled = false;
    for (const file of testFiles) {
      if (fileReferencesFlag(file, enablePattern)) {
        enabled = true;
        break;
      }
    }
    if (!enabled) {
      const decl = collectDeclarationHits(diff, parsed).find(
        (hit) => hit.isNew && hit.name === flagName,
      );
      evidence.push({
        path: decl?.path ?? testFiles[0]?.path ?? '(tests)',
        line: decl?.line ?? 0,
      });
    }
  }
  if (evidence.length > 0) {
    return {
      check: 'tests-enable-flag',
      status: 'fail',
      message: 'No changed test file enables the new flag on an added line.',
      evidence: sortEvidence(evidence),
    };
  }
  return {
    check: 'tests-enable-flag',
    status: 'pass',
    message: 'Changed tests enable each new flag explicitly.',
    evidence: [],
  };
}

function checkCleanupTicket(
  context: FlagCheckContext,
  parsed: ParsedConfig,
  newFlags: readonly string[],
): FlagCheckResult {
  const applies = newFlags.length > 0 || context.featureFlagPlan !== undefined;
  if (!applies) {
    return {
      check: 'cleanup-ticket',
      status: 'not_applicable',
      message: 'No feature-flag plan or new flag declarations in the diff.',
      evidence: [],
    };
  }

  const raw = context.featureFlagPlan?.cleanupTicket?.trim();
  const candidate = raw !== undefined && raw.length > 0 ? raw : undefined;
  let matched = false;
  if (candidate !== undefined && candidate !== 'to create') {
    matched = parsed.cleanupTicketPattern.test(candidate);
  }
  if (!matched && context.prBody !== undefined) {
    matched = parsed.cleanupTicketPattern.test(context.prBody);
  }

  if (!matched) {
    const message =
      candidate === undefined || candidate === 'to create'
        ? 'Cleanup ticket is missing or still marked to create.'
        : 'No cleanup ticket reference matches the required pattern.';
    return {
      check: 'cleanup-ticket',
      status: 'fail',
      message,
      evidence: [],
    };
  }

  return {
    check: 'cleanup-ticket',
    status: 'pass',
    message: 'A cleanup ticket reference is present.',
    evidence: [],
  };
}

function hasNewFlagDeclarations(diff: ParsedDiff, parsed: ParsedConfig): boolean {
  return collectNewFlagNames(collectDeclarationHits(diff, parsed)).length > 0;
}

/** Runs rollout-and-flag deterministic checks for the rollout-flags review dimension. */
export function runFlagChecks(
  diff: ParsedDiff,
  config: FlagCheckConfig | undefined,
  context: FlagCheckContext = {},
): FlagCheckReport {
  const parsed = compileConfig(config);
  if (parsed === null) {
    return {
      dimension: 'rollout-flags',
      results: unknownResults('Flag check configuration is missing or invalid.'),
    };
  }

  const newFlags = collectNewFlagNames(collectDeclarationHits(diff, parsed));
  const planAbsent = context.featureFlagPlan === undefined;
  const declarationsTouched = diff.files.some((file) =>
    touchesDeclarationPath(file, parsed.declarationPathGlob),
  );
  if (newFlags.length === 0 && planAbsent && !declarationsTouched) {
    return {
      dimension: 'rollout-flags',
      results: notApplicableResults(
        'The diff does not add flag declarations and no plan was supplied.',
      ),
    };
  }

  const results: FlagCheckResult[] = [
    checkDocComment(diff, parsed, newFlags),
    checkSorted(diff, parsed, newFlags),
    hasNewFlagDeclarations(diff, parsed) ||
    diff.files.some((file) => touchesDeclarationPath(file, parsed.declarationPathGlob))
      ? checkNotRenamed(diff, parsed)
      : {
          check: 'flag-not-renamed',
          status: 'not_applicable',
          message: 'The declaration registry file is unchanged.',
          evidence: [],
        },
    checkFlagCheckCalled(diff, parsed, newFlags, context),
    checkTestsEnableFlag(diff, parsed, newFlags),
    checkCleanupTicket(context, parsed, newFlags),
  ];

  return {
    dimension: 'rollout-flags',
    results,
  };
}
