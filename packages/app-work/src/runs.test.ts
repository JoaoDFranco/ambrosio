// SPDX-License-Identifier: Apache-2.0
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { sha256Hex, type Result } from '@ambrosio/kernel';
import type { PlanStep } from '@ambrosio/schemas';
import { afterAll, describe, expect, it } from 'vitest';

import { RunService, bundleContentHash } from './runs';
import type { StoredRun } from './ports/runs';
import { buildRunHarness, type RunHarness } from './testing/harness-fakes';

const WRITER: PlanStep = {
  id: 'implement',
  role: 'implementer',
  blueprint: 'implementer@1',
  modelClass: 'fast-coder',
  mode: 'agent',
  dependsOn: [],
};

const REVIEWER: PlanStep = {
  id: 'review',
  role: 'reviewer',
  blueprint: 'reviewer@1',
  modelClass: 'reviewer',
  mode: 'ask',
  dependsOn: ['implement'],
};

const MANUAL: PlanStep = {
  id: 'sign-off',
  role: 'manual',
  blueprint: 'sign-off@1',
  modelClass: 'fast-coder',
  dependsOn: [],
};

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

function failure<T>(result: Result<T>): { code: string; details: unknown } {
  if (result.ok) {
    throw new Error('expected a failure');
  }
  return { code: result.error.code, details: result.error.details };
}

async function begin(
  h: RunHarness,
  steps: readonly PlanStep[] = [WRITER],
  input: { use?: readonly string[]; skip?: readonly string[] } = {},
): Promise<Result<StoredRun>> {
  const item = await h.seedItem();
  await h.seedPlan(item, steps);
  return h.service.start(h.ctx, { workItemId: item.id, workflowKey: 'feature-task', ...input });
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (condition()) {
      return;
    }
    await new Promise((resolveTick) => setTimeout(resolveTick, 0));
  }
  throw new Error('condition was not reached');
}

describe('RunService start', () => {
  it('returns approval_required and creates no run when no plan is approved', async () => {
    const h = buildRunHarness();
    const item = await h.seedItem();
    const result = await h.service.start(h.ctx, {
      workItemId: item.id,
      workflowKey: 'feature-task',
    });
    expect(failure(result).code).toBe('approval_required');
    expect(h.runs.all()).toHaveLength(0);
  });

  it('returns stale and creates no run when the newest plan is stale', async () => {
    const h = buildRunHarness();
    const item = await h.seedItem();
    const plan = await h.seedPlan(item, [WRITER]);
    await h.base.uow.run((tx) =>
      h.base.plans.update(tx, { ...plan, status: 'stale', version: 2 }, plan.version),
    );
    const result = await h.service.start(h.ctx, {
      workItemId: item.id,
      workflowKey: 'feature-task',
    });
    expect(failure(result).code).toBe('stale');
    expect(h.runs.all()).toHaveLength(0);
  });

  it('returns stale when the dossier moved since the plan was approved', async () => {
    const h = buildRunHarness();
    h.staleness.enqueue({ stale: true, reasons: ['brain_watermark_changed'] });
    const result = await begin(h);
    expect(failure(result).code).toBe('stale');
    expect(h.runs.all()).toHaveLength(0);
  });

  it('asks for a new plan when skip or use differ from the approved one', async () => {
    const h = buildRunHarness();
    const skipped = await begin(h, [WRITER, REVIEWER], { skip: ['review'] });
    expect(failure(skipped)).toEqual({
      code: 'precondition_failed',
      details: { reason: 'replan_required' },
    });
    const h2 = buildRunHarness();
    const used = await begin(h2, [WRITER], { use: ['unplanned-agent'] });
    expect(failure(used).details).toEqual({ reason: 'replan_required' });
    expect(h.runs.all()).toHaveLength(0);
  });

  it('refuses to skip a mandatory gate', async () => {
    const h = buildRunHarness();
    const result = await begin(h, [WRITER], { skip: ['plan_approval'] });
    expect(failure(result).code).toBe('forbidden');
  });

  it.each([
    ['review_capacity', (h: RunHarness) => h.prs.setAwaitingReview(3)],
    ['global_concurrency', (h: RunHarness) => h.base.workItems.setRunningImplementationRuns(2)],
    ['repo_concurrency', (h: RunHarness) => h.base.workItems.setRunningRunsOnRepo('acme/app', 1)],
  ])('denies admission with %s', async (reason, arrange) => {
    const h = buildRunHarness();
    arrange(h);
    const result = await begin(h);
    expect(failure(result)).toEqual({ code: 'precondition_failed', details: { reason } });
    expect(h.runs.all()).toHaveLength(0);
  });

  it('records the compiled blueprint hash and hands the pinned blueprint to the harness', async () => {
    const h = buildRunHarness();
    const run = unwrap(await begin(h));
    const compiled = unwrap(
      await h.blueprints.compiled(h.ctx, { key: 'implementer', version: '1' }),
    );
    const step = run.steps[0];
    expect(run.status).toBe('succeeded');
    expect(step?.status).toBe('succeeded');
    expect(step?.compiledHash).toBe(compiled.compiledHash);
    expect(step?.blueprintHash).toBe(compiled.compiledHash);
    expect(h.adapter.turns[0]?.spec.blueprint.compiledHash).toBe(compiled.compiledHash);
    expect(h.adapter.turns[0]?.request.planHash).toBe(run.planHash);
    expect(h.runs.manifests).toHaveLength(1);
  });

  it('fails a step closed when the blueprint changed after it was pinned', async () => {
    const h = buildRunHarness();
    const item = await h.seedItem();
    await h.seedPlan(item, [WRITER, REVIEWER]);
    h.adapter.enqueue({ hold: true });
    const pending = h.service.start(h.ctx, { workItemId: item.id, workflowKey: 'feature-task' });
    await waitFor(() => h.adapter.handles.length === 1);
    h.blueprints.drift('reviewer');
    h.adapter.handles[0]?.release({
      status: 'succeeded',
      exitCode: 0,
      artifacts:
        h.adapter.turns[0]?.spec.outputs.map((output) => ({
          path: output.path,
          sha256: `sha256:${'1'.repeat(64)}`,
        })) ?? [],
      cageViolations: [],
    });
    expect(failure(await pending).code).toBe('stale');
    expect(h.adapter.turns).toHaveLength(1);
  });

  it('refuses a commit step when the worktree git email differs from the workspace identity', async () => {
    const h = buildRunHarness();
    h.worktrees.email = 'someone.else@example.com';
    const result = await begin(h);
    expect(failure(result)).toEqual({
      code: 'forbidden',
      details: { reason: 'git_email_mismatch' },
    });
    expect(h.adapter.turns).toHaveLength(0);
    expect(h.runs.all()[0]?.status).toBe('failed');
    expect(h.locks.all()).toHaveLength(0);
  });

  it('does not run a step when the harness is not signed in', async () => {
    const h = buildRunHarness();
    h.adapter.setAuthReady('claude-code', false);
    const run = unwrap(await begin(h));
    expect(run.status).toBe('failed');
    expect(run.steps[0]?.errorCode).toBe('precondition_failed');
    expect(h.adapter.turns).toHaveLength(0);
  });
});

describe('RunService steps', () => {
  it('writes per-step files for each step and run-wide files only for the first', async () => {
    const h = buildRunHarness();
    const run = unwrap(await begin(h, [WRITER, REVIEWER]));
    expect(run.status).toBe('succeeded');
    const [first, second] = h.bundles.writes;
    const names = (index: 0 | 1): readonly string[] =>
      (index === 0 ? first : second)?.bundle.files.map((file) => file.path) ?? [];
    expect(names(0)).toEqual(
      expect.arrayContaining([
        `steps/${run.steps[0]?.id ?? ''}/tool-policy.json`,
        'hooks.json',
        'run-marker.json',
        'harness-mount/claude-code/rules.md',
      ]),
    );
    expect(names(1)).toContain(`steps/${run.steps[1]?.id ?? ''}/tool-policy.json`);
    expect(names(1)).not.toContain('hooks.json');
    expect(names(1)).not.toContain('run-marker.json');

    const policies = h.adapter.turns.map((turn) => turn.spec.toolPolicy);
    expect(policies[0]?.writeRoots).not.toEqual(policies[1]?.writeRoots);
    expect(h.cage.beforeCalls.map((call) => call.stepId)).toEqual(run.steps.map((step) => step.id));
    expect(h.cage.prepared).toHaveLength(1);
    expect(h.runs.all()[0]?.steps.map((step) => step.bundleContentHash)).toEqual(
      h.bundles.writes.map((write) => bundleContentHash(write.bundle.files)),
    );
  });

  it('builds the mount from the compiled blueprint artifacts for every harness the plan uses', async () => {
    const h = buildRunHarness();
    unwrap(await begin(h, [WRITER, { ...REVIEWER, harness: 'codex' }]));
    const compiled = unwrap(
      await h.blueprints.compiled(h.ctx, { key: 'implementer', version: '1' }),
    );
    expect(h.mounts.calls).toHaveLength(2 - 1);
    expect(new Set(h.mounts.calls[0]?.harnesses)).toEqual(new Set(['claude-code', 'codex']));
    expect(h.mounts.calls[0]?.bundle.artifacts).toEqual(compiled.artifacts.artifacts);
  });

  it('gives a reviewer on another harness its own environment from the single cage preparation', async () => {
    const h = buildRunHarness();
    const run = unwrap(await begin(h, [WRITER, { ...REVIEWER, harness: 'codex' }]));
    expect(run.status).toBe('succeeded');
    expect(h.cage.prepared).toHaveLength(1);
    expect(h.cage.prepared[0]?.harnesses).toEqual(expect.arrayContaining(['claude-code', 'codex']));
    expect(h.adapter.turns.map((turn) => turn.spawn.env['HARNESS'])).toEqual([
      'claude-code',
      'codex',
    ]);
    expect(h.adapter.turns.map((turn) => turn.request.harness)).toEqual(['claude-code', 'codex']);
    expect(h.cage.hookChecks).toEqual(['claude-code', 'codex']);
  });

  it('compiles the reviewer context without the writer rationale', async () => {
    const h = buildRunHarness();
    unwrap(await begin(h, [WRITER, REVIEWER]));
    expect(h.context.calls.map((call) => [call.role, call.excludeWriterRationale])).toEqual([
      ['writer', false],
      ['reviewer', true],
    ]);
  });

  it.each([
    [
      'policy bundle hash',
      (h: RunHarness) => (h.context.reviewerPolicyBundleHash = `sha256:${'9'.repeat(64)}`),
    ],
    ['brain watermark', (h: RunHarness) => (h.context.reviewerBrainWatermark = 99)],
  ])(
    'does not start a reviewer whose %s differs from the writer, even on another harness',
    async (_name, arrange) => {
      const h = buildRunHarness();
      arrange(h);
      const result = await begin(h, [WRITER, { ...REVIEWER, harness: 'codex' }]);
      expect(failure(result).code).toBe('invariant_violated');
      expect(h.adapter.turns).toHaveLength(1);
      expect(h.runs.all()[0]?.steps[1]?.status).toBe('queued');
    },
  );

  it('fails a step whose output does not match its contract and does not run the next one', async () => {
    const h = buildRunHarness();
    h.adapter.enqueue({ artifacts: [] });
    const run = unwrap(await begin(h, [WRITER, REVIEWER]));
    expect(run.status).toBe('failed');
    expect(run.steps.map((step) => step.status)).toEqual(['failed', 'queued']);
    expect(run.steps[0]?.errorCode).toBe('schema_mismatch');
    expect(h.adapter.turns).toHaveLength(1);
    expect(h.locks.all()).toHaveLength(0);
  });

  it('fails a step the cage blocked with forbidden', async () => {
    const h = buildRunHarness();
    h.adapter.enqueue({
      status: 'blocked_by_cage',
      cageViolations: ['write outside the worktree'],
    });
    const run = unwrap(await begin(h));
    expect(run.status).toBe('failed');
    expect(run.steps[0]?.errorCode).toBe('forbidden');
    expect(run.steps[0]?.errorMessage).toContain('write outside the worktree');
  });

  it('fails a step that polluted the worktree with invariant_violated', async () => {
    const h = buildRunHarness();
    h.cage.pollutionAfterStep = true;
    const run = unwrap(await begin(h));
    expect(run.status).toBe('failed');
    expect(run.steps[0]?.errorCode).toBe('invariant_violated');
  });

  it('fails a step when a hook recorded a violation', async () => {
    const h = buildRunHarness();
    h.hookLogs.entries = [
      {
        at: '2026-03-01T09:00:00.000Z',
        hook: 'pre-shell',
        decision: 'violation',
        reason: 'denied command',
        subject: 'git push',
        policyHash: `sha256:${'a'.repeat(64)}`,
      },
    ];
    const run = unwrap(await begin(h));
    expect(run.steps[0]?.errorCode).toBe('forbidden');
  });

  it('fails a step when the snapshot before the step cannot be taken', async () => {
    const h = buildRunHarness();
    h.cage.failBefore = true;
    const run = unwrap(await begin(h));
    expect(run.steps[0]?.errorCode).toBe('precondition_failed');
    expect(h.adapter.turns).toHaveLength(0);
  });

  it('returns validation_failed before saving a manifest that fails its schema', async () => {
    const h = buildRunHarness();
    h.context.invalidManifest = true;
    const result = await begin(h);
    expect(failure(result).code).toBe('validation_failed');
    expect(h.runs.manifests).toHaveLength(0);
    expect(h.adapter.turns).toHaveLength(0);
  });

  it('adds the MCP registration with the slug and port and no secret when the server is on', async () => {
    const h = buildRunHarness();
    h.mcp.enabled = true;
    unwrap(await begin(h));
    const file = h.bundles.writes[0]?.bundle.files.find((entry) => entry.path === 'mcp.json');
    expect(file?.content).toContain('"acme"');
    expect(file?.content).toContain('4817');
    expect(file?.content).toContain('AMBROSIO_RUN_TOKEN');
    expect(file?.content).not.toContain('run-token-');
  });

  it('leaves out the MCP registration when the server is off', async () => {
    const h = buildRunHarness();
    unwrap(await begin(h));
    expect(h.bundles.writes[0]?.bundle.files.some((entry) => entry.path === 'mcp.json')).toBe(
      false,
    );
  });

  it('keeps the watermark the run pinned when a publish happens between steps', async () => {
    const h = buildRunHarness();
    const item = await h.seedItem();
    await h.seedPlan(item, [WRITER, REVIEWER]);
    h.adapter.enqueue({ hold: true });
    const pending = h.service.start(h.ctx, { workItemId: item.id, workflowKey: 'feature-task' });
    await waitFor(() => h.adapter.handles.length === 1);
    h.watermark.value = 42;
    h.adapter.handles[0]?.release({
      status: 'succeeded',
      exitCode: 0,
      artifacts: (h.adapter.turns[0]?.spec.outputs ?? []).map((output) => ({
        path: output.path,
        sha256: `sha256:${'1'.repeat(64)}`,
      })),
      cageViolations: [],
    });
    const run = unwrap(await pending);
    expect(run.status).toBe('succeeded');
    expect(h.context.calls.map((call) => call.pinnedWatermark)).toEqual([7, 7]);
    expect(h.watermark.calls).toBe(1);
    expect(run.pinnedWatermark).toBe(7);
    expect(h.adapter.turns.map((turn) => turn.request.brainWatermark)).toEqual([7, 7]);
  });

  it('keeps the first value when the watermark is pinned twice', async () => {
    const h = buildRunHarness();
    const run = unwrap(await begin(h));
    const second = await h.base.uow.run((tx) => h.runs.pinWatermark(tx, run.id, 99));
    expect(unwrap(second)).toBe(7);
  });

  it('never passes the flag that approves MCP servers on launch', async () => {
    const h = buildRunHarness();
    h.mcp.enabled = true;
    unwrap(await begin(h, [WRITER, REVIEWER]));
    for (const turn of h.adapter.turns) {
      expect(JSON.stringify(turn)).not.toContain('--approve-mcps"],"');
      expect(turn.spec.toolPolicy.shell.allow.join(' ')).not.toContain('--approve-mcps');
      expect(turn.request.toolPolicy.forbiddenFlags).toContain('--approve-mcps');
      expect(turn.spec.toolPolicy.network).toBe(false);
    }
  });

  it('issues one run token with a lifetime past the run timeout and revokes it at the end', async () => {
    const h = buildRunHarness();
    const run = unwrap(await begin(h, [WRITER, REVIEWER]));
    expect(h.credentials.issued).toHaveLength(1);
    expect(h.credentials.issued[0]?.ttlSeconds).toBe(run.timeoutSec + 300);
    expect(h.credentials.revoked).toEqual([run.id]);
    expect(h.cage.released).toEqual([run.runDir]);
    expect(h.locks.all()).toHaveLength(0);
  });

  it('takes the default harness and air-gap flag from the workspace defaults', async () => {
    const h = buildRunHarness();
    h.defaults.harnessKind = 'gemini';
    h.defaults.airgappedValue = true;
    unwrap(await begin(h));
    expect(h.adapter.turns[0]?.request.harness).toBe('gemini');
    expect(h.adapter.turns[0]?.request.airgapped).toBe(true);
  });

  it('uses the harness a plan step names over the default', async () => {
    const h = buildRunHarness();
    unwrap(await begin(h, [{ ...WRITER, harness: 'opencode' }]));
    expect(h.adapter.turns[0]?.request.harness).toBe('opencode');
  });
});

describe('RunService gates and notes', () => {
  async function pausedAtAmendment(h: RunHarness): Promise<StoredRun> {
    h.staleness.enqueue({ stale: false, reasons: [] });
    h.staleness.enqueue({ stale: true, reasons: ['brain_watermark_changed'] });
    return unwrap(await begin(h, [WRITER, REVIEWER]));
  }

  it('raises a plan-amendment gate and pauses when the dossier is stale at a step boundary', async () => {
    const h = buildRunHarness();
    const run = await pausedAtAmendment(h);
    expect(run.status).toBe('waiting_gate');
    expect(run.steps.map((step) => step.status)).toEqual(['succeeded', 'queued']);
    expect(h.runs.allGates().map((gate) => [gate.kind, gate.status])).toEqual([
      ['plan_amendment', 'pending'],
    ]);
    const plans = h.base.plans.all();
    expect(plans).toHaveLength(2);
    expect(plans[1]?.previousPlanId).toBe(plans[0]?.planId);
    expect(plans[1]?.status).toBe('proposed');
    expect(h.base.events.events.map((event) => event.type)).toContain('gate.requested');
    expect(h.adapter.turns).toHaveLength(1);
  });

  it('refuses a gate decision from a run actor', async () => {
    const h = buildRunHarness();
    await pausedAtAmendment(h);
    const gate = h.runs.allGates()[0];
    const result = await h.service.decideGate({ ...h.ctx, actor: 'run:abc' }, gate?.id ?? '', {
      decision: 'approved',
    });
    expect(failure(result).code).toBe('forbidden');
    expect(h.runs.allGates()[0]?.status).toBe('pending');
  });

  it('keeps the run paused until the amended plan is approved, then resumes it', async () => {
    const h = buildRunHarness();
    const paused = await pausedAtAmendment(h);
    const gate = h.runs.allGates()[0];
    const early = await h.service.decideGate(h.ctx, gate?.id ?? '', { decision: 'approved' });
    expect(failure(early).code).toBe('precondition_failed');
    expect(h.runs.allGates()[0]?.status).toBe('pending');

    const amended = h.base.plans.all()[1];
    if (amended === undefined) {
      throw new Error('missing amended plan');
    }
    await h.base.uow.run((tx) =>
      h.base.plans.update(tx, { ...amended, status: 'approved', version: 2 }, amended.version),
    );
    unwrap(await h.service.decideGate(h.ctx, gate?.id ?? '', { decision: 'approved' }));
    const finished = unwrap(await h.service.get(h.ctx, paused.id));
    expect(finished.status).toBe('succeeded');
    expect(finished.planId).toBe(amended.planId);
    expect(h.adapter.turns).toHaveLength(2);
  });

  it('cancels the run when a person rejects the amendment gate', async () => {
    const h = buildRunHarness();
    const paused = await pausedAtAmendment(h);
    const gate = h.runs.allGates()[0];
    unwrap(
      await h.service.decideGate(h.ctx, gate?.id ?? '', { decision: 'rejected', reason: 'no' }),
    );
    const after = unwrap(await h.service.get(h.ctx, paused.id));
    expect(after.status).toBe('cancelled');
    expect(h.locks.all()).toHaveLength(0);
  });

  it('records notes of every kind and emits note.added', async () => {
    const h = buildRunHarness();
    const run = unwrap(await begin(h));
    const kinds = ['finding', 'knowledge_gap', 'question', 'instruction', 'decision'] as const;
    for (const kind of kinds) {
      unwrap(
        await h.service.addNote(h.ctx, {
          kind,
          text: `a ${kind}`,
          anchor: { kind: 'run', runId: run.id },
        }),
      );
    }
    unwrap(
      await h.service.addNote(h.ctx, {
        kind: 'finding',
        text: 'on a line',
        anchor: { kind: 'line', runId: run.id, path: 'src/a.ts', line: 3 },
      }),
    );
    expect(h.runs.notes).toHaveLength(6);
    expect(h.base.events.events.filter((event) => event.type === 'note.added')).toHaveLength(6);
    const bad = await h.service.addNote(h.ctx, {
      kind: 'finding',
      text: 'x',
      anchor: { kind: 'line', runId: run.id, path: 'src/a.ts', line: 0 },
    });
    expect(failure(bad).code).toBe('validation_failed');
  });

  it('puts a pending instruction into the next step context and marks it consumed', async () => {
    const h = buildRunHarness();
    const item = await h.seedItem();
    await h.seedPlan(item, [WRITER, REVIEWER]);
    h.adapter.enqueue({ hold: true });
    const pending = h.service.start(h.ctx, { workItemId: item.id, workflowKey: 'feature-task' });
    await waitFor(() => h.adapter.handles.length === 1);
    const run = h.runs.all()[0];
    unwrap(
      await h.service.addNote(h.ctx, {
        kind: 'instruction',
        text: 'prefer the small change',
        anchor: { kind: 'run', runId: run?.id ?? '' },
      }),
    );
    h.adapter.handles[0]?.release({
      status: 'succeeded',
      exitCode: 0,
      artifacts: (h.adapter.turns[0]?.spec.outputs ?? []).map((output) => ({
        path: output.path,
        sha256: `sha256:${'1'.repeat(64)}`,
      })),
      cageViolations: [],
    });
    unwrap(await pending);
    expect(h.context.calls[1]?.instructions).toEqual(['prefer the small change']);
    expect(h.runs.notes[0]?.consumedByStepId).toBe(run?.steps[1]?.id);
  });
});

describe('RunService cancel, recovery and manual steps', () => {
  it('returns conflict when cancelling a finished run', async () => {
    const h = buildRunHarness();
    const run = unwrap(await begin(h));
    expect(failure(await h.service.cancel(h.ctx, run.id, 'too late')).code).toBe('conflict');
  });

  it('cancels the active turn, releases the branch lock and emits run.cancelled', async () => {
    const h = buildRunHarness();
    const item = await h.seedItem();
    await h.seedPlan(item, [WRITER]);
    h.adapter.enqueue({ hold: true });
    const pending = h.service.start(h.ctx, { workItemId: item.id, workflowKey: 'feature-task' });
    await waitFor(() => h.adapter.handles.length === 1);
    const id = h.runs.all()[0]?.id ?? '';
    const cancelled = unwrap(await h.service.cancel(h.ctx, id, 'owner stopped it'));
    expect(cancelled.status).toBe('cancelled');
    expect(h.adapter.handles[0]?.cancelReasons).toEqual(['owner stopped it']);
    expect(h.locks.all()).toHaveLength(0);
    expect(h.base.events.events.map((event) => event.type)).toContain('run.cancelled');
    const settled = unwrap(await pending);
    expect(settled.status).toBe('cancelled');
  });

  it('fails running steps and their runs after a restart, releases locks and changes nothing the second time', async () => {
    const h = buildRunHarness();
    const item = await h.seedItem();
    await h.seedPlan(item, [WRITER]);
    h.adapter.enqueue({ hold: true });
    const pending = h.service.start(h.ctx, { workItemId: item.id, workflowKey: 'feature-task' });
    await waitFor(() => h.adapter.handles.length === 1);
    expect(h.locks.all()).toHaveLength(1);

    const restarted = new RunService(h.base.deps, h.ports);
    expect(unwrap(await restarted.recoverInterrupted(h.ctx))).toEqual({
      failedSteps: 1,
      failedRuns: 1,
    });
    const run = h.runs.all()[0];
    expect(run?.status).toBe('failed');
    expect(run?.steps[0]?.status).toBe('failed');
    expect(run?.steps[0]?.errorCode).toBe('unavailable');
    expect(h.locks.all()).toHaveLength(0);
    expect(unwrap(await restarted.recoverInterrupted(h.ctx))).toEqual({
      failedSteps: 0,
      failedRuns: 0,
    });

    h.adapter.handles[0]?.release({
      status: 'failed',
      exitCode: 1,
      artifacts: [],
      cageViolations: [],
    });
    await pending;
  });

  it('starts no harness for a manual step and lets only a person complete it with zero usage', async () => {
    const h = buildRunHarness();
    const paused = unwrap(await begin(h, [MANUAL, WRITER]));
    expect(paused.status).toBe('running');
    expect(paused.steps.map((step) => step.status)).toEqual(['running', 'queued']);
    expect(h.adapter.turns).toHaveLength(0);
    const stepId = paused.steps[0]?.id ?? '';

    const byRun = await h.service.completeManualStep({ ...h.ctx, actor: 'run:x' }, stepId, {
      outcome: 'completed',
      artifacts: [],
    });
    expect(failure(byRun).code).toBe('forbidden');

    const done = unwrap(
      await h.service.completeManualStep(h.ctx, stepId, { outcome: 'completed', artifacts: [] }),
    );
    expect(done.status).toBe('succeeded');
    expect(done.usage).toEqual({ turns: 0, inputTokens: 0, outputTokens: 0 });
    const run = unwrap(await h.service.get(h.ctx, paused.id));
    expect(run.status).toBe('succeeded');
    expect(h.adapter.turns).toHaveLength(1);
    expect(h.runs.allGates()).toHaveLength(0);
  });

  it('cancels the run when a person cancels the manual step', async () => {
    const h = buildRunHarness();
    const paused = unwrap(await begin(h, [MANUAL, WRITER]));
    const stepId = paused.steps[0]?.id ?? '';
    const step = unwrap(
      await h.service.completeManualStep(h.ctx, stepId, { outcome: 'cancelled', artifacts: [] }),
    );
    expect(step.status).toBe('cancelled');
    expect(unwrap(await h.service.get(h.ctx, paused.id)).status).toBe('cancelled');
    expect(h.adapter.turns).toHaveLength(0);
  });

  it('does not complete a harness step by hand', async () => {
    const h = buildRunHarness();
    const run = unwrap(await begin(h));
    const result = await h.service.completeManualStep(h.ctx, run.steps[0]?.id ?? '', {
      outcome: 'completed',
      artifacts: [],
    });
    expect(failure(result).code).toBe('precondition_failed');
  });
});

describe('EGM turn runs', () => {
  it('carries a turn as the single agent step of its own run and tears the cage down after it', async () => {
    const h = buildRunHarness();
    const outcome = unwrap(
      await h.service.runEgmTurn(h.ctx, {
        sessionId: 'session-1',
        workItemId: 'item-1',
        shadowPath: '/shadow/acme',
        stage: 'elephant',
        harness: 'claude-code',
        modelRole: 'carbon_max',
        modelFamily: 'family-a',
        reasoningTier: 'max',
        prompt: 'brainstorm',
        toolPolicy: {
          version: 1,
          runId: 'x',
          stepId: 'x',
          shell: { allow: [], deny: [] },
          mcp: { allow: [] },
          network: false,
          writeRoots: ['/shadow/acme/egm'],
          forbiddenFlags: [],
        },
        outputs: [],
      }),
    );
    const run = h.runs.all()[0];
    expect(outcome.runId).toBe(run?.id);
    expect(run?.workflowKey).toBe('egm');
    expect(run?.steps).toHaveLength(1);
    expect(run?.status).toBe('succeeded');
    expect(h.cage.prepared).toHaveLength(1);
    expect(h.cage.released).toEqual([run?.runDir]);
    expect(h.credentials.revoked).toEqual([run?.id]);
    expect(h.adapter.turns[0]?.request.toolPolicy.runId).toBe(run?.id);
    expect(h.adapter.turns[0]?.spec.worktreePath).toBe('/shadow/acme');
  });

  it('releases the cage and token when a turn fails', async () => {
    const h = buildRunHarness();
    h.adapter.enqueue({ status: 'failed' });
    const result = await h.service.runEgmTurn(h.ctx, {
      sessionId: 'session-1',
      workItemId: 'item-1',
      shadowPath: '/shadow/acme',
      stage: 'goldfish',
      harness: 'claude-code',
      modelRole: 'opus_max',
      modelFamily: 'family-b',
      reasoningTier: 'max',
      prompt: 'review',
      toolPolicy: {
        version: 1,
        runId: 'x',
        stepId: 'x',
        shell: { allow: [], deny: [] },
        mcp: { allow: [] },
        network: false,
        writeRoots: [],
        forbiddenFlags: [],
      },
      outputs: [],
    });
    expect(unwrap(result).status).toBe('failed');
    expect(h.runs.all()[0]?.status).toBe('failed');
    expect(h.cage.released).toHaveLength(1);
    expect(h.credentials.revoked).toHaveLength(1);
  });

  it('counts a turn run toward the global run limit', async () => {
    const h = buildRunHarness();
    h.base.workItems.setRunningImplementationRuns(2);
    const result = await h.service.runEgmTurn(h.ctx, {
      sessionId: 'session-1',
      workItemId: 'item-1',
      shadowPath: '/shadow/acme',
      stage: 'elephant',
      harness: 'claude-code',
      modelRole: 'carbon_max',
      modelFamily: 'family-a',
      reasoningTier: 'max',
      prompt: 'brainstorm',
      toolPolicy: {
        version: 1,
        runId: 'x',
        stepId: 'x',
        shell: { allow: [], deny: [] },
        mcp: { allow: [] },
        network: false,
        writeRoots: [],
        forbiddenFlags: [],
      },
      outputs: [],
    });
    expect(failure(result).details).toEqual({ reason: 'global_concurrency' });
    expect(h.runs.all()).toHaveLength(0);
  });
});

describe('bundleContentHash', () => {
  it('hashes the sorted path and digest lines so file order does not matter', () => {
    const a = { path: 'a', sha256: 'sha256:1' };
    const b = { path: 'b', sha256: 'sha256:2' };
    expect(bundleContentHash([a, b])).toBe(bundleContentHash([b, a]));
    expect(bundleContentHash([a, b])).toBe(sha256Hex('a\0sha256:1\nb\0sha256:2'));
  });
});

describe('app-work package boundary', () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const cruise = join(
    repoRoot,
    'node_modules',
    'dependency-cruiser',
    'bin',
    'dependency-cruise.mjs',
  );
  const scratch: string[] = [];

  afterAll(() => {
    for (const dir of scratch) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function violationsFor(edges: readonly [from: string, to: string][]): readonly string[] {
    const root = mkdtempSync(join(tmpdir(), 'ambrosio-app-work-boundary-'));
    scratch.push(root);
    const files = new Set<string>();
    const imports = new Map<string, string[]>();
    for (const [from, to] of edges) {
      files.add(from);
      files.add(to);
      const step = posix.relative(posix.dirname(from), to).replace(/\.ts$/, '');
      const relative = step.startsWith('.') ? step : `./${step}`;
      imports.set(from, [
        ...(imports.get(from) ?? []),
        `import { value as used${String(imports.get(from)?.length ?? 0)} } from '${relative}';`,
      ]);
    }
    for (const file of files) {
      const target = join(root, ...file.split('/'));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, `export const value = 1;\n${(imports.get(file) ?? []).join('\n')}\n`);
    }
    const result = spawnSync(
      process.execPath,
      [cruise, '--config', join(repoRoot, '.dependency-cruiser.cjs'), '--output-type', 'json', '.'],
      { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    );
    const report = JSON.parse(result.stdout) as {
      summary: { violations: { to: string; rule: { name: string } }[] };
    };
    return report.summary.violations.map((violation) => `${violation.rule.name}:${violation.to}`);
  }

  it('allows app-work to import harnesses and domain-platform but not app-knowledge', () => {
    const violations = violationsFor([
      ['packages/app-work/src/uses-harnesses.ts', 'packages/harnesses/src/index.ts'],
      ['packages/app-work/src/uses-platform.ts', 'packages/domain-platform/src/index.ts'],
      ['packages/app-work/src/uses-knowledge.ts', 'packages/app-knowledge/src/index.ts'],
    ]);
    expect(violations.some((entry) => entry.includes('app-knowledge'))).toBe(true);
    expect(violations.some((entry) => entry.includes('harnesses'))).toBe(false);
    expect(violations.some((entry) => entry.includes('domain-platform'))).toBe(false);
  }, 60_000);
});
