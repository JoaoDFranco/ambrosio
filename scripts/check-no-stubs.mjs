// SPDX-License-Identifier: Apache-2.0
// Stub, elision and SPIKE marker scan over git-tracked source, SQL, shell, YAML and Markdown; a SPIKE marker is allowed only at a single binding point.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const TODO_WORD = ['TO', 'DO'].join('');
const FIXME_WORD = ['FIX', 'ME'].join('');
const XXX_WORD = 'X'.repeat(3);
const UNIMPLEMENTED_WORD = ['un', 'implemented'].join('');
const NOT_IMPLEMENTED = ['implement', 'ed'].join('');
const ELLIPSIS = String.raw`(?:\.{3}|\u2026)`;

// Placeholder words are matched as upper-case markers so ordinary product copy (for example a
// to-do list in UI text) does not fail the build; the unfinished-behaviour phrase stays case-insensitive.
const STUB_PATTERNS = Object.freeze([
  { id: 'placeholder-word', regex: new RegExp(`\\b(?:${TODO_WORD}|${FIXME_WORD}|${XXX_WORD})\\b`) },
  { id: 'not-implemented', regex: new RegExp(`\\bnot\\s+${NOT_IMPLEMENTED}\\b`, 'i') },
  {
    id: 'unimplemented-error',
    regex: new RegExp(`throw\\s+new\\s+Error\\s*\\(\\s*(['"])${UNIMPLEMENTED_WORD}\\1\\s*\\)`, 'i'),
  },
  { id: 'comment-elision', regex: new RegExp(`^\\s*${ELLIPSIS}\\s*$`) },
]);

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.mjs', '.js', '.cjs']);
const HASH_EXTENSIONS = new Set(['.sh', '.yaml', '.yml']);
const TRACKED_EXTENSIONS = new Set([...CODE_EXTENSIONS, ...HASH_EXTENSIONS, '.sql', '.md']);
// `.dev/` holds build-workspace notes and tickets, which legitimately describe unfinished work.
const SKIP_DIRS = new Set(['node_modules', 'dist', '.dev']);
const OWN_TEST = 'scripts/check-no-stubs.test.mjs';

function extensionOf(path) {
  const name = String(path ?? '')
    .replaceAll('\\', '/')
    .split('/')
    .at(-1);
  return name.includes('.') ? name.slice(name.lastIndexOf('.')).toLowerCase() : '';
}

// Comment syntaxes per file type; each pattern captures the comment body of a whole-line comment.
function commentBody(line, extension) {
  const forms = [];
  if (CODE_EXTENSIONS.has(extension)) {
    forms.push(
      /^\s*\/\/+\s?(?<body>.*)$/,
      /^\s*\{?\s*\/\*+\s?(?<body>.*?)\s*\*+\/\s*\}?\s*$/,
      /^\s*\/\*+\s?(?<body>.*)$/,
      /^\s*\*(?!\/)\s?(?<body>.*)$/,
    );
  } else if (HASH_EXTENSIONS.has(extension)) {
    forms.push(/^\s*#\s?(?<body>.*)$/);
  } else if (extension === '.sql') {
    forms.push(/^\s*--\s?(?<body>.*)$/);
  } else if (extension === '.md') {
    forms.push(/^\s*<!--\s?(?<body>.*?)\s*(?:-->)?\s*$/);
  }
  for (const form of forms) {
    const match = line.match(form);
    if (match) return match.groups.body.trim();
  }
  return null;
}

const COMMENT_ELISION = new RegExp(`^${ELLIPSIS}|${ELLIPSIS}$`);
const SPIKE_CODE = /(?:^|\s)\/\/ SPIKE\((?<id>POC-\d+)\): (?<text>\S(?:.*\S)?)\s*$/;
const SPIKE_HASH = /(?:^|\s)# SPIKE\((?<id>POC-\d+)\): (?<text>\S(?:.*\S)?)\s*$/;
const SPIKE_CANDIDATE_CODE = /(?:\/\/|\/\*|^\s*\*)\s*SPIKE\b/;
const SPIKE_CANDIDATE_HASH = /#\s*SPIKE\b/;
const SPIKE_CANDIDATE_SQL = /--\s*SPIKE\b/;
const SPIKE_MD = /^\s*(?:\/\/|#) SPIKE\((?<id>POC-\d+)\): (?<text>\S(?:.*\S)?)\s*$/;
const SPIKE_CANDIDATE_MD = /^\s*(?:\/\/|#|<!--)\s*SPIKE\b/;

function spikeMarker(line, extension) {
  if (CODE_EXTENSIONS.has(extension)) {
    if (!SPIKE_CANDIDATE_CODE.test(line)) return null;
    return line.match(SPIKE_CODE) ?? 'malformed';
  }
  if (HASH_EXTENSIONS.has(extension)) {
    if (!SPIKE_CANDIDATE_HASH.test(line)) return null;
    return line.match(SPIKE_HASH) ?? 'malformed';
  }
  if (extension === '.sql') return SPIKE_CANDIDATE_SQL.test(line) ? 'malformed' : null;
  if (!SPIKE_CANDIDATE_MD.test(line)) return null;
  return line.match(SPIKE_MD) ?? 'malformed';
}

export { STUB_PATTERNS };

/** Scan one file's text; returns stub findings and the valid SPIKE markers it contains. */
export function scanForStubs(text, path) {
  const findings = [];
  const spikes = [];
  const extension = extensionOf(path);
  for (const [index, line] of String(text).split(/\r?\n/).entries()) {
    const number = index + 1;
    const marker = spikeMarker(line, extension);
    if (marker === 'malformed')
      findings.push({ path, line: number, rule: 'malformed SPIKE marker' });
    else if (marker)
      spikes.push({ path, line: number, id: marker.groups.id, text: marker.groups.text });
    for (const pattern of STUB_PATTERNS) {
      if (pattern.regex.test(line)) findings.push({ path, line: number, rule: pattern.id });
    }
    const body = commentBody(line, extension);
    if (body !== null && COMMENT_ELISION.test(body) && !STUB_PATTERNS.at(-1).regex.test(line)) {
      findings.push({ path, line: number, rule: 'comment-elision' });
    }
  }
  return { findings, spikes };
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

/** CLI entry: 0 clean, 1 on any stub or malformed marker, 2 when tracked files cannot be listed or read. */
export function main(_argv = [], options = {}) {
  const runner = options.runner ?? spawnSync;
  const readFile = options.readFile ?? readFileSync;
  try {
    const files = options.files ?? listTracked(runner);
    const findings = [];
    const spikes = [];
    for (const file of files) {
      const normalized = file.replaceAll('\\', '/');
      const segments = normalized.split('/');
      const extension = extensionOf(normalized);
      if (
        segments.some((part) => SKIP_DIRS.has(part)) ||
        !TRACKED_EXTENSIONS.has(extension) ||
        normalized === OWN_TEST
      )
        continue;
      let bytes;
      try {
        bytes = readFile(file);
      } catch (error) {
        throw new Error(`cannot read tracked file ${file}: ${error.message}`);
      }
      const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes));
      if (data.includes(0)) throw new Error(`NUL byte in tracked text file ${file}`);
      const scanned = scanForStubs(data.toString('utf8'), file);
      findings.push(...scanned.findings);
      spikes.push(...scanned.spikes);
    }
    for (const hit of findings) console.error(`${hit.path}:${hit.line}: ${hit.rule}`);
    for (const marker of spikes)
      console.log(`SPIKE ${marker.path}:${marker.line}:${marker.id}: ${marker.text}`);
    if (!findings.length && !spikes.length) console.log('No stubs or SPIKE markers found.');
    return findings.length ? 1 : 0;
  } catch (error) {
    console.error(`check-no-stubs: ${error.message}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
