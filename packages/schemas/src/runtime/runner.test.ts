// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { RUN_EVENT_TYPES, RunEvent, RunStepSpec, STEP_RESULT_STATUSES, StepResult } from './runner';

const hash = `sha256:${'b'.repeat(64)}`;

const toolPolicy = {
  version: 1 as const,
  runId: 'run_2',
  stepId: 'step_2',
  shell: { allow: ['pnpm test'], deny: [] },
  mcp: { allow: [] },
  network: false,
  writeRoots: ['.'],
  forbiddenFlags: [] as string[],
};

describe('runner', () => {
  it('validates a minimal RunStepSpec with optional model thinking and budgets', () => {
    expect(
      Value.Check(RunStepSpec, {
        worktreePath: '/wt',
        blueprint: { key: 'k', version: '0.1.0', compiledHash: hash },
        model: { id: 'planner', thinking: 'high' },
        prompt: 'Run',
        contextPackPath: '/wt/.ambrosio/context/s/pack.json',
        outputs: [{ path: 'out/a.json', schema: 'ambrosio.out@1' }],
        budgets: { maxTurns: 3, maxCostUsd: 1.5, timeoutSec: 120 },
        toolPolicy,
      }),
    ).toBe(true);
  });

  it('rejects RunStepSpec without outputs', () => {
    expect(
      Value.Check(RunStepSpec, {
        worktreePath: '/wt',
        blueprint: { key: 'k', version: '0.1.0', compiledHash: hash },
        model: { id: 'planner' },
        prompt: 'Run',
        contextPackPath: '/wt/pack.json',
        outputs: [],
        budgets: { timeoutSec: 1 },
        toolPolicy,
      }),
    ).toBe(false);
  });

  it('accepts StepResult error payload and rejects unknown status', () => {
    expect(
      Value.Check(StepResult, {
        status: 'failed',
        artifacts: [{ path: 'out/a.json', hash, schemaValid: true }],
        usage: { durationSec: 12.5, turns: 2 },
        costUsd: 0.42,
        error: { code: 'validation_failed', message: 'Schema mismatch' },
      }),
    ).toBe(true);
    expect(
      Value.Check(StepResult, {
        status: 'unknown',
        artifacts: [],
        usage: { durationSec: 0 },
        costUsd: null,
      }),
    ).toBe(false);
    expect(STEP_RESULT_STATUSES).toContain('budget_exceeded');
  });

  it('validates RunEvent tool_call and completed variants', () => {
    const at = '2026-06-01T12:00:00Z';
    expect(
      Value.Check(RunEvent, {
        type: 'tool_call',
        tool: 'Read',
        args: { path: 'src/index.ts' },
        at,
        seq: 4,
      }),
    ).toBe(true);
    expect(Value.Check(RunEvent, { type: 'completed', at, seq: 99 })).toBe(true);
    expect(RUN_EVENT_TYPES).toContain('assistant_delta');
  });
});
