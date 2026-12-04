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
import { pinBlueprint } from '@ambrosio/domain-blueprints';
import { describe, expect, it } from 'vitest';

import { BlueprintService } from './blueprints.js';
import type { BlueprintPorts, StoredOverlayRow } from './ports/blueprints.js';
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

const TEST_CONTENT_HASH = `sha256:${'a'.repeat(64)}`;

const coreManifest = {
  apiVersion: 'ambrosio/v1',
  kind: 'Blueprint',
  metadata: {
    key: 'reviewer-behaviour-preservation',
    version: '0.3.0',
    role: 'reviewer',
    description: 'Behaviour preservation reviewer',
  },
  spec: {
    lane: 'interactive',
    modelClass: 'reviewer',
    thinking: 'medium',
    runtime: ['cursor-sdk-local'],
    instructions: 'instructions.md',
    skills: ['skills/core-skill'],
    rubrics: ['rubrics/core.yaml'],
    context: {
      knowledgeFlavours: ['business-rule'],
      scope: 'from-diff',
      maxTokens: 12000,
    },
    tools: {
      shell: { allow: ['rg', 'git diff'], deny: ['git push'] },
      mcp: ['github'],
      network: true,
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

function seedBlueprint(
  repo: InMemoryBlueprintRepository,
  version: string,
  status: 'draft' | 'published' | 'retired',
  contentHash: string = TEST_CONTENT_HASH,
): void {
  repo.seed({
    key: coreManifest.metadata.key,
    version,
    pack: 'ambrosio:core',
    manifest: { ...coreManifest, metadata: { ...coreManifest.metadata, version } },
    contentHash,
    status,
    files: [{ path: 'instructions.md', content: '# Review\n' }],
  });
}

function buildPorts(overrides: Partial<BlueprintPorts> = {}): BlueprintPorts {
  return {
    blueprints: new InMemoryBlueprintRepository(),
    overlays: new InMemoryOverlayRepository(),
    evalCases: new InMemoryEvalCaseRepository(),
    evalRuns: new InMemoryEvalRunRepository(),
    compiler: new FakeBlueprintCompiler(),
    evalRunner: new ScriptedEvalRunner(),
    schemaValidator: acceptAllSchemaValidator,
    policies: new StaticPolicySource(),
    ...overrides,
  };
}

function seedRun(
  evalRuns: InMemoryEvalRunRepository,
  options: {
    readonly id: string;
    readonly version: string;
    readonly bagMode: 'empty' | 'starter';
    readonly at: string;
    readonly cases: readonly { readonly caseId: string; readonly score: number }[];
  },
): void {
  const cases = options.cases.map((entry) => ({
    caseId: entry.caseId,
    passed: entry.score >= 0.5,
    score: entry.score,
  }));
  const total = cases.length;
  const score = cases.reduce((sum, entry) => sum + entry.score, 0) / total;
  const passedCases = cases.filter((entry) => entry.passed).length;
  evalRuns.seed({
    id: options.id,
    blueprintKey: coreManifest.metadata.key,
    blueprintVersion: options.version,
    model: 'composer',
    bagMode: options.bagMode,
    score,
    aborted: false,
    createdAt: new Date(options.at),
    results: {
      summary: { score, passedCases, failedCases: total - passedCases, total },
      cases,
    },
  });
}

function orgOverlay(patch: StoredOverlayRow['patch']): StoredOverlayRow {
  return {
    blueprintKey: coreManifest.metadata.key,
    layer: 'org',
    pack: 'ambrosio:org',
    patch,
  };
}

describe('BlueprintService', () => {
  it('rejects an overlay that widens shell allow with forbidden', async () => {
    const blueprints = new InMemoryBlueprintRepository();
    seedBlueprint(blueprints, '0.3.0', 'draft');
    const overlays = new InMemoryOverlayRepository();
    overlays.seed(orgOverlay({ tools: { shell: { allow: ['rg', 'git diff', 'npm test'] } } }));
    const service = new BlueprintService(buildDeps(), buildPorts({ blueprints, overlays }));
    const result = await service.effective(ctx, coreManifest.metadata.key);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('forbidden');
    }
  });

  it('rejects an overlay that removes a shell deny entry with forbidden', async () => {
    const blueprints = new InMemoryBlueprintRepository();
    seedBlueprint(blueprints, '0.3.0', 'draft');
    const overlays = new InMemoryOverlayRepository();
    overlays.seed({
      blueprintKey: coreManifest.metadata.key,
      layer: 'team',
      pack: 'ambrosio:team',
      patch: { tools: { shell: { deny: [] } } },
    });
    const service = new BlueprintService(buildDeps(), buildPorts({ blueprints, overlays }));
    const result = await service.effective(ctx, coreManifest.metadata.key);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('forbidden');
    }
  });

  it('rejects an overlay on a policy-locked key with forbidden', async () => {
    const blueprints = new InMemoryBlueprintRepository();
    seedBlueprint(blueprints, '0.3.0', 'draft');
    const overlays = new InMemoryOverlayRepository();
    overlays.seed(orgOverlay({ skills: ['skills/extra'] }));
    const service = new BlueprintService(
      buildDeps(),
      buildPorts({ blueprints, overlays, policies: new StaticPolicySource(['spec.skills']) }),
    );
    const result = await service.effective(ctx, coreManifest.metadata.key);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('forbidden');
    }
  });

  it('applies a repo overlay only for the named repository', async () => {
    const blueprints = new InMemoryBlueprintRepository();
    seedBlueprint(blueprints, '0.3.0', 'draft');
    const overlays = new InMemoryOverlayRepository();
    overlays.seed({
      blueprintKey: coreManifest.metadata.key,
      layer: 'repo',
      pack: 'repo-a',
      patch: { repoGuidance: ['docs/guide.md'] },
    });
    const service = new BlueprintService(buildDeps(), buildPorts({ blueprints, overlays }));
    const forA = await service.effective(ctx, coreManifest.metadata.key, 'repo-a');
    const forB = await service.effective(ctx, coreManifest.metadata.key, 'repo-b');
    const forNone = await service.effective(ctx, coreManifest.metadata.key);
    expect(forA.ok && forB.ok && forNone.ok).toBe(true);
    if (!forA.ok || !forB.ok || !forNone.ok) {
      return;
    }
    expect(forA.value.repoGuidance).toEqual(['docs/guide.md']);
    expect(forB.value.repoGuidance).toEqual([]);
    expect(forNone.value.repoGuidance).toEqual([]);
  });

  it('re-verifies a repo-scoped pin only when the same repo is supplied', async () => {
    const blueprints = new InMemoryBlueprintRepository();
    seedBlueprint(blueprints, '0.3.0', 'draft');
    const overlays = new InMemoryOverlayRepository();
    overlays.seed({
      blueprintKey: coreManifest.metadata.key,
      layer: 'repo',
      pack: 'repo-a',
      patch: { repoGuidance: ['docs/guide.md'] },
    });
    const service = new BlueprintService(buildDeps(), buildPorts({ blueprints, overlays }));
    const effective = await service.effective(ctx, coreManifest.metadata.key, 'repo-a');
    expect(effective.ok).toBe(true);
    if (!effective.ok) {
      return;
    }
    const pin = pinBlueprint(effective.value);
    const withoutRepo = await service.resolvePin(ctx, pin);
    expect(withoutRepo.ok).toBe(false);
    if (!withoutRepo.ok) {
      expect(withoutRepo.error.code).toBe('stale');
    }
    const withRepo = await service.resolvePin(ctx, pin, 'repo-a');
    expect(withRepo.ok).toBe(true);
  });

  it('resolvePin returns stale when only the effective hash differs from the pin', async () => {
    const blueprints = new InMemoryBlueprintRepository();
    seedBlueprint(blueprints, '0.3.0', 'draft');
    const overlays = new InMemoryOverlayRepository();
    const service = new BlueprintService(buildDeps(), buildPorts({ blueprints, overlays }));
    const effective = await service.effective(ctx, coreManifest.metadata.key);
    expect(effective.ok).toBe(true);
    if (!effective.ok) {
      return;
    }
    const pin = pinBlueprint(effective.value);
    overlays.seed(orgOverlay({ skills: ['skills/extra'] }));
    const resolved = await service.resolvePin(ctx, pin);
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) {
      expect(resolved.error.code).toBe('stale');
    }
  });

  it('refuses publish with precondition_failed when the version has no completed eval run', async () => {
    const blueprints = new InMemoryBlueprintRepository();
    seedBlueprint(blueprints, '0.3.0', 'draft');
    const service = new BlueprintService(buildDeps(), buildPorts({ blueprints }));
    const result = await service.publish(ctx, coreManifest.metadata.key, '0.3.0');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('precondition_failed');
    }
    expect(blueprints.all()[0]?.status).toBe('draft');
  });

  it('refuses to publish a retired version because the status transition is not allowed', async () => {
    const blueprints = new InMemoryBlueprintRepository();
    const evalRuns = new InMemoryEvalRunRepository();
    seedBlueprint(blueprints, '0.3.0', 'retired');
    seedRun(evalRuns, {
      id: 'run-retired',
      version: '0.3.0',
      bagMode: 'empty',
      at: '2026-01-01T10:00:00.000Z',
      cases: [{ caseId: 'c1', score: 1 }],
    });
    const service = new BlueprintService(buildDeps(), buildPorts({ blueprints, evalRuns }));
    const result = await service.publish(ctx, coreManifest.metadata.key, '0.3.0');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invariant_violated');
    }
    expect(blueprints.all()[0]?.status).toBe('retired');
  });

  it('refuses publish when the candidate eval run omits a case the published run covered', async () => {
    const blueprints = new InMemoryBlueprintRepository();
    const evalRuns = new InMemoryEvalRunRepository();
    seedBlueprint(blueprints, '0.3.0', 'published');
    seedBlueprint(blueprints, '0.4.0', 'draft');
    seedRun(evalRuns, {
      id: 'run-published',
      version: '0.3.0',
      bagMode: 'empty',
      at: '2026-01-01T10:00:00.000Z',
      cases: [
        { caseId: 'easy', score: 1 },
        { caseId: 'hard', score: 0.6 },
      ],
    });
    seedRun(evalRuns, {
      id: 'run-subset',
      version: '0.4.0',
      bagMode: 'empty',
      at: '2026-01-01T11:00:00.000Z',
      cases: [{ caseId: 'easy', score: 1 }],
    });
    const service = new BlueprintService(buildDeps(), buildPorts({ blueprints, evalRuns }));
    const result = await service.publish(ctx, coreManifest.metadata.key, '0.4.0');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('precondition_failed');
      expect(result.error.details).toMatchObject({ missingCaseIds: ['hard'] });
    }
    expect(blueprints.all().find((row) => row.version === '0.4.0')?.status).toBe('draft');
  });

  it('refuses publish when the candidate was not evaluated in a bag mode the published version was', async () => {
    const blueprints = new InMemoryBlueprintRepository();
    const evalRuns = new InMemoryEvalRunRepository();
    seedBlueprint(blueprints, '0.3.0', 'published');
    seedBlueprint(blueprints, '0.4.0', 'draft');
    seedRun(evalRuns, {
      id: 'run-published-starter',
      version: '0.3.0',
      bagMode: 'starter',
      at: '2026-01-01T10:00:00.000Z',
      cases: [{ caseId: 'c1', score: 0.8 }],
    });
    seedRun(evalRuns, {
      id: 'run-candidate-empty',
      version: '0.4.0',
      bagMode: 'empty',
      at: '2026-01-01T11:00:00.000Z',
      cases: [{ caseId: 'c1', score: 1 }],
    });
    const service = new BlueprintService(buildDeps(), buildPorts({ blueprints, evalRuns }));
    const result = await service.publish(ctx, coreManifest.metadata.key, '0.4.0');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('precondition_failed');
      expect(result.error.details).toMatchObject({ bagMode: 'starter' });
    }
  });

  it('refuses publish when the new version eval score regresses and emits blueprint.published when scores improve', async () => {
    const deps = buildDeps();
    const events = deps.events as RecordingEventSink;
    const blueprints = new InMemoryBlueprintRepository();
    const evalRuns = new InMemoryEvalRunRepository();
    seedBlueprint(blueprints, '0.3.0', 'published');
    seedBlueprint(blueprints, '0.4.0', 'draft');
    evalRuns.seed({
      id: 'run-published',
      blueprintKey: coreManifest.metadata.key,
      blueprintVersion: '0.3.0',
      model: 'composer',
      bagMode: 'empty',
      score: 0.9,
      aborted: false,
      createdAt: new Date('2026-01-01T10:00:00.000Z'),
      results: {
        summary: { score: 0.9, passedCases: 1, failedCases: 0, total: 1 },
        cases: [{ caseId: 'c1', passed: true, score: 0.9 }],
      },
    });
    evalRuns.seed({
      id: 'run-draft-low',
      blueprintKey: coreManifest.metadata.key,
      blueprintVersion: '0.4.0',
      model: 'composer',
      bagMode: 'empty',
      score: 0.5,
      aborted: false,
      createdAt: new Date('2026-01-01T11:00:00.000Z'),
      results: {
        summary: { score: 0.5, passedCases: 0, failedCases: 1, total: 1 },
        cases: [{ caseId: 'c1', passed: false, score: 0.5 }],
      },
    });
    const service = new BlueprintService(deps, buildPorts({ blueprints, evalRuns }));
    const blocked = await service.publish(ctx, coreManifest.metadata.key, '0.4.0');
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.error.code).toBe('precondition_failed');
    }

    evalRuns.seed({
      id: 'run-draft-high',
      blueprintKey: coreManifest.metadata.key,
      blueprintVersion: '0.4.0',
      model: 'composer',
      bagMode: 'empty',
      score: 0.95,
      aborted: false,
      createdAt: new Date('2026-01-01T12:00:00.000Z'),
      results: {
        summary: { score: 0.95, passedCases: 1, failedCases: 0, total: 1 },
        cases: [{ caseId: 'c1', passed: true, score: 0.95 }],
      },
    });
    const published = await service.publish(ctx, coreManifest.metadata.key, '0.4.0');
    expect(published.ok).toBe(true);
    expect(events.events.some((entry) => entry.type === 'blueprint.published')).toBe(true);
  });

  it('resolvePin returns stale when the stored content hash differs from the pin', async () => {
    const blueprints = new InMemoryBlueprintRepository();
    seedBlueprint(blueprints, '0.3.0', 'draft', TEST_CONTENT_HASH);
    const service = new BlueprintService(buildDeps(), buildPorts({ blueprints }));
    const effective = await service.effective(ctx, coreManifest.metadata.key);
    expect(effective.ok).toBe(true);
    if (!effective.ok) {
      return;
    }
    const pin = pinBlueprint(effective.value);
    seedBlueprint(blueprints, '0.3.0', 'draft', `sha256:${'b'.repeat(64)}`);
    const resolved = await service.resolvePin(ctx, pin);
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) {
      expect(resolved.error.code).toBe('stale');
    }
  });
});
