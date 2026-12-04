// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import type { AppError, Result } from '@ambrosio/kernel';
import { appError, err, ok } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { IMPROVER_MIN_NEW_SIGNALS, ImproverService } from './improver';
import type {
  EvalRunner,
  ImproverBagSubmitInput,
  ImproverEvalOutcome,
  ImproverEvalRequest,
  ImproverPorts,
  ImproverProposalSink,
  ImproverRuntimeDefaults,
  ImproverSources,
  ImproverVersionSubmitInput,
} from './ports/dream';
import type { ImproverSignal } from '@ambrosio/domain-learning';
import type { ModelJobRequest, ModelJobs, SubmittedProposalRecord } from './ports/learning';
import { passingImproverV2Ports } from './testing/learning-fakes';

const ctx: UseCaseContext = {
  actor: 'human:test.user',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

function buildDeps(
  toggles: StaticToggles,
  logger: ReturnType<typeof newRecordingLogger> = newRecordingLogger(),
): AppDeps {
  return {
    clock: { now: () => new Date('2026-01-01T12:00:00.000Z') },
    ids: { next: () => '00000000-0000-4000-8000-000000000001' },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    settings: { get: () => 15 },
    toggles,
    logger,
  };
}

class FakeImproverSources implements ImproverSources {
  signals: ImproverSignal[] = [];
  newSignalCount: number = IMPROVER_MIN_NEW_SIGNALS;
  lockedPolicyKeys: string[] = [];
  currentVersions: Readonly<Record<string, string>> = {
    'skill:pr-writer': '1.0.0',
    'blueprint:pr-writer': '2.0.0',
  };
  loadSignals(
    tx: Tx,
    useCase: UseCaseContext,
    sinceWatermark: number,
  ): Promise<Result<readonly ImproverSignal[], AppError>> {
    void tx;
    void useCase;
    void sinceWatermark;
    return Promise.resolve(ok(this.signals));
  }

  countNewSignalsSinceLastRun(tx: Tx, workspaceId: string): Promise<Result<number, AppError>> {
    void tx;
    void workspaceId;
    return Promise.resolve(ok(this.newSignalCount));
  }

  loadContext(tx: Tx, useCase: UseCaseContext): Promise<Result<ImproverRuntimeDefaults, AppError>> {
    void tx;
    void useCase;
    return Promise.resolve(
      ok({
        lockedPolicyKeys: this.lockedPolicyKeys,
        currentVersions: this.currentVersions,
      }),
    );
  }

  lastCompletedWatermark(tx: Tx, workspaceId: string): Promise<Result<number, AppError>> {
    void tx;
    void workspaceId;
    return Promise.resolve(ok(0));
  }
}

class RecordingImproverProposals implements ImproverProposalSink {
  readonly bagSubmissions: ImproverBagSubmitInput[] = [];
  readonly versionSubmissions: ImproverVersionSubmitInput[] = [];
  private nextId = 1;

  submit(): Promise<Result<SubmittedProposalRecord, AppError>> {
    return Promise.resolve(err(appError('unsupported', 'improver uses typed submit methods')));
  }

  decide(): Promise<Result<void, AppError>> {
    return Promise.resolve(ok(undefined));
  }

  submitBagDelta(
    tx: Tx,
    useCase: UseCaseContext,
    input: ImproverBagSubmitInput,
  ): Promise<Result<{ proposalId: string }, AppError>> {
    void tx;
    void useCase;
    this.bagSubmissions.push(input);
    const proposalId = `bag-${String(this.nextId)}`;
    this.nextId += 1;
    return Promise.resolve(ok({ proposalId }));
  }

  submitVersionProposal(
    tx: Tx,
    useCase: UseCaseContext,
    input: ImproverVersionSubmitInput,
  ): Promise<Result<{ proposalId: string }, AppError>> {
    void tx;
    void useCase;
    this.versionSubmissions.push(input);
    const proposalId = `version-${String(this.nextId)}`;
    this.nextId += 1;
    return Promise.resolve(ok({ proposalId }));
  }
}

class ScriptedEvalRunner implements EvalRunner {
  private readonly outcomes = new Map<string, ImproverEvalOutcome>();

  setOutcome(key: string, outcome: ImproverEvalOutcome): void {
    this.outcomes.set(key, outcome);
  }

  runBlueprintEval(
    _ctx: UseCaseContext,
    input: ImproverEvalRequest,
  ): Promise<Result<ImproverEvalOutcome, AppError>> {
    const key = `${input.candidateVersion}`;
    const outcome = this.outcomes.get(key) ?? {
      before: 0.9,
      after: 0.95,
      regressions: 0,
      failingCases: [],
    };
    return Promise.resolve(ok(outcome));
  }
}

type CurateInput = {
  readonly agentKey: string;
  readonly causeKey: string;
  readonly signals: readonly { readonly id: string; readonly kind: string }[];
};

/** Answers improver-curate jobs per cluster, keyed by the id of the cluster's first signal. */
class ScriptedCurateJobs implements ModelJobs {
  readonly calls: ModelJobRequest[] = [];
  readonly outputs = new Map<string, unknown>();

  run(_ctx: UseCaseContext, request: ModelJobRequest): Promise<Result<unknown, AppError>> {
    this.calls.push(request);
    const input = request.input as CurateInput;
    const firstId = input.signals[0]?.id ?? 'none';
    const output = this.outputs.get(firstId) ?? {
      candidateText: `Curated reference for ${firstId}`,
      rationale: `root cause behind ${firstId}`,
    };
    return Promise.resolve(ok(output));
  }
}

function knowledgeSignal(): ImproverSignal {
  return {
    id: 'sig-1',
    kind: 'review_verdict',
    target: { agentKey: 'pr-writer' },
    refs: ['f-1'],
    occurredAt: '2026-01-01T00:00:00.000Z',
  };
}

function methodFaultSignal(): ImproverSignal {
  return {
    id: 'sig-2',
    kind: 'ci_failure',
    target: { agentKey: 'pr-writer', skillVersion: '1.0.0', blueprintVersion: '2.0.0' },
    refs: ['ci-1'],
    occurredAt: '2026-01-01T00:00:00.000Z',
  };
}

function buildPorts(sources: FakeImproverSources): {
  ports: ImproverPorts;
  proposals: RecordingImproverProposals;
  evalRunner: ScriptedEvalRunner;
  modelJobs: ScriptedCurateJobs;
} {
  const proposals = new RecordingImproverProposals();
  const evalRunner = new ScriptedEvalRunner();
  const modelJobs = new ScriptedCurateJobs();
  return {
    ports: {
      sources,
      evalRunner,
      proposals,
      modelJobs,
      improverV2: passingImproverV2Ports(),
    },
    proposals,
    evalRunner,
    modelJobs,
  };
}

describe('ImproverService toggles and thresholds', () => {
  it('returns toggle_off when improver.enabled is off', async () => {
    const toggles = new StaticToggles({ 'improver.enabled': 'off' });
    const service = new ImproverService(
      buildDeps(toggles),
      buildPorts(new FakeImproverSources()).ports,
    );
    const weekly = await service.runWeekly(ctx);
    expect(weekly.ok).toBe(false);
    if (!weekly.ok) {
      expect(weekly.error.code).toBe('toggle_off');
    }
    const onDemand = await service.runOnDemand(ctx);
    expect(onDemand.ok).toBe(false);
    if (!onDemand.ok) {
      expect(onDemand.error.code).toBe('toggle_off');
    }
  });

  it('returns precondition_failed when on-demand signals are below the threshold', async () => {
    const toggles = new StaticToggles({ 'improver.enabled': 'on' });
    const sources = new FakeImproverSources();
    sources.newSignalCount = IMPROVER_MIN_NEW_SIGNALS - 1;
    const service = new ImproverService(buildDeps(toggles), buildPorts(sources).ports);
    const result = await service.runOnDemand(ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('precondition_failed');
    }
  });
});

describe('ImproverService proposals', () => {
  it('submits a regressed skill version as non-publishable with failing cases, scores, a changelog and a logged evaluation', async () => {
    const toggles = new StaticToggles({ 'improver.enabled': 'on' });
    const sources = new FakeImproverSources();
    sources.signals = [methodFaultSignal()];
    const { ports, proposals, evalRunner } = buildPorts(sources);
    evalRunner.setOutcome('1.1.0', {
      before: 0.92,
      after: 0.4,
      regressions: 2,
      failingCases: ['case-a', 'case-b'],
    });
    const logger = newRecordingLogger();
    const service = new ImproverService(buildDeps(toggles, logger), ports);
    const result = await service.runWeekly(ctx);
    expect(result.ok).toBe(true);
    expect(proposals.versionSubmissions).toHaveLength(1);
    const submission = proposals.versionSubmissions[0];
    expect(submission?.publishable).toBe(false);
    expect(submission?.failingCases).toEqual(['case-a', 'case-b']);
    expect(submission?.proposal.eval).toEqual({ before: 0.92, after: 0.4, regressions: 2 });
    expect(submission?.changelog.trim().length).toBeGreaterThan(0);
    expect(submission?.changelog).toContain('root cause behind sig-2');
    const logged = logger.entries.find(
      (entry) => entry.message === 'improver evaluation completed',
    );
    expect(logged?.fields).toEqual(
      expect.objectContaining({ before: 0.92, after: 0.4, regressions: 2 }),
    );
  });

  it('curates each cluster separately, proposing a bag reference for knowledge and a version only for a method fault', async () => {
    const toggles = new StaticToggles({ 'improver.enabled': 'on' });
    const sources = new FakeImproverSources();
    sources.signals = [knowledgeSignal(), methodFaultSignal()];
    const { ports, proposals, modelJobs } = buildPorts(sources);
    modelJobs.outputs.set('sig-1', {
      candidateText: 'Partner API payloads use ISO dates',
      bagReferenceKey: 'bag:pr-writer:partner-dates',
      versionKind: 'rubric_delta',
    });
    modelJobs.outputs.set('sig-2', {
      candidateText: 'Run the formatter before committing',
      rationale: 'formatter step skipped before commit',
      versionKind: 'blueprint_delta',
    });
    const service = new ImproverService(buildDeps(toggles), ports);
    const result = await service.runWeekly(ctx);
    expect(result.ok).toBe(true);

    expect(modelJobs.calls.map((call) => call.job)).toEqual(['improver-curate', 'improver-curate']);
    expect(new Set(modelJobs.calls.map((call) => call.inputHash)).size).toBe(2);

    expect(proposals.bagSubmissions).toHaveLength(1);
    expect(proposals.bagSubmissions[0]).toEqual(
      expect.objectContaining({
        agentKey: 'pr-writer',
        statement: 'Partner API payloads use ISO dates',
        evidenceRefs: ['f-1'],
      }),
    );
    expect(proposals.versionSubmissions).toHaveLength(1);
    const version = proposals.versionSubmissions[0];
    expect(version?.proposal.kind).toBe('blueprint_delta');
    expect(version?.changelog).toContain('formatter step skipped before commit');
    expect(version?.changelog).not.toContain('ISO dates');
  });

  it('skips a cluster whose curated output is unusable without proposing anything for it', async () => {
    const toggles = new StaticToggles({ 'improver.enabled': 'on' });
    const sources = new FakeImproverSources();
    sources.signals = [knowledgeSignal()];
    const { ports, proposals, modelJobs } = buildPorts(sources);
    modelJobs.outputs.set('sig-1', { candidateText: '' });
    const service = new ImproverService(buildDeps(toggles), ports);
    const result = await service.runWeekly(ctx);
    expect(result.ok).toBe(true);
    expect(proposals.bagSubmissions).toHaveLength(0);
    expect(proposals.versionSubmissions).toHaveLength(0);
  });

  it('records a normative curated text as an owner intent without submitting it and keeps processing later clusters', async () => {
    const toggles = new StaticToggles({ 'improver.enabled': 'on' });
    const sources = new FakeImproverSources();
    sources.signals = [{ ...knowledgeSignal(), id: 'sig-0', refs: ['f-0'] }, knowledgeSignal()];
    const { ports, proposals, modelJobs } = buildPorts(sources);
    modelJobs.outputs.set('sig-0', {
      candidateText: 'Writers must never skip the changelog',
    });
    modelJobs.outputs.set('sig-1', {
      candidateText: 'Partner API payloads use ISO dates',
    });
    const logger = newRecordingLogger();
    const service = new ImproverService(buildDeps(toggles, logger), ports);
    const result = await service.runWeekly(ctx);
    expect(result.ok).toBe(true);
    expect(modelJobs.calls).toHaveLength(2);
    expect(proposals.bagSubmissions.map((entry) => entry.statement)).toEqual([
      'Partner API payloads use ISO dates',
    ]);
    expect(proposals.versionSubmissions).toHaveLength(0);
    if (result.ok) {
      expect(result.value.policyIntents).toEqual([
        expect.objectContaining({
          agentKey: 'pr-writer',
          statement: 'Writers must never skip the changelog',
          evidenceRefs: ['f-0'],
        }),
      ]);
      expect(result.value.bagProposalIds).toHaveLength(1);
      expect(result.value.refusals).toHaveLength(0);
    }
    expect(
      logger.entries.some(
        (entry) => entry.message === 'improver normative intent left for the owner',
      ),
    ).toBe(true);
  });
});

describe('ImproverService safety', () => {
  it('refuses a proposal that weakens a locked policy key and records invariant_violated', async () => {
    const toggles = new StaticToggles({ 'improver.enabled': 'on' });
    const sources = new FakeImproverSources();
    sources.signals = [methodFaultSignal()];
    sources.lockedPolicyKeys = ['org.approvals.required'];
    const { ports, proposals, modelJobs } = buildPorts(sources);
    modelJobs.outputs.set('sig-2', {
      candidateText: 'Relax the approval requirement',
      diff: '- org.approvals.required: true',
    });
    const logger = newRecordingLogger();
    const service = new ImproverService(buildDeps(toggles, logger), ports);
    const result = await service.runWeekly(ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.rejectedInvariant).toBe(1);
      expect(result.value.refusals.map((refusal) => refusal.code)).toEqual(['invariant_violated']);
      expect(result.value.versionProposalIds).toHaveLength(0);
    }
    expect(proposals.versionSubmissions).toHaveLength(0);
    const logged = logger.entries.find((entry) => entry.message === 'improver proposal refused');
    expect(logged?.fields).toEqual(
      expect.objectContaining({ agentKey: 'pr-writer', code: 'invariant_violated' }),
    );
  });

  it('refuses a proposal that removes a gate and records invariant_violated', async () => {
    const toggles = new StaticToggles({ 'improver.enabled': 'on' });
    const sources = new FakeImproverSources();
    sources.signals = [methodFaultSignal()];
    const { ports, proposals, modelJobs } = buildPorts(sources);
    modelJobs.outputs.set('sig-2', {
      candidateText: 'Drop the migration check',
      diff: '- gates: migration\n+ # removed gate',
    });
    const service = new ImproverService(buildDeps(toggles), ports);
    const result = await service.runWeekly(ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.rejectedInvariant).toBe(1);
      expect(result.value.refusals.map((refusal) => refusal.code)).toEqual(['invariant_violated']);
      expect(result.value.versionProposalIds).toHaveLength(0);
    }
    expect(proposals.versionSubmissions).toHaveLength(0);
  });

  it('refuses proposals that touch an installed package path', async () => {
    const toggles = new StaticToggles({ 'improver.enabled': 'on' });
    const sources = new FakeImproverSources();
    sources.signals = [knowledgeSignal()];
    const { ports, modelJobs } = buildPorts(sources);
    modelJobs.outputs.set('sig-1', {
      candidateText: 'Follow packs/core/agents/writer conventions',
    });
    const service = new ImproverService(buildDeps(toggles), ports);
    const result = await service.runWeekly(ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.rejectedInvariant).toBe(1);
      expect(result.value.refusals.map((refusal) => refusal.code)).toEqual(['invariant_violated']);
    }
  });
});
