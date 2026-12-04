// SPDX-License-Identifier: Apache-2.0
// Compiles the personal per-repository context shadow without touching any git worktree.

import { appError, err, estimateTokens, ok, slugify, type Result } from '@ambrosio/kernel';
import type { Classification } from '@ambrosio/schemas';

import { brainProvenanceLabel, type BrainScope, type OrgRole } from './okf-bundle-and-precedence';

export const REPO_SHADOW_FILES = [
  'AGENTS.md',
  'ROUTING.md',
  'TASKS.md',
  'SOURCES.md',
  'SCHEMA_MAP.md',
] as const;

export const HOT_HEADER_TOKEN_BUDGET = 1200;

const SLUG_PART = '[a-z0-9][a-z0-9-]{0,62}';
const WORKSPACE_SLUG = new RegExp(`^${SLUG_PART}$`);
const REPO_SLUG = new RegExp(`^${SLUG_PART}(?:__${SLUG_PART})?$`);

/** Workspace-relative directory (relative to the Ambrosio home) that holds a repo shadow. */
export function repoShadowRelativeDir(wsSlug: string, repoSlug: string): Result<string> {
  if (!WORKSPACE_SLUG.test(wsSlug)) {
    return err(appError('validation_failed', 'invalid workspace slug', { wsSlug }));
  }
  if (!REPO_SLUG.test(repoSlug)) {
    return err(appError('validation_failed', 'invalid repository slug', { repoSlug }));
  }
  return ok(`workspaces/${wsSlug}/repos/${repoSlug}/context`);
}

export interface ShadowUnit {
  readonly brainId: BrainScope;
  readonly unitKey: string;
  readonly rev: number;
  readonly tier: 'T1' | 'T2' | 'T3';
  readonly flavour: string;
  readonly orgRole?: OrgRole;
  readonly title: string;
  readonly statement: string;
  readonly valueScore: number;
  readonly classification: Classification;
  readonly anchoredRepo: string;
  readonly anchoredPaths: readonly string[];
  readonly adrNumber?: number;
  readonly schemaObject?: string;
}

export interface RepoContextShadow {
  readonly relativeDir: string;
  readonly files: ReadonlyMap<string, string>;
  readonly hotHeaderTokens: number;
  readonly overflowUnitKeys: readonly string[];
}

function compareText(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

function unitRef(unit: ShadowUnit): string {
  return `${unit.unitKey}@r${unit.rev}`;
}

function entryLine(unit: ShadowUnit): string {
  return `- ${unit.title}: ${unit.statement} ${brainProvenanceLabel(unit.brainId)} ${unitRef(unit)}`;
}

function routingLine(unit: ShadowUnit): string {
  const paths = unit.anchoredPaths.length === 0 ? '(repository)' : unit.anchoredPaths.join(', ');
  return `- ${paths} -> ${unit.title} ${brainProvenanceLabel(unit.brainId)} ${unitRef(unit)}`;
}

function renderHot(
  included: readonly ShadowUnit[],
  overflowCount: number,
): {
  agents: string;
  routing: string;
} {
  const agents = ['# Repository context', '', ...included.map(entryLine)].join('\n') + '\n';
  const routingLines = ['# Routing', '', ...included.map(routingLine)];
  if (overflowCount > 0) {
    routingLines.push('', `More units: SOURCES.md (${overflowCount})`);
  }
  return { agents, routing: routingLines.join('\n') + '\n' };
}

function hotTokens(hot: { agents: string; routing: string }): number {
  return estimateTokens(hot.agents) + estimateTokens(hot.routing);
}

function renderList(title: string, lines: readonly string[]): string {
  return [`# ${title}`, '', ...lines].join('\n') + '\n';
}

function assignAdrNumbers(units: readonly ShadowUnit[]): Map<string, number> {
  const used = new Set<number>();
  const assigned = new Map<string, number>();
  const pending: ShadowUnit[] = [];
  for (const unit of units) {
    const wanted = unit.adrNumber;
    if (
      wanted !== undefined &&
      Number.isInteger(wanted) &&
      wanted > 0 &&
      wanted < 10000 &&
      !used.has(wanted)
    ) {
      used.add(wanted);
      assigned.set(unit.unitKey, wanted);
    } else {
      pending.push(unit);
    }
  }
  let next = 1;
  for (const unit of pending) {
    while (used.has(next)) {
      next += 1;
    }
    used.add(next);
    assigned.set(unit.unitKey, next);
  }
  return assigned;
}

/** Compiles the shadow files for one repository; identical input gives identical bytes. */
export function compileRepoContextShadow(input: {
  readonly wsSlug: string;
  readonly repoSlug: string;
  readonly units: readonly ShadowUnit[];
}): Result<RepoContextShadow> {
  const dir = repoShadowRelativeDir(input.wsSlug, input.repoSlug);
  if (!dir.ok) {
    return dir;
  }
  const eligible = input.units
    .filter(
      (unit) =>
        (unit.tier === 'T1' || unit.tier === 'T2') &&
        unit.anchoredRepo === input.repoSlug &&
        unit.classification !== 'restricted',
    )
    .sort(
      (a, b) =>
        (a.tier === b.tier ? 0 : a.tier === 'T1' ? -1 : 1) ||
        b.valueScore - a.valueScore ||
        compareText(a.unitKey, b.unitKey) ||
        a.rev - b.rev,
    );

  const included: ShadowUnit[] = [];
  for (let index = 0; index < eligible.length; index += 1) {
    const unit = eligible[index];
    if (unit === undefined) {
      break;
    }
    const remaining = eligible.length - index - 1;
    const candidate = renderHot([...included, unit], remaining);
    if (hotTokens(candidate) > HOT_HEADER_TOKEN_BUDGET) {
      break;
    }
    included.push(unit);
  }
  const overflow = eligible.slice(included.length);
  const hot = renderHot(included, overflow.length);

  const files = new Map<string, string>();
  files.set('AGENTS.md', hot.agents);
  files.set('ROUTING.md', hot.routing);
  files.set(
    'TASKS.md',
    renderList('Open questions', eligible.filter((u) => u.flavour === 'question').map(entryLine)),
  );
  files.set('SOURCES.md', renderList('Further units', overflow.map(entryLine)));
  files.set(
    'SCHEMA_MAP.md',
    renderList(
      'Schema map',
      eligible
        .filter((u) => u.schemaObject !== undefined)
        .sort(
          (a, b) =>
            compareText(a.schemaObject ?? '', b.schemaObject ?? '') ||
            compareText(a.unitKey, b.unitKey),
        )
        .map(
          (u) =>
            `- ${u.schemaObject ?? ''}: ${u.statement} ${brainProvenanceLabel(u.brainId)} ${unitRef(u)}`,
        ),
    ),
  );
  const decisions = eligible.filter((u) => u.flavour === 'decision');
  const numbers = assignAdrNumbers(decisions);
  for (const unit of decisions) {
    const number = String(numbers.get(unit.unitKey) ?? 0).padStart(4, '0');
    const slug = slugify(unit.title) || 'decision';
    files.set(
      `ADR/${number}-${slug}.md`,
      [
        `# ${unit.title}`,
        '',
        unit.statement,
        '',
        `${brainProvenanceLabel(unit.brainId)} ${unitRef(unit)}`,
      ].join('\n') + '\n',
    );
  }
  return ok({
    relativeDir: dir.value,
    files,
    hotHeaderTokens: hotTokens(hot),
    overflowUnitKeys: overflow.map((unit) => unit.unitKey),
  });
}

function fenceFor(text: string): string {
  let longest = 0;
  for (const run of text.match(/`+/g) ?? []) {
    longest = Math.max(longest, run.length);
  }
  return '`'.repeat(Math.max(3, longest + 1));
}

/** Tracked repository policy comes first, fenced as data, then the personal shadow. */
export function composeRepoContext(input: {
  readonly tracked?: { readonly fileName: 'AGENTS.md' | 'CLAUDE.md'; readonly text: string };
  readonly shadowAgents: string;
}): string {
  const blocks: string[] = [];
  if (input.tracked !== undefined) {
    const fence = fenceFor(input.tracked.text);
    blocks.push(
      `[TRACKED REPO POLICY]\n${input.tracked.fileName}\n${fence}text\n${input.tracked.text}\n${fence}`,
    );
  }
  blocks.push(`[PERSONAL REPO SHADOW]\n${input.shadowAgents}`);
  return blocks.join('\n\n');
}

export interface PorcelainEntry {
  readonly status: string;
  readonly path: string;
  readonly originalPath?: string;
}

function unquotePath(raw: string): string {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === 'string') {
        return parsed;
      }
    } catch {
      return raw;
    }
  }
  return raw;
}

const PORCELAIN_STATUS = /^[ MTADRCU?!]{2}$/;

/** Parses `git status --porcelain --ignored` output. */
export function parsePorcelainIgnored(text: string): Result<readonly PorcelainEntry[]> {
  const entries: PorcelainEntry[] = [];
  for (const line of text.split('\n')) {
    if (line === '') {
      continue;
    }
    const status = line.slice(0, 2);
    const rest = line.slice(3);
    if (
      line.length < 4 ||
      line[2] !== ' ' ||
      !PORCELAIN_STATUS.test(status) ||
      rest.trim() === ''
    ) {
      return err(appError('validation_failed', 'malformed porcelain line', { line }));
    }
    const arrow = rest.indexOf(' -> ');
    if (arrow >= 0 && (status.includes('R') || status.includes('C'))) {
      entries.push({
        status,
        originalPath: unquotePath(rest.slice(0, arrow)),
        path: unquotePath(rest.slice(arrow + 4)),
      });
    } else {
      entries.push({ status, path: unquotePath(rest) });
    }
  }
  return ok(entries);
}

/** The worktree must hold no entry after the shadow work that it did not hold before. */
export function verifyShadowCleanWorktree(
  before: readonly PorcelainEntry[],
  after: readonly PorcelainEntry[],
): Result<void> {
  const known = new Set(before.map((entry) => entry.path));
  const offending = after
    .filter((entry) => !known.has(entry.path))
    .map((entry) => entry.path)
    .sort(compareText);
  if (offending.length > 0) {
    return err(
      appError('invariant_violated', 'shadow work changed the git worktree', { paths: offending }),
    );
  }
  return ok(undefined);
}

export type ShadowRecompileEvent =
  | {
      readonly kind: 'changeset_published';
      readonly unitKeys: readonly string[];
      readonly tiers: readonly ('T1' | 'T2' | 'T3')[];
    }
  | { readonly kind: 't3_retired'; readonly unitKey: string };

/** True when a published change or retirement touches a unit anchored to the repository. */
export function shouldRecompileShadow(
  event: ShadowRecompileEvent,
  anchoredUnitKeys: readonly string[],
): boolean {
  const anchored: ReadonlySet<string> = new Set(anchoredUnitKeys);
  switch (event.kind) {
    case 'changeset_published':
      return (
        event.tiers.some((tier) => tier === 'T1' || tier === 'T2') &&
        event.unitKeys.some((key) => anchored.has(key))
      );
    case 't3_retired':
      return anchored.has(event.unitKey);
  }
}
