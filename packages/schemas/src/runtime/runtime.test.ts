// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { DEFAULT_SERVER_PORT } from '../common';
import { AgentEvent, AgentTurnRequest } from './agent-events';
import { HOME_CONFIG_DEFAULTS, HOME_DIRS, HomeConfig } from './home-config';
import {
  OutputContract,
  RUN_EVENT_TYPES,
  RunEvent,
  RunStepSpec,
  STEP_RESULT_STATUSES,
  StepResult,
} from './runner';
import {
  DEFAULT_TOOL_POLICY_NETWORK,
  MANDATORY_DENIED_SHELL,
  McpToolGrant,
  ToolPolicy,
  matchesShellDenyPrefix,
  withMandatoryDenials,
} from './tool-policy';

const hash = `sha256:${'a'.repeat(64)}`;

const baseToolPolicy: ToolPolicy = {
  version: 1,
  runId: 'run_1',
  stepId: 'step_1',
  shell: { allow: ['rg'], deny: ['custom-deny'] },
  mcp: { allow: [{ server: 'slack', tool: 'search' }] },
  network: false,
  writeRoots: ['/tmp/wt'],
  forbiddenFlags: [],
};

const runStepFixture = {
  worktreePath: '/tmp/wt',
  blueprint: { key: 'impl/run', version: '1.0.0', compiledHash: hash },
  model: { id: 'fast-coder' },
  prompt: 'Implement step.',
  contextPackPath: '/tmp/wt/.ambrosio/context/step/context.json',
  outputs: [{ path: 'out/result.json', schema: 'ambrosio.step-result@1' }],
  budgets: { timeoutSec: 600 },
  toolPolicy: baseToolPolicy,
};

describe('runtime acceptance and invariants', () => {
  it('RunStepSpec requires sha256 compiledHash and rejects output paths with ..', () => {
    expect(Value.Check(RunStepSpec, runStepFixture)).toBe(true);
    expect(
      Value.Check(RunStepSpec, {
        ...runStepFixture,
        blueprint: { ...runStepFixture.blueprint, compiledHash: 'not-a-hash' },
      }),
    ).toBe(false);
    expect(
      Value.Check(RunStepSpec, {
        ...runStepFixture,
        outputs: [{ path: '../escape.json', schema: 'ambrosio.step-result@1' }],
      }),
    ).toBe(false);
  });

  it('withMandatoryDenials adds --approve-mcps and git push without removing entries', () => {
    const merged = withMandatoryDenials(baseToolPolicy);
    expect(merged.shell.deny).toContain('custom-deny');
    expect(merged.shell.deny).toContain('git push');
    expect(merged.forbiddenFlags).toContain('--approve-mcps');
    expect(merged.shell.allow).toEqual(['rg']);
  });

  it('MCP tool wildcard is rejected', () => {
    expect(Value.Check(McpToolGrant, { server: 'slack', tool: '*' })).toBe(false);
    expect(Value.Check(McpToolGrant, { server: '*', tool: 'search' })).toBe(false);
  });

  it('AgentTurnRequest rejects apiKey; AgentEvent final requires typed blocks', () => {
    expect(
      Value.Check(AgentTurnRequest, {
        sessionId: '00000000-0000-4000-8000-000000000001',
        chatKind: 'brain',
        skill: 'brain-chat',
        mode: 'ask',
        workspacePath: '/tmp/wt',
        prompt: 'Hello',
      }),
    ).toBe(true);
    expect(
      Value.Check(AgentTurnRequest, {
        sessionId: '00000000-0000-4000-8000-000000000001',
        chatKind: 'brain',
        skill: 'brain-chat',
        mode: 'ask',
        workspacePath: '/tmp/wt',
        prompt: 'Hello',
        apiKey: 'secret',
      }),
    ).toBe(false);
    expect(
      Value.Check(AgentEvent, {
        type: 'final',
        blocks: [{ kind: 'answer', text: 'Done.' }],
      }),
    ).toBe(true);
    expect(Value.Check(AgentEvent, { type: 'final', blocks: [] })).toBe(false);
  });

  it('HomeConfig defaults validate; host 0.0.0.0 and password key are rejected', () => {
    expect(Value.Check(HomeConfig, HOME_CONFIG_DEFAULTS)).toBe(true);
    expect(HOME_CONFIG_DEFAULTS.server.port).toBe(DEFAULT_SERVER_PORT);
    expect(
      Value.Check(HomeConfig, {
        ...HOME_CONFIG_DEFAULTS,
        server: { host: '0.0.0.0', port: 3000 },
      }),
    ).toBe(false);
    expect(
      Value.Check(HomeConfig, {
        ...HOME_CONFIG_DEFAULTS,
        password: 'nope',
      }),
    ).toBe(false);
  });

  it('mandatory denials include gh api and gh pr comment', () => {
    expect(MANDATORY_DENIED_SHELL).toContain('gh api');
    expect(MANDATORY_DENIED_SHELL).toContain('gh pr comment');
    expect(matchesShellDenyPrefix('gh api repos/o/r', 'gh api')).toBe(true);
    expect(matchesShellDenyPrefix('gh pr comment --body hi', 'gh pr comment')).toBe(true);
  });

  it('RunEvent rejects unknown type and negative seq; StepResult accepts STEP_RESULT_STATUSES', () => {
    const started = {
      type: 'started',
      at: '2026-01-01T00:00:00Z',
      seq: 0,
    };
    expect(Value.Check(RunEvent, started)).toBe(true);
    expect(Value.Check(RunEvent, { ...started, seq: -1 })).toBe(false);
    expect(Value.Check(RunEvent, { ...started, type: 'unknown' })).toBe(false);
    for (const status of STEP_RESULT_STATUSES) {
      expect(
        Value.Check(StepResult, {
          status,
          artifacts: [],
          usage: { durationSec: 0 },
          costUsd: null,
        }),
      ).toBe(true);
    }
    expect(RUN_EVENT_TYPES).toHaveLength(8);
  });

  it('DEFAULT_TOOL_POLICY_NETWORK is false; empty allow lists validate', () => {
    expect(DEFAULT_TOOL_POLICY_NETWORK).toBe(false);
    const emptyAllow: ToolPolicy = {
      ...baseToolPolicy,
      shell: { allow: [], deny: [] },
    };
    expect(Value.Check(ToolPolicy, emptyAllow)).toBe(true);
  });

  it('unavailable AgentEvent requires reason and rejects extra fields', () => {
    expect(
      Value.Check(AgentEvent, {
        type: 'unavailable',
        reason: 'Cursor quota exceeded',
      }),
    ).toBe(true);
    expect(Value.Check(AgentEvent, { type: 'unavailable', reason: '', fallback: true })).toBe(
      false,
    );
  });

  it('HOME_DIRS equals the twelve home directories in order', () => {
    expect(HOME_DIRS).toEqual([
      'packs',
      'runs',
      'sources',
      'notes',
      'brain-mirror',
      'exports',
      'backups',
      'archive',
      'scratch',
      'catalogues',
      'agents',
      'logs',
    ]);
  });

  it('OutputContract rejects parent segments in path', () => {
    expect(Value.Check(OutputContract, { path: 'artifacts/out.json', schema: 'x@1' })).toBe(true);
    expect(Value.Check(OutputContract, { path: 'a/../b', schema: 'x@1' })).toBe(false);
  });
});
