// SPDX-License-Identifier: Apache-2.0
// Self-contained writing scan: tracked files must not cite tickets, spec sections or rule codes,
// and SKILL.md files must follow the agent skill structure.
import { lstatSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

/** True when git ls-files lists a symlink or non-file path that must not be read as text. */
export function shouldSkipTrackedPath(file, lstat = lstatSync) {
  const st = lstat(file);
  if (st.isSymbolicLink()) return true;
  return !st.isFile();
}

const SECTION_SIGN = String.fromCharCode(0xa7);
const SECTION_NUMBER = String.raw`[1-9]\d?\.\d{1,2}(?:\.\d{1,2})*`;

const REFERENCE_PATTERNS = Object.freeze([
  { id: 'ticket-id', regex: new RegExp(String.raw`\b${['AM', 'B'].join('')}-\d+`) },
  { id: 'section-sign', regex: new RegExp(SECTION_SIGN) },
  { id: 'invariant-code', regex: /\bI(?:[1-9]|[1-5]\d|60)\b/ },
  { id: 'rule-code', regex: /\bR(?:10|[1-9])(?:\.\d+)?\b/ },
  { id: 'acceptance-criterion-code', regex: /\bAC\d+\b/ },
  { id: 'contracts-numbering', regex: new RegExp(`\\b${['CONTR', 'ACTS'].join('')}\\b`) },
  { id: 'appendix', regex: /\bAppendix [A-C]\b/ },
  { id: 'spec-document', regex: new RegExp(['Technical', 'Document'].join(' ')) },
  { id: 'spec-silent', regex: new RegExp(['spec', 'silent'].join(' '), 'i') },
  { id: 'decision-code', regex: /\bD-\d{1,3}\b/ },
  { id: 'unified-decision', regex: /\bUD-\d+\b/ },
  { id: 'forward-item', regex: /\bFI-\d+\b/ },
  { id: 'queue-step', regex: /\bSTEP-\d+\b/ },
  {
    id: 'section-number',
    regex: new RegExp(
      String.raw`(?<![\w$.\]])\((?:sections?\s+)?${SECTION_NUMBER}(?:\s*(?:step\s+\d+|[a-z]))?(?:\s*[,;]\s*[^)]*)?\)|\b[Ss]ections?\s+\d+(?:\.\d+)*\b`,
    ),
  },
]);

// Build-phase material is deleted at the V1.0 cleanup; remove each entry with the file it covers.
// Released migrations V001 to V009 keep their original text because editing them changes the Flyway checksum.
const BUILD_PHASE_PATHS = Object.freeze([
  /^\.dev\//,
  /^db\/migrations\/V00[1-9]__[a-z0-9_]+\.sql$/,
]);

const IGNORED_PATHS = Object.freeze([
  /^LICENSE$/,
  /^pnpm-lock\.yaml$/,
  /^scripts\/check-references(?:\.test)?\.mjs$/,
  /(?:^|\/)(?:node_modules|dist)\//,
]);

const BUILD_PHASE_START = /build-phase:start/;
const BUILD_PHASE_END = /build-phase:end/;

const SKILL_SECTIONS = Object.freeze([
  'Role',
  'Inputs',
  'Procedure',
  'Output contract',
  'Constraints',
  'Failure handling',
]);
const SKILL_MAX_LINES = 500;
const SKILL_MAX_DESCRIPTION = 1024;

export { BUILD_PHASE_PATHS, REFERENCE_PATTERNS, SKILL_SECTIONS };

/** Returns true when the path is build-phase material or tooling the scan must skip. */
export function isExcluded(path) {
  const normalized = String(path).replaceAll('\\', '/');
  return [...BUILD_PHASE_PATHS, ...IGNORED_PATHS].some((pattern) => pattern.test(normalized));
}

/** Scan one file's text for forbidden references, skipping build-phase marker blocks. */
export function scanForReferences(text, path) {
  const findings = [];
  let inBuildPhase = false;
  for (const [index, line] of String(text).split(/\r?\n/).entries()) {
    if (BUILD_PHASE_START.test(line)) {
      inBuildPhase = true;
      continue;
    }
    if (BUILD_PHASE_END.test(line)) {
      inBuildPhase = false;
      continue;
    }
    if (inBuildPhase) continue;
    for (const pattern of REFERENCE_PATTERNS) {
      const match = line.match(pattern.regex);
      if (match) findings.push({ path, line: index + 1, rule: pattern.id, text: match[0] });
    }
  }
  if (inBuildPhase) findings.push({ path, line: 0, rule: 'unclosed-build-phase-block' });
  return findings;
}

function parseFrontmatter(lines) {
  if (lines[0] !== '---') return null;
  const end = lines.indexOf('---', 1);
  if (end === -1) return null;
  const fields = {};
  let current = null;
  for (const line of lines.slice(1, end)) {
    const field = line.match(/^([A-Za-z][\w-]*):\s*(.*)$/);
    if (field) {
      current = field[1];
      const value = field[2].trim();
      fields[current] = /^[>|][+-]?$/.test(value) ? '' : value.replace(/^(['"])(.*)\1$/, '$2');
    } else if (current && /^\s+\S/.test(line)) {
      fields[current] = `${fields[current]} ${line.trim()}`.trim();
    }
  }
  return { fields, bodyStart: end + 1 };
}

/** Check SKILL.md structure: frontmatter name and description, section order, length. */
export function checkSkillStructure(text, path) {
  const findings = [];
  const add = (line, rule) => findings.push({ path, line, rule });
  const lines = String(text).split(/\r?\n/);
  if (lines.length > SKILL_MAX_LINES) add(SKILL_MAX_LINES + 1, 'skill-too-long');
  const frontmatter = parseFrontmatter(lines);
  if (!frontmatter) {
    add(1, 'skill-frontmatter-missing');
    return findings;
  }
  const folder = String(path).replaceAll('\\', '/').split('/').at(-2);
  if (frontmatter.fields.name !== folder) add(1, 'skill-name-mismatch');
  const description = frontmatter.fields.description ?? '';
  if (!description) add(1, 'skill-description-missing');
  else if (description.length > SKILL_MAX_DESCRIPTION) add(1, 'skill-description-too-long');
  const headings = lines
    .slice(frontmatter.bodyStart)
    .map((line, offset) => ({ line: frontmatter.bodyStart + offset + 1, text: line }))
    .filter((entry) => /^## /.test(entry.text))
    .map((entry) => ({ line: entry.line, title: entry.text.slice(3).trim() }));
  const titles = headings.map((heading) => heading.title);
  if (titles.join('\n') !== SKILL_SECTIONS.join('\n')) {
    add(headings[0]?.line ?? frontmatter.bodyStart + 1, 'skill-sections');
  }
  return findings;
}

function isSkillFile(path) {
  return /^packs\/.+\/SKILL\.md$/.test(String(path).replaceAll('\\', '/'));
}

function listTracked(runner) {
  const result = runner('git', ['ls-files', '-z'], {
    encoding: 'buffer',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0) throw new Error('git ls-files failed');
  return Buffer.from(result.stdout ?? '')
    .toString('utf8')
    .split('\0')
    .filter(Boolean);
}

/** CLI entry: 0 clean, 1 on any finding, 2 when tracked files cannot be listed or read. */
export function main(_argv = [], options = {}) {
  const runner = options.runner ?? spawnSync;
  const readFile = options.readFile ?? readFileSync;
  const lstat =
    options.lstat ??
    ((file) => {
      try {
        return lstatSync(file);
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
          return { isSymbolicLink: () => false, isFile: () => true };
        }
        throw error;
      }
    });
  try {
    const files = options.files ?? listTracked(runner);
    const findings = [];
    for (const file of files) {
      const normalized = file.replaceAll('\\', '/');
      if (isExcluded(normalized)) continue;
      if (shouldSkipTrackedPath(file, lstat)) continue;
      let bytes;
      try {
        bytes = readFile(file);
      } catch (error) {
        throw new Error(`cannot read tracked file ${file}: ${error.message}`);
      }
      const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes));
      if (data.includes(0)) continue;
      const text = data.toString('utf8');
      findings.push(...scanForReferences(text, normalized));
      if (isSkillFile(normalized)) findings.push(...checkSkillStructure(text, normalized));
    }
    for (const hit of findings) {
      console.error(`${hit.path}:${hit.line}: ${hit.rule}${hit.text ? ` (${hit.text})` : ''}`);
    }
    if (!findings.length) console.log('No build-phase references found.');
    return findings.length ? 1 : 0;
  } catch (error) {
    console.error(`check-references: ${error.message}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
