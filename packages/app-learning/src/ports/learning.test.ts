// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { LearningPorts } from './learning';
import {
  FakeLearningSources,
  FakeModelJobs,
  InMemoryLearningRepository,
  RecordingProposalSink,
} from '../testing/learning-fakes';

/** Port interface methods plus the inspection and seeding helpers the test doubles add. */
const ALLOWED_METHODS: Readonly<Record<keyof LearningPorts, readonly string[]>> = {
  repo: [
    'findRetrospectiveByWorkItem',
    'startRetrospectiveIfAbsent',
    'getRetrospective',
    'saveRetrospective',
    'listRetrospectives',
    'listTopics',
    'getTopic',
    'saveTopic',
    'listStudyItems',
    'getStudyItem',
    'saveStudyItem',
    'allRetrospectives',
    'allTopics',
    'allStudyItems',
    'seedRetrospective',
    'seedTopic',
    'seedStudyItem',
  ],
  sources: [
    'loadRetrospectiveInputs',
    'loadStudyCandidates',
    'loadReviewSignals',
    'loadMetricCounts',
    'isInternalSearchConfigured',
    'setRetrospectiveInputs',
    'setStudyCandidates',
    'setReviewSignals',
    'setMetricCounts',
    'setInternalSearchConfigured',
  ],
  proposals: ['submit', 'decide', 'wasApplied'],
  modelJobs: ['run', 'script', 'scriptFailure', 'setFailNext'],
};

function methodNames(value: object): string[] {
  const names = new Set<string>();
  let proto: object | null = value;
  while (proto !== null && proto !== Object.prototype) {
    for (const key of Object.getOwnPropertyNames(proto)) {
      if (key === 'constructor') {
        continue;
      }
      const descriptor = Object.getOwnPropertyDescriptor(proto, key);
      if (descriptor !== undefined && typeof descriptor.value === 'function') {
        names.add(key);
      }
    }
    proto = Object.getPrototypeOf(proto) as object | null;
  }
  return [...names].sort();
}

function buildPorts(): LearningPorts {
  return {
    repo: new InMemoryLearningRepository(),
    sources: new FakeLearningSources(),
    proposals: new RecordingProposalSink(),
    modelJobs: new FakeModelJobs(),
  };
}

describe('learning ports', () => {
  it('each port exposes exactly its allowlisted methods, so none can write to an agent package', () => {
    const ports = buildPorts();
    expect(Object.keys(ports).sort()).toEqual(['modelJobs', 'proposals', 'repo', 'sources']);
    for (const key of Object.keys(ALLOWED_METHODS) as (keyof LearningPorts)[]) {
      expect(methodNames(ports[key])).toEqual([...ALLOWED_METHODS[key]].sort());
    }
  });
});
