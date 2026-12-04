// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { hashPayload } from '@ambrosio/kernel';
import type { RetrospectiveModelOutput, RetrospectiveInputs } from './ports/learning';
import { describe, expect, it } from 'vitest';

import type { LearningPorts } from './ports/learning';
import { RetrospectiveService } from './retrospectives';
import {
  FakeLearningSources,
  FakeModelJobs,
  InMemoryLearningRepository,
  RecordingProposalSink,
} from './testing/learning-fakes';

const ctx: UseCaseContext = {
  actor: 'human:test.user',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

function sequentialIds(): AppDeps['ids'] {
  let n = 0;
  return {
    next: () => {
      n += 1;
      return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    },
  };
}

function buildDeps(events: RecordingEventSink): AppDeps {
  return {
    clock: { now: () => new Date('2026-01-01T12:00:00.000Z') },
    ids: sequentialIds(),
    uow: new InMemoryUnitOfWork(),
    events,
    settings: new StaticSettings(),
    toggles: new StaticToggles(),
    logger: newRecordingLogger(),
  };
}

function baseInputs(): RetrospectiveInputs {
  return {
    ticketSpec: { title: 'Example' },
    approvedPlan: {
      steps: [
        {
          id: 'step-1',
          role: 'implementer',
          blueprint: 'implementer@5',
          modelClass: 'deep-reasoner',
          dependsOn: [],
        },
      ],
    },
    executedSteps: [
      {
        id: 'step-1',
        blueprint: 'implementer@5',
        modelClass: 'deep-reasoner',
        role: 'implementer',
        deviationReason: 'Plan held',
        dependsOn: [],
      },
    ],
    planAmendments: [],
    runLogs: [],
    notes: [],
    findingsAndVerdicts: [],
    reviewRoundCount: 1,
    ciFailures: [],
    contextManifests: [
      {
        stepId: 'step-1',
        budgetTokens: 1000,
        usedTokens: 100,
        items: [{ type: 'ku', ref: 'foo@r1', tokens: 10 }],
        hash: 'sha256:abc',
      },
    ],
    intakeAnswers: [],
    readableSources: [],
    planEditDiffs: [],
    workKind: 'feature',
  };
}

function modelOutput(overrides: Partial<RetrospectiveModelOutput> = {}): RetrospectiveModelOutput {
  return {
    summary: 'Line one',
    knowledgeUsed: ['foo@r1'],
    knowledgeMissing: ['How does X work?'],
    gaps: ['Missing doc'],
    proposals: [
      {
        kind: 'eval_case',
        target: 'retro-case',
        rationale: 'Add eval coverage',
      },
    ],
    studyPlanItems: [],
    followUpDrafts: [],
    ...overrides,
  };
}

function buildPorts(overrides: Partial<LearningPorts> = {}): {
  ports: LearningPorts;
  sources: FakeLearningSources;
  modelJobs: FakeModelJobs;
  proposals: RecordingProposalSink;
} {
  const sources = new FakeLearningSources();
  const modelJobs = new FakeModelJobs();
  const proposals =
    overrides.proposals instanceof RecordingProposalSink
      ? overrides.proposals
      : new RecordingProposalSink();
  const ports: LearningPorts = {
    repo: new InMemoryLearningRepository(),
    sources,
    proposals,
    modelJobs,
    ...overrides,
  };
  return { ports, sources, modelJobs, proposals };
}

function scriptRetrospective(
  modelJobs: FakeModelJobs,
  workItemId: string,
  inputs: RetrospectiveInputs,
  output: RetrospectiveModelOutput,
): void {
  const jobInput = {
    workItemId,
    ticketSpec: inputs.ticketSpec,
    runLogs: inputs.runLogs,
    notes: inputs.notes,
    findingsAndVerdicts: inputs.findingsAndVerdicts,
    reviewRoundCount: inputs.reviewRoundCount,
    ciFailures: inputs.ciFailures,
    contextManifests: inputs.contextManifests,
  };
  const hashed = hashPayload(jobInput);
  modelJobs.script(`retrospective\0${hashed}`, output);
}

describe('RetrospectiveService onWorkItemClosed', () => {
  it('work item reaching Done starts one retrospective; a repeated call is idempotent and Running state starts none', async () => {
    const events = new RecordingEventSink();
    const { ports, sources, modelJobs } = buildPorts();
    const workItemId = '11111111-1111-4111-8111-111111111111';
    const inputs = baseInputs();
    sources.setRetrospectiveInputs(workItemId, inputs);
    scriptRetrospective(modelJobs, workItemId, inputs, modelOutput());

    const service = new RetrospectiveService(buildDeps(events), ports);
    const running = await service.onWorkItemClosed(ctx, { workItemId, state: 'running' });
    expect(running.ok).toBe(true);
    if (running.ok) {
      expect(running.value).toBeNull();
    }

    const first = await service.onWorkItemClosed(ctx, { workItemId, state: 'done' });
    expect(first.ok).toBe(true);
    if (!first.ok || first.value === null) {
      return;
    }
    expect(first.value.status).toBe('in_review');
    expect(events.events).toHaveLength(1);
    expect(events.events[0]?.type).toBe('retrospective.completed');
    expect(modelJobs.calls).toHaveLength(1);

    const second = await service.onWorkItemClosed(ctx, { workItemId, state: 'done' });
    expect(second.ok).toBe(true);
    if (second.ok && second.value !== null) {
      expect(second.value.id).toBe(first.value.id);
    }
    expect(modelJobs.calls).toHaveLength(1);
  });
});

describe('RetrospectiveService validation', () => {
  it('model output citing a unit not in any context manifest returns validation_failed', async () => {
    const events = new RecordingEventSink();
    const built = buildPorts();
    const workItemId = '11111111-1111-4111-8111-111111111111';
    const inputs = baseInputs();
    built.sources.setRetrospectiveInputs(workItemId, inputs);
    scriptRetrospective(
      built.modelJobs,
      workItemId,
      inputs,
      modelOutput({ knowledgeUsed: ['missing/unit@r9'] }),
    );

    const service = new RetrospectiveService(buildDeps(events), built.ports);
    const result = await service.onWorkItemClosed(ctx, { workItemId, state: 'done' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
    expect(events.events).toHaveLength(0);
    const stored = (built.ports.repo as InMemoryLearningRepository).allRetrospectives()[0];
    expect(stored?.status).toBe('failed');
  });
});

describe('RetrospectiveService proposals', () => {
  it('submits machine-origin proposals, rejects skill change without a new version, and applies nothing before decide', async () => {
    const proposals = new RecordingProposalSink();
    const built = buildPorts({ proposals });
    const invalidWorkItem = '11111111-1111-4111-8111-111111111111';
    const validWorkItem = '22222222-2222-4222-8222-222222222222';
    const inputs = baseInputs();
    built.sources.setRetrospectiveInputs(invalidWorkItem, inputs);
    scriptRetrospective(
      built.modelJobs,
      invalidWorkItem,
      inputs,
      modelOutput({
        proposals: [
          {
            kind: 'skill_delta',
            target: 'reviewer-standards',
            currentVersion: '1.0.0',
            proposedVersion: '1.0.0',
          },
        ],
      }),
    );

    const service = new RetrospectiveService(buildDeps(new RecordingEventSink()), built.ports);
    const failed = await service.onWorkItemClosed(ctx, {
      workItemId: invalidWorkItem,
      state: 'done',
    });
    expect(failed.ok).toBe(false);
    expect(proposals.submissions).toHaveLength(0);

    const validInputs = baseInputs();
    built.sources.setRetrospectiveInputs(validWorkItem, validInputs);
    scriptRetrospective(built.modelJobs, validWorkItem, validInputs, modelOutput());
    const success = await service.onWorkItemClosed(ctx, {
      workItemId: validWorkItem,
      state: 'done',
    });
    expect(success.ok).toBe(true);
    if (!success.ok || success.value === null) {
      return;
    }
    expect(proposals.submissions.every((entry) => entry.origin === 'machine')).toBe(true);
    const proposalId = proposals.submissions[0]?.proposalId ?? '';
    expect(proposals.wasApplied(proposalId)).toBe(false);
    const decided = await service.decide(ctx, success.value.id, {
      proposalDecisions: [{ proposalId, decision: 'accept' }],
    });
    expect(decided.ok).toBe(true);
    expect(proposals.wasApplied(proposalId)).toBe(true);
  });
});

describe('RetrospectiveService summary and model output', () => {
  it('summary over five non-empty lines returns validation_failed and stores a failed row', async () => {
    const events = new RecordingEventSink();
    const built = buildPorts();
    const workItemId = '11111111-1111-4111-8111-111111111111';
    const inputs = baseInputs();
    built.sources.setRetrospectiveInputs(workItemId, inputs);
    scriptRetrospective(
      built.modelJobs,
      workItemId,
      inputs,
      modelOutput({
        summary: 'one\ntwo\nthree\nfour\nfive\nsix',
      }),
    );
    const service = new RetrospectiveService(buildDeps(events), built.ports);
    const result = await service.onWorkItemClosed(ctx, { workItemId, state: 'done' });
    expect(result.ok).toBe(false);
    expect(events.events).toHaveLength(0);
    const stored = (built.ports.repo as InMemoryLearningRepository).allRetrospectives()[0];
    expect(stored?.status).toBe('failed');
    expect(stored?.gaps.jobError).not.toBeNull();
  });

  it('malformed model output returns validation_failed without a completed event', async () => {
    const events = new RecordingEventSink();
    const built = buildPorts();
    const workItemId = '11111111-1111-4111-8111-111111111111';
    const inputs = baseInputs();
    built.sources.setRetrospectiveInputs(workItemId, inputs);
    const jobInput = {
      workItemId,
      ticketSpec: inputs.ticketSpec,
      runLogs: inputs.runLogs,
      notes: inputs.notes,
      findingsAndVerdicts: inputs.findingsAndVerdicts,
      reviewRoundCount: inputs.reviewRoundCount,
      ciFailures: inputs.ciFailures,
      contextManifests: inputs.contextManifests,
    };
    built.modelJobs.script(`retrospective\0${hashPayload(jobInput)}`, { summary: 'only summary' });
    const service = new RetrospectiveService(buildDeps(events), built.ports);
    const result = await service.onWorkItemClosed(ctx, { workItemId, state: 'done' });
    expect(result.ok).toBe(false);
    expect(events.events).toHaveLength(0);
  });

  it.each([
    ['an unknown kind', { kind: 'teleport', target: 'x', rationale: 'y' }],
    ['a proposal missing target', { kind: 'eval_case', rationale: 'y' }],
    ['a versioned delta missing a version', { kind: 'skill_delta', target: 'x' }],
    ['a bag reference missing its statement', { kind: 'bag_reference', bag: 'b' }],
    ['a non-object proposal', 'eval_case'],
  ])('model output with %s fails the row without throwing', async (_label, badProposal) => {
    const events = new RecordingEventSink();
    const proposals = new RecordingProposalSink();
    const built = buildPorts({ proposals });
    const workItemId = '11111111-1111-4111-8111-111111111111';
    const inputs = baseInputs();
    built.sources.setRetrospectiveInputs(workItemId, inputs);
    scriptRetrospective(
      built.modelJobs,
      workItemId,
      inputs,
      modelOutput({ proposals: [badProposal as never] }),
    );
    const service = new RetrospectiveService(buildDeps(events), built.ports);
    const result = await service.onWorkItemClosed(ctx, { workItemId, state: 'done' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
    expect(events.events).toHaveLength(0);
    expect(proposals.submissions).toHaveLength(0);
    const stored = (built.ports.repo as InMemoryLearningRepository).allRetrospectives()[0];
    expect(stored?.status).toBe('failed');
    expect(stored?.gaps.jobError).not.toBeNull();
  });

  it.each([
    ['a non-object entry', ['draft']],
    ['an entry missing its title', [{ id: 'fu-1', reason: 'r' }]],
    ['an entry with a numeric reason', [{ id: 'fu-1', title: 't', reason: 3 }]],
  ])('model output with follow-up drafts containing %s fails the row', async (_label, drafts) => {
    const events = new RecordingEventSink();
    const built = buildPorts();
    const workItemId = '11111111-1111-4111-8111-111111111111';
    const inputs = baseInputs();
    built.sources.setRetrospectiveInputs(workItemId, inputs);
    scriptRetrospective(
      built.modelJobs,
      workItemId,
      inputs,
      modelOutput({ followUpDrafts: drafts as never }),
    );
    const service = new RetrospectiveService(buildDeps(events), built.ports);
    const result = await service.onWorkItemClosed(ctx, { workItemId, state: 'done' });
    expect(result.ok).toBe(false);
    expect(events.events).toHaveLength(0);
    const stored = (built.ports.repo as InMemoryLearningRepository).allRetrospectives()[0];
    expect(stored?.status).toBe('failed');
    expect(stored?.gaps.followUpDrafts).toEqual([]);
  });

  it('an unexpected throw while running the job marks the row failed instead of leaving a draft', async () => {
    const built = buildPorts();
    const workItemId = '11111111-1111-4111-8111-111111111111';
    built.sources.setRetrospectiveInputs(workItemId, baseInputs());
    built.modelJobs.run = (): never => {
      throw new Error('model transport crashed');
    };
    const service = new RetrospectiveService(buildDeps(new RecordingEventSink()), built.ports);
    await expect(service.onWorkItemClosed(ctx, { workItemId, state: 'done' })).rejects.toThrow(
      'model transport crashed',
    );
    const stored = (built.ports.repo as InMemoryLearningRepository).allRetrospectives()[0];
    expect(stored?.status).toBe('failed');
    expect(stored?.gaps.jobError).toBe('model transport crashed');
  });

  it('model job failure leaves failed status with stored error and emits no event', async () => {
    const events = new RecordingEventSink();
    const built = buildPorts();
    const workItemId = '11111111-1111-4111-8111-111111111111';
    const inputs = baseInputs();
    built.sources.setRetrospectiveInputs(workItemId, inputs);
    scriptRetrospective(built.modelJobs, workItemId, inputs, modelOutput());
    built.modelJobs.setFailNext(true);
    const service = new RetrospectiveService(buildDeps(events), built.ports);
    const result = await service.onWorkItemClosed(ctx, { workItemId, state: 'done' });
    expect(result.ok).toBe(true);
    if (result.ok && result.value !== null) {
      expect(result.value.status).toBe('failed');
      expect(result.value.gaps.jobError).toContain('model job failed');
    }
    expect(events.events).toHaveLength(0);
  });

  it('persists deviations from computePlanDeviations rather than model content', async () => {
    const built = buildPorts();
    const workItemId = '11111111-1111-4111-8111-111111111111';
    const inputs: RetrospectiveInputs = {
      ...baseInputs(),
      executedSteps: [
        {
          id: 'step-1',
          blueprint: 'implementer@6',
          modelClass: 'deep-reasoner',
          role: 'implementer',
          deviationReason: 'Used newer pack',
          dependsOn: [],
        },
      ],
    };
    built.sources.setRetrospectiveInputs(workItemId, inputs);
    scriptRetrospective(built.modelJobs, workItemId, inputs, modelOutput());
    const service = new RetrospectiveService(buildDeps(new RecordingEventSink()), built.ports);
    const result = await service.onWorkItemClosed(ctx, { workItemId, state: 'done' });
    expect(result.ok).toBe(true);
    if (result.ok && result.value !== null) {
      expect(result.value.deviations).toEqual([
        {
          kind: 'changed',
          stepId: 'step-1',
          reason: 'Used newer pack',
          fields: ['blueprint'],
        },
      ]);
    }
  });

  it('stores follow-up drafts from the model output in gaps', async () => {
    const built = buildPorts();
    const workItemId = '11111111-1111-4111-8111-111111111111';
    const inputs = baseInputs();
    built.sources.setRetrospectiveInputs(workItemId, inputs);
    scriptRetrospective(
      built.modelJobs,
      workItemId,
      inputs,
      modelOutput({
        followUpDrafts: [{ id: 'fu-1', title: 'Split ticket', reason: 'Scope was wide' }],
      }),
    );
    const service = new RetrospectiveService(buildDeps(new RecordingEventSink()), built.ports);
    const result = await service.onWorkItemClosed(ctx, { workItemId, state: 'done' });
    expect(result.ok).toBe(true);
    if (result.ok && result.value !== null) {
      expect(result.value.gaps.followUpDrafts).toEqual([
        { id: 'fu-1', title: 'Split ticket', reason: 'Scope was wide' },
      ]);
    }
  });
});

describe('RetrospectiveService intake and plan-edit proposals', () => {
  it('submits intake-miss and plan-edit bag-reference proposals', async () => {
    const proposals = new RecordingProposalSink();
    const built = buildPorts({ proposals });
    const workItemId = '11111111-1111-4111-8111-111111111111';
    const inputs: RetrospectiveInputs = {
      ...baseInputs(),
      intakeAnswers: [{ id: 'ans-1', content: 'Already documented elsewhere' }],
      readableSources: [
        {
          id: 'src-skill',
          content: 'Already documented elsewhere in the skill prompt.',
          hint: 'skill',
        },
      ],
      planEditDiffs: [
        { planId: 'p1', workKind: 'feature', action: 'add', role: 'reviewer' },
        { planId: 'p2', workKind: 'feature', action: 'add', role: 'reviewer' },
        { planId: 'p3', workKind: 'feature', action: 'add', role: 'reviewer' },
      ],
    };
    built.sources.setRetrospectiveInputs(workItemId, inputs);
    scriptRetrospective(built.modelJobs, workItemId, inputs, modelOutput({ proposals: [] }));
    const service = new RetrospectiveService(buildDeps(new RecordingEventSink()), built.ports);
    const result = await service.onWorkItemClosed(ctx, { workItemId, state: 'done' });
    expect(result.ok).toBe(true);
    const kinds = proposals.submissions.map((entry) =>
      'kind' in entry.intent ? entry.intent.kind : 'literature',
    );
    expect(kinds).toContain('eval_case');
    expect(kinds).toContain('bag_reference');
    const skillProposal = proposals.submissions.find(
      (entry) => 'kind' in entry.intent && entry.intent.kind === 'eval_case',
    );
    if (skillProposal !== undefined && 'target' in skillProposal.intent) {
      expect(skillProposal.intent.target).toBe('src-skill');
    }
  });
});

describe('RetrospectiveService decide', () => {
  it('forwards the actor to ProposalSink, appends human reflections, and conflicts on a second decide', async () => {
    const proposals = new RecordingProposalSink();
    const built = buildPorts({ proposals });
    const workItemId = '11111111-1111-4111-8111-111111111111';
    const inputs = baseInputs();
    built.sources.setRetrospectiveInputs(workItemId, inputs);
    scriptRetrospective(built.modelJobs, workItemId, inputs, modelOutput());
    const service = new RetrospectiveService(buildDeps(new RecordingEventSink()), built.ports);
    const started = await service.onWorkItemClosed(ctx, { workItemId, state: 'done' });
    expect(started.ok).toBe(true);
    if (!started.ok || started.value === null) {
      return;
    }
    const proposalId = started.value.proposalIds[0] ?? '';
    const decided = await service.decide(ctx, started.value.id, {
      proposalDecisions: [{ proposalId, decision: 'accept' }],
      reflections: [{ id: 'hr-1', text: 'Next time add tests first.' }],
    });
    expect(decided.ok).toBe(true);
    if (decided.ok) {
      expect(decided.value.gaps.humanReflections[0]?.origin).toBe('human');
    }
    expect(proposals.decisions[0]?.actor).toBe(ctx.actor);
    const again = await service.decide(ctx, started.value.id, {
      proposalDecisions: [{ proposalId, decision: 'reject' }],
    });
    expect(again.ok).toBe(false);
    if (!again.ok) {
      expect(again.error.code).toBe('conflict');
    }
  });
});

describe('RetrospectiveService decide validation and actor', () => {
  async function startWithTwoProposals(): Promise<{
    service: RetrospectiveService;
    proposals: RecordingProposalSink;
    repo: InMemoryLearningRepository;
    retrospectiveId: string;
    proposalIds: readonly string[];
  }> {
    const proposals = new RecordingProposalSink();
    const built = buildPorts({ proposals });
    const workItemId = '11111111-1111-4111-8111-111111111111';
    const inputs = baseInputs();
    built.sources.setRetrospectiveInputs(workItemId, inputs);
    scriptRetrospective(
      built.modelJobs,
      workItemId,
      inputs,
      modelOutput({
        proposals: [
          { kind: 'eval_case', target: 'case-a', rationale: 'first' },
          { kind: 'eval_case', target: 'case-b', rationale: 'second' },
        ],
      }),
    );
    const service = new RetrospectiveService(buildDeps(new RecordingEventSink()), built.ports);
    const started = await service.onWorkItemClosed(ctx, { workItemId, state: 'done' });
    if (!started.ok || started.value === null) {
      throw new Error('retrospective did not start');
    }
    return {
      service,
      proposals,
      repo: built.ports.repo as InMemoryLearningRepository,
      retrospectiveId: started.value.id,
      proposalIds: started.value.proposalIds,
    };
  }

  it('an invalid proposal id in a later position records no decision and leaves the retrospective undecided', async () => {
    const setup = await startWithTwoProposals();
    const result = await setup.service.decide(ctx, setup.retrospectiveId, {
      proposalDecisions: [
        { proposalId: setup.proposalIds[0] ?? '', decision: 'accept' },
        { proposalId: 'proposal-unrelated', decision: 'accept' },
      ],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
    expect(setup.proposals.decisions).toHaveLength(0);
    expect(setup.repo.allRetrospectives()[0]?.decided).toBe(false);
  });

  it('a duplicated proposal id records no decision', async () => {
    const setup = await startWithTwoProposals();
    const proposalId = setup.proposalIds[0] ?? '';
    const result = await setup.service.decide(ctx, setup.retrospectiveId, {
      proposalDecisions: [
        { proposalId, decision: 'accept' },
        { proposalId, decision: 'reject' },
      ],
    });
    expect(result.ok).toBe(false);
    expect(setup.proposals.decisions).toHaveLength(0);
    expect(setup.repo.allRetrospectives()[0]?.decided).toBe(false);
  });

  it('a blank reflection after valid proposal decisions records no decision and leaves the retrospective undecided', async () => {
    const setup = await startWithTwoProposals();
    const result = await setup.service.decide(ctx, setup.retrospectiveId, {
      proposalDecisions: setup.proposalIds.map((proposalId) => ({
        proposalId,
        decision: 'accept' as const,
      })),
      reflections: [{ id: 'hr-1', text: '   ' }],
    });
    expect(result.ok).toBe(false);
    expect(setup.proposals.decisions).toHaveLength(0);
    expect(setup.repo.allRetrospectives()[0]?.decided).toBe(false);
  });

  it.each(['system', 'job.worker', 'run:018f1234', 'agent.retro', 'test.actor'])(
    'actor %j is not human, so decide returns forbidden and records nothing',
    async (actor) => {
      const setup = await startWithTwoProposals();
      const result = await setup.service.decide({ ...ctx, actor }, setup.retrospectiveId, {
        proposalDecisions: [{ proposalId: setup.proposalIds[0] ?? '', decision: 'accept' }],
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('forbidden');
      }
      expect(setup.proposals.decisions).toHaveLength(0);
      expect(setup.repo.allRetrospectives()[0]?.decided).toBe(false);
    },
  );
});

describe('RetrospectiveService concurrency', () => {
  it('parallel onWorkItemClosed calls create one retrospective and one model job', async () => {
    const built = buildPorts();
    const workItemId = '11111111-1111-4111-8111-111111111111';
    const inputs = baseInputs();
    built.sources.setRetrospectiveInputs(workItemId, inputs);
    scriptRetrospective(built.modelJobs, workItemId, inputs, modelOutput());
    const service = new RetrospectiveService(buildDeps(new RecordingEventSink()), built.ports);
    const [first, second] = await Promise.all([
      service.onWorkItemClosed(ctx, { workItemId, state: 'done' }),
      service.onWorkItemClosed(ctx, { workItemId, state: 'done' }),
    ]);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && first.value !== null && second.ok && second.value !== null) {
      expect(first.value.id).toBe(second.value.id);
    }
    expect(built.modelJobs.calls).toHaveLength(1);
  });
});
