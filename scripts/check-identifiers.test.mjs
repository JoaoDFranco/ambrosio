// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_IDENTIFIER_PATTERNS,
  shouldSkipTrackedPath,
  loadPatterns,
  main,
  scanText,
} from './check-identifiers.mjs';

const tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempFile(name, text) {
  const dir = mkdtempSync(join(tmpdir(), 'ambrosio-identifiers-'));
  tempDirs.push(dir);
  const file = join(dir, name);
  writeFileSync(file, text);
  return file;
}

function captureConsole(run) {
  const lines = { log: [], error: [] };
  const original = { log: console.log, error: console.error };
  console.log = (...args) => lines.log.push(args.join(' '));
  console.error = (...args) => lines.error.push(args.join(' '));
  try {
    return { code: run(), ...lines };
  } finally {
    console.log = original.log;
    console.error = original.error;
  }
}

// Positive fixtures are assembled at runtime so this tracked file stays clean under the
// repository-wide identifier scan without excluding it from that scan.
const ATLASSIAN_FIXTURE = `visit https://acme.${'atlassian'}.net/browse/ABC-1`;
const CORPORATE_EMAIL_FIXTURE = `owner${'@'}company.invalid`;

describe('check-identifiers', () => {
  it('scanText reports the line and pattern id for an Atlassian-style hostname', () => {
    expect(scanText(ATLASSIAN_FIXTURE, DEFAULT_IDENTIFIER_PATTERNS)).toEqual([
      { line: 1, patternId: 'atlassian-host' },
    ]);
  });

  it('main prints path:line:patternId without the matched text and returns 1 on a hit', () => {
    const result = captureConsole(() =>
      main(
        [],
        {},
        {
          files: ['docs/x.md'],
          readFile: () => Buffer.from(`ok\n${ATLASSIAN_FIXTURE}`),
        },
      ),
    );
    expect(result.code).toBe(1);
    expect(result.error).toEqual(['docs/x.md:2:atlassian-host']);
    expect(result.error.join('\n').includes('acme')).toBe(false);
  });

  it('does not treat a lookalike of an example domain as allowed', () => {
    expect(scanText(`x${'@'}example.com.attacker.io`, DEFAULT_IDENTIFIER_PATTERNS)).toEqual([
      { line: 1, patternId: 'corporate-email' },
    ]);
  });

  it('allows example-domain addresses and returns clean from main', () => {
    expect(scanText('owner@example.com and test@example.org', DEFAULT_IDENTIFIER_PATTERNS)).toEqual(
      [],
    );
    expect(scanText(CORPORATE_EMAIL_FIXTURE, DEFAULT_IDENTIFIER_PATTERNS)).toEqual([
      { line: 1, patternId: 'corporate-email' },
    ]);
    expect(
      main([], {}, { files: ['README.md'], readFile: () => Buffer.from('test@example.com') }),
    ).toBe(0);
  });

  it('adds configured JSON or YAML patterns to generic defaults', () => {
    const file = tempFile(
      'patterns.yaml',
      '- id: custom-host\n  regex: "\\\\bprivate\\\\.invalid\\\\b"\n',
    );
    const loaded = loadPatterns(file);
    expect(loaded.map((item) => item.id)).toEqual(['custom-host']);
    expect(scanText('private.invalid', [...DEFAULT_IDENTIFIER_PATTERNS, ...loaded])).toEqual([
      { line: 1, patternId: 'custom-host' },
    ]);
  });

  it('main merges AMBROSIO_IDENTIFIER_PATTERNS with the defaults', () => {
    const file = tempFile(
      'patterns.json',
      '[{"id":"custom-host","regex":"\\\\bprivate\\\\.invalid\\\\b"}]',
    );
    const result = captureConsole(() =>
      main(
        [],
        { AMBROSIO_IDENTIFIER_PATTERNS: file },
        {
          files: ['docs/y.md'],
          readFile: () => Buffer.from(`${ATLASSIAN_FIXTURE}\nprivate.invalid`),
        },
      ),
    );
    expect(result.code).toBe(1);
    expect(result.error).toEqual(['docs/y.md:1:atlassian-host', 'docs/y.md:2:custom-host']);
  });

  it('fails closed for entries without id or regex, unparsable JSON and an empty variable', () => {
    const quiet = (env) => captureConsole(() => main([], env, { files: [] })).code;
    expect(quiet({ AMBROSIO_IDENTIFIER_PATTERNS: tempFile('noregex.yaml', '- id: x\n') })).toBe(2);
    expect(quiet({ AMBROSIO_IDENTIFIER_PATTERNS: tempFile('noid.yaml', '- regex: x\n') })).toBe(2);
    expect(quiet({ AMBROSIO_IDENTIFIER_PATTERNS: tempFile('bad.json', '[{') })).toBe(2);
    expect(quiet({ AMBROSIO_IDENTIFIER_PATTERNS: '   ' })).toBe(2);
  });

  it('fails closed when configured pattern input is missing or invalid', () => {
    expect(
      main([], { AMBROSIO_IDENTIFIER_PATTERNS: '/missing/patterns.yaml' }, { files: [] }),
    ).toBe(2);
    const invalid = tempFile('bad.json', '[{"id":"broken","regex":"["}]');
    expect(main([], { AMBROSIO_IDENTIFIER_PATTERNS: invalid }, { files: [] })).toBe(2);
    const extraField = tempFile('extra.yaml', '- id: x\n  regex: x\n  surprise: value\n');
    expect(() => loadPatterns(extraField)).toThrow(/unsupported field/);
    const duplicate = tempFile('duplicate.json', '[{"id":"x","regex":"a"},{"id":"x","regex":"b"}]');
    expect(() => loadPatterns(duplicate)).toThrow(/duplicate pattern id/);
    const duplicateYaml = tempFile(
      'duplicate.yaml',
      '- id: x\n  regex: one\n- id: x\n  regex: two\n',
    );
    expect(() => loadPatterns(duplicateYaml)).toThrow(/duplicate pattern id/);
    const block = tempFile('block.yaml', '- id: x\n  regex: |\n');
    expect(() => loadPatterns(block)).toThrow(/quote YAML scalars/);
    const collection = tempFile('collection.yaml', '- id: x\n  regex: [a, b]\n');
    expect(() => loadPatterns(collection)).toThrow(/quote YAML scalars/);
    expect(
      main(
        [],
        {},
        {
          files: ['unreadable.md'],
          readFile: () => {
            throw new Error('EACCES');
          },
        },
      ),
    ).toBe(2);
    expect(main([], {}, { files: ['nul.md'], readFile: () => Buffer.from([0, 1]) })).toBe(2);
    expect(main([], {}, { files: ['asset.png'], readFile: () => Buffer.from([0, 1]) })).toBe(0);
  });

  it('skips git-tracked symlinks instead of reading the link target', () => {
    expect(
      shouldSkipTrackedPath('.claude/commands', () => ({
        isSymbolicLink: () => true,
        isFile: () => false,
      })),
    ).toBe(true);
    const result = captureConsole(() =>
      main(
        [],
        {},
        {
          files: ['.claude/commands', 'ok.md'],
          lstat: (file) =>
            file === '.claude/commands'
              ? { isSymbolicLink: () => true, isFile: () => false }
              : { isSymbolicLink: () => false, isFile: () => true },
          readFile: (file) =>
            file === 'ok.md' ? Buffer.from('clean') : Buffer.from(ATLASSIAN_FIXTURE),
        },
      ),
    );
    expect(result.code).toBe(0);
    expect(result.error).toEqual([]);
  });

  it('allows vendor API hosts but flags workspace hosts', () => {
    expect(scanText(`see https://api.${'slack'}.com/methods`, DEFAULT_IDENTIFIER_PATTERNS)).toEqual(
      [],
    );
    expect(
      scanText(`see https://acme.${'slack'}.com/archives`, DEFAULT_IDENTIFIER_PATTERNS),
    ).toEqual([{ line: 1, patternId: 'slack-host' }]);
  });

  it('skips node_modules, dist and coverage and loads optional YAML kind and description', () => {
    const hit = () => Buffer.from(ATLASSIAN_FIXTURE);
    expect(
      captureConsole(() =>
        main(
          [],
          {},
          {
            files: ['node_modules/a.md', 'dist/b.md', 'coverage/c.md'],
            readFile: hit,
          },
        ),
      ).code,
    ).toBe(0);
    const file = tempFile(
      'full.yaml',
      '- id: full\n  regex: "x"\n  kind: host\n  description: \'a, b\'\n',
    );
    expect(loadPatterns(file)).toEqual([{ id: 'full', regex: 'x' }]);
  });

  it('does not echo patterns-file contents in parse errors', () => {
    const file = tempFile('secret.json', '[{"id":"s","regex":"very-private-value"');
    const result = captureConsole(() =>
      main([], { AMBROSIO_IDENTIFIER_PATTERNS: file }, { files: [] }),
    );
    expect(result.code).toBe(2);
    expect(result.error.join('\n').includes('very-private-value')).toBe(false);
  });

  it('flags workspace hostnames in core docs', () => {
    const payload = Buffer.from(`${ATLASSIAN_FIXTURE}\n`);
    const coreResult = captureConsole(() =>
      main(
        [],
        {},
        {
          files: ['docs/host.md'],
          readFile: () => payload,
        },
      ),
    );
    expect(coreResult.code).toBe(1);
  });

  it('skips the .dev build workspace but still scans lookalike directories', () => {
    const payload = Buffer.from(`${ATLASSIAN_FIXTURE}\n`);
    const devResult = captureConsole(() =>
      main([], {}, { files: ['.dev/knowledge/jira.md'], readFile: () => payload }),
    );
    expect(devResult.code).toBe(0);
    const lookalikeResult = captureConsole(() =>
      main([], {}, { files: ['.devcontainer/notes.md'], readFile: () => payload }),
    );
    expect(lookalikeResult.code).toBe(1);
  });
});
