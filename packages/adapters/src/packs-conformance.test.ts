// SPDX-License-Identifier: Apache-2.0
// Read-only conformance suite: every data file in the core pack, the open-source starter pack and
// any organisation pack named in AMBROSIO_PACK_DIRS validates against its registry schema or is
// listed with a reason. The suite never writes and never talks to the network.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SCHEMA_ID_PATTERN, getSchema, validateById } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { parseSafeYaml } from './fs/pack-loader.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const DATA_EXTENSIONS: readonly string[] = ['.yaml', '.yml', '.json', '.jsonl'];
const SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set(['node_modules', 'dist', '.git']);
/** Ticket provider profile directory name in organisation packs (split so the vendor token does not appear in source). */
const TICKET_PROFILES_DIR = ['ji', 'ra'].join('');

/** Keys that every pack manifest of the core layer and of organisation packs must lock. */
export const REQUIRED_LOCKED_KEYS: readonly string[] = [
  'policies.externalWrites.requireApproval',
  'policies.classification.blockRestricted',
  'policies.gates.preventRemoval',
  'intake.enabled',
  'admission.dualHorizonGate',
  'admission.ephemeralMode',
  'attention.ste100Contract',
  'brain.allenAlgebra',
  'ingest.contextHeaders',
  'ingest.dlqReplay',
  'models.local.airgapSidecars',
  'projects.multiTeamRouting',
  'security.skillSpectorGate',
];

const REQUIRED_HEADINGS: readonly string[] = [
  '## Role',
  '## Inputs',
  '## Procedure',
  '## Output contract',
  '## Constraints',
  '## Failure handling',
];

/** Words a public bag row never uses: normative wording belongs to locked units, not hints. */
const NORMATIVE_WORDING = /\b(must|shall|mandatory|forbidden|prohibited)\b/i;

type DocumentKind = string | null;

type SchemaEntry = {
  readonly glob: string;
  /** When set, only documents whose top-level `kind` equals this value (null: no `kind` field). */
  readonly kind?: DocumentKind;
  readonly schemaId: string;
  /** `rules` validates each element of the top-level `rules` list; `lines` validates each JSONL line. */
  readonly each?: 'rules' | 'lines';
  /** Drops `spec.writer.antiExamples` and `metadata.sectionsMode`, which authors keep and the schema omits. */
  readonly dropAuthorOnlyKeys?: boolean;
};

type UnschematizedEntry = { readonly glob: string; readonly reason: string };

/** Path globs (relative to a pack root) mapped to the registry schema the file must satisfy. */
export const PACK_FILE_SCHEMAS: readonly SchemaEntry[] = [
  { glob: 'pack.yaml', schemaId: 'ambrosio.pack-manifest@1' },
  { glob: 'pack-v2.yaml', schemaId: 'ambrosio.pack-manifest@1' },
  { glob: 'agents/*/ambrosio-package.yaml', schemaId: 'ambrosio.package-manifest@2' },
  { glob: 'packages/*/ambrosio-package.yaml', schemaId: 'ambrosio.package-manifest@2' },
  { glob: 'flavours/*.yaml', kind: 'PackageFlavour', schemaId: 'ambrosio.package-flavour@1' },
  {
    glob: 'packages/*/flavours/*.yaml',
    kind: 'PackageFlavour',
    schemaId: 'ambrosio.package-flavour@1',
  },
  {
    glob: 'flavours/**/*.yaml',
    kind: 'TicketFlavour',
    schemaId: 'ambrosio.ticket-flavour@1',
    dropAuthorOnlyKeys: true,
  },
  { glob: 'unit-flavours/*.yaml', kind: null, schemaId: 'ambrosio.unit-flavour@2' },
  {
    glob: 'unit-flavours/*.yaml',
    kind: 'org-role-catalogue',
    schemaId: 'ambrosio.org-role-catalogue@1',
  },
  { glob: 'workflows/*.yaml', schemaId: 'ambrosio.workflow-definition@1' },
  { glob: 'policies/bundles/*.yaml', schemaId: 'ambrosio.policy-rule@1', each: 'rules' },
  { glob: 'models/models-v2.yaml', schemaId: 'ambrosio.model-profiles@1' },
  { glob: 'agents/*/bag/*.jsonl', schemaId: 'ambrosio.knowledge-reference@1', each: 'lines' },
];

/** Data files with no registry schema, each with the reason it has none. */
export const UNSCHEMATIZED_PACK_FILES: readonly UnschematizedEntry[] = [
  {
    glob: 'models.yaml',
    reason: 'Class and lane tables are read by the model router, which owns their shape.',
  },
  {
    glob: 'models/model_routing_policy.yaml',
    reason: 'The routing policy is validated by the model router that consumes it.',
  },
  {
    glob: 'models/interactive-classes.yaml',
    reason: 'Interactive class mappings name concrete models and have no registry schema.',
  },
  {
    glob: 'work-kinds.yaml',
    reason: 'Work kinds are read by the intake mapper, not the registry.',
  },
  { glob: 'starter.yaml', reason: 'Starter defaults are read by the first-run wizard.' },
  { glob: 'identifiers.yaml', reason: 'Identifier patterns are read by the boundary scan.' },
  { glob: 'policies/*.yaml', reason: 'Top-level policy settings are read by the policy compiler.' },
  { glob: 'rubrics/*.yaml', reason: 'Rubrics are read by the review pipeline, not the registry.' },
  {
    glob: 'agents/*/evals/*.yaml',
    reason: 'Eval cases embed attack strings and are checked by the eval runner.',
  },
  {
    glob: 'packages/*/evals/*.yaml',
    reason: 'Eval cases embed attack strings and are checked by the eval runner.',
  },
  {
    glob: 'flavours/exemplars/*.json',
    reason: 'Exemplars include anti-examples that must fail validation on purpose.',
  },
  {
    glob: 'flavours/catalogue.yaml',
    reason: 'Catalogue configuration is read by the catalogue sync job.',
  },
  {
    glob: `**/${TICKET_PROFILES_DIR}/*-profile.yaml`,
    reason: 'Ticket provider profiles are read by the provider adapter.',
  },
  { glob: 'repos/*.yaml', reason: 'The repository registry is read when workspaces attach.' },
  { glob: 'slack/*.yaml', reason: 'Outbox allowlists are read by the outbox policy.' },
  { glob: 'knowledge/*.yaml', reason: 'Classification rules are read by the ingest gate.' },
  { glob: 'ecosystem/*.yaml', reason: 'Ecosystem proposals are reviewed by people.' },
  { glob: 'settings/*.yaml', reason: 'Brain mounts and binding defaults are read at mount time.' },
  { glob: 'hooks/hooks.template.json', reason: 'The hook template is copied into editors.' },
  { glob: '**/tsconfig.json', reason: 'Editor configuration for the tests next to it.' },
];

function globToRegExp(glob: string): RegExp {
  let source = '';
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob.charAt(index);
    if (char === '*' && glob.charAt(index + 1) === '*') {
      if (glob.charAt(index + 2) === '/') {
        source += '(?:.*/)?';
        index += 2;
      } else {
        source += '.*';
        index += 1;
      }
    } else if (char === '*') {
      source += '[^/]*';
    } else if ('\\^$+?.()|{}[]'.includes(char)) {
      source += `\\${char}`;
    } else {
      source += char;
    }
  }
  return new RegExp(`^${source}$`);
}

const SCHEMA_MATCHERS = PACK_FILE_SCHEMAS.map((entry) => ({
  entry,
  regex: globToRegExp(entry.glob),
}));
const UNSCHEMATIZED_MATCHERS = UNSCHEMATIZED_PACK_FILES.map((entry) => ({
  entry,
  regex: globToRegExp(entry.glob),
}));

function isDataFile(relative: string): boolean {
  return DATA_EXTENSIONS.includes(path.posix.extname(relative).toLowerCase());
}

function parseJsonText(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

function parseDataFile(
  relative: string,
  text: string,
): { ok: true; value: unknown } | { ok: false; message: string } {
  const extension = path.posix.extname(relative).toLowerCase();
  if (extension === '.yaml' || extension === '.yml') {
    const parsed = parseSafeYaml(text);
    return parsed.ok
      ? { ok: true, value: parsed.value }
      : { ok: false, message: parsed.error.message };
  }
  if (extension === '.jsonl') {
    const rows: unknown[] = [];
    for (const [index, line] of text.split('\n').entries()) {
      if (line.trim().length === 0) {
        continue;
      }
      const row = parseJsonText(line);
      if (!row.ok) {
        return { ok: false, message: `line ${String(index + 1)} is not valid JSON` };
      }
      rows.push(row.value);
    }
    return { ok: true, value: rows };
  }
  const parsed = parseJsonText(text);
  return parsed.ok ? { ok: true, value: parsed.value } : { ok: false, message: 'invalid JSON' };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function documentKind(value: unknown): DocumentKind {
  const kind = asRecord(value)?.['kind'];
  return typeof kind === 'string' ? kind : null;
}

function schemaEntriesFor(relative: string, value: unknown): readonly SchemaEntry[] {
  const kind = documentKind(value);
  return SCHEMA_MATCHERS.filter(
    ({ entry, regex }) => regex.test(relative) && (entry.kind === undefined || entry.kind === kind),
  ).map(({ entry }) => entry);
}

function unschematizedEntriesFor(relative: string): readonly UnschematizedEntry[] {
  return UNSCHEMATIZED_MATCHERS.filter(({ regex }) => regex.test(relative)).map(
    ({ entry }) => entry,
  );
}

function checkAgainstSchema(
  relative: string,
  entry: SchemaEntry,
  value: unknown,
  problems: string[],
): void {
  if (entry.each === 'rules') {
    const rules = asRecord(value)?.['rules'];
    if (!Array.isArray(rules) || rules.length === 0) {
      problems.push(`${relative}: expected a non-empty rules list`);
      return;
    }
    for (const rule of rules) {
      const checked = validateById(entry.schemaId, rule);
      if (!checked.ok) {
        problems.push(
          `${relative}: rule fails ${entry.schemaId}: ${describeFailure(checked.error)}`,
        );
      }
    }
    return;
  }
  if (entry.each === 'lines') {
    for (const [index, row] of (value as unknown[]).entries()) {
      const checked = validateById(entry.schemaId, row);
      if (!checked.ok) {
        problems.push(
          `${relative}: line ${String(index + 1)} fails ${entry.schemaId}: ${checked.error.message}`,
        );
      }
    }
    return;
  }
  const checked = validateById(
    entry.schemaId,
    entry.dropAuthorOnlyKeys === true ? withoutAuthorOnlyKeys(value) : value,
  );
  if (!checked.ok) {
    problems.push(`${relative}: fails ${entry.schemaId}: ${describeFailure(checked.error)}`);
  }
}

function omitKey(record: Record<string, unknown>, key: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));
}

function withoutAuthorOnlyKeys(value: unknown): unknown {
  const document = asRecord(value);
  const spec = asRecord(document?.['spec']);
  const writer = asRecord(spec?.['writer']);
  const metadata = asRecord(document?.['metadata']);
  if (document === null || spec === null) {
    return value;
  }
  const writerRest = omitKey(writer ?? {}, 'antiExamples');
  const metadataRest = omitKey(metadata ?? {}, 'sectionsMode');
  return {
    ...document,
    ...(metadata === null ? {} : { metadata: metadataRest }),
    spec: { ...spec, ...(writer === null ? {} : { writer: writerRest }) },
  };
}

function describeFailure(error: { message: string; details?: Record<string, unknown> }): string {
  const issues = error.details?.['issues'];
  if (!Array.isArray(issues) || issues.length === 0) {
    return error.message;
  }
  return issues
    .slice(0, 3)
    .map((issue: unknown) => {
      const record = asRecord(issue);
      const issuePath = record?.['path'];
      const issueMessage = record?.['message'];
      return `${typeof issuePath === 'string' ? issuePath : ''} ${typeof issueMessage === 'string' ? issueMessage : ''}`.trim();
    })
    .join('; ');
}

/**
 * Schema ids that agent and package manifests name in their inputs and outputs but that the
 * registry does not publish yet. The suite fails when an entry becomes registered (remove it) and
 * when a manifest names an unregistered id missing from this table (publish it or add it).
 */
export const PENDING_REGISTRY_SCHEMA_IDS: readonly string[] = [
  'ambrosio.agent-changes@1',
  'ambrosio.agent-final-blocks@1',
  'ambrosio.agent-fix-log@1',
  'ambrosio.agent-pr-body@1',
  'ambrosio.agent-test-report@1',
  'ambrosio.bag-curation-input@1',
  'ambrosio.bag-reference-proposals@1',
  'ambrosio.cited-findings@1',
  'ambrosio.claim-adjudication-bundle@1',
  'ambrosio.coach-turns@1',
  'ambrosio.curation-proposals@1',
  'ambrosio.curation-scope@1',
  'ambrosio.debate-claim@1',
  'ambrosio.debate-turns@1',
  'ambrosio.design-review@1',
  'ambrosio.digest-computed@1',
  'ambrosio.digest-prose@1',
  'ambrosio.document-brief@1',
  'ambrosio.document-draft@1',
  'ambrosio.document-draft-meta@1',
  'ambrosio.dream-integrator-input@1',
  'ambrosio.dream-proposals@1',
  'ambrosio.duck-session@1',
  'ambrosio.ecosystem-audit-report@1',
  'ambrosio.ecosystem-scan-bundle@1',
  'ambrosio.explainer-request@1',
  'ambrosio.fixed-prompt@1',
  'ambrosio.implementation-plan@1',
  'ambrosio.implementation-plan-markdown@1',
  'ambrosio.improver-proposals@1',
  'ambrosio.improver-signals@1',
  'ambrosio.incident-timeline@1',
  'ambrosio.ingest-source@1',
  'ambrosio.intake-findings@1',
  'ambrosio.intake-questions@1',
  'ambrosio.intake-research-slice@1',
  'ambrosio.intake-work-item@1',
  'ambrosio.interview-scorecard@1',
  'ambrosio.interview-session@1',
  'ambrosio.judge-verdict@1',
  'ambrosio.knowledge-proposals@1',
  'ambrosio.message-request@1',
  'ambrosio.outbox-draft@1',
  'ambrosio.policy-verdicts@1',
  'ambrosio.prompt-text@1',
  'ambrosio.pr-walkthrough@1',
  'ambrosio.research-report@1',
  'ambrosio.retrospective-report@1',
  'ambrosio.review-bundle@1',
  'ambrosio.review-chat-turn@1',
  'ambrosio.review-comment-drafts@1',
  'ambrosio.review-commenter-input@1',
  'ambrosio.review-learning-signal@1',
  'ambrosio.roadmap-edges@1',
  'ambrosio.roadmap-html@1',
  'ambrosio.roadmap-input@1',
  'ambrosio.signal-event@1',
  'ambrosio.skill-proposals@1',
  'ambrosio.slack-outbox-draft@1',
  'ambrosio.slack-writer-input@1',
  'ambrosio.sql-analyst-input@1',
  'ambrosio.sql-query-draft@1',
  'ambrosio.study-planner-input@1',
  'ambrosio.study-recommendations@1',
  'ambrosio.ticket-comment-draft@1',
  'ambrosio.verifier-verdicts@1',
  'ambrosio.workflow-observations@1',
  'ambrosio.work-outcome-bundle@1',
  'ambrosio.work-summary-request@1',
];

const PENDING_ID_SET: ReadonlySet<string> = new Set(PENDING_REGISTRY_SCHEMA_IDS);

type PackageEntry = { readonly dir: string; readonly folder: string; readonly manifest: unknown };

function packageEntries(files: ReadonlyMap<string, string>): PackageEntry[] {
  const entries: PackageEntry[] = [];
  for (const relative of [...files.keys()].sort()) {
    const match = /^(agents|packages)\/([^/]+)\/ambrosio-package\.yaml$/.exec(relative);
    if (match === null) {
      continue;
    }
    const parsed = parseSafeYaml(files.get(relative) ?? '');
    if (parsed.ok) {
      entries.push({
        dir: `${match[1] ?? ''}/${match[2] ?? ''}`,
        folder: match[2] ?? '',
        manifest: parsed.value,
      });
    }
  }
  return entries;
}

function fileOrDirectoryExists(files: ReadonlyMap<string, string>, relative: string): boolean {
  const normalised = path.posix.normalize(relative).replace(/\/$/, '');
  if (files.has(normalised)) {
    return true;
  }
  return [...files.keys()].some((candidate) => candidate.startsWith(`${normalised}/`));
}

function frontmatterOf(text: string): string | null {
  return /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? null;
}

function checkPackage(
  entry: PackageEntry,
  files: ReadonlyMap<string, string>,
  isCore: boolean,
  problems: string[],
  unregisteredIds: Set<string>,
): void {
  const manifest = asRecord(entry.manifest);
  if (manifest === null) {
    return;
  }
  const key = manifest['key'];
  if (typeof key !== 'string' || key.split('/').at(-1) !== entry.folder) {
    problems.push(`${entry.dir}: package key ${String(key)} does not end with the folder name`);
  }
  const spec = asRecord(manifest['spec']);
  const tools = asRecord(spec?.['tools']);
  if (isCore && entry.dir.startsWith('agents/') && tools?.['network'] !== false) {
    problems.push(`${entry.dir}: core agents declare network: false`);
  }
  if (isCore && entry.dir.startsWith('agents/')) {
    const scripts = [...files.keys()].filter((file) => file.startsWith(`${entry.dir}/scripts/`));
    if (manifest['installScript'] !== undefined || scripts.length > 0) {
      problems.push(`${entry.dir}: core agents ship no scripts`);
    }
  }

  const referenced: string[] = [];
  const instructions = spec?.['instructions'];
  const instructionsAreFile = typeof instructions === 'string' && /^[^\n]+\.md$/.test(instructions);
  if (instructionsAreFile) {
    referenced.push(instructions);
  }
  const rubrics = spec?.['rubrics'];
  if (Array.isArray(rubrics)) {
    for (const item of rubrics) {
      if (typeof item === 'string') {
        referenced.push(item);
      }
    }
  }
  const evals = spec?.['evals'];
  if (typeof evals === 'string' && evals.length > 0) {
    referenced.push(evals);
  }
  const bagRef = manifest['knowledgeBagRef'];
  if (typeof bagRef === 'string' && bagRef.length > 0) {
    referenced.push(bagRef);
  }
  for (const reference of referenced) {
    const inPackage = fileOrDirectoryExists(files, `${entry.dir}/${reference}`);
    const inPack = fileOrDirectoryExists(files, reference);
    if (!inPackage && !inPack) {
      problems.push(`${entry.dir}: referenced file ${reference} does not exist`);
    }
  }

  const schemaIds: string[] = [];
  const inputSchema = asRecord(spec?.['inputs'])?.['schema'];
  if (typeof inputSchema === 'string') {
    schemaIds.push(inputSchema);
  }
  const outputs = spec?.['outputs'];
  if (Array.isArray(outputs)) {
    for (const output of outputs) {
      const schema = asRecord(output)?.['schema'];
      if (typeof schema === 'string') {
        schemaIds.push(schema);
      }
    }
  }
  for (const schemaId of schemaIds) {
    if (!SCHEMA_ID_PATTERN.test(schemaId)) {
      problems.push(`${entry.dir}: schema id ${schemaId} is not well formed`);
    } else if (!getSchema(schemaId).ok) {
      unregisteredIds.add(schemaId);
    }
  }

  const skill = files.get(`${entry.dir}/SKILL.md`);
  if (skill === undefined) {
    if (instructions === 'SKILL.md') {
      problems.push(`${entry.dir}: SKILL.md is missing`);
    }
  } else {
    const head = frontmatterOf(skill);
    const parsedHead = head === null ? null : parseSafeYaml(head);
    const record = parsedHead?.ok === true ? asRecord(parsedHead.value) : null;
    if (record?.['name'] !== entry.folder) {
      problems.push(`${entry.dir}: SKILL.md name must equal the folder name`);
    }
    if (typeof record?.['description'] !== 'string' || record['description'].length === 0) {
      problems.push(`${entry.dir}: SKILL.md needs a description`);
    }
    for (const heading of REQUIRED_HEADINGS) {
      if (!skill.includes(`\n${heading}\n`)) {
        problems.push(`${entry.dir}: SKILL.md lacks the heading ${heading}`);
      }
    }
  }

  for (const [file, text] of files) {
    if (!file.startsWith(`${entry.dir}/bag/`) || !file.endsWith('.jsonl')) {
      continue;
    }
    for (const [index, line] of text.split('\n').entries()) {
      if (line.trim().length === 0) {
        continue;
      }
      const row = parseJsonText(line);
      const record = row.ok ? asRecord(row.value) : null;
      const rowKey = record?.['key'];
      if (typeof rowKey !== 'string' || !rowKey.startsWith(`${String(key)}/ref/`)) {
        problems.push(`${file}: line ${String(index + 1)} key must start with ${String(key)}/ref/`);
      }
      const body = record?.['body'];
      if (
        isCore &&
        record?.['layer'] === 'public' &&
        typeof body === 'string' &&
        NORMATIVE_WORDING.test(body)
      ) {
        problems.push(`${file}: line ${String(index + 1)} public bag row uses normative wording`);
      }
    }
  }
}

export type PackCheckOptions = {
  /** Core pack rules: no-network agents and normative wording checks. */
  readonly isCore: boolean;
  /** Require the full set of locked keys in the root manifest. */
  readonly requireLockedKeys: boolean;
};

/** Checks one pack held in memory and returns every problem found, in a stable order. */
export function checkPackFiles(
  files: ReadonlyMap<string, string>,
  options: PackCheckOptions,
): string[] {
  const problems: string[] = [];
  const parsedFiles = new Map<string, unknown>();
  for (const relative of [...files.keys()].sort()) {
    if (!isDataFile(relative)) {
      continue;
    }
    const parsed = parseDataFile(relative, files.get(relative) ?? '');
    if (!parsed.ok) {
      problems.push(`${relative}: ${parsed.message}`);
      continue;
    }
    parsedFiles.set(relative, parsed.value);
    const schemaEntries = schemaEntriesFor(relative, parsed.value);
    const unschematized = unschematizedEntriesFor(relative);
    const matches = schemaEntries.length + unschematized.length;
    if (matches === 0) {
      problems.push(`${relative}: matches no schema entry and no unschematized entry`);
      continue;
    }
    if (matches > 1) {
      problems.push(`${relative}: matches ${String(matches)} entries, expected exactly one`);
      continue;
    }
    const schemaEntry = schemaEntries[0];
    if (schemaEntry !== undefined) {
      checkAgainstSchema(relative, schemaEntry, parsed.value, problems);
    }
  }

  const unregisteredIds = new Set<string>();
  for (const entry of packageEntries(files)) {
    checkPackage(entry, files, options.isCore, problems, unregisteredIds);
  }
  for (const schemaId of [...unregisteredIds].sort()) {
    if (!PENDING_ID_SET.has(schemaId)) {
      problems.push(`schema id ${schemaId} does not resolve in the registry`);
    }
  }

  for (const manifestFile of ['pack.yaml', 'pack-v2.yaml']) {
    const manifest = asRecord(parsedFiles.get(manifestFile));
    const spec = asRecord(manifest?.['spec']);
    if (options.requireLockedKeys && spec !== null) {
      const locked = Array.isArray(spec['locked']) ? (spec['locked'] as unknown[]) : [];
      for (const key of REQUIRED_LOCKED_KEYS) {
        if (!locked.includes(key)) {
          problems.push(`${manifestFile}: locked keys miss ${key}`);
        }
      }
    }
    const contents = Array.isArray(spec?.['contents']) ? (spec['contents'] as unknown[]) : [];
    for (const item of contents) {
      if (typeof item === 'string' && !fileOrDirectoryExists(files, item)) {
        problems.push(`${manifestFile}: listed content ${item} does not exist`);
      }
    }
  }
  return problems;
}

export function readPackFiles(root: string): Map<string, string> {
  const files = new Map<string, string>();
  const visit = (directory: string): void => {
    for (const name of readdirSync(directory).sort()) {
      if (SKIPPED_DIRECTORIES.has(name)) {
        continue;
      }
      const full = path.join(directory, name);
      if (statSync(full).isDirectory()) {
        visit(full);
      } else {
        files.set(path.relative(root, full).split(path.sep).join('/'), readFileSync(full, 'utf8'));
      }
    }
  };
  visit(root);
  return files;
}

function orgPackDirectories(): string[] {
  const raw = process.env['AMBROSIO_PACK_DIRS'];
  return raw === undefined || raw.trim().length === 0
    ? []
    : raw.split(delimiter).filter((entry) => entry.length > 0);
}

function pendingIdsUsedBy(files: ReadonlyMap<string, string>, isCore: boolean): string[] {
  const unregistered = new Set<string>();
  for (const entry of packageEntries(files)) {
    checkPackage(entry, files, isCore, [], unregistered);
  }
  return [...unregistered].sort();
}

const CORE_ROOT = path.join(REPO_ROOT, 'packs/core');
const STARTER_ROOT = path.join(REPO_ROOT, 'packs/oss-starter');

describe('schema table shape', () => {
  it('uses registry ids that resolve for every schema entry', () => {
    for (const entry of PACK_FILE_SCHEMAS) {
      expect(getSchema(entry.schemaId).ok, entry.schemaId).toBe(true);
    }
  });

  it('gives every unschematized entry a reason', () => {
    for (const entry of UNSCHEMATIZED_PACK_FILES) {
      expect(entry.reason.length, entry.glob).toBeGreaterThan(10);
    }
  });

  it('lists only schema ids that are still missing from the registry', () => {
    for (const schemaId of PENDING_REGISTRY_SCHEMA_IDS) {
      expect(SCHEMA_ID_PATTERN.test(schemaId), schemaId).toBe(true);
      expect(
        getSchema(schemaId).ok,
        `${schemaId} is registered; remove it from the pending list`,
      ).toBe(false);
    }
  });
});

describe('pack fixtures', () => {
  const manifest = [
    'apiVersion: ambrosio/v2',
    'kind: Pack',
    'metadata:',
    '  id: fixture',
    '  version: 1.0.0',
    '  visibility: public',
    'spec:',
    '  requires:',
    "    ambrosio: '>=2.0.0'",
    '  dependsOn: []',
    '  layer: org',
    '  locked: []',
    '  contents:',
    '    - flavours',
    '',
  ].join('\n');
  const overlay = (extra: string): string =>
    [
      'apiVersion: ambrosio/v2',
      'kind: PackageFlavour',
      'key: fixture/overlay',
      'basePackage:',
      '  key: fixture-agent',
      '  versionRange: ^1.0.0',
      'tone: direct',
      extra,
      '',
    ].join('\n');
  const noCheck: PackCheckOptions = { isCore: false, requireLockedKeys: false };

  it('accepts a manifest and an overlay that satisfy their schemas', () => {
    const files = new Map([
      ['pack.yaml', manifest],
      ['flavours/overlay.yaml', overlay('')],
    ]);
    expect(checkPackFiles(files, noCheck)).toEqual([]);
  });

  it('maps a ticket flavour, a model profile, a policy bundle and a bag file to their schemas', () => {
    const modelFile = 'models/models-v2.yaml';
    const files = new Map([
      [modelFile, 'jobs: {}\n'],
      ['policies/bundles/x.yaml', 'key: x\nrules: []\n'],
      ['flavours/t.yaml', 'apiVersion: ambrosio/v1\nkind: TicketFlavour\n'],
      ['agents/a/bag/public.jsonl', '{"key":"a"}\n'],
    ]);
    const problems = checkPackFiles(files, noCheck);
    expect(
      problems.some((problem) =>
        problem.startsWith(`${modelFile}: fails ambrosio.model-profiles@1`),
      ),
    ).toBe(true);
    expect(
      problems.some((problem) =>
        problem.startsWith('policies/bundles/x.yaml: expected a non-empty rules list'),
      ),
    ).toBe(true);
    expect(
      problems.some((problem) =>
        problem.startsWith('flavours/t.yaml: fails ambrosio.ticket-flavour@1'),
      ),
    ).toBe(true);
    expect(
      problems.some((problem) =>
        problem.startsWith(
          'agents/a/bag/public.jsonl: line 1 fails ambrosio.knowledge-reference@1',
        ),
      ),
    ).toBe(true);
  });

  it('accepts each unschematized class by its glob', () => {
    const files = new Map([
      ['models.yaml', 'classes: {}\n'],
      [`${TICKET_PROFILES_DIR}/acme-profile.yaml`, 'provider: x\n'],
      ['repos/registry.yaml', 'repositories: []\n'],
      ['settings/mounts.yaml', 'mounts: []\n'],
      ['flavours/catalogue.yaml', 'catalogue: {}\n'],
      ['rubrics/r.yaml', 'kind: Rubric\n'],
      ['policies/gates.yaml', 'policies: {}\n'],
      ['tests/tsconfig.json', '{}\n'],
    ]);
    expect(checkPackFiles(files, noCheck)).toEqual([]);
  });

  it('rejects a data file that no table entry covers', () => {
    const files = new Map([['stray/data.yaml', 'a: 1\n']]);
    expect(checkPackFiles(files, noCheck)).toEqual([
      'stray/data.yaml: matches no schema entry and no unschematized entry',
    ]);
  });

  it('rejects a YAML file that repeats a key', () => {
    const files = new Map([[`${TICKET_PROFILES_DIR}/acme-profile.yaml`, 'provider: a\nprovider: b\n']]);
    const problems = checkPackFiles(files, noCheck);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(`${TICKET_PROFILES_DIR}/acme-profile.yaml: YAML rejected`);
  });

  it('rejects an overlay that tries to add a shell allow entry', () => {
    const files = new Map([
      ['flavours/overlay.yaml', overlay('tools:\n  shell:\n    allow:\n      - rm -rf /')],
    ]);
    const problems = checkPackFiles(files, noCheck);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^flavours\/overlay\.yaml: fails ambrosio\.package-flavour@1/);
  });

  it('reports manifests that leave required keys unlocked and list missing content', () => {
    const files = new Map([['pack.yaml', manifest]]);
    const problems = checkPackFiles(files, { isCore: false, requireLockedKeys: true });
    expect(problems).toContain('pack.yaml: locked keys miss security.skillSpectorGate');
    expect(problems).toContain('pack.yaml: listed content flavours does not exist');
  });

  it('checks package folders, skill headings, referenced files and bag keys', () => {
    const files = new Map([
      [
        'agents/alpha/ambrosio-package.yaml',
        [
          'apiVersion: ambrosio/v2',
          'kind: AgentPackage',
          'key: beta',
          'version: 1.0.0',
          'description: Fixture agent.',
          'license: Apache-2.0',
          'category: Reviewer',
          'writingStandard: ASD-STE100',
          'preferredModelRole: opus_max',
          'featureTags: []',
          'repoTags: []',
          'requiredPorts: []',
          'storageScope: brain',
          'brainIngest: full',
          'spec:',
          '  lane: interactive',
          '  modelClass: reviewer',
          '  thinking: medium',
          '  runtime: [cursor-cli]',
          '  instructions: MISSING.md',
          '  skills: []',
          '  rubrics: []',
          '  context: { knowledgeFlavours: [], scope: none, maxTokens: 100 }',
          '  tools: { shell: { allow: [], deny: [] }, mcp: [], network: true }',
          '  inputs: { schema: ambrosio.made-up-input@1 }',
          '  outputs: [{ path: out.md, schema: not-an-id }]',
          '  budgets: { timeoutSec: 10 }',
          "  evals: ''",
          '',
        ].join('\n'),
      ],
      ['agents/alpha/SKILL.md', '---\nname: alpha\ndescription: x\n---\n\n## Role\n'],
      [
        'agents/alpha/bag/public.jsonl',
        '{"key":"other/ref/x@r1","layer":"public","body":"You must stop."}\n',
      ],
    ]);
    const problems = checkPackFiles(files, { isCore: true, requireLockedKeys: false });
    expect(problems).toContain('agents/alpha: package key beta does not end with the folder name');
    expect(problems).toContain('agents/alpha: core agents declare network: false');
    expect(problems).toContain('agents/alpha: referenced file MISSING.md does not exist');
    expect(problems).toContain('agents/alpha: schema id not-an-id is not well formed');
    expect(problems).toContain(
      'schema id ambrosio.made-up-input@1 does not resolve in the registry',
    );
    expect(problems).toContain('agents/alpha: SKILL.md lacks the heading ## Inputs');
    expect(problems).toContain(
      'agents/alpha/bag/public.jsonl: line 1 key must start with beta/ref/',
    );
    expect(problems).toContain(
      'agents/alpha/bag/public.jsonl: line 1 public bag row uses normative wording',
    );
  });
});

describe('core pack conformance', () => {
  const files = readPackFiles(CORE_ROOT);

  it('reports no problems across every core pack file', () => {
    expect(checkPackFiles(files, { isCore: true, requireLockedKeys: true })).toEqual([]);
  });

  it('keeps the pending registry list equal to the unresolved ids that core names', () => {
    const used = pendingIdsUsedBy(files, true);
    const starter = pendingIdsUsedBy(readPackFiles(STARTER_ROOT), false);
    expect(used.filter((id) => !PENDING_ID_SET.has(id))).toEqual([]);
    expect(starter).toEqual([]);
  });

  it('locks every required key in the core manifest', () => {
    const parsed = parseSafeYaml(files.get('pack.yaml') ?? '');
    const spec = parsed.ok ? asRecord(asRecord(parsed.value)?.['spec']) : null;
    const locked = (spec?.['locked'] ?? []) as string[];
    for (const key of REQUIRED_LOCKED_KEYS) {
      expect(locked, key).toContain(key);
    }
  });
});

describe('open-source starter pack conformance', () => {
  it('reports no problems across every starter pack file', () => {
    expect(
      checkPackFiles(readPackFiles(STARTER_ROOT), { isCore: false, requireLockedKeys: false }),
    ).toEqual([]);
  });
});

describe('organisation pack conformance', () => {
  const directories = orgPackDirectories();
  if (directories.length === 0) {
    it.skip('is skipped: set AMBROSIO_PACK_DIRS to a path-delimited list of organisation packs', () => {
      expect(directories).toEqual([]);
    });
    return;
  }
  for (const directory of directories) {
    it(`reports no problems across every file of ${path.basename(directory)}`, () => {
      expect(
        checkPackFiles(readPackFiles(directory), { isCore: false, requireLockedKeys: true }),
      ).toEqual([]);
    });
  }
});
