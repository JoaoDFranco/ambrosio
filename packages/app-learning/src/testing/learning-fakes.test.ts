// SPDX-License-Identifier: Apache-2.0
import { appError } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import {
  FakeModelJobs,
  InMemoryLearningRepository,
  RecordingProposalSink,
  scriptKey,
} from './learning-fakes';

describe('InMemoryLearningRepository', () => {
  it('is deterministic for repeated reads', async () => {
    const repo = new InMemoryLearningRepository();
    repo.seedRetrospective({
      id: 'retro-1',
      workspaceId: 'ws-1',
      workItemId: 'wi-1',
      summary: 'summary',
      deviations: [],
      gaps: {
        knowledgeUsed: [],
        knowledgeMissing: [],
        gapQuestions: [],
        followUpDrafts: [],
        humanReflections: [],
        jobError: null,
      },
      proposalIds: [],
      studyItemIds: [],
      status: 'draft',
      decided: false,
    });
    const tx = { __brand: 'Tx' as const };
    const first = await repo.listRetrospectives(tx, 'ws-1');
    const second = await repo.listRetrospectives(tx, 'ws-1');
    expect(first).toEqual(second);
  });
});

describe('FakeModelJobs and RecordingProposalSink', () => {
  it('scripted ModelJobs inject failures and RecordingProposalSink preserves typed results without canonical writes', async () => {
    const sink = new RecordingProposalSink();
    const jobs = new FakeModelJobs();
    const ctx = {
      actor: 'test.actor',
      workspaceId: 'ws',
      requestId: 'req',
    };
    const input = { topic: 'scala' };
    const key = scriptKey('study-planner', input);
    jobs.script(key, { items: [] });
    jobs.setFailNext(true);
    const failed = await jobs.run(ctx, {
      job: 'study-planner',
      input,
      inputHash: key.split('\0')[1] ?? '',
    });
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error.code).toBe('external_failed');
    }
    const okRun = await jobs.run(ctx, {
      job: 'study-planner',
      input,
      inputHash: key.split('\0')[1] ?? '',
    });
    expect(okRun.ok).toBe(true);

    const submitted = await sink.submit({ __brand: 'Tx' as const }, ctx, {
      intent: { kind: 'eval_case', target: 'case', rationale: 'because' },
      origin: 'machine',
    });
    expect(submitted.ok).toBe(true);
    expect(sink.submissions[0]?.route).toBe('proposal_table');
    expect(sink.wasApplied(submitted.ok ? submitted.value.proposalId : '')).toBe(false);

    jobs.scriptFailure('bad\0hash', appError('external_failed', 'boom'));
    const scriptedFail = await jobs.run(ctx, { job: 'bad', input: {}, inputHash: 'hash' });
    expect(scriptedFail.ok).toBe(false);
  });
});
