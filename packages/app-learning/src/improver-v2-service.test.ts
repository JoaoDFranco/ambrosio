// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { describe, expect, it } from 'vitest';

import { ImproverV2Service } from './improver-v2-service';
import type { BenchmarkResult, CapabilityManifest, ImproverCandidate } from './ports/learning';
import {
  FakeCapabilityBenchmarks,
  FakeCapabilityVerifier,
  FakeImproverAgents,
  FakeImproverBenchmarks,
  RecordingCapabilityProposals,
} from './testing/learning-fakes';

const ctx: UseCaseContext = {
  actor: 'human:test.user',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

const deps: AppDeps = {
  clock: { now: () => new Date('2026-01-01T12:00:00.000Z') },
  ids: { next: () => '00000000-0000-4000-8000-000000000001' },
  uow: new InMemoryUnitOfWork(),
  events: new RecordingEventSink(),
  settings: { get: () => 15 },
  toggles: new StaticToggles(),
  logger: newRecordingLogger(),
};

function result(overrides: Partial<BenchmarkResult> = {}): BenchmarkResult {
  return {
    score: 0.5,
    tokens: 1000,
    referenceCoverage: 0.6,
    candidateScore: 0.8,
    candidateTokens: 1200,
    candidateReferenceCoverage: 0.7,
    targetFailuresFixedShare: 0.5,
    previouslyPassing: [{ repeats: [true, true, true] }],
    safetyRegression: false,
    ...overrides,
  };
}

function personal(overrides: Partial<ImproverCandidate> = {}): ImproverCandidate {
  return {
    id: 'candidate-1',
    adaptationLocus: 'in-context',
    layer: 'personal',
    consumingAgentProfiles: ['pr-writer'],
    ...overrides,
  };
}

function arms(
  benchmarks: FakeImproverBenchmarks,
  profile: string,
  scores: { equalToken: number; noBag: number },
  baseline: BenchmarkResult,
): void {
  benchmarks.script('baseline', profile, baseline);
  benchmarks.script('equal_token', profile, result({ score: scores.equalToken }));
  benchmarks.script('no_bag', profile, result({ score: scores.noBag }));
}

function setup() {
  const benchmarks = new FakeImproverBenchmarks();
  const agents = new FakeImproverAgents();
  const capabilityBenchmarks = new FakeCapabilityBenchmarks();
  const capabilityProposals = new RecordingCapabilityProposals();
  const capabilityVerifier = new FakeCapabilityVerifier();
  const service = new ImproverV2Service(deps, {
    benchmarks,
    agents,
    capabilityBenchmarks,
    capabilityProposals,
    capabilityVerifier,
  });
  return {
    service,
    benchmarks,
    agents,
    capabilityBenchmarks,
    capabilityProposals,
    capabilityVerifier,
  };
}

describe('ImproverV2Service candidate evaluation', () => {
  it('rejects a parametric candidate without running any benchmark', async () => {
    const { service, benchmarks, agents } = setup();
    const verdict = await service.evaluateCandidate(
      ctx,
      personal({ adaptationLocus: 'parametric' }),
    );
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.error.code).toBe('invariant_violated');
    }
    expect(benchmarks.requests).toHaveLength(0);
    expect(agents.queries).toHaveLength(0);
  });

  it('runs baseline, equal-token and no-bag arms with three repeats and proposes a clear winner', async () => {
    const { service, benchmarks } = setup();
    arms(benchmarks, 'pr-writer', { equalToken: 0.6, noBag: 0.4 }, result());
    const verdict = await service.evaluateCandidate(ctx, personal());
    expect(verdict.ok).toBe(true);
    if (verdict.ok) {
      expect(verdict.value.decision.kind).toBe('propose');
      expect(verdict.value.targetFailuresFixedShare).toBe(0.5);
      expect(verdict.value.breakRate).toBe(0);
      expect(verdict.value.collapseMetrics.tokensAfter).toBe(1200);
    }
    expect(benchmarks.requests.map((r) => r.arm)).toEqual(['baseline', 'equal_token', 'no_bag']);
    expect(benchmarks.requests.every((r) => r.repeats === 3)).toBe(true);
  });

  it('suppresses a candidate that only ties the equal-token arm', async () => {
    const { service, benchmarks } = setup();
    arms(benchmarks, 'pr-writer', { equalToken: 0.8, noBag: 0.4 }, result());
    const verdict = await service.evaluateCandidate(ctx, personal());
    expect(verdict.ok && verdict.value.decision.kind).toBe('suppress_prefer_equal_token');
    expect(verdict.ok && verdict.value.proposeEqualTokenSetting).toBe(true);
  });

  it('blocks a candidate that scores below the no-bag arm', async () => {
    const { service, benchmarks } = setup();
    arms(benchmarks, 'pr-writer', { equalToken: 0.6, noBag: 0.9 }, result());
    const verdict = await service.evaluateCandidate(ctx, personal());
    expect(verdict.ok && verdict.value.decision.kind).toBe('block');
  });

  it('blocks a candidate whose break rate exceeds the threshold', async () => {
    const { service, benchmarks } = setup();
    arms(
      benchmarks,
      'pr-writer',
      { equalToken: 0.6, noBag: 0.4 },
      result({
        previouslyPassing: [{ repeats: [false, false, true] }, { repeats: [true, true, true] }],
      }),
    );
    const verdict = await service.evaluateCandidate(ctx, personal());
    expect(verdict.ok && verdict.value.decision.kind).toBe('block');
    expect(verdict.ok && verdict.value.breakRate).toBe(0.5);
  });

  it('evaluates a team layer reference for every consuming agent', async () => {
    const { service, benchmarks, agents } = setup();
    agents.setConsumers('ref-1', ['pr-writer', 'reviewer']);
    arms(benchmarks, 'pr-writer', { equalToken: 0.6, noBag: 0.4 }, result());
    arms(benchmarks, 'reviewer', { equalToken: 0.6, noBag: 0.4 }, result());
    const verdict = await service.evaluateCandidate(
      ctx,
      personal({ layer: 'team', referenceId: 'ref-1', consumingAgentProfiles: [] }),
    );
    expect(verdict.ok && verdict.value.evaluatedProfiles).toEqual(['pr-writer', 'reviewer']);
    expect(verdict.ok && verdict.value.decision.kind).toBe('propose');
    expect(new Set(benchmarks.requests.map((r) => r.agentProfile))).toEqual(
      new Set(['pr-writer', 'reviewer']),
    );
    expect(benchmarks.requests).toHaveLength(6);
  });

  it('blocks a team candidate when any consuming agent regresses', async () => {
    const { service, benchmarks, agents } = setup();
    agents.setConsumers('ref-1', ['pr-writer', 'reviewer']);
    arms(benchmarks, 'pr-writer', { equalToken: 0.6, noBag: 0.4 }, result());
    arms(
      benchmarks,
      'reviewer',
      { equalToken: 0.6, noBag: 0.4 },
      result({ safetyRegression: true }),
    );
    const verdict = await service.evaluateCandidate(
      ctx,
      personal({ layer: 'team', referenceId: 'ref-1', consumingAgentProfiles: [] }),
    );
    expect(verdict.ok && verdict.value.decision.kind).toBe('block');
  });
});

function manifest(version: string, digest: string): CapabilityManifest {
  return {
    id: 'project-digest-dag',
    version,
    stages: ['plan', 'map'],
    primitives: ['countBy'],
    promptTemplateSha256: `sha256:${digest}`,
    manifestSha256: `sha256:${digest}`,
  };
}

const HEX_A = 'a'.repeat(64);
const HEX_B = 'b'.repeat(64);

describe('ImproverV2Service capability library tuning', () => {
  it('never reads held-out data during the tuning search', async () => {
    const { service, capabilityBenchmarks, capabilityProposals } = setup();
    const a = manifest('1.1.0', HEX_A);
    const b = manifest('1.2.0', HEX_B);
    capabilityBenchmarks.script('tuning', a.manifestSha256, {
      accuracy: 0.7,
      safetyRegressions: 0,
    });
    capabilityBenchmarks.script('tuning', b.manifestSha256, {
      accuracy: 0.8,
      safetyRegressions: 0,
    });
    capabilityBenchmarks.script('held-out', null, { accuracy: 0.6, safetyRegressions: 0 });
    capabilityBenchmarks.script('held-out', b.manifestSha256, {
      accuracy: 0.75,
      safetyRegressions: 0,
    });
    const tuned = await service.tuneCapabilityLibrary(ctx, {
      capabilityId: 'project-digest-dag',
      candidates: [a, b],
    });
    expect(tuned.ok && tuned.value.frozen).toEqual(b);
    const splits = capabilityBenchmarks.requests.map((r) => r.split);
    expect(splits.slice(0, 2)).toEqual(['tuning', 'tuning']);
    expect(splits.slice(2)).toEqual(['held-out', 'held-out']);
    expect(
      capabilityBenchmarks.requests.filter((r) => r.split === 'held-out' && r.manifest === a),
    ).toHaveLength(0);
    expect(capabilityProposals.proposals).toHaveLength(1);
  });

  it('does not freeze when held-out accuracy fails to improve', async () => {
    const { service, capabilityBenchmarks, capabilityProposals } = setup();
    const a = manifest('1.1.0', HEX_A);
    capabilityBenchmarks.script('tuning', a.manifestSha256, {
      accuracy: 0.9,
      safetyRegressions: 0,
    });
    capabilityBenchmarks.script('held-out', null, { accuracy: 0.7, safetyRegressions: 0 });
    capabilityBenchmarks.script('held-out', a.manifestSha256, {
      accuracy: 0.7,
      safetyRegressions: 0,
    });
    const tuned = await service.tuneCapabilityLibrary(ctx, {
      capabilityId: 'project-digest-dag',
      candidates: [a],
    });
    expect(tuned.ok && tuned.value.frozen).toBeNull();
    expect(capabilityProposals.proposals).toHaveLength(0);
  });

  it('skips held-out evaluation when every candidate regresses safety during tuning', async () => {
    const { service, capabilityBenchmarks } = setup();
    const a = manifest('1.1.0', HEX_A);
    capabilityBenchmarks.script('tuning', a.manifestSha256, {
      accuracy: 0.9,
      safetyRegressions: 1,
    });
    const tuned = await service.tuneCapabilityLibrary(ctx, {
      capabilityId: 'project-digest-dag',
      candidates: [a],
    });
    expect(tuned.ok && tuned.value.heldOutEvaluations).toBe(0);
    expect(capabilityBenchmarks.requests.every((r) => r.split === 'tuning')).toBe(true);
  });

  it('rejects a candidate manifest that fails verification before any evaluation', async () => {
    const { service, capabilityBenchmarks, capabilityVerifier } = setup();
    const a = manifest('1.1.0', HEX_A);
    capabilityVerifier.reject(a.manifestSha256);
    const tuned = await service.tuneCapabilityLibrary(ctx, {
      capabilityId: 'project-digest-dag',
      candidates: [a],
    });
    expect(tuned.ok).toBe(false);
    expect(capabilityBenchmarks.requests).toHaveLength(0);
  });
});
