// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  EXPECTED_SCHEMA_VERSION,
  checkMigrationNames,
  checkReleasedUnchanged,
  isBaselineReset,
  main,
  validPaddedVersion,
} from './lint-migrations.mjs';

describe('lint-migrations', () => {
  it('EXPECTED_SCHEMA_VERSION is the baseline version', () => {
    expect(EXPECTED_SCHEMA_VERSION).toBe('001');
  });

  it('validPaddedVersion accepts 001–999 with zero padding', () => {
    expect(validPaddedVersion('001')).toBe(true);
    expect(validPaddedVersion('008')).toBe(true);
    expect(validPaddedVersion('1')).toBe(false);
    expect(validPaddedVersion('01')).toBe(false);
    expect(validPaddedVersion('000')).toBe(false);
  });

  it('accepts versioned and repeatable names and rejects malformed or undo files', () => {
    expect(
      checkMigrationNames([
        'db/migrations/V001__platform.sql',
        'db/migrations/V001__platform.test.ts',
        'db/migrations/R__roles_and_grants.sql',
        'db/migrations/V1__bad.sql',
        'db/migrations/U001__undo.sql',
        'db/migrations/V001__CamelCase.sql',
      ]).map(({ file }) => file),
    ).toEqual([
      'db/migrations/V1__bad.sql',
      'db/migrations/U001__undo.sql',
      'db/migrations/V001__CamelCase.sql',
    ]);
  });

  it('rejects duplicate versions', () => {
    expect(checkMigrationNames(['V001__platform.sql', 'V001__another.sql'])).toEqual([
      { file: 'V001__another.sql', rule: 'duplicate version' },
    ]);
  });

  it('blocks edits, deletes and renames of released V files but allows repeatable edits', () => {
    expect(
      checkReleasedUnchanged([
        { status: 'M', path: 'db/migrations/V001__platform.sql' },
        { status: 'D', path: 'db/migrations/V002__packs.sql' },
        {
          status: 'R100',
          oldPath: 'db/migrations/V003__tickets.sql',
          newPath: 'db/migrations/V003__tickets_renamed.sql',
        },
        { status: 'M', path: 'db/migrations/R__roles_and_grants.sql' },
        { status: 'A', path: 'db/migrations/V009__new.sql' },
      ]).map(({ file }) => file),
    ).toEqual([
      'db/migrations/V001__platform.sql',
      'db/migrations/V002__packs.sql',
      'db/migrations/V003__tickets.sql',
    ]);
  });

  it('judges released files by their old path and blocks type changes', () => {
    expect(
      checkReleasedUnchanged([
        {
          status: 'R100',
          oldPath: 'db/migrations/R__views.sql',
          newPath: 'db/migrations/V010__views.sql',
        },
        { status: 'T', path: 'db/migrations/V001__platform.sql' },
      ]),
    ).toEqual([
      {
        file: 'db/migrations/V001__platform.sql',
        rule: 'released versioned migration cannot be modified, deleted, copied over, or renamed',
      },
    ]);
  });

  it('fails closed when a base ref is given but git cannot compute the merge base', () => {
    const calls = [];
    const failing = (cmd, args) => {
      calls.push(args);
      return { status: 128, stdout: Buffer.alloc(0) };
    };
    const quiet = console.error;
    console.error = () => {};
    try {
      expect(main(['--base', 'origin/main'], {}, { runner: failing })).toBe(2);
    } finally {
      console.error = quiet;
    }
    expect(calls[0]).toEqual(['merge-base', 'HEAD', 'origin/main']);
  });

  it('fails closed when git cannot resolve a base ref', () => {
    expect(main([], {}, { runner: () => ({ status: 1, stdout: Buffer.alloc(0) }) })).toBe(2);
  });

  it('fails closed on truncated or malformed git diff name-status records', () => {
    for (const output of [
      'R100\0db/migrations/V001__old.sql\0',
      'M\0',
      '\0',
      'M\0db/migrations/V001__old.sql\0extra\0',
    ]) {
      const runner = (_command, args) => {
        if (args[0] === 'merge-base') return { status: 0, stdout: Buffer.from('base\n') };
        if (args[0] === 'ls-tree' || args[0] === 'ls-files')
          return { status: 0, stdout: Buffer.alloc(0) };
        if (args[0] === 'diff') return { status: 0, stdout: Buffer.from(output) };
        return { status: 1, stdout: Buffer.alloc(0) };
      };
      expect(main([], { GITHUB_EVENT_BEFORE: 'base' }, { runner })).toBe(2);
    }
  });

  it('includes untracked migration files in local naming and forward-only checks', () => {
    const runner = (_command, args) => {
      if (args[0] === 'merge-base') return { status: 0, stdout: Buffer.from('base\n') };
      if (args[0] === 'ls-tree')
        return { status: 0, stdout: Buffer.from('db/migrations/V005__blueprints.sql\0') };
      if (args[0] === 'ls-files' && args.includes('--others')) {
        return { status: 0, stdout: Buffer.from('db/migrations/V003__too_early.sql\0') };
      }
      if (args[0] === 'ls-files')
        return { status: 0, stdout: Buffer.from('db/migrations/V005__blueprints.sql\0') };
      if (args[0] === 'diff') return { status: 0, stdout: Buffer.alloc(0) };
      return { status: 1, stdout: Buffer.alloc(0) };
    };
    expect(main([], { GITHUB_EVENT_BEFORE: 'base' }, { runner })).toBe(1);
  });

  it('main returns 0 for allowed repeatable edits and a later new version', () => {
    const outputs = {
      'merge-base': 'base\n',
      'ls-tree': 'db/migrations/V001__platform.sql\0db/migrations/R__roles_and_grants.sql\0',
      'ls-files':
        'db/migrations/V001__platform.sql\0db/migrations/R__roles_and_grants.sql\0db/migrations/V009__new.sql\0',
      diff: 'M\0db/migrations/R__roles_and_grants.sql\0A\0db/migrations/V009__new.sql\0',
    };
    const runner = (cmd, args) => ({
      status: 0,
      stdout: Buffer.from(args.includes('--others') ? '' : outputs[args[0]]),
    });
    const quiet = console.log;
    console.log = () => {};
    try {
      expect(main([], { GITHUB_EVENT_BEFORE: 'base' }, { runner })).toBe(0);
    } finally {
      console.log = quiet;
    }
  });

  it('main rejects a renamed released file and an equal new version', () => {
    const outputs = {
      'merge-base': 'base\n',
      'ls-tree': 'db/migrations/V001__platform.sql\0',
      'ls-files': 'db/migrations/V002__platform.sql\0db/migrations/V001__again.sql\0',
      diff: 'R100\0db/migrations/V001__platform.sql\0db/migrations/V002__platform.sql\0A\0db/migrations/V001__again.sql\0',
    };
    const runner = (cmd, args) => ({
      status: 0,
      stdout: Buffer.from(args.includes('--others') ? '' : outputs[args[0]]),
    });
    const lines = [];
    const quiet = console.error;
    console.error = (line) => lines.push(line);
    try {
      expect(main([], { GITHUB_EVENT_BEFORE: 'base' }, { runner })).toBe(1);
    } finally {
      console.error = quiet;
    }
    expect(lines).toEqual([
      'db/migrations/V001__platform.sql: released versioned migration cannot be modified, deleted, copied over, or renamed',
      'db/migrations/V001__again.sql: new version 001 must be later than base version 001',
    ]);
  });

  describe('baseline reset', () => {
    const oldFiles = [
      'db/migrations/V001__platform.sql',
      'db/migrations/V002__packs.sql',
      'db/migrations/R__roles_and_grants.sql',
    ];
    const deletions = [
      { status: 'D', path: 'db/migrations/V001__platform.sql' },
      { status: 'D', path: 'db/migrations/V002__packs.sql' },
    ];
    const baselineAdd = { status: 'A', path: 'db/migrations/V001__baseline.sql' };
    const options = { baseFiles: oldFiles, schemaVersion: '001' };

    it('allows deleting every versioned file and adding exactly the baseline', () => {
      const changes = [...deletions, baselineAdd];
      expect(isBaselineReset(changes, oldFiles, '001')).toBe(true);
      expect(checkReleasedUnchanged(changes, options)).toEqual([]);
    });

    it('rejects a reset that keeps one old file', () => {
      const changes = [deletions[0], baselineAdd];
      expect(checkReleasedUnchanged(changes, options).map(({ file }) => file)).toEqual([
        'db/migrations/V001__platform.sql',
      ]);
    });

    it('rejects a reset that adds a second new versioned file', () => {
      const changes = [
        ...deletions,
        baselineAdd,
        { status: 'A', path: 'db/migrations/V002__more.sql' },
      ];
      expect(isBaselineReset(changes, oldFiles, '001')).toBe(false);
      expect(checkReleasedUnchanged(changes, options)).toHaveLength(2);
    });

    it('rejects a reset that edits repeatable files', () => {
      const changes = [
        ...deletions,
        baselineAdd,
        { status: 'M', path: 'db/migrations/R__roles_and_grants.sql' },
      ];
      expect(checkReleasedUnchanged(changes, options)).toEqual([
        {
          file: 'db/migrations/R__roles_and_grants.sql',
          rule: 'a baseline reset cannot change repeatable migrations',
        },
      ]);
    });

    it('rejects a reset when the expected schema version is not the baseline version', () => {
      const changes = [...deletions, baselineAdd];
      expect(
        checkReleasedUnchanged(changes, { baseFiles: oldFiles, schemaVersion: '002' }),
      ).toHaveLength(2);
    });

    it('rejects a later edit to the baseline', () => {
      const changes = [{ status: 'M', path: 'db/migrations/V001__baseline.sql' }];
      const base = ['db/migrations/V001__baseline.sql'];
      expect(checkReleasedUnchanged(changes, { baseFiles: base, schemaVersion: '001' })).toEqual([
        {
          file: 'db/migrations/V001__baseline.sql',
          rule: 'released versioned migration cannot be modified, deleted, copied over, or renamed',
        },
      ]);
    });

    it('main accepts the exact reset end to end', () => {
      const outputs = {
        'merge-base': 'base\n',
        'ls-tree': oldFiles.join('\0') + '\0',
        'ls-files': 'db/migrations/V001__baseline.sql\0db/migrations/R__roles_and_grants.sql\0',
        diff: 'D\0db/migrations/V001__platform.sql\0D\0db/migrations/V002__packs.sql\0A\0db/migrations/V001__baseline.sql\0',
      };
      const runner = (_cmd, args) => ({
        status: 0,
        stdout: Buffer.from(args.includes('--others') ? '' : outputs[args[0]]),
      });
      const quiet = console.log;
      console.log = () => {};
      try {
        expect(main([], { GITHUB_EVENT_BEFORE: 'base' }, { runner })).toBe(0);
      } finally {
        console.log = quiet;
      }
    });
  });
});
