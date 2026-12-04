// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  compileSensor,
  runSensors,
  type ChangedFile,
  type SyntaxQueryEngine,
} from './declarative-sensors';
import { ste100OutputLint } from './ste100-output-lint';


function proceduralSentence(words: number): string {
  return ['Run', ...Array.from({ length: words - 1 }, () => 'step')].join(' ');
}

describe('ste100OutputLint', () => {
  it('detects a filler preamble', () => {
    const result = ste100OutputLint({
      text: 'Certainly do the task.',
      outputKind: 'agent_turn',
    });
    expect(result.passed).toBe(false);
    expect(result.violations.some((v) => v.kind === 'filler_preamble')).toBe(true);
  });

  it('enforces procedural and descriptive word limits', () => {
    expect(ste100OutputLint({ text: proceduralSentence(22), outputKind: 'agent_turn' }).passed).toBe(
      true,
    );
    expect(ste100OutputLint({ text: proceduralSentence(23), outputKind: 'agent_turn' }).passed).toBe(
      false,
    );
    const descriptive28 = Array.from({ length: 28 }, () => 'term').join(' ');
    const descriptive29 = `${descriptive28} extra`;
    expect(ste100OutputLint({ text: descriptive28, outputKind: 'agent_turn' }).passed).toBe(true);
    expect(ste100OutputLint({ text: descriptive29, outputKind: 'agent_turn' }).passed).toBe(false);
  });

  it('caps debate turns and ignores persona skin', () => {
    const long = Array.from({ length: 91 }, () => 'word').join(' ');
    const withSkin = ste100OutputLint({
      text: long,
      outputKind: 'debate_turn',
      personaSkin: { id: 'warm' },
    });
    const withoutSkin = ste100OutputLint({ text: long, outputKind: 'debate_turn' });
    expect(withSkin.passed).toBe(false);
    expect(withoutSkin.passed).toBe(false);
    expect(withSkin).toEqual(withoutSkin);
  });

  it('requires citations on factual claims', () => {
    const claim = 'The value was 42 in production.';
    expect(ste100OutputLint({ text: claim, outputKind: 'agent_turn' }).passed).toBe(false);
    expect(
      ste100OutputLint({ text: 'The value was 42 in production [REF_1].', outputKind: 'agent_turn' })
        .passed,
    ).toBe(true);
  });

  it('ignores fenced code when counting words', () => {
    const body = '```\n' + Array.from({ length: 60 }, () => 'padding').join(' ') + '\n```\nOk.';
    expect(ste100OutputLint({ text: body, outputKind: 'agent_turn' }).passed).toBe(true);
  });
});

describe('declarative sensors', () => {
  const fakeSyntax: SyntaxQueryEngine = {
    query() {
      return { ok: true, value: [] };
    },
  };

  it('rejects unsafe compile rules', () => {
    const badRegex = compileSensor({
      id: 's1',
      version: 1,
      rules: [
        {
          dsl: 'diff_path',
          pathGlob: 'src/**',
          forbidAddedLinePattern: '(a+)+',
          message: 'bad',
        },
      ],
    });
    expect(badRegex.ok).toBe(false);

    const badGlob = compileSensor({
      id: 's2',
      version: 1,
      rules: [{ dsl: 'diff_path', pathGlob: '../escape', message: 'bad' }],
    });
    expect(badGlob.ok).toBe(false);

    const badSchema = compileSensor({
      id: 's3',
      version: 1,
      rules: [
        {
          dsl: 'json_schema',
          schemaId: 'ambrosio.unknown@9',
          pathGlob: 'a.json',
          message: 'bad',
        },
      ],
    });
    expect(badSchema.ok).toBe(false);
  });

  it('runs sql_ast and diff_path rules', () => {
    const compiled = compileSensor({
      id: 'sql',
      version: 1,
      rules: [
        {
          dsl: 'sql_ast',
          dialect: 'postgresql',
          check: { kind: 'forbid_select_star' },
          message: 'no star',
        },
        {
          dsl: 'diff_path',
          pathGlob: 'src/*.ts',
          requireCompanionGlob: 'src/*.test.ts',
          message: 'need test',
        },
      ],
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) {
      return;
    }
    const files: ChangedFile[] = [
      {
        path: 'query.sql',
        content: 'SELECT * FROM users',
        addedLines: [],
      },
      {
        path: 'src/foo.ts',
        content: '',
        addedLines: [{ line: 1, text: 'export const x = 1;' }],
      },
    ];
    const hits = runSensors([compiled.value], files, { syntax: fakeSyntax });
    expect(hits.ok).toBe(true);
    if (!hits.ok) {
      return;
    }
    expect(hits.value.some((h) => h.message === 'no star')).toBe(true);
    expect(hits.value.some((h) => h.message === 'need test')).toBe(true);
    const unparsable = runSensors(
      [compiled.value],
      [{ path: 'query.sql', content: 'NOT SQL {{{', addedLines: [] }],
      { syntax: fakeSyntax },
    );
    expect(unparsable.ok).toBe(true);
    if (unparsable.ok) {
      expect(unparsable.value.some((h) => h.message === 'sql_parse_failed')).toBe(true);
    }
  });

  it('orders hits deterministically', () => {
    const compiled = compileSensor({
      id: 'order',
      version: 1,
      rules: [
        { dsl: 'diff_path', pathGlob: '**/*', forbidAddedLinePattern: 'x', message: 'm2' },
        { dsl: 'diff_path', pathGlob: '**/*', forbidAddedLinePattern: 'x', message: 'm1' },
      ],
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) {
      return;
    }
    const files: ChangedFile[] = [
      { path: 'b.ts', content: '', addedLines: [{ line: 2, text: 'x' }] },
      { path: 'a.ts', content: '', addedLines: [{ line: 1, text: 'x' }] },
    ];
    const hits = runSensors([compiled.value], files, { syntax: fakeSyntax });
    expect(hits.ok).toBe(true);
    if (hits.ok) {
      const paths = hits.value.map((h) => h.path);
      expect(paths).toEqual([...paths].sort((l, r) => l.localeCompare(r)));
    }
  });

  it('stays under 100ms for a medium file batch', () => {
    const lines = Array.from({ length: 200 }, (_, i) => `const v${i} = ${i};`).join('\n');
    const sql = Array.from({ length: 50 }, () => 'SELECT id FROM t WHERE id = 1;').join('\n');
    const compiled = compileSensor({
      id: 'perf',
      version: 1,
      rules: [
        {
          dsl: 'sql_ast',
          dialect: 'postgresql',
          check: { kind: 'forbid_cross_join' },
          message: 'cross',
        },
      ],
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) {
      return;
    }
    const samples: number[] = [];
    const files: ChangedFile[] = [
      { path: 'big.ts', content: lines, addedLines: [] },
      { path: 'q.sql', content: sql, addedLines: [] },
    ];
    for (let i = 0; i < 5; i += 1) {
      const start = performance.now();
      runSensors([compiled.value], files, { syntax: fakeSyntax });
      samples.push(performance.now() - start);
    }
    samples.sort((a, b) => a - b);
    const median = samples[2] ?? samples[0] ?? 0;
    expect(median).toBeLessThan(100);
  });

  it('has no dynamic code execution tokens in sources', () => {
    const bundle = [compileSensor, runSensors, ste100OutputLint]
      .map((fn) => fn.toString())
      .join('\n');
    expect(bundle.includes('eval(')).toBe(false);
    expect(bundle.includes('new Function')).toBe(false);
    expect(bundle.includes('node:vm')).toBe(false);
  });
});