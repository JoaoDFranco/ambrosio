// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import type { BlueprintManifest } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { BlueprintCompileService } from './compile.js';
import type { BlueprintPorts } from './ports/blueprints.js';
import {
  FakeBlueprintCompiler,
  acceptAllSchemaValidator,
  InMemoryBlueprintRepository,
  InMemoryEvalCaseRepository,
  InMemoryEvalRunRepository,
  InMemoryOverlayRepository,
  ScriptedEvalRunner,
  StaticPolicySource,
} from './testing/blueprints-fakes.js';

const TEST_CONTENT_HASH = `sha256:${'c'.repeat(64)}`;

const coreManifest = {
  apiVersion: 'ambrosio/v1',
  kind: 'Blueprint',
  metadata: {
    key: 'planner-decomposition',
    version: '1.0.0',
    role: 'planner',
    description: 'Planner blueprint',
  },
  spec: {
    lane: 'interactive',
    modelClass: 'planner',
    thinking: 'medium',
    runtime: ['cursor-sdk-local'],
    instructions: 'instructions.md',
    skills: ['skills/plan'],
    rubrics: [],
    context: {
      knowledgeFlavours: ['business-rule'],
      scope: 'from-diff',
      maxTokens: 8000,
    },
    tools: {
      shell: { allow: ['rg'], deny: [] },
      mcp: [],
      network: false,
    },
    inputs: { schema: 'schemas/ticket.json' },
    outputs: [{ path: 'plan.json', schema: 'schemas/plan.json' }],
    budgets: { maxTurns: 20, timeoutSec: 600 },
    evals: 'evals/',
  },
} satisfies BlueprintManifest;

const ctx: UseCaseContext = {
  actor: 'human:test.user',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

function buildDeps(): AppDeps {
  return {
    clock: { now: () => new Date('2026-01-01T12:00:00.000Z') },
    ids: { next: () => '00000000-0000-4000-8000-000000000001' },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    settings: new StaticSettings(),
    toggles: new StaticToggles(),
    logger: newRecordingLogger(),
  };
}

function buildPorts(blueprints: InMemoryBlueprintRepository): BlueprintPorts {
  return {
    blueprints,
    overlays: new InMemoryOverlayRepository(),
    evalCases: new InMemoryEvalCaseRepository(),
    evalRuns: new InMemoryEvalRunRepository(),
    compiler: new FakeBlueprintCompiler(),
    evalRunner: new ScriptedEvalRunner(),
    schemaValidator: acceptAllSchemaValidator,
    policies: new StaticPolicySource(),
  };
}

function seed(
  repo: InMemoryBlueprintRepository,
  status: 'draft' | 'published',
  version = '1.0.0',
): void {
  repo.seed({
    key: coreManifest.metadata.key,
    version,
    pack: 'ambrosio:core',
    manifest: coreManifest,
    contentHash: TEST_CONTENT_HASH,
    status,
    files: [{ path: 'instructions.md', content: '# Plan\n' }],
  });
}

describe('BlueprintCompileService', () => {
  it('compiles to the same contentHash on repeat and sorts files by path', async () => {
    const blueprints = new InMemoryBlueprintRepository();
    seed(blueprints, 'published');
    const service = new BlueprintCompileService(buildDeps(), buildPorts(blueprints));
    const first = await service.compile(ctx, coreManifest.metadata.key, 'agent-skills');
    const second = await service.compile(ctx, coreManifest.metadata.key, 'agent-skills');
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      return;
    }
    expect(first.value.contentHash).toBe(second.value.contentHash);
    const paths = first.value.files.map((file) => file.path);
    expect(paths).toEqual([...paths].sort());
    expect(paths.length).toBeGreaterThan(1);
    const hashes = first.value.files.map((file) => file.sha256);
    expect(new Set(hashes).size).toBe(hashes.length);
  });

  it('rejects run-bundle for a draft blueprint and unknown targets with validation_failed', async () => {
    const blueprints = new InMemoryBlueprintRepository();
    seed(blueprints, 'draft');
    const service = new BlueprintCompileService(buildDeps(), buildPorts(blueprints));
    const bundle = await service.compile(ctx, coreManifest.metadata.key, 'run-bundle');
    expect(bundle.ok).toBe(false);
    if (!bundle.ok) {
      expect(bundle.error.code).toBe('precondition_failed');
    }
    const unknown = await service.compile(ctx, coreManifest.metadata.key, 'not-a-target');
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.error.code).toBe('validation_failed');
    }
  });

  it('compiles a run-bundle for a published blueprint', async () => {
    const blueprints = new InMemoryBlueprintRepository();
    seed(blueprints, 'published');
    const service = new BlueprintCompileService(buildDeps(), buildPorts(blueprints));
    const bundle = await service.compile(ctx, coreManifest.metadata.key, 'run-bundle');
    expect(bundle.ok).toBe(true);
    if (!bundle.ok) {
      return;
    }
    expect(bundle.value.files.length).toBeGreaterThan(0);
    expect(bundle.value.pin.key).toBe(coreManifest.metadata.key);
  });

  it('includes a pin with content and effective hashes on every compile result', async () => {
    const blueprints = new InMemoryBlueprintRepository();
    seed(blueprints, 'published');
    const service = new BlueprintCompileService(buildDeps(), buildPorts(blueprints));
    const compiled = await service.compile(ctx, coreManifest.metadata.key, 'cursor-subagent');
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) {
      return;
    }
    expect(compiled.value.pin.contentHash).toBe(TEST_CONTENT_HASH);
    expect(compiled.value.pin.effectiveHash.length).toBeGreaterThan(10);
    expect(compiled.value.pin.key).toBe(coreManifest.metadata.key);
  });
});
