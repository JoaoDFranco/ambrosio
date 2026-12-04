// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import {
  BLUEPRINTS_ROUTES,
  AgentBagQuery,
  COMPILE_TARGETS,
  CompileBlueprintQuery,
  ExportAgentRequest,
  ImportAgentRequest,
  ProposeAgentRequest,
  TrustAgentRequest,
} from './blueprints';

describe('blueprints API schemas', () => {
  it('registers eighteen blueprint module routes', () => {
    expect(BLUEPRINTS_ROUTES).toHaveLength(18);
  });

  it('CompileBlueprintQuery accepts only documented compile targets', () => {
    for (const target of COMPILE_TARGETS) {
      expect(Value.Check(CompileBlueprintQuery, { target })).toBe(true);
    }
    expect(Value.Check(CompileBlueprintQuery, { target: 'docker-image' })).toBe(false);
  });

  it('ImportAgentRequest rejects unpinned git sources and 64-hex commits', () => {
    expect(
      Value.Check(ImportAgentRequest, {
        source: { kind: 'git', url: 'https://example.com/r.git' },
      }),
    ).toBe(false);
    expect(
      Value.Check(ImportAgentRequest, {
        source: {
          kind: 'git',
          url: 'https://example.com/r.git',
          commit: 'a'.repeat(64),
        },
      }),
    ).toBe(false);
    expect(
      Value.Check(ImportAgentRequest, {
        source: {
          kind: 'git',
          url: 'https://example.com/r.git',
          commit: 'b'.repeat(40),
        },
      }),
    ).toBe(true);
  });

  it('AgentBagQuery treats layer and status as optional filters', () => {
    expect(Value.Check(AgentBagQuery, { limit: 50 })).toBe(true);
    expect(Value.Check(AgentBagQuery, { layer: 'team', status: 'active', extra: true })).toBe(
      false,
    );
  });

  it('TrustAgentRequest keeps approvalId optional while requiring version', () => {
    expect(Value.Check(TrustAgentRequest, { version: '1.0.0' })).toBe(true);
    expect(Value.Check(TrustAgentRequest, {})).toBe(false);
  });

  it('ProposeAgentRequest keeps approvalId optional for catalogue writes', () => {
    expect(Value.Check(ProposeAgentRequest, { rationale: 'share with team' })).toBe(true);
  });

  it('ExportAgentRequest accepts only skill export modes', () => {
    expect(Value.Check(ExportAgentRequest, { mode: 'skill+public' })).toBe(true);
    expect(Value.Check(ExportAgentRequest, { mode: 'full-repo' })).toBe(false);
  });
});
