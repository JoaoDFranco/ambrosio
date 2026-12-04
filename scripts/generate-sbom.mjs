// SPDX-License-Identifier: Apache-2.0
// Writes a CycloneDX 1.5 software bill of materials for every direct and transitive dependency in
// pnpm-lock.yaml. The output is byte-identical for an unchanged lockfile and licence set: the serial
// number is derived from the sorted component list and no timestamp is written unless
// SOURCE_DATE_EPOCH is set. Components reachable only from development dependencies are marked
// `excluded`. The run fails closed on an unknown or copyleft licence in a production component.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const DEFAULT_OUT = 'sbom.cdx.json';
export const SPEC_VERSION = '1.5';

const COPYLEFT_PREFIXES = Object.freeze([
  'GPL',
  'AGPL',
  'LGPL',
  'SSPL',
  'BUSL',
  'FSL',
  'EUPL',
  'CPAL',
  'OSL',
]);

const HASH_ALGORITHMS = Object.freeze({
  sha512: 'SHA-512',
  sha384: 'SHA-384',
  sha256: 'SHA-256',
  sha1: 'SHA-1',
});

function unquote(text) {
  const trimmed = text.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function indentOf(line) {
  return line.length - line.trimStart().length;
}

/** Splits `key: value` at the first colon that is followed by a space or the end of the line. */
function splitEntry(content) {
  let quote = null;
  for (let index = 0; index < content.length; index += 1) {
    const char = content[index];
    if (quote !== null) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === ':' && (index + 1 === content.length || content[index + 1] === ' ')) {
      return { key: unquote(content.slice(0, index)), value: content.slice(index + 1).trim() };
    }
  }
  return { key: unquote(content), value: '' };
}

/**
 * Reads the parts of a version 9 pnpm lockfile that a bill of materials needs: the dependencies of
 * each importer, the integrity of each package, and the dependency edges of each snapshot.
 */
export function parseLockfile(text) {
  const lines = text.replaceAll('\r\n', '\n').split('\n');
  const importers = new Map();
  const packages = new Map();
  const snapshots = new Map();
  let section = null;
  let entry = null;
  let group = null;
  let item = null;
  for (const raw of lines) {
    if (raw.trim() === '' || raw.trimStart().startsWith('#')) continue;
    const indent = indentOf(raw);
    const content = raw.trim();
    if (indent === 0) {
      section = splitEntry(content).key;
      entry = null;
      group = null;
      item = null;
      continue;
    }
    if (section !== 'importers' && section !== 'packages' && section !== 'snapshots') continue;
    if (indent === 2) {
      const { key } = splitEntry(content);
      entry = key;
      group = null;
      item = null;
      if (section === 'importers') {
        importers.set(key, {
          dependencies: new Map(),
          devDependencies: new Map(),
          optionalDependencies: new Map(),
        });
      } else if (section === 'packages') {
        packages.set(key, { integrity: null });
      } else {
        snapshots.set(key, { dependencies: new Map(), optionalDependencies: new Map() });
      }
      continue;
    }
    if (entry === null) continue;
    if (indent === 4) {
      const { key, value } = splitEntry(content);
      group = key;
      item = null;
      if (section === 'packages' && key === 'resolution') {
        const match = /integrity:\s*([^,}\s]+)/.exec(value);
        packages.get(entry).integrity = match === null ? null : unquote(match[1]);
      }
      continue;
    }
    if (section === 'importers' && group !== null) {
      const target = importers.get(entry)[group];
      if (target === undefined) continue;
      if (indent === 6) {
        const { key } = splitEntry(content);
        item = key;
        target.set(key, '');
      } else if (indent === 8 && item !== null) {
        const { key, value } = splitEntry(content);
        if (key === 'version') target.set(item, unquote(value));
      }
    } else if (section === 'snapshots' && indent === 6) {
      const target = snapshots.get(entry)[group];
      if (target === undefined) continue;
      const { key, value } = splitEntry(content);
      target.set(key, unquote(value));
    }
  }
  return { importers, packages, snapshots };
}

/** Removes the peer-dependency suffix of a lockfile version or key: `1.0.0(react@18)` becomes `1.0.0`. */
function stripPeers(text) {
  const open = text.indexOf('(');
  return open === -1 ? text : text.slice(0, open);
}

function splitNameVersion(id) {
  const at = id.lastIndexOf('@');
  if (at <= 0) return null;
  return { name: id.slice(0, at), version: id.slice(at + 1) };
}

/** Resolves a dependency `name: reference` pair to the package id `name@version` it installs. */
function resolveReference(name, reference) {
  const plain = stripPeers(reference);
  if (plain.startsWith('link:') || plain.startsWith('file:') || plain === '') return null;
  if (plain.startsWith('npm:') || plain.startsWith('alias:')) {
    const prefix = plain.startsWith('npm:') ? 'npm:' : 'alias:';
    const alias = splitNameVersion(plain.slice(prefix.length));
    return alias === null ? null : `${alias.name}@${alias.version}`;
  }
  if (plain.includes('@')) {
    const asPackage = splitNameVersion(plain);
    if (asPackage !== null && asPackage.name !== name) {
      return `${asPackage.name}@${asPackage.version}`;
    }
  }
  return `${name}@${plain}`;
}

function snapshotKeyToPackageId(key) {
  return stripPeers(key);
}

/**
 * Computes the set of package ids that are reachable from production dependencies of any importer,
 * following the dependency and optional dependency edges of the snapshots.
 */
export function productionReach(lock) {
  const bySnapshotPackage = new Map();
  for (const [key, snapshot] of lock.snapshots) {
    const id = snapshotKeyToPackageId(key);
    const merged = bySnapshotPackage.get(id) ?? new Map();
    for (const [name, reference] of [...snapshot.dependencies, ...snapshot.optionalDependencies]) {
      merged.set(name, reference);
    }
    bySnapshotPackage.set(id, merged);
  }
  const reached = new Set();
  const queue = [];
  const enqueue = (name, reference) => {
    const id = resolveReference(name, reference);
    if (id !== null && !reached.has(id)) {
      reached.add(id);
      queue.push(id);
    }
  };
  for (const importer of lock.importers.values()) {
    for (const [name, reference] of [...importer.dependencies, ...importer.optionalDependencies]) {
      enqueue(name, reference);
    }
  }
  while (queue.length > 0) {
    const id = queue.pop();
    for (const [name, reference] of bySnapshotPackage.get(id) ?? []) {
      enqueue(name, reference);
    }
  }
  return reached;
}

/** Flattens `pnpm licenses list --json` output into a map from `name@version` to its licence. */
export function parseLicenseMap(raw) {
  const data = JSON.parse(raw);
  const map = new Map();
  const groups = Array.isArray(data) ? [['', data]] : Object.entries(data);
  for (const [group, entries] of groups) {
    for (const entry of entries) {
      const license = String(entry.license ?? entry.licenses ?? group).trim();
      for (const version of entry.versions ?? [entry.version ?? '']) {
        map.set(`${entry.name}@${version}`, license);
      }
    }
  }
  return map;
}

function tokenize(expression) {
  return String(expression)
    .replaceAll('(', ' ( ')
    .replaceAll(')', ' ) ')
    .split(/\s+/)
    .filter(Boolean);
}

function isCopyleftId(id) {
  const upper = id.toUpperCase();
  return COPYLEFT_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/**
 * Whether every way of satisfying an SPDX expression involves a copyleft licence. `A OR B` is clear
 * when either side is clear; `A AND B` needs both sides clear.
 */
export function isCopyleftExpression(expression) {
  const tokens = tokenize(expression);
  let position = 0;
  const parseOr = () => {
    let clear = parseAnd();
    while (tokens[position]?.toUpperCase() === 'OR') {
      position += 1;
      const right = parseAnd();
      clear = clear || right;
    }
    return clear;
  };
  const parseAnd = () => {
    let clear = parseAtom();
    while (tokens[position]?.toUpperCase() === 'AND') {
      position += 1;
      const right = parseAtom();
      clear = clear && right;
    }
    return clear;
  };
  const parseAtom = () => {
    const token = tokens[position];
    if (token === undefined) throw new Error('unexpected end of expression');
    position += 1;
    if (token === '(') {
      const inner = parseOr();
      if (tokens[position] !== ')') throw new Error('unbalanced parentheses');
      position += 1;
      return inner;
    }
    return !isCopyleftId(token.replace(/\+$/, ''));
  };
  try {
    const clear = parseOr();
    return position === tokens.length ? !clear : tokens.some((token) => isCopyleftId(token));
  } catch {
    return tokens.some((token) => isCopyleftId(token));
  }
}

function isUnknownLicense(license) {
  if (license === undefined) return true;
  const lower = license.trim().toLowerCase();
  return lower === '' || lower === 'unknown' || lower === 'noassertion';
}

export function purlOf(name, version) {
  const encoded = name.startsWith('@')
    ? `%40${name.slice(1).split('/').map(encodeURIComponent).join('/')}`
    : encodeURIComponent(name);
  return `pkg:npm/${encoded}@${encodeURIComponent(version)}`;
}

/** Turns an SRI integrity string into a CycloneDX hash entry, or null when it cannot be read. */
export function hashOf(integrity) {
  if (integrity === null || integrity === undefined) return null;
  const dash = integrity.indexOf('-');
  if (dash === -1) return null;
  const algorithm = HASH_ALGORITHMS[integrity.slice(0, dash)];
  if (algorithm === undefined) return null;
  const bytes = Buffer.from(integrity.slice(dash + 1), 'base64');
  if (bytes.length === 0) return null;
  return { alg: algorithm, content: bytes.toString('hex') };
}

function serialNumberOf(components) {
  const lines = components.map((component) =>
    [
      component.purl,
      component.scope,
      component.hashes?.[0]?.content ?? '',
      component.licenses?.[0]?.expression ?? '',
    ].join('|'),
  );
  const digest = createHash('sha256').update(lines.sort().join('\n')).digest('hex');
  const variant = ((Number.parseInt(digest[16], 16) & 0x3) | 0x8).toString(16);
  const uuid = [
    digest.slice(0, 8),
    digest.slice(8, 12),
    `5${digest.slice(13, 16)}`,
    `${variant}${digest.slice(17, 20)}`,
    digest.slice(20, 32),
  ].join('-');
  return `urn:uuid:${uuid}`;
}

function compareText(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Builds the bill of materials and the licence violations of production components. The result
 * holds no document when any violation exists, because a bill that hides one is not published.
 */
export function buildSbom({
  lock,
  licenses,
  root = { name: 'workspace', version: '0.0.0' },
  env = {},
}) {
  const reached = productionReach(lock);
  const components = [];
  const violations = [];
  const idToPurl = new Map();
  for (const [id, info] of lock.packages) {
    const nameVersion = splitNameVersion(id);
    if (nameVersion === null) continue;
    const scope = reached.has(id) ? 'required' : 'excluded';
    const license = licenses.get(id);
    if (scope === 'required') {
      if (isUnknownLicense(license)) {
        violations.push({ id, license: license ?? '', reason: 'unknown licence' });
      } else if (isCopyleftExpression(license)) {
        violations.push({ id, license, reason: 'copyleft licence in a production component' });
      }
    }
    const purl = purlOf(nameVersion.name, nameVersion.version);
    idToPurl.set(id, purl);
    const hash = hashOf(info.integrity);
    components.push({
      type: 'library',
      'bom-ref': purl,
      name: nameVersion.name,
      version: nameVersion.version,
      scope,
      purl,
      ...(hash === null ? {} : { hashes: [hash] }),
      ...(isUnknownLicense(license) ? {} : { licenses: [{ expression: license }] }),
    });
  }
  components.sort((a, b) => compareText(a.purl, b.purl));
  violations.sort((a, b) => compareText(a.id, b.id));
  if (violations.length > 0) {
    return { violations, document: null };
  }

  const edges = new Map();
  for (const [key, snapshot] of lock.snapshots) {
    const id = snapshotKeyToPackageId(key);
    const from = idToPurl.get(id);
    if (from === undefined) continue;
    const targets = edges.get(from) ?? new Set();
    for (const [name, reference] of [...snapshot.dependencies, ...snapshot.optionalDependencies]) {
      const target = resolveReference(name, reference);
      const to = target === null ? undefined : idToPurl.get(target);
      if (to !== undefined) targets.add(to);
    }
    edges.set(from, targets);
  }
  const dependencies = components.map((component) => ({
    ref: component.purl,
    dependsOn: [...(edges.get(component.purl) ?? [])].sort(compareText),
  }));

  const metadata = {
    component: { type: 'application', 'bom-ref': 'root', name: root.name, version: root.version },
  };
  const epoch = env.SOURCE_DATE_EPOCH;
  if (epoch !== undefined && /^\d+$/.test(epoch)) {
    metadata.timestamp = new Date(Number(epoch) * 1000).toISOString();
  }
  return {
    violations,
    document: {
      bomFormat: 'CycloneDX',
      specVersion: SPEC_VERSION,
      serialNumber: serialNumberOf(components),
      version: 1,
      metadata,
      components,
      dependencies,
    },
  };
}

function listLicenses() {
  const result = spawnSync('pnpm', ['licenses', 'list', '--json', '-r'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0 || !result.stdout.trim()) {
    throw new Error('pnpm licenses list failed');
  }
  return result.stdout;
}

function parseArgs(argv) {
  const options = { out: DEFAULT_OUT, lockfile: 'pnpm-lock.yaml', manifest: 'package.json' };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--out' || flag === '--lockfile' || flag === '--manifest') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`${flag} needs a value`);
      }
      options[flag.slice(2)] = value;
      index += 1;
    } else {
      throw new Error(`unknown option ${flag}`);
    }
  }
  return options;
}

/** CLI entry: 0 written, 1 on a licence violation, 2 when an input cannot be read. */
export function main(argv = [], options = {}) {
  const readText = options.readText ?? ((file) => readFileSync(file, 'utf8'));
  const writeText = options.writeText ?? ((file, text) => writeFileSync(file, text, 'utf8'));
  const list = options.list ?? listLicenses;
  const env = options.env ?? process.env;
  const out = options.out ?? ((line) => console.log(line));
  const error = options.error ?? ((line) => console.error(line));
  let parsed;
  let document;
  try {
    parsed = parseArgs(argv);
    const lock = parseLockfile(readText(parsed.lockfile));
    if (lock.packages.size === 0) {
      throw new Error(`${parsed.lockfile} lists no packages`);
    }
    const licenses = parseLicenseMap(list());
    let root = { name: 'workspace', version: '0.0.0' };
    try {
      const manifest = JSON.parse(readText(parsed.manifest));
      root = {
        name: String(manifest.name ?? root.name),
        version: String(manifest.version ?? root.version),
      };
    } catch {
      root = { name: 'workspace', version: '0.0.0' };
    }
    const built = buildSbom({ lock, licenses, root, env });
    if (built.document === null) {
      for (const hit of built.violations) {
        error(`${hit.id}: ${hit.reason} (${hit.license || 'none'})`);
      }
      return 1;
    }
    document = built.document;
  } catch (failure) {
    error(`generate-sbom: ${failure.message}`);
    return 2;
  }
  try {
    writeText(parsed.out, `${JSON.stringify(document, null, 2)}\n`);
  } catch (failure) {
    error(`generate-sbom: cannot write ${parsed.out}: ${failure.message}`);
    return 2;
  }
  out(`Wrote ${document.components.length} components to ${parsed.out}.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
