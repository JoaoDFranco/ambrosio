// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { ApprovalViewSchema } from '../approvals';
import { settingDefault } from '../settings';
import {
  BackupResponse,
  MAX_RESULT_BYTES,
  MCP_EVIDENCE_CALLS_PER_STEP,
  MCP_TOOL_INPUT_SCHEMAS,
  MCP_TOOL_NAMES,
  MCP_TOOL_OUTPUT_SCHEMAS,
  GetEvidenceOutput,
  InvokeMcpToolRequest,
  TraceDecisionOutput,
  CreateChatRequest,
  CreateSqlQuestionRequest,
  RecordMcpCallRequest,
  RestoreEcosystemRequest,
  TogglesResponse,
  UpdateSettingsRequest,
} from './platform';

const sha256 = `sha256:${'d'.repeat(64)}`;

describe('platform API schemas', () => {
  it('ApprovalResponse shape includes payloadHash and preview from ApprovalView', () => {
    const view = {
      id: '018f1234-5678-7890-abcd-ef1234567890',
      action: 'slack.post' as const,
      payloadHash: sha256,
      preview: { text: 'hello' },
      binding: { destination: '#team' },
      status: 'issued' as const,
      issuedAt: '2026-03-28T12:00:00Z',
      expiresAt: '2026-03-28T12:15:00Z',
      consumedAt: null,
    };
    expect(Value.Check(ApprovalViewSchema, view)).toBe(true);
  });

  it('TogglesResponse items carry key, mode, locked and setByLayer', () => {
    expect(
      Value.Check(TogglesResponse, {
        items: [
          {
            key: 'slack.post',
            mode: 'off',
            locked: false,
            setByLayer: 'core',
          },
        ],
      }),
    ).toBe(true);
  });

  it('UpdateSettingsRequest rejects unknown setting keys', () => {
    expect(
      Value.Check(UpdateSettingsRequest, {
        values: {
          'runs.maxConcurrent': settingDefault('runs.maxConcurrent'),
        },
      }),
    ).toBe(true);
    expect(Value.Check(UpdateSettingsRequest, { values: { 'not.a.setting': 1 } })).toBe(false);
  });

  it('RestoreEcosystemRequest rejects a malformed archive date', () => {
    expect(Value.Check(RestoreEcosystemRequest, { date: '2026-03-01' })).toBe(true);
    expect(Value.Check(RestoreEcosystemRequest, { date: '03-01-2026' })).toBe(false);
  });

  it('RestoreEcosystemRequest rejects an approval id because restore is ungated', () => {
    expect(
      Value.Check(RestoreEcosystemRequest, {
        date: '2026-03-01',
        approvalId: '018f1234-5678-7890-abcd-ef1234567890',
      }),
    ).toBe(false);
  });

  it('BackupResponse requires a sha256 digest and a byte size', () => {
    const backup = {
      id: '018f1234-5678-7890-abcd-ef1234567890',
      path: '/home/ambrosio/backups/ws-oss.dump',
      sizeBytes: 1024,
      sha256: 'a'.repeat(64),
      createdAt: '2026-03-28T12:00:00Z',
    };
    expect(Value.Check(BackupResponse, backup)).toBe(true);
    expect(
      Value.Check(BackupResponse, {
        id: backup.id,
        path: backup.path,
        sizeBytes: backup.sizeBytes,
        createdAt: backup.createdAt,
      }),
    ).toBe(false);
    expect(Value.Check(BackupResponse, { ...backup, sha256: 'A'.repeat(64) })).toBe(false);
    expect(Value.Check(BackupResponse, { ...backup, sizeBytes: -1 })).toBe(false);
  });

  it('CreateChatRequest rejects an unknown chatKind', () => {
    expect(Value.Check(CreateChatRequest, { chatKind: 'brain' })).toBe(true);
    expect(Value.Check(CreateChatRequest, { chatKind: 'unknown' })).toBe(false);
  });

  it('RecordMcpCallRequest rejects a non-sha256 resultHash', () => {
    expect(
      Value.Check(RecordMcpCallRequest, {
        server: 'ambrosio',
        tool: 'search',
        args: { q: 'test' },
        resultHash: 'deadbeef',
        at: '2026-03-28T12:00:00Z',
      }),
    ).toBe(false);
    expect(
      Value.Check(RecordMcpCallRequest, {
        server: 'ambrosio',
        tool: 'search',
        args: { q: 'test' },
        resultHash: sha256,
        at: '2026-03-28T12:00:00Z',
      }),
    ).toBe(true);
  });

  it('CreateSqlQuestionRequest requires a non-empty question string', () => {
    expect(Value.Check(CreateSqlQuestionRequest, { question: 'How many runs?' })).toBe(true);
    expect(Value.Check(CreateSqlQuestionRequest, { question: '' })).toBe(false);
  });

  it('declares exactly six read-only MCP tools with an input and output schema each', () => {
    expect([...MCP_TOOL_NAMES]).toEqual([
      'check_coverage',
      'search',
      'get_unit',
      'get_evidence',
      'get_project_hub',
      'trace_decision',
    ]);
    expect(Object.keys(MCP_TOOL_INPUT_SCHEMAS).sort()).toEqual([...MCP_TOOL_NAMES].sort());
    expect(Object.keys(MCP_TOOL_OUTPUT_SCHEMAS).sort()).toEqual([...MCP_TOOL_NAMES].sort());
    expect(MCP_EVIDENCE_CALLS_PER_STEP).toBe(5);
    expect(MAX_RESULT_BYTES).toBe(512_000);
  });

  it('MCP tool inputs reject unknown keys and out-of-range values', () => {
    const search = MCP_TOOL_INPUT_SCHEMAS.search;
    expect(Value.Check(search, { query: 'q', limit: 20, filters: { brain: 'team' } })).toBe(true);
    expect(Value.Check(search, { query: 'q', limit: 21 })).toBe(false);
    expect(Value.Check(search, { query: '' })).toBe(false);
    expect(Value.Check(search, { query: 'q', extra: 1 })).toBe(false);
    expect(Value.Check(search, { query: 'q', filters: { other: 'x' } })).toBe(false);
    expect(Value.Check(MCP_TOOL_INPUT_SCHEMAS.get_unit, { key: 'k', rev: 0 })).toBe(false);
    expect(
      Value.Check(MCP_TOOL_INPUT_SCHEMAS.trace_decision, { key: 'k', direction: 'sideways' }),
    ).toBe(false);
    expect(
      Value.Check(MCP_TOOL_INPUT_SCHEMAS.trace_decision, { key: 'k', direction: 'upstream' }),
    ).toBe(true);
  });

  it('MCP outputs carry structured citations and bound precedents at five', () => {
    const node = { unitKey: 'u', rev: 1, summary: 's' };
    const base = { chain: [node], blastRadius: [], citations: [] };
    expect(Value.Check(TraceDecisionOutput, { ...base, precedents: Array(5).fill(node) })).toBe(
      true,
    );
    expect(Value.Check(TraceDecisionOutput, { ...base, precedents: Array(6).fill(node) })).toBe(
      false,
    );
    expect(
      Value.Check(GetEvidenceOutput, {
        spans: [{ sourceId: 's', locator: 'l', quote: 'q', quoteHash: sha256 }],
        budgetRemaining: 4,
        truncated: false,
        withheld: 0,
        citations: [{ unitKey: 'u', rev: 1, brain: 'team' }],
      }),
    ).toBe(true);
    expect(
      Value.Check(GetEvidenceOutput, {
        spans: [],
        budgetRemaining: 4,
        withheld: 0,
        citations: [],
      }),
    ).toBe(false);
  });

  it('InvokeMcpToolRequest accepts an optional session id and rejects a malformed one', () => {
    const base = { tool: 'search', arguments: {} };
    expect(Value.Check(InvokeMcpToolRequest, base)).toBe(true);
    expect(
      Value.Check(InvokeMcpToolRequest, {
        ...base,
        sessionId: '018f1234-5678-7890-abcd-ef1234567890',
      }),
    ).toBe(true);
    expect(Value.Check(InvokeMcpToolRequest, { ...base, sessionId: 'nope' })).toBe(false);
  });
});
