// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  checkSkillStructure,
  isExcluded,
  shouldSkipTrackedPath,
  main,
  scanForReferences,
  SKILL_SECTIONS,
} from './check-references.mjs';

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

const noGit = () => {
  throw new Error('git must not run when a file list is supplied');
};

function rulesOf(text, path = 'src/sample.ts') {
  return scanForReferences(text, path).map((finding) => finding.rule);
}

function skill(name, sections = SKILL_SECTIONS, description = 'Does a thing. Use when needed.') {
  return [
    '---',
    `name: ${name}`,
    'description: >-',
    `  ${description}`,
    '---',
    '',
    ...sections.flatMap((section) => [`## ${section}`, '', '- text', '']),
  ].join('\n');
}

describe('check-references', () => {
  it('flags ticket ids, section signs and invariant, rule and acceptance-criterion codes', () => {
    expect(rulesOf('// see AMB-041')).toEqual(['ticket-id']);
    expect(rulesOf('// verifier step (§6.7.3)')).toEqual(['section-sign']);
    expect(rulesOf('// approval binding (I1, I16)')).toEqual(['invariant-code']);
    expect(rulesOf('// secrets rule R4.3')).toEqual(['rule-code']);
    expect(rulesOf('// covers AC13')).toEqual(['acceptance-criterion-code']);
  });

  it('flags decision-log codes', () => {
    expect(rulesOf("description: 'Read-only MCP server (D-11).'")).toEqual(['decision-code']);
  });

  it('flags the widened invariant, decision, forward-item and queue-step codes outside build notes', () => {
    expect(rulesOf('// holds I45')).toEqual(['invariant-code']);
    expect(rulesOf('// holds I60')).toEqual(['invariant-code']);
    expect(rulesOf('// per UD-13')).toEqual(['unified-decision']);
    expect(rulesOf('// see FI-020')).toEqual(['forward-item']);
    expect(rulesOf('// from STEP-002')).toEqual(['queue-step']);
    expect(rulesOf('// decided D-115')).toEqual(['decision-code']);
  });

  it('allows the same codes inside the build-notes folder', () => {
    expect(isExcluded('.dev/knowledge/DECISIONS.md')).toBe(true);
  });

  it('scans migrations from V010 onwards but not released ones', () => {
    expect(isExcluded('db/migrations/V009__example.sql')).toBe(true);
    expect(isExcluded('db/migrations/V010__example.sql')).toBe(false);
    expect(rulesOf('-- holds I45', 'db/migrations/V010__example.sql')).toEqual(['invariant-code']);
  });

  it('flags spec, appendix and contract numbering references and spec-silent markers', () => {
    expect(rulesOf('// CONTRACTS 8 actions')).toEqual(['contracts-numbering']);
    expect(rulesOf('see Appendix C')).toEqual(['appendix']);
    expect(rulesOf('the Technical Document says')).toEqual(['spec-document']);
    expect(rulesOf('# Default chosen: spec silent')).toEqual(['spec-silent']);
  });

  it('flags parenthesized section numbers and section prose', () => {
    expect(rulesOf('# ports (6.10, 15.2)')).toEqual(['section-number']);
    expect(rulesOf('# step (6.7.3 step 5)')).toEqual(['section-number']);
    expect(rulesOf('described in Section 10')).toEqual(['section-number']);
  });

  it('does not flag numeric values, function calls, versions or ordinary words', () => {
    expect(rulesOf('expect(clampLimit(10.9)).toBe(10);')).toEqual([]);
    expect(rulesOf('ratio (0.5) of rows')).toEqual([]);
    expect(rulesOf("compat: { ambrosio: '>=1.1.0' }")).toEqual([]);
    expect(rulesOf('I think the Index is fine; AC power; R2D2')).toEqual([]);
  });

  it('skips text between build-phase markers and reports an unclosed block', () => {
    const text = ['ok', '<!-- build-phase:start -->', 'AMB-001 (I1)', '<!-- build-phase:end -->'];
    expect(rulesOf(text.join('\n'), 'AGENTS.md')).toEqual([]);
    expect(rulesOf('# build-phase:start\nAMB-002', 'x.yaml')).toEqual([
      'unclosed-build-phase-block',
    ]);
  });

  it('excludes build-phase paths, released versioned migrations and its own files', () => {
    expect(isExcluded('db/migrations/V001__platform.sql')).toBe(true);
    expect(isExcluded('db/migrations/R__roles_and_grants.sql')).toBe(false);
    expect(isExcluded('db/migrations/V001__platform.test.ts')).toBe(false);
    expect(isExcluded('scripts/check-references.test.mjs')).toBe(true);
    expect(isExcluded('docs/architecture.md')).toBe(false);
  });

  it('excludes the .dev build workspace but not similarly named paths elsewhere', () => {
    expect(isExcluded('.dev/queue.json')).toBe(true);
    expect(isExcluded('.dev/knowledge/architecture.md')).toBe(true);
    expect(isExcluded('docs/.dev/notes.md')).toBe(false);
    expect(isExcluded('.devcontainer/devcontainer.json')).toBe(false);
  });

  it('accepts a skill with matching name, description and the six sections in order', () => {
    expect(checkSkillStructure(skill('verifier'), 'packs/core/agents/verifier/SKILL.md')).toEqual(
      [],
    );
  });

  it('rejects a skill whose name, description or sections are wrong', () => {
    const path = 'packs/core/agents/verifier/SKILL.md';
    const rules = (text) => checkSkillStructure(text, path).map((finding) => finding.rule);
    expect(rules(skill('other'))).toEqual(['skill-name-mismatch']);
    expect(rules(skill('verifier', SKILL_SECTIONS, 'x'.repeat(1025)))).toEqual([
      'skill-description-too-long',
    ]);
    expect(rules(skill('verifier', [...SKILL_SECTIONS].reverse()))).toEqual(['skill-sections']);
    expect(rules('# no frontmatter')).toEqual(['skill-frontmatter-missing']);
    const long = `${skill('verifier')}\n${'line\n'.repeat(500)}`;
    expect(rules(long)).toEqual(['skill-too-long']);
  });

  it('returns 1 with file and line for findings and 0 when clean', () => {
    const files = { 'src/a.ts': '// clean\n// AMB-007', 'src/b.ts': '// clean' };
    const dirty = captureConsole(() =>
      main([], { files: ['src/a.ts'], readFile: (f) => files[f], runner: noGit }),
    );
    expect(dirty.code).toBe(1);
    expect(dirty.error).toEqual(['src/a.ts:2: ticket-id (AMB-007)']);
    const clean = captureConsole(() =>
      main([], { files: ['src/b.ts'], readFile: (f) => files[f], runner: noGit }),
    );
    expect(clean.code).toBe(0);
  });

  it('skips git-tracked symlinks', () => {
    expect(
      shouldSkipTrackedPath('.claude/commands', () => ({
        isSymbolicLink: () => true,
        isFile: () => false,
      })),
    ).toBe(true);
    const result = captureConsole(() =>
      main([], {
        files: ['.claude/commands', 'src/clean.ts'],
        readFile: (file) => (file === 'src/clean.ts' ? 'const x = 1;' : 'AMB-001'),
        lstat: (file) =>
          file === '.claude/commands'
            ? { isSymbolicLink: () => true, isFile: () => false }
            : { isSymbolicLink: () => false, isFile: () => true },
        runner: noGit,
      }),
    );
    expect(result.code).toBe(0);
  });

  it('returns 2 when a tracked file cannot be read', () => {
    const result = captureConsole(() =>
      main([], {
        files: ['src/missing.ts'],
        readFile: () => {
          throw new Error('ENOENT');
        },
        runner: noGit,
      }),
    );
    expect(result.code).toBe(2);
  });
});
