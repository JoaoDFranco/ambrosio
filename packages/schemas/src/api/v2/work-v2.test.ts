// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { HoverCodeExplainerPayloadSchema } from '../../v2/hover-explainer-v2';
import { HarnessProbeResultSchema } from '../../v2/harness-schemas';
import { toFastifyPath } from '../workspace-prefix';
import {
  CockpitVerdictRequest,
  COCKPIT_ROUTES,
  DEBATE_REFEREE_ACTIONS,
  EGM_COMMANDS,
  EGM_ROUTES,
  EgmCommandParams,
  EgmCommandRequest,
  EgmDriftReportQuery,
  HARNESS_ROUTES,
  HOVER_ROUTES,
  HoverExplainRequest,
  HoverFollowUpRequest,
  ImportHarnessArtifactsRequest,
  MinedPatternSchema,
  RefereeDebateRequest,
  SELF_IMPROVEMENT_ROUTES,
  SelfImprovementMatrixSchema,
  ShellExportRequest,
} from './work-v2';

const ALL_TABLES = [
  ['harness', HARNESS_ROUTES],
  ['self-improvement', SELF_IMPROVEMENT_ROUTES],
  ['egm', EGM_ROUTES],
  ['cockpit', COCKPIT_ROUTES],
  ['hover', HOVER_ROUTES],
] as const;

const UUID = '018f1234-5678-7890-abcd-ef1234567890';
const SHA = `sha256:${'a'.repeat(64)}`;
const GROUND_TRUTH = `git:${'a'.repeat(40)}`;

describe('work v2 route tables', () => {
  it('declare each method and path once across every table', () => {
    const keys = ALL_TABLES.flatMap(([, table]) =>
      table.map((entry) => `${entry.method} ${toFastifyPath(entry.path)}`),
    );
    expect(new Set(keys).size).toBe(keys.length);
  });

  it.each(ALL_TABLES)('keep every %s path unprefixed with {param} placeholders', (_name, table) => {
    for (const entry of table) {
      expect(entry.path.startsWith('/')).toBe(true);
      expect(entry.path.startsWith('/api')).toBe(false);
      expect(entry.path).not.toMatch(/:[a-zA-Z]/);
    }
  });

  it('mark only the job event route as a stream and bind the shell export to its approval action', () => {
    const streams = ALL_TABLES.flatMap(([, table]) =>
      table.filter((entry) => 'sse' in entry).map((entry) => entry.path),
    );
    expect(streams).toEqual(['/egm/jobs/{id}/events']);
    const guarded = ALL_TABLES.flatMap(([, table]) =>
      table
        .filter((entry) => 'approvalAction' in entry)
        .map((entry) => [entry.path, 'approvalAction' in entry ? entry.approvalAction : null]),
    );
    expect(guarded).toEqual([['/self-improvement/shell-export', 'shell.export']]);
  });

  it('reuse the shared harness and hover payload schemas', () => {
    const hover = HOVER_ROUTES.find((entry) => entry.path === '/code/hover-explain');
    expect(hover?.response).toBe(HoverCodeExplainerPayloadSchema);
    const discovery = HARNESS_ROUTES.find((entry) => entry.path === '/harnesses');
    expect(discovery?.response.properties.items.items).toBe(HarnessProbeResultSchema);
  });

  it('accept exactly the five checkboxes of the self-improvement matrix', () => {
    const matrix = {
      suggestSkills: true,
      suggestSensors: false,
      suggestShellAliases: false,
      suggestHooks: true,
      autoRunTier3Harbor: false,
    };
    expect(Value.Check(SelfImprovementMatrixSchema, matrix)).toBe(true);
    expect(Value.Check(SelfImprovementMatrixSchema, { ...matrix, suggestAll: true })).toBe(false);
    expect(Value.Check(SelfImprovementMatrixSchema, { suggestSkills: true })).toBe(false);
  });

  it('require at least four sessions on two days for a mined pattern and carry no arguments', () => {
    const pattern = { patternKey: 'a>b', steps: ['git status'], support: 4, distinctDays: 2 };
    expect(Value.Check(MinedPatternSchema, pattern)).toBe(true);
    expect(Value.Check(MinedPatternSchema, { ...pattern, support: 3 })).toBe(false);
    expect(Value.Check(MinedPatternSchema, { ...pattern, distinctDays: 1 })).toBe(false);
    expect(Value.Check(MinedPatternSchema, { ...pattern, arguments: ['--token'] })).toBe(false);
  });

  it('limit shell export names to shell-safe aliases and take no target path', () => {
    const request = {
      proposalId: UUID,
      entries: [{ name: 'gs', body: 'git status' }],
    };
    expect(Value.Check(ShellExportRequest, request)).toBe(true);
    expect(Value.Check(ShellExportRequest, { ...request, approvalId: UUID })).toBe(true);
    expect(Value.Check(ShellExportRequest, { ...request, path: '/tmp/out.sh' })).toBe(false);
    expect(
      Value.Check(ShellExportRequest, { ...request, entries: [{ name: 'Bad Name', body: 'x' }] }),
    ).toBe(false);
    expect(Value.Check(ShellExportRequest, { ...request, entries: [] })).toBe(false);
  });

  it('import harness artifacts only from a known harness and a repository-relative path', () => {
    expect(Value.Check(ImportHarnessArtifactsRequest, { from: 'codex', path: '.codex/a.md' })).toBe(
      true,
    );
    expect(Value.Check(ImportHarnessArtifactsRequest, { from: 'codex', path: '../a.md' })).toBe(
      false,
    );
    expect(Value.Check(ImportHarnessArtifactsRequest, { from: 'emacs', path: 'a.md' })).toBe(false);
  });

  it('name the five EGM commands and give each a body shape', () => {
    expect([...EGM_COMMANDS]).toEqual(['bootstrap', 'brainstorm', 'draft', 'review', 'resolve']);
    for (const command of EGM_COMMANDS) {
      expect(Value.Check(EgmCommandParams, { command })).toBe(true);
    }
    expect(Value.Check(EgmCommandParams, { command: 'publish' })).toBe(false);
    const review = { sessionId: UUID, specMarkdown: '# Spec', targetRepoFiles: ['src/a.ts'] };
    expect(Value.Check(EgmCommandRequest, review)).toBe(true);
    expect(Value.Check(EgmCommandRequest, { ...review, history: [] })).toBe(false);
    expect(
      Value.Check(EgmCommandRequest, { sessionId: UUID, specSha256: 'abc', decisions: [] }),
    ).toBe(false);
    expect(Value.Check(EgmDriftReportQuery, { specSha: 'a'.repeat(64) })).toBe(true);
    expect(Value.Check(EgmDriftReportQuery, {})).toBe(false);
  });

  it('bind a cockpit verdict to revision, payload hash and ground truth', () => {
    const verdict = {
      mode: 'claim_vs_code',
      claimId: 'subject#0',
      verdict: 'verify',
      baseRev: 1,
      payloadHash: SHA,
      groundTruthSha: GROUND_TRUTH,
    };
    expect(Value.Check(CockpitVerdictRequest, verdict)).toBe(true);
    expect(Value.Check(CockpitVerdictRequest, { ...verdict, verdict: 'dismiss' })).toBe(false);
    expect(Value.Check(CockpitVerdictRequest, { ...verdict, groundTruthSha: undefined })).toBe(
      false,
    );
    expect(Value.Check(CockpitVerdictRequest, { ...verdict, groundTruthSha: 'HEAD' })).toBe(false);
    expect(
      Value.Check(CockpitVerdictRequest, {
        ...verdict,
        mode: 'doc_vs_schema',
        groundTruthSha: `ddl:sha256:${'b'.repeat(64)}`,
      }),
    ).toBe(true);
  });

  it('accept only the three referee actions', () => {
    expect([...DEBATE_REFEREE_ACTIONS]).toEqual([
      'agree_with_refuter',
      'dismiss_critique',
      'turn_into_hard_constraint',
    ]);
    for (const action of DEBATE_REFEREE_ACTIONS) {
      expect(Value.Check(RefereeDebateRequest, { critiqueId: 'c-1', action })).toBe(true);
    }
    expect(Value.Check(RefereeDebateRequest, { critiqueId: 'c-1', action: 'agree' })).toBe(false);
  });

  it('describe a hover by byte range and bound a follow-up question', () => {
    const hover = {
      repoSlug: 'acme/app',
      filePath: 'src/a.ts',
      blobSha: 'a'.repeat(40),
      astNodeRange: { startByte: 0, endByte: 10 },
    };
    expect(Value.Check(HoverExplainRequest, hover)).toBe(true);
    expect(Value.Check(HoverExplainRequest, { ...hover, filePath: '/abs/a.ts' })).toBe(false);
    expect(
      Value.Check(HoverExplainRequest, { ...hover, astNodeRange: { startByte: -1, endByte: 4 } }),
    ).toBe(false);
    expect(Value.Check(HoverFollowUpRequest, { cardId: 'c', question: 'Why?' })).toBe(true);
    expect(Value.Check(HoverFollowUpRequest, { cardId: 'c', question: '' })).toBe(false);
    expect(Value.Check(HoverFollowUpRequest, { cardId: 'c', question: 'x'.repeat(1001) })).toBe(
      false,
    );
  });
});
