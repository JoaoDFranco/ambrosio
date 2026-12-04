// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { appError } from '@ambrosio/kernel';
import type { BlueprintManifest } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { BlueprintEvalService } from './evals.js';
import type { BlueprintPorts } from './ports/blueprints.js';
import {
  FakeBlueprintCompiler,
  acceptAllSchemaValidator,
  failClosedSchemaValidator,
  requireOkTrueSchemaValidator,
  InMemoryBlueprintRepository,
  InMemoryEvalCaseRepository,
  InMemoryEvalRunRepository,
  InMemoryOverlayRepository,
  ScriptedEvalRunner,
  StaticPolicySource,
} from './testing/blueprints-fakes.js';

const TEST_CONTENT_HASH = `sha256:${'d'.repeat(64)}`;

const coreManifest = {
  apiVersion: 'ambrosio/v1',
  kind: 'Blueprint',
  metadata: {
    key: 'agent-reviewer',
    version: '2.0.0',
    role: 'reviewer',
    description: 'Agent package blueprint',
  },
  spec: {
    lane: 'interactive',
    modelClass: 'reviewer',
    thinking: 'medium',
    runtime: ['cursor-sdk-local'],
    instructions: 'instructions.md',
    skills: ['skills/review'],
    rubrics: [],
    context: {
      knowledgeFlavours: ['business-rule'],
      scope: 'from-diff',
      maxTokens: 12000,
    },
    tools: {
      shell: { allow: ['rg'], deny: [] },
      mcp: [],
      network: false,
    },
    inputs: { schema: 'schemas/review-bundle.json' },
    outputs: [{ path: 'findings.json', schema: 'schemas/findings.json' }],
    budgets: { maxTurns: 40, timeoutSec: 900 },
    evals: 'evals/',
  },
} satisfies BlueprintManifest;

const ctx: UseCaseContext = {
  actor: 'human:test.user',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

function buildDeps(): AppDeps {
  let counter = 0;
  return {
    clock: { now: () => new Date('2026-01-01T12:00:00.000Z') },
    ids: {
      next: () => {
        counter += 1;
        return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
      },
    },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    settings: new StaticSettings(),
    toggles: new StaticToggles(),
    logger: newRecordingLogger(),
  };
}

function buildPorts(
  blueprints: InMemoryBlueprintRepository,
  evalCases: InMemoryEvalCaseRepository,
  evalRuns: InMemoryEvalRunRepository,
  evalRunner: ScriptedEvalRunner,
): BlueprintPorts {
  return {
    blueprints,
    overlays: new InMemoryOverlayRepository(),
    evalCases,
    evalRuns,
    compiler: new FakeBlueprintCompiler(),
    evalRunner,
    schemaValidator: acceptAllSchemaValidator,
    policies: new StaticPolicySource(),
  };
}

describe('BlueprintEvalService', () => {
  it('runs agent package eval cases with empty and starter bags and stores two eval runs', async () => {
    const blueprints = new InMemoryBlueprintRepository();
    const evalCases = new InMemoryEvalCaseRepository();
    const evalRuns = new InMemoryEvalRunRepository();
    const runner = new ScriptedEvalRunner();
    blueprints.seed({
      key: coreManifest.metadata.key,
      version: '2.0.0',
      pack: 'ambrosio:core',
      manifest: coreManifest,
      contentHash: TEST_CONTENT_HASH,
      status: 'draft',
      files: [{ path: 'instructions.md', content: '# Agent\n' }],
    });
    evalCases.seed({
      id: 'case-1',
      blueprintKey: coreManifest.metadata.key,
      inputRef: 'evals/one.yaml',
      expected: true,
      graders: [{ kind: 'exact' }],
      origin: 'seeded',
    });
    runner.scriptOutput(coreManifest.metadata.key, 'empty', 'case-1', true);
    runner.scriptOutput(coreManifest.metadata.key, 'starter', 'case-1', true);
    const service = new BlueprintEvalService(
      buildDeps(),
      buildPorts(blueprints, evalCases, evalRuns, runner),
    );
    const runs = await service.runEvals(ctx, coreManifest.metadata.key, '2.0.0', {
      model: 'composer',
      isAgentPackage: true,
    });
    expect(runs.ok).toBe(true);
    if (!runs.ok) {
      return;
    }
    expect(runs.value).toHaveLength(2);
    expect(runs.value.map((run) => run.bagMode).sort()).toEqual(['empty', 'starter']);
    expect(evalRuns.all()).toHaveLength(2);
  });

  it('records a grader or runner failure as a failed case rather than a pass', async () => {
    const blueprints = new InMemoryBlueprintRepository();
    const evalCases = new InMemoryEvalCaseRepository();
    const evalRuns = new InMemoryEvalRunRepository();
    const runner = new ScriptedEvalRunner();
    blueprints.seed({
      key: coreManifest.metadata.key,
      version: '2.0.0',
      pack: 'ambrosio:core',
      manifest: coreManifest,
      contentHash: TEST_CONTENT_HASH,
      status: 'draft',
      files: [],
    });
    evalCases.seed({
      id: 'case-fail',
      blueprintKey: coreManifest.metadata.key,
      inputRef: 'evals/fail.yaml',
      expected: true,
      graders: [{ kind: 'exact' }],
      origin: 'seeded',
    });
    runner.scriptFailure(
      coreManifest.metadata.key,
      'empty',
      'case-fail',
      appError('validation_failed', 'runner failed'),
    );
    const service = new BlueprintEvalService(
      buildDeps(),
      buildPorts(blueprints, evalCases, evalRuns, runner),
    );
    const runs = await service.runEvals(ctx, coreManifest.metadata.key, '2.0.0', {
      model: 'composer',
    });
    expect(runs.ok).toBe(true);
    if (!runs.ok) {
      return;
    }
    const record = runs.value[0];
    expect(record?.results.cases[0]?.passed).toBe(false);
    expect(record?.results.cases[0]?.error?.code).toBe('validation_failed');
    expect(record?.score).not.toBeNull();
    expect(record?.aborted).toBe(false);
  });

  it('fails closed on json_schema grading when schema validation rejects the output', async () => {
    const blueprints = new InMemoryBlueprintRepository();
    const evalCases = new InMemoryEvalCaseRepository();
    const evalRuns = new InMemoryEvalRunRepository();
    const runner = new ScriptedEvalRunner();
    blueprints.seed({
      key: coreManifest.metadata.key,
      version: '2.0.0',
      pack: 'ambrosio:core',
      manifest: coreManifest,
      contentHash: TEST_CONTENT_HASH,
      status: 'draft',
      files: [],
    });
    evalCases.seed({
      id: 'case-schema',
      blueprintKey: coreManifest.metadata.key,
      inputRef: 'evals/schema.yaml',
      expected: { ok: true },
      graders: [{ kind: 'json_schema', schemaId: 'schemas/findings.json' }],
      origin: 'seeded',
    });
    runner.scriptOutput(coreManifest.metadata.key, 'empty', 'case-schema', { ok: false });
    const ports = buildPorts(blueprints, evalCases, evalRuns, runner);
    const service = new BlueprintEvalService(buildDeps(), {
      ...ports,
      schemaValidator: requireOkTrueSchemaValidator,
    });
    const runs = await service.runEvals(ctx, coreManifest.metadata.key, '2.0.0', {
      model: 'composer',
    });
    expect(runs.ok).toBe(true);
    if (!runs.ok) {
      return;
    }
    expect(runs.value[0]?.results.cases[0]?.passed).toBe(false);
    const failClosed = new BlueprintEvalService(buildDeps(), {
      ...ports,
      schemaValidator: failClosedSchemaValidator,
    });
    runner.scriptOutput(coreManifest.metadata.key, 'empty', 'case-schema', { ok: true });
    const unavailable = await failClosed.runEvals(ctx, coreManifest.metadata.key, '2.0.0', {
      model: 'composer',
    });
    expect(unavailable.ok).toBe(true);
    if (unavailable.ok) {
      expect(unavailable.value[0]?.results.cases[0]?.passed).toBe(false);
    }
  });

  it('stores null score and abort metadata when rubric scoring fails', async () => {
    const blueprints = new InMemoryBlueprintRepository();
    const evalCases = new InMemoryEvalCaseRepository();
    const evalRuns = new InMemoryEvalRunRepository();
    const runner = new ScriptedEvalRunner();
    blueprints.seed({
      key: coreManifest.metadata.key,
      version: '2.0.0',
      pack: 'ambrosio:core',
      manifest: coreManifest,
      contentHash: TEST_CONTENT_HASH,
      status: 'draft',
      files: [],
    });
    evalCases.seed({
      id: 'case-rubric',
      blueprintKey: coreManifest.metadata.key,
      inputRef: 'evals/rubric.yaml',
      expected: true,
      graders: [{ kind: 'exact' }, { kind: 'rubric', rubricRef: 'rubrics/core.yaml' }],
      origin: 'seeded',
    });
    runner.scriptOutput(coreManifest.metadata.key, 'empty', 'case-rubric', true);
    runner.scriptRubricFailure(
      'case-rubric',
      appError('validation_failed', 'rubric model unavailable'),
    );
    const service = new BlueprintEvalService(
      buildDeps(),
      buildPorts(blueprints, evalCases, evalRuns, runner),
    );
    const runs = await service.runEvals(ctx, coreManifest.metadata.key, '2.0.0', {
      model: 'composer',
    });
    expect(runs.ok).toBe(true);
    if (!runs.ok) {
      return;
    }
    const record = runs.value[0];
    expect(record?.score).toBeNull();
    expect(record?.aborted).toBe(true);
    expect(record?.abortError?.code).toBe('validation_failed');
    expect(record?.results.cases[0]?.error?.message).toContain('rubric');
  });

  it('honours a human pass label without calling rubric scoring', async () => {
    const blueprints = new InMemoryBlueprintRepository();
    const evalCases = new InMemoryEvalCaseRepository();
    const evalRuns = new InMemoryEvalRunRepository();
    const runner = new ScriptedEvalRunner();
    blueprints.seed({
      key: coreManifest.metadata.key,
      version: '2.0.0',
      pack: 'ambrosio:core',
      manifest: coreManifest,
      contentHash: TEST_CONTENT_HASH,
      status: 'draft',
      files: [],
    });
    evalCases.seed({
      id: 'case-human',
      blueprintKey: coreManifest.metadata.key,
      inputRef: 'evals/human.yaml',
      expected: true,
      graders: [{ kind: 'exact' }, { kind: 'rubric', rubricRef: 'rubrics/core.yaml' }],
      origin: 'seeded',
    });
    runner.scriptOutput(coreManifest.metadata.key, 'empty', 'case-human', true, { kind: 'pass' });
    runner.scriptRubric('case-human', 0.1);
    const service = new BlueprintEvalService(
      buildDeps(),
      buildPorts(blueprints, evalCases, evalRuns, runner),
    );
    const runs = await service.runEvals(ctx, coreManifest.metadata.key, '2.0.0', {
      model: 'composer',
    });
    expect(runs.ok).toBe(true);
    if (!runs.ok) {
      return;
    }
    expect(runs.value[0]?.results.cases[0]?.passed).toBe(true);
    expect(runs.value[0]?.results.cases[0]?.score).toBe(1);
  });

  it('stores a post_merge_bug regression case with input_ref only', async () => {
    const blueprints = new InMemoryBlueprintRepository();
    const evalCases = new InMemoryEvalCaseRepository();
    const evalRuns = new InMemoryEvalRunRepository();
    const runner = new ScriptedEvalRunner();
    const service = new BlueprintEvalService(
      buildDeps(),
      buildPorts(blueprints, evalCases, evalRuns, runner),
    );
    const created = await service.addRegressionCase(ctx, {
      id: 'regression-1',
      blueprintKey: coreManifest.metadata.key,
      inputRef: 'runs/abc123/input.md',
      expected: { outcome: 'bug' },
      graders: [{ kind: 'exact' }],
      kind: 'post_merge_bug',
      linkedRunId: 'run-xyz',
    });
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    expect(created.value.origin).toBe('revert');
    expect(created.value.inputRef).toBe('runs/abc123/input.md');
    expect(created.value.details?.kind).toBe('post_merge_bug');
  });

  it('rejects regression cases without graders or with an invalid input_ref', async () => {
    const service = new BlueprintEvalService(
      buildDeps(),
      buildPorts(
        new InMemoryBlueprintRepository(),
        new InMemoryEvalCaseRepository(),
        new InMemoryEvalRunRepository(),
        new ScriptedEvalRunner(),
      ),
    );
    const noGraders = await service.addRegressionCase(ctx, {
      id: 'bad-1',
      blueprintKey: coreManifest.metadata.key,
      inputRef: 'evals/x.yaml',
      expected: {},
      graders: [],
      kind: 'verdict',
      verdict: 'accepted',
    });
    expect(noGraders.ok).toBe(false);
    const multiline = await service.addRegressionCase(ctx, {
      id: 'bad-2',
      blueprintKey: coreManifest.metadata.key,
      inputRef: 'evals/x\ny.yaml',
      expected: {},
      graders: [{ kind: 'exact' }],
      kind: 'revert',
      reason: 'r',
      linkedRunId: 'run-1',
    });
    expect(multiline.ok).toBe(false);
  });
});
