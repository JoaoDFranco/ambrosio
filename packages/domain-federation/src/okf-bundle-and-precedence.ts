// SPDX-License-Identifier: Apache-2.0
// Portable open knowledge bundle codec, brain scopes and cross-brain read precedence.

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import {
  ClassificationSchema,
  Iso8601Schema,
  compileValidator,
  type Classification,
  type Iso8601,
} from '@ambrosio/schemas';

export type BrainScope = 'personal' | `team:${string}` | `company:${string}`;

export const BRAIN_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,30}$/;

export const CROSS_BRAIN_CONFLICT_LABEL = '[CROSS-BRAIN CONFLICT]';

/** Parses `personal`, `team:<slug>` or `company:<slug>`. */
export function parseBrainScope(text: string): Result<BrainScope> {
  if (text === 'personal') {
    return ok<BrainScope>('personal');
  }
  if (text.startsWith('team:')) {
    const slug = text.slice('team:'.length);
    if (BRAIN_SLUG_PATTERN.test(slug)) {
      return ok<BrainScope>(`team:${slug}`);
    }
  } else if (text.startsWith('company:')) {
    const slug = text.slice('company:'.length);
    if (BRAIN_SLUG_PATTERN.test(slug)) {
      return ok<BrainScope>(`company:${slug}`);
    }
  }
  return err(appError('validation_failed', 'invalid brain scope', { scope: text }));
}

/** Provenance label appended to every unit shown from a mounted brain. */
export function brainProvenanceLabel(scope: BrainScope): string {
  if (scope === 'personal') {
    return '[BRAIN: personal]';
  }
  if (scope.startsWith('team:')) {
    return `[BRAIN: team/${scope.slice('team:'.length)}]`;
  }
  return `[BRAIN: company/${scope.slice('company:'.length)}]`;
}

export const ORG_ROLES = ['position', 'taxonomy', 'routing-index', 'gateway'] as const;
export type OrgRole = (typeof ORG_ROLES)[number];

export const TIERS = ['T1', 'T2', 'T3'] as const;
export type Tier = (typeof TIERS)[number];

const OKF_TYPE_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

export interface OkfFrontmatter {
  readonly type: string;
  readonly title: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly timestamp: Iso8601;
  readonly tier: Tier;
  readonly originBrainId: BrainScope;
  readonly unitKey: string;
  readonly rev: number;
  readonly dependsOn: readonly string[];
  readonly referencedBy: readonly string[];
  readonly orgRole?: OrgRole;
  readonly classification: Classification;
}

export interface OkfDocument {
  readonly path: string;
  readonly frontmatter: OkfFrontmatter;
  readonly body: string;
}

export interface OkfLogEntry {
  readonly at: Iso8601;
  readonly changesetId: string;
  readonly summary: string;
}

export interface OkfBundle {
  readonly brainId: BrainScope;
  readonly generatedAt: Iso8601;
  readonly documents: readonly OkfDocument[];
  readonly logEntries: readonly OkfLogEntry[];
}

const isoValidator = compileValidator(Iso8601Schema);
const classificationValidator = compileValidator(ClassificationSchema);

const FRONTMATTER_KEYS = [
  'type',
  'title',
  'description',
  'tags',
  'timestamp',
  'tier',
  'originBrainId',
  'unitKey',
  'rev',
  'dependsOn',
  'referencedBy',
  'orgRole',
  'classification',
] as const;
const REQUIRED_FRONTMATTER_KEYS: ReadonlySet<string> = new Set(
  FRONTMATTER_KEYS.filter((key) => key !== 'orgRole'),
);

const INDEX_FILE = 'index.md';
const LOG_FILE = 'log.md';
const FENCE = '---';

function invalid(message: string, path: string): { ok: false; error: ReturnType<typeof appError> } {
  return { ok: false, error: appError('validation_failed', message, { path }) };
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function compareText(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

function unsafeSegment(segment: string): boolean {
  return (
    segment.length === 0 ||
    segment.includes('..') ||
    segment.includes('/') ||
    segment.includes('\\') ||
    segment.includes('\u0000') ||
    segment.startsWith('.')
  );
}

function documentPath(type: string, unitKey: string): Result<string> {
  if (!OKF_TYPE_PATTERN.test(type)) {
    return invalid('document type is not a valid segment', `type:${type}`);
  }
  if (unsafeSegment(unitKey)) {
    return invalid('unit key is not a safe path segment', `unitKey:${unitKey}`);
  }
  return ok(`units/${type}/${unitKey}.md`);
}

function validateFrontmatter(fm: OkfFrontmatter, path: string): Result<void> {
  if (!OKF_TYPE_PATTERN.test(fm.type)) {
    return invalid('type is invalid', path);
  }
  if (typeof fm.title !== 'string' || typeof fm.description !== 'string') {
    return invalid('title and description must be strings', path);
  }
  if (!isStringArray(fm.tags) || !isStringArray(fm.dependsOn) || !isStringArray(fm.referencedBy)) {
    return invalid('tags, dependsOn and referencedBy must be string arrays', path);
  }
  if (!isoValidator.check(fm.timestamp)) {
    return invalid('timestamp is not ISO 8601', path);
  }
  if (!TIERS.includes(fm.tier)) {
    return invalid('tier is invalid', path);
  }
  const scope = parseBrainScope(fm.originBrainId);
  if (!scope.ok) {
    return invalid('originBrainId is invalid', path);
  }
  if (typeof fm.unitKey !== 'string' || fm.unitKey.length === 0) {
    return invalid('unitKey is required', path);
  }
  if (!Number.isInteger(fm.rev) || fm.rev < 0) {
    return invalid('rev must be a non-negative integer', path);
  }
  if (fm.orgRole !== undefined && !ORG_ROLES.includes(fm.orgRole)) {
    return invalid('orgRole is invalid', path);
  }
  if (!classificationValidator.check(fm.classification)) {
    return invalid('classification is invalid', path);
  }
  return ok(undefined);
}

function renderFrontmatter(fm: OkfFrontmatter): string {
  const lines: string[] = [FENCE];
  const push = (key: string, value: unknown): void => {
    lines.push(`${key}: ${JSON.stringify(value)}`);
  };
  push('type', fm.type);
  push('title', fm.title);
  push('description', fm.description);
  push('tags', fm.tags);
  push('timestamp', fm.timestamp);
  push('tier', fm.tier);
  push('originBrainId', fm.originBrainId);
  push('unitKey', fm.unitKey);
  push('rev', fm.rev);
  push('dependsOn', fm.dependsOn);
  push('referencedBy', fm.referencedBy);
  if (fm.orgRole !== undefined) {
    push('orgRole', fm.orgRole);
  }
  push('classification', fm.classification);
  lines.push(FENCE);
  return `${lines.join('\n')}\n`;
}

function renderIndex(bundle: OkfBundle, documents: readonly OkfDocument[]): string {
  const byType = new Map<string, OkfDocument[]>();
  for (const doc of documents) {
    const list = byType.get(doc.frontmatter.type) ?? [];
    list.push(doc);
    byType.set(doc.frontmatter.type, list);
  }
  const lines = [
    FENCE,
    `brainId: ${JSON.stringify(bundle.brainId)}`,
    `generatedAt: ${JSON.stringify(bundle.generatedAt)}`,
    FENCE,
    '# Index',
  ];
  for (const type of [...byType.keys()].sort(compareText)) {
    lines.push('', `## ${type}`);
    for (const doc of byType.get(type) ?? []) {
      lines.push(`- [${doc.frontmatter.title}](${doc.path}) - ${doc.frontmatter.description}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function sortedLog(entries: readonly OkfLogEntry[]): OkfLogEntry[] {
  return [...entries].sort(
    (a, b) => compareText(a.at, b.at) || compareText(a.changesetId, b.changesetId),
  );
}

function renderLog(entries: readonly OkfLogEntry[]): string {
  return sortedLog(entries)
    .map(
      (entry) =>
        `${entry.at} ${JSON.stringify(entry.changesetId)} ${JSON.stringify(entry.summary)}\n`,
    )
    .join('');
}

/** Encodes a bundle to relative path to file text; deterministic for equal input. */
export function encodeOkfBundle(bundle: OkfBundle): Result<ReadonlyMap<string, string>> {
  if (parseBrainScope(bundle.brainId).ok === false) {
    return invalid('bundle brainId is invalid', 'brainId');
  }
  if (!isoValidator.check(bundle.generatedAt)) {
    return invalid('generatedAt is not ISO 8601', 'generatedAt');
  }
  const byKey = new Map<string, OkfDocument>();
  for (const doc of bundle.documents) {
    const fm = doc.frontmatter;
    if (fm.classification === 'restricted') {
      return {
        ok: false,
        error: appError('forbidden', 'restricted documents never leave the brain', {
          unitKey: fm.unitKey,
        }),
      };
    }
    const path = documentPath(fm.type, fm.unitKey);
    if (!path.ok) {
      return path;
    }
    const checked = validateFrontmatter(fm, path.value);
    if (!checked.ok) {
      return checked;
    }
    if (byKey.has(fm.unitKey)) {
      return invalid('duplicate unit key', path.value);
    }
    byKey.set(fm.unitKey, { path: path.value, frontmatter: fm, body: doc.body });
  }
  const referencedBy = new Map<string, Set<string>>();
  for (const doc of byKey.values()) {
    for (const target of doc.frontmatter.dependsOn) {
      if (!byKey.has(target)) {
        return invalid('dependsOn target is not in the bundle', doc.path);
      }
      const set = referencedBy.get(target) ?? new Set<string>();
      set.add(doc.frontmatter.unitKey);
      referencedBy.set(target, set);
    }
  }
  const documents = [...byKey.values()]
    .map((doc) => ({
      ...doc,
      frontmatter: {
        ...doc.frontmatter,
        referencedBy: [...(referencedBy.get(doc.frontmatter.unitKey) ?? [])].sort(compareText),
      },
    }))
    .sort((a, b) => compareText(a.path, b.path));
  const files = new Map<string, string>();
  files.set(INDEX_FILE, renderIndex(bundle, documents));
  files.set(LOG_FILE, renderLog(bundle.logEntries));
  for (const doc of documents) {
    files.set(doc.path, `${renderFrontmatter(doc.frontmatter)}${doc.body}`);
  }
  return ok(files);
}

function parseFrontmatterBlock(
  text: string,
  path: string,
): Result<{ values: Map<string, unknown>; rest: string }> {
  const lines = text.split('\n');
  if (lines[0] !== FENCE) {
    return invalid('missing frontmatter fence', path);
  }
  const values = new Map<string, unknown>();
  let index = 1;
  for (; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (line === FENCE) {
      break;
    }
    const separator = line.indexOf(': ');
    if (separator <= 0) {
      return invalid('unparsable frontmatter line', path);
    }
    const key = line.slice(0, separator);
    if (values.has(key)) {
      return invalid(`duplicate key ${key}`, path);
    }
    try {
      values.set(key, JSON.parse(line.slice(separator + 2)) as unknown);
    } catch {
      return invalid(`unparsable value for ${key}`, path);
    }
  }
  if (index >= lines.length) {
    return invalid('unterminated frontmatter', path);
  }
  return ok({ values, rest: lines.slice(index + 1).join('\n') });
}

function decodeDocument(path: string, text: string): Result<OkfDocument> {
  const block = parseFrontmatterBlock(text, path);
  if (!block.ok) {
    return block;
  }
  const { values, rest } = block.value;
  const known: ReadonlySet<string> = new Set(FRONTMATTER_KEYS);
  for (const key of values.keys()) {
    if (!known.has(key)) {
      return invalid(`unknown key ${key}`, path);
    }
  }
  for (const key of REQUIRED_FRONTMATTER_KEYS) {
    if (!values.has(key)) {
      return invalid(`missing key ${key}`, path);
    }
  }
  const raw = (key: string): unknown => values.get(key);
  const str = (key: string): string => {
    const value = raw(key);
    return typeof value === 'string' ? value : '\u0000invalid';
  };
  const candidate = {
    type: str('type'),
    title: str('title'),
    description: str('description'),
    tags: raw('tags'),
    timestamp: str('timestamp'),
    tier: str('tier'),
    originBrainId: str('originBrainId'),
    unitKey: str('unitKey'),
    rev: raw('rev'),
    dependsOn: raw('dependsOn'),
    referencedBy: raw('referencedBy'),
    classification: str('classification'),
    ...(values.has('orgRole') ? { orgRole: raw('orgRole') } : {}),
  } as unknown as OkfFrontmatter;
  for (const key of [
    'type',
    'title',
    'description',
    'timestamp',
    'tier',
    'originBrainId',
    'unitKey',
    'classification',
  ]) {
    if (typeof raw(key) !== 'string') {
      return invalid(`${key} must be a string`, path);
    }
  }
  const checked = validateFrontmatter(candidate, path);
  if (!checked.ok) {
    return checked;
  }
  if (candidate.classification === 'restricted') {
    return {
      ok: false,
      error: appError('forbidden', 'restricted documents are not valid in a bundle', { path }),
    };
  }
  const expected = documentPath(candidate.type, candidate.unitKey);
  if (!expected.ok) {
    return expected;
  }
  if (expected.value !== path) {
    return invalid('document path does not match its frontmatter', path);
  }
  return ok({ path, frontmatter: candidate, body: rest });
}

function decodeLog(text: string): Result<readonly OkfLogEntry[]> {
  const entries: OkfLogEntry[] = [];
  const pattern = /^(\S+) ("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")$/;
  if (text === '') {
    return ok(entries);
  }
  if (!text.endsWith('\n')) {
    return invalid('log does not end with a newline', LOG_FILE);
  }
  for (const line of text.slice(0, -1).split('\n')) {
    const match = pattern.exec(line);
    if (match === null) {
      return invalid('unparsable log line', LOG_FILE);
    }
    const at = match[1] ?? '';
    if (!isoValidator.check(at)) {
      return invalid('log timestamp is not ISO 8601', LOG_FILE);
    }
    try {
      entries.push({
        at,
        changesetId: JSON.parse(match[2] ?? '') as string,
        summary: JSON.parse(match[3] ?? '') as string,
      });
    } catch {
      return invalid('unparsable log line', LOG_FILE);
    }
  }
  return ok(entries);
}

/** Decodes the file map written by {@link encodeOkfBundle}; fails closed on any irregularity. */
export function decodeOkfBundle(files: ReadonlyMap<string, string>): Result<OkfBundle> {
  const indexText = files.get(INDEX_FILE);
  if (indexText === undefined) {
    return invalid('index.md is missing', INDEX_FILE);
  }
  const logText = files.get(LOG_FILE);
  if (logText === undefined) {
    return invalid('log.md is missing', LOG_FILE);
  }
  const header = parseFrontmatterBlock(indexText, INDEX_FILE);
  if (!header.ok) {
    return header;
  }
  const brainRaw = header.value.values.get('brainId');
  const generatedAt = header.value.values.get('generatedAt');
  if (header.value.values.size !== 2 || typeof brainRaw !== 'string') {
    return invalid('index header must hold brainId and generatedAt', INDEX_FILE);
  }
  const brain = parseBrainScope(brainRaw);
  if (!brain.ok) {
    return invalid('index brainId is invalid', INDEX_FILE);
  }
  if (typeof generatedAt !== 'string' || !isoValidator.check(generatedAt)) {
    return invalid('index generatedAt is not ISO 8601', INDEX_FILE);
  }
  const documents: OkfDocument[] = [];
  for (const path of [...files.keys()].sort(compareText)) {
    if (path === INDEX_FILE || path === LOG_FILE) {
      continue;
    }
    if (
      !path.startsWith('units/') ||
      !path.endsWith('.md') ||
      path.split('/').some((s) => s === '..')
    ) {
      return invalid('unexpected file in bundle', path);
    }
    const doc = decodeDocument(path, files.get(path) ?? '');
    if (!doc.ok) {
      return doc;
    }
    documents.push(doc.value);
  }
  const byKey = new Map<string, OkfDocument>();
  for (const doc of documents) {
    if (byKey.has(doc.frontmatter.unitKey)) {
      return invalid('duplicate unit key', doc.path);
    }
    byKey.set(doc.frontmatter.unitKey, doc);
  }
  for (const doc of documents) {
    for (const target of doc.frontmatter.dependsOn) {
      const dependency = byKey.get(target);
      if (dependency === undefined) {
        return invalid('dependsOn target is not in the bundle', doc.path);
      }
      if (!dependency.frontmatter.referencedBy.includes(doc.frontmatter.unitKey)) {
        return invalid('dependsOn and referencedBy are asymmetric', doc.path);
      }
    }
    for (const source of doc.frontmatter.referencedBy) {
      const referrer = byKey.get(source);
      if (
        referrer === undefined ||
        !referrer.frontmatter.dependsOn.includes(doc.frontmatter.unitKey)
      ) {
        return invalid('referencedBy and dependsOn are asymmetric', doc.path);
      }
    }
  }
  const log = decodeLog(logText);
  if (!log.ok) {
    return log;
  }
  const bundle: OkfBundle = {
    brainId: brain.value,
    generatedAt,
    documents,
    logEntries: log.value,
  };
  if (renderIndex(bundle, documents) !== indexText) {
    return invalid('index does not match the documents', INDEX_FILE);
  }
  return ok(bundle);
}

/** The next log must start with every previous entry unchanged and in order. */
export function verifyOkfLogAppendOnly(
  previous: readonly OkfLogEntry[],
  next: readonly OkfLogEntry[],
): Result<void> {
  for (let index = 0; index < previous.length; index += 1) {
    const before = previous[index];
    const after = next[index];
    if (
      before === undefined ||
      after === undefined ||
      before.at !== after.at ||
      before.changesetId !== after.changesetId ||
      before.summary !== after.summary
    ) {
      return err(appError('conflict', 'log history was rewritten', { index }));
    }
  }
  return ok(undefined);
}

export interface FederatedUnitView {
  readonly brainId: BrainScope;
  readonly unitKey: string;
  readonly rev: number;
  readonly subjectKey: string;
  readonly assertionHash: string;
  readonly tier: Tier;
  readonly locked: boolean;
  readonly policyDomain: 'security' | 'compliance' | 'technical' | 'general';
}

export type FederatedReadResolution =
  | { readonly kind: 'single'; readonly unit: FederatedUnitView }
  | { readonly kind: 'agreement'; readonly units: readonly FederatedUnitView[] }
  | {
      readonly kind: 'locked_precedence';
      readonly winner: FederatedUnitView;
      readonly overridden: readonly FederatedUnitView[];
      readonly conflictLabel: string;
    }
  | {
      readonly kind: 'personal_override';
      readonly winner: FederatedUnitView;
      readonly shadowed: readonly FederatedUnitView[];
      readonly conflictLabel: string;
    }
  | {
      readonly kind: 'conflict';
      readonly units: readonly FederatedUnitView[];
      readonly conflictLabel: string;
    };

function brainRank(scope: BrainScope): number {
  if (scope === 'personal') {
    return 0;
  }
  return scope.startsWith('company:') ? 1 : 2;
}

function compareUnits(a: FederatedUnitView, b: FederatedUnitView): number {
  return (
    brainRank(a.brainId) - brainRank(b.brainId) ||
    compareText(a.brainId, b.brainId) ||
    compareText(a.unitKey, b.unitKey) ||
    a.rev - b.rev
  );
}

function resolveGroup(units: readonly FederatedUnitView[]): FederatedReadResolution {
  const [first] = units;
  if (first === undefined) {
    throw new Error('resolveGroup requires at least one unit');
  }
  if (units.length === 1) {
    return { kind: 'single', unit: first };
  }
  if (units.every((unit) => unit.assertionHash === first.assertionHash)) {
    return { kind: 'agreement', units };
  }
  const lockedCompany = units.filter(
    (unit) =>
      unit.brainId.startsWith('company:') &&
      unit.tier === 'T1' &&
      unit.locked &&
      (unit.policyDomain === 'security' || unit.policyDomain === 'compliance'),
  );
  const [winner] = lockedCompany;
  if (winner !== undefined) {
    if (lockedCompany.some((unit) => unit.assertionHash !== winner.assertionHash)) {
      return { kind: 'conflict', units, conflictLabel: CROSS_BRAIN_CONFLICT_LABEL };
    }
    return {
      kind: 'locked_precedence',
      winner,
      overridden: units.filter((unit) => unit.assertionHash !== winner.assertionHash),
      conflictLabel: CROSS_BRAIN_CONFLICT_LABEL,
    };
  }
  const personalT1 = units.filter((unit) => unit.brainId === 'personal' && unit.tier === 'T1');
  const [personal] = personalT1;
  if (personalT1.length === 1 && personal !== undefined && personal.policyDomain === 'technical') {
    return {
      kind: 'personal_override',
      winner: personal,
      shadowed: units.filter((unit) => unit.assertionHash !== personal.assertionHash),
      conflictLabel: CROSS_BRAIN_CONFLICT_LABEL,
    };
  }
  return { kind: 'conflict', units, conflictLabel: CROSS_BRAIN_CONFLICT_LABEL };
}

/** Resolves reads per subject key; nothing that disagrees is silently dropped. */
export function resolveFederatedReads(
  units: readonly FederatedUnitView[],
): ReadonlyMap<string, FederatedReadResolution> {
  const groups = new Map<string, FederatedUnitView[]>();
  for (const unit of [...units].sort(compareUnits)) {
    const list = groups.get(unit.subjectKey) ?? [];
    list.push(unit);
    groups.set(unit.subjectKey, list);
  }
  const out = new Map<string, FederatedReadResolution>();
  for (const key of [...groups.keys()].sort(compareText)) {
    out.set(key, resolveGroup(groups.get(key) ?? []));
  }
  return out;
}
