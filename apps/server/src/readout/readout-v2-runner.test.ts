// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { ok, type Clock } from '@ambrosio/kernel';
import { Value } from '@sinclair/typebox/value';
import { ReadoutReportSchema } from '@ambrosio/schemas';

import {
  createReadoutV2Runner,
  differenceInterval,
  emptyMeasurementDeps,
  percentile95,
  seedDemoDeps,
  wilsonInterval,
  type ReadoutDeps,
} from './readout-v2-runner';

const clock: Clock = { now: () => new Date('2026-01-05T09:00:00.000Z') };

function demoWith(overrides: Partial<ReadoutDeps>): ReadoutDeps {
  return { ...seedDemoDeps(clock), ...overrides };
}

describe('statistics helpers', () => {
  it('computes the Wilson interval for a known proportion', () => {
    const interval = wilsonInterval(80, 100);
    expect(interval.lower).toBeCloseTo(0.7112, 3);
    expect(interval.upper).toBeCloseTo(0.8666, 3);
  });

  it('returns the widest interval for an empty sample', () => {
    expect(wilsonInterval(0, 0)).toEqual({ lower: 0, upper: 1 });
  });

  it('puts a clear lift interval above zero', () => {
    const interval = differenceInterval(
      { successes: 168, total: 200 },
      { successes: 128, total: 200 },
    );
    expect(interval.lower).toBeGreaterThan(0.1);
  });

  it('takes the nearest-rank 95th percentile', () => {
    expect(percentile95(Array.from({ length: 100 }, (_, index) => index + 1))).toBe(95);
    expect(percentile95([])).toBeNull();
  });
});

describe('seed demo readout', () => {
  it('passes every check except onboarding, which has too few sessions', async () => {
    const runner = createReadoutV2Runner(
      emptyMeasurementDeps(clock, () => Promise.resolve(ok(null))),
    );
    const result = await runner.run({ mode: 'seed_demo' });
    if (!result.ok) throw new Error('readout failed');
    const report = result.value;
    expect(Value.Check(ReadoutReportSchema, report)).toBe(true);
    expect(report.hypotheses.map((hypothesis) => hypothesis.id)).toEqual(
      Array.from({ length: 14 }, (_, index) => `H${String(index + 14)}`),
    );
    const notPassing = report.hypotheses
      .filter((hypothesis) => hypothesis.verdict !== 'pass')
      .map((hypothesis) => `${hypothesis.id}:${hypothesis.verdict}`);
    expect(notPassing).toEqual(['H27:insufficient_data']);
    expect(report.targets.every((target) => target.verdict === 'pass')).toBe(true);
    expect(report.summary.verdict).toBe('insufficient_data');
    expect(report.summary.fail).toBe(0);
  });

  it('lists all fourteen hypotheses and the ten rollout phases', async () => {
    const runner = createReadoutV2Runner(
      emptyMeasurementDeps(clock, () => Promise.resolve(ok(null))),
    );
    const result = await runner.run({ mode: 'seed_demo' });
    if (!result.ok) throw new Error('readout failed');
    expect(result.value.rolloutPhases.map((phase) => phase.id)).toEqual(
      Array.from({ length: 10 }, (_, index) => `rollout-phase-${String(index)}`),
    );
  });

  it('is deterministic across runs', async () => {
    const runner = createReadoutV2Runner(
      emptyMeasurementDeps(clock, () => Promise.resolve(ok(null))),
    );
    const first = await runner.run({ mode: 'seed_demo' });
    const second = await runner.run({ mode: 'seed_demo' });
    expect(first).toEqual(second);
  });
});

describe('live readout without measurements', () => {
  it('reports insufficient data for every check and never passes', async () => {
    const runner = createReadoutV2Runner(
      emptyMeasurementDeps(clock, () => Promise.resolve(ok(null))),
    );
    const result = await runner.run({ mode: 'live' });
    if (!result.ok) throw new Error('readout failed');
    expect(result.value.summary).toEqual({
      verdict: 'insufficient_data',
      pass: 0,
      fail: 0,
      insufficientData: result.value.hypotheses.length + result.value.targets.length,
    });
    expect(result.value.deferredTriggers.every((trigger) => trigger.state === 'unknown')).toBe(
      true,
    );
    expect(result.value.hardware).toBeNull();
  });
});

describe('verdict rules', () => {
  it('fails retrieval when the lift is clearly below the threshold', async () => {
    const demo = seedDemoDeps(clock);
    const runner = createReadoutV2Runner(
      demoWith({
        evals: {
          read: async () => {
            const base = await demo.evals.read();
            if (!base.ok) return base;
            return ok({
              ...base.value,
              retrieval: {
                treatment: { successes: 1000, total: 2000 },
                control: { successes: 990, total: 2000 },
              },
            });
          },
        },
      }),
    );
    const result = await runner.run({ mode: 'live' });
    if (!result.ok) throw new Error('readout failed');
    const retrieval = result.value.hypotheses.find((hypothesis) => hypothesis.id === 'H14');
    expect(retrieval?.verdict).toBe('fail');
    expect(result.value.summary.verdict).toBe('fail');
  });

  it('gives insufficient data when an interval straddles the threshold', async () => {
    const demo = seedDemoDeps(clock);
    const runner = createReadoutV2Runner(
      demoWith({
        evals: {
          read: async () => {
            const base = await demo.evals.read();
            if (!base.ok) return base;
            return ok({ ...base.value, quarantine: { successes: 40, total: 40 } });
          },
        },
      }),
    );
    const result = await runner.run({ mode: 'live' });
    if (!result.ok) throw new Error('readout failed');
    const quarantine = result.value.hypotheses.find((hypothesis) => hypothesis.id === 'H18');
    expect(quarantine?.verdict).toBe('insufficient_data');
  });

  it('fails cloud spend on any sensitive egress event even when spend falls', async () => {
    const demo = seedDemoDeps(clock);
    const runner = createReadoutV2Runner(
      demoWith({
        evals: {
          read: async () => {
            const base = await demo.evals.read();
            if (!base.ok) return base;
            return ok({
              ...base.value,
              cloud: { baselineUsd: 100, actualUsd: 10, sensitiveEgressEvents: 1, samples: 200 },
            });
          },
        },
      }),
    );
    const result = await runner.run({ mode: 'live' });
    if (!result.ok) throw new Error('readout failed');
    expect(result.value.hypotheses.find((hypothesis) => hypothesis.id === 'H21')?.verdict).toBe(
      'fail',
    );
  });

  it('fails multi-hop when one withdrawal leaves a dependent claim behind', async () => {
    const demo = seedDemoDeps(clock);
    const runner = createReadoutV2Runner(
      demoWith({
        evals: {
          read: async () => {
            const base = await demo.evals.read();
            if (!base.ok) return base;
            return ok({ ...base.value, transitiveRetraction: { successes: 29, total: 30 } });
          },
        },
      }),
    );
    const result = await runner.run({ mode: 'live' });
    if (!result.ok) throw new Error('readout failed');
    expect(result.value.hypotheses.find((hypothesis) => hypothesis.id === 'H22')?.verdict).toBe(
      'fail',
    );
  });

  it('fails a latency target when the 95th percentile is over the limit', async () => {
    const demo = seedDemoDeps(clock);
    const runner = createReadoutV2Runner(
      demoWith({
        latency: {
          samples: (metric) =>
            metric === 'retrieval'
              ? Promise.resolve(ok(Array.from({ length: 50 }, () => 80)))
              : demo.latency.samples(metric),
        },
      }),
    );
    const result = await runner.run({ mode: 'live' });
    if (!result.ok) throw new Error('readout failed');
    expect(result.value.targets.find((target) => target.id === 'retrieval-p95')?.verdict).toBe(
      'fail',
    );
  });

  it('does not pass a latency target with too few samples', async () => {
    const demo = seedDemoDeps(clock);
    const runner = createReadoutV2Runner(
      demoWith({
        latency: {
          samples: (metric) =>
            metric === 'hover' ? Promise.resolve(ok([1, 2, 3])) : demo.latency.samples(metric),
        },
      }),
    );
    const result = await runner.run({ mode: 'live' });
    if (!result.ok) throw new Error('readout failed');
    expect(result.value.targets.find((target) => target.id === 'hover-p95')?.verdict).toBe(
      'insufficient_data',
    );
  });

  it('marks a deferred trigger as triggered once its threshold is reached', async () => {
    const demo = seedDemoDeps(clock);
    const runner = createReadoutV2Runner(
      demoWith({
        federation: {
          read: async () => {
            const base = await demo.federation.read();
            if (!base.ok) return base;
            return ok({ ...base.value, dataAssetCount: 250 });
          },
        },
      }),
    );
    const result = await runner.run({ mode: 'live' });
    if (!result.ok) throw new Error('readout failed');
    expect(
      result.value.deferredTriggers.find((trigger) => trigger.id === 'data-asset-count')?.state,
    ).toBe('triggered');
  });
});
