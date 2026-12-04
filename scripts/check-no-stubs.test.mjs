// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { main, scanForStubs } from './check-no-stubs.mjs';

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

describe('check-no-stubs', () => {
  it('flags placeholder words, unfinished behavior and unimplemented errors with line numbers', () => {
    const result = scanForStubs(
      [
        'const a = "TODO";',
        'const b = "FIXME";',
        'const c = "XXX";',
        'not implemented',
        "throw new Error('unimplemented');",
      ].join('\n'),
      'src/sample.ts',
    );
    expect(result.findings).toEqual([
      { path: 'src/sample.ts', line: 1, rule: 'placeholder-word' },
      { path: 'src/sample.ts', line: 2, rule: 'placeholder-word' },
      { path: 'src/sample.ts', line: 3, rule: 'placeholder-word' },
      { path: 'src/sample.ts', line: 4, rule: 'not-implemented' },
      { path: 'src/sample.ts', line: 5, rule: 'unimplemented-error' },
    ]);
  });

  it('allows and lists the exact documented marker form', () => {
    expect(scanForStubs('// SPIKE(POC-11): confirm SDK stream shape', 'src/sample.ts')).toEqual({
      findings: [],
      spikes: [{ path: 'src/sample.ts', line: 1, id: 'POC-11', text: 'confirm SDK stream shape' }],
    });
  });

  it('rejects malformed markers and comment-only elisions, not spread syntax or ordinary words', () => {
    const result = scanForStubs(
      [
        '// SPIKE: missing id',
        '// SPIKE(POC-11):',
        '  // ...',
        'const copied = { ...rest };',
        'todos are visible in the UI',
        'const label = "Add a todo";',
      ].join('\n'),
      'src/sample.ts',
    );
    expect(result.findings.map(({ line, rule }) => [line, rule])).toEqual([
      [1, 'malformed SPIKE marker'],
      [2, 'malformed SPIKE marker'],
      [3, 'comment-elision'],
    ]);
  });

  it('returns an error code when tracked-file discovery or reading fails', () => {
    expect(main([], { runner: () => ({ status: 1, stdout: Buffer.alloc(0) }) })).toBe(2);
    expect(
      main([], {
        runner: () => ({ status: 0, stdout: Buffer.from('src/unreadable.ts\0') }),
        files: ['src/unreadable.ts'],
        readFile: () => {
          throw new Error('EACCES');
        },
      }),
    ).toBe(2);
    expect(
      main([], {
        runner: () => ({ status: 0, stdout: Buffer.from('src/nul.ts\0') }),
        files: ['src/nul.ts'],
        readFile: () => Buffer.from([0, 1]),
      }),
    ).toBe(2);
  });

  it('flags common comment elision forms in each comment syntax', () => {
    const ts = scanForStubs(
      [
        '// ... existing code ...',
        '  /* ... */',
        '{/* ... */}',
        ' * rest unchanged\u2026',
        'return parse(x); // fine',
      ].join('\n'),
      'src/sample.tsx',
    );
    expect(ts.findings).toEqual([
      { path: 'src/sample.tsx', line: 1, rule: 'comment-elision' },
      { path: 'src/sample.tsx', line: 2, rule: 'comment-elision' },
      { path: 'src/sample.tsx', line: 3, rule: 'comment-elision' },
      { path: 'src/sample.tsx', line: 4, rule: 'comment-elision' },
    ]);
    expect(scanForStubs('-- ... remaining columns', 'db/migrations/R__x.sql').findings).toEqual([
      { path: 'db/migrations/R__x.sql', line: 1, rule: 'comment-elision' },
    ]);
    expect(scanForStubs('# ...', 'ci.yml').findings).toEqual([
      { path: 'ci.yml', line: 1, rule: 'comment-elision' },
    ]);
    expect(scanForStubs('## Loading...', 'docs/x.md').findings).toEqual([]);
  });

  it('accepts trailing exact markers and reports other SPIKE comment forms as malformed', () => {
    const result = scanForStubs(
      [
        'return parse(x); // SPIKE(POC-11): confirm shape',
        '//SPIKE(POC-11): no space',
        ' * SPIKE(POC-3): jsdoc form',
        'const word = "SPIKE";',
      ].join('\n'),
      'src/sample.ts',
    );
    expect(result.spikes).toEqual([
      { path: 'src/sample.ts', line: 1, id: 'POC-11', text: 'confirm shape' },
    ]);
    expect(result.findings).toEqual([
      { path: 'src/sample.ts', line: 2, rule: 'malformed SPIKE marker' },
      { path: 'src/sample.ts', line: 3, rule: 'malformed SPIKE marker' },
    ]);
    expect(scanForStubs('# SPIKE(POC-7): confirm runner flag', 'ci.yml').spikes).toEqual([
      { path: 'ci.yml', line: 1, id: 'POC-7', text: 'confirm runner flag' },
    ]);
  });

  it('main returns 1 with path:line:rule for a stub and scans .yml files without calling git', () => {
    const word = ['TO', 'DO'].join('');
    const result = captureConsole(() =>
      main([], {
        runner: noGit,
        files: ['.github/workflows/ci.yml'],
        readFile: () => Buffer.from(`jobs:\n  # ${word}: wire later\n`),
      }),
    );
    expect(result.code).toBe(1);
    expect(result.error).toEqual(['.github/workflows/ci.yml:2: placeholder-word']);
  });

  it('main returns 0 for a clean tree and lists valid SPIKE markers', () => {
    const result = captureConsole(() =>
      main([], {
        runner: noGit,
        files: ['src/a.ts', 'image.png'],
        readFile: () =>
          Buffer.from('// SPIKE(POC-11): confirm SDK stream shape\nexport const a = 1;\n'),
      }),
    );
    expect(result.code).toBe(0);
    expect(result.log).toEqual(['SPIKE src/a.ts:1:POC-11: confirm SDK stream shape']);
    expect(result.error).toEqual([]);
  });

  it('main skips its own test file, node_modules, dist and the .dev build workspace', () => {
    const word = ['FIX', 'ME'].join('');
    const result = captureConsole(() =>
      main([], {
        runner: noGit,
        files: [
          'scripts/check-no-stubs.test.mjs',
          'node_modules/x.ts',
          'dist/y.js',
          '.dev/tickets/next.md',
          '.dev/knowledge/notes.md',
        ],
        readFile: () => Buffer.from(`// ${word}`),
      }),
    );
    expect(result.code).toBe(0);
  });
});
