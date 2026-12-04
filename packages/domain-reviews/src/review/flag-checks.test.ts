// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  FLAG_CHECK_IDS,
  runFlagChecks,
  type FlagCheckConfig,
  type FlagCheckContext,
  type ParsedDiff,
} from './flag-checks';

const sampleConfig: FlagCheckConfig = {
  declarationPathGlob: '**/flags.ts',
  declarationPattern: String.raw`^\s*'([A-Za-z][A-Za-z0-9_]*)',?\s*$`,
  flagCheckCallPattern: String.raw`isEnabled\('{flag}'\)`,
  testPathGlob: '**/*.test.ts',
  testEnablePattern: String.raw`enableFlag\('{flag}'\)`,
  cleanupTicketPattern: '[A-Z]+-\\d+',
};

function flagsFile(hunkLines: ParsedDiff['files'][number]['hunks'][number]['lines']): ParsedDiff {
  return {
    files: [
      {
        path: 'src/flags.ts',
        status: 'modified',
        hunks: [{ lines: hunkLines }],
      },
    ],
  };
}

describe('runFlagChecks', () => {
  it('reports five seeded violations as fail for the rollout eval fixture shape', () => {
    const diff: ParsedDiff = {
      files: [
        {
          path: 'src/flags.ts',
          status: 'modified',
          hunks: [
            {
              lines: [
                { kind: 'context', text: "  'ZuluFeature',", newLine: 1 },
                { kind: 'add', text: "  'AlphaFeature',", newLine: 2 },
                { kind: 'del', text: "  'LegacyFeature',", oldLine: 3 },
                { kind: 'add', text: "  'RenamedFeature',", newLine: 3 },
              ],
            },
          ],
        },
        {
          path: 'src/service.ts',
          status: 'modified',
          hunks: [{ lines: [{ kind: 'add', text: 'export const x = 1;', newLine: 4 }] }],
        },
      ],
    };
    const context: FlagCheckContext = {
      featureFlagPlan: {
        flagName: 'AlphaFeature',
        type: 'ProjectFeature',
        default: 'off',
        cleanupTicket: 'to create',
      },
    };
    const report = runFlagChecks(diff, sampleConfig, context);
    const byCheck = new Map(report.results.map((result) => [result.check, result.status]));
    expect(byCheck.get('flag-doc-comment')).toBe('fail');
    expect(byCheck.get('flag-sorted')).toBe('fail');
    expect(byCheck.get('flag-not-renamed')).toBe('fail');
    expect(byCheck.get('tests-enable-flag')).toBe('fail');
    expect(byCheck.get('cleanup-ticket')).toBe('fail');
    expect(report.dimension).toBe('rollout-flags');
    expect(report.results.map((result) => result.check)).toEqual([...FLAG_CHECK_IDS]);
  });

  it('passes all six checks for a compliant diff', () => {
    const diff: ParsedDiff = {
      files: [
        {
          path: 'src/flags.ts',
          status: 'modified',
          hunks: [
            {
              lines: [
                { kind: 'context', text: "  'MangoFeature',", newLine: 2 },
                { kind: 'context', text: '  /** gates billing */', newLine: 3 },
                { kind: 'add', text: "  'PapayaFeature',", newLine: 4 },
              ],
            },
          ],
        },
        {
          path: 'src/billing.ts',
          status: 'modified',
          hunks: [
            {
              lines: [{ kind: 'add', text: "if (isEnabled('PapayaFeature')) {", newLine: 10 }],
            },
          ],
        },
        {
          path: 'src/billing.test.ts',
          status: 'modified',
          hunks: [
            {
              lines: [{ kind: 'add', text: "enableFlag('PapayaFeature');", newLine: 5 }],
            },
          ],
        },
      ],
    };
    const context: FlagCheckContext = {
      featureFlagPlan: {
        flagName: 'PapayaFeature',
        type: 'ProjectFeature',
        default: 'off',
        cleanupTicket: 'DEMO-1234',
      },
      prBody: 'Rollout behind PapayaFeature. Cleanup DEMO-1234.',
    };
    const report = runFlagChecks(diff, sampleConfig, context);
    expect(report.results.every((result) => result.status === 'pass')).toBe(true);
  });

  it('returns unknown for every check when config is missing and not_applicable without flag changes', () => {
    const emptyDiff: ParsedDiff = { files: [] };
    const unknownReport = runFlagChecks(emptyDiff, undefined, {});
    expect(unknownReport.results.every((result) => result.status === 'unknown')).toBe(true);

    const naReport = runFlagChecks(emptyDiff, sampleConfig, {});
    expect(naReport.results.every((result) => result.status === 'not_applicable')).toBe(true);
  });

  it('treats removal without replacement as pass while remove-plus-add in one hunk fails rename check', () => {
    const removalOnly = runFlagChecks(
      flagsFile([{ kind: 'del', text: "  'RetiredFeature',", oldLine: 4 }]),
      sampleConfig,
      {
        featureFlagPlan: {
          flagName: 'Other',
          type: 'ProjectFeature',
          default: 'off',
          cleanupTicket: 'DEMO-99',
        },
      },
    );
    expect(removalOnly.results.find((r) => r.check === 'flag-not-renamed')?.status).toBe('pass');
    expect(removalOnly.results.find((r) => r.check === 'flag-not-renamed')?.message).toContain(
      'removed without a replacement',
    );

    const renamed = runFlagChecks(
      flagsFile([
        { kind: 'del', text: "  'OldName',", oldLine: 2 },
        { kind: 'add', text: "  'NewName',", newLine: 2 },
      ]),
      sampleConfig,
      {
        featureFlagPlan: {
          flagName: 'NewName',
          type: 'ProjectFeature',
          default: 'off',
          cleanupTicket: 'DEMO-100',
        },
      },
    );
    expect(renamed.results.find((r) => r.check === 'flag-not-renamed')?.status).toBe('fail');
  });

  it('fails flag-check-called when production files omit the check or the plan flag is never referenced', () => {
    const missingCall = runFlagChecks(
      flagsFile([
        { kind: 'context', text: '  /** docs */', newLine: 1 },
        { kind: 'add', text: "  'NeedsCall',", newLine: 2 },
      ]),
      sampleConfig,
      {
        featureFlagPlan: {
          flagName: 'NeedsCall',
          type: 'ProjectFeature',
          default: 'off',
          cleanupTicket: 'DEMO-200',
        },
      },
    );
    expect(missingCall.results.find((r) => r.check === 'flag-check-called')?.status).toBe('fail');

    const unreferencedPlan = runFlagChecks(
      { files: [{ path: 'README.md', status: 'modified', hunks: [{ lines: [] }] }] },
      sampleConfig,
      {
        featureFlagPlan: {
          flagName: 'GhostFlag',
          type: 'ProjectFeature',
          default: 'off',
          cleanupTicket: 'DEMO-201',
        },
      },
    );
    expect(unreferencedPlan.results.find((r) => r.check === 'flag-check-called')?.status).toBe(
      'fail',
    );
    expect(
      unreferencedPlan.results.find((r) => r.check === 'flag-check-called')?.message,
    ).toContain('never declares or references');
  });

  it('sorts evidence by path then line', () => {
    const diff: ParsedDiff = {
      files: [
        {
          path: 'src/flags.ts',
          status: 'modified',
          hunks: [
            {
              lines: [
                { kind: 'add', text: "  'ZFeature',", newLine: 9 },
                { kind: 'add', text: "  'AFeature',", newLine: 2 },
              ],
            },
          ],
        },
      ],
    };
    const report = runFlagChecks(diff, sampleConfig, {
      featureFlagPlan: {
        flagName: 'AFeature',
        type: 'ProjectFeature',
        default: 'off',
        cleanupTicket: 'DEMO-300',
      },
    });
    const sorted = report.results.find((r) => r.check === 'flag-sorted');
    expect(sorted?.evidence.map((entry) => `${entry.path}:${entry.line}`)).toEqual([
      'src/flags.ts:2',
      'src/flags.ts:9',
    ]);
  });

  it('returns unknown when config patterns are invalid or lack a capture group', () => {
    const diff = flagsFile([{ kind: 'add', text: "  'X',", newLine: 1 }]);
    const badCallRegex: FlagCheckConfig = {
      ...sampleConfig,
      flagCheckCallPattern: String.raw`isEnabled('{flag}'`,
    };
    expect(
      runFlagChecks(diff, badCallRegex, {}).results.every((result) => result.status === 'unknown'),
    ).toBe(true);

    const noCapture: FlagCheckConfig = {
      ...sampleConfig,
      declarationPattern: String.raw`^\s*'[A-Za-z]+',?\s*$`,
    };
    expect(
      runFlagChecks(diff, noCapture, {}).results.every((result) => result.status === 'unknown'),
    ).toBe(true);

    const missingPlaceholder: FlagCheckConfig = {
      ...sampleConfig,
      flagCheckCallPattern: 'isEnabled()',
    };
    expect(
      runFlagChecks(diff, missingPlaceholder, {}).results.every(
        (result) => result.status === 'unknown',
      ),
    ).toBe(true);
  });

  it('fails flag-check-called when the plan names a different flag than the one declared', () => {
    const diff: ParsedDiff = {
      files: [
        {
          path: 'src/flags.ts',
          status: 'modified',
          hunks: [
            {
              lines: [
                { kind: 'context', text: '  /** docs */', newLine: 1 },
                { kind: 'add', text: "  'DeclaredOnly',", newLine: 2 },
              ],
            },
          ],
        },
        {
          path: 'src/work.ts',
          status: 'modified',
          hunks: [
            {
              lines: [{ kind: 'add', text: "if (isEnabled('DeclaredOnly')) {", newLine: 3 }],
            },
          ],
        },
      ],
    };
    const report = runFlagChecks(diff, sampleConfig, {
      featureFlagPlan: {
        flagName: 'PlannedOnly',
        type: 'ProjectFeature',
        default: 'off',
        cleanupTicket: 'DEMO-400',
      },
    });
    const called = report.results.find((result) => result.check === 'flag-check-called');
    expect(called?.status).toBe('fail');
    expect(called?.message).toContain('never declares or references');
  });

  it('detects flag renames on file rename and passes a pure move', () => {
    const renamedFlag = runFlagChecks(
      {
        files: [
          {
            path: 'src/registry/flags.ts',
            oldPath: 'src/flags.ts',
            status: 'renamed',
            hunks: [
              {
                lines: [
                  { kind: 'del', text: "  'SameOld',", oldLine: 1 },
                  { kind: 'add', text: "  'DifferentNew',", newLine: 1 },
                ],
              },
            ],
          },
        ],
      },
      sampleConfig,
      {},
    );
    expect(renamedFlag.results.find((r) => r.check === 'flag-not-renamed')?.status).toBe('fail');

    const pureMove = runFlagChecks(
      {
        files: [
          {
            path: 'lib/flags.ts',
            oldPath: 'src/flags.ts',
            status: 'renamed',
            hunks: [
              {
                lines: [{ kind: 'context', text: "  'StableFeature',", newLine: 2, oldLine: 2 }],
              },
            ],
          },
        ],
      },
      sampleConfig,
      {},
    );
    expect(pureMove.results.find((r) => r.check === 'flag-not-renamed')?.status).toBe('pass');
  });

  it('matches declaration globs at the repository root', () => {
    const config: FlagCheckConfig = {
      ...sampleConfig,
      declarationPathGlob: '**/flags.ts',
    };
    const diff: ParsedDiff = {
      files: [
        {
          path: 'flags.ts',
          status: 'modified',
          hunks: [
            {
              lines: [
                { kind: 'context', text: '  /** note */', newLine: 1 },
                { kind: 'add', text: "  'RootFlag',", newLine: 2 },
              ],
            },
          ],
        },
        {
          path: 'app.ts',
          status: 'modified',
          hunks: [{ lines: [{ kind: 'add', text: "isEnabled('RootFlag')", newLine: 1 }] }],
        },
      ],
    };
    const report = runFlagChecks(diff, config, {
      featureFlagPlan: {
        flagName: 'RootFlag',
        type: 'ProjectFeature',
        default: 'off',
        cleanupTicket: 'DEMO-500',
      },
    });
    expect(report.results.find((r) => r.check === 'flag-doc-comment')?.status).toBe('pass');
  });

  it('escapes regex metacharacters in flag names when matching call patterns', () => {
    const diff: ParsedDiff = {
      files: [
        {
          path: 'src/flags.ts',
          status: 'modified',
          hunks: [
            {
              lines: [
                { kind: 'context', text: '  /** note */', newLine: 1 },
                { kind: 'add', text: "  'A.B',", newLine: 2 },
              ],
            },
          ],
        },
        {
          path: 'src/work.ts',
          status: 'modified',
          hunks: [{ lines: [{ kind: 'add', text: "isEnabled('AxB')", newLine: 1 }] }],
        },
      ],
    };
    const report = runFlagChecks(diff, sampleConfig, {
      featureFlagPlan: {
        flagName: 'A.B',
        type: 'ProjectFeature',
        default: 'off',
        cleanupTicket: 'DEMO-600',
      },
    });
    expect(report.results.find((r) => r.check === 'flag-check-called')?.status).toBe('fail');
  });
});
