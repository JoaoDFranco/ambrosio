// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { describe, expect, it, vi } from 'vitest';

import { CRITICAL_HEALTH_CHECK_IDS, HealthService } from './health';
import type { HealthProbes } from './ports/health';
import { FakeHealthProbes } from './testing/ecosystem-fakes';

const ctx: UseCaseContext = {
  actor: 'a',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

function buildDeps(): AppDeps {
  return {
    clock: { now: () => new Date('2026-01-01T12:00:00.000Z') },
    ids: { next: () => 'id' },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    toggles: new StaticToggles(),
    settings: new StaticSettings(),
    logger: newRecordingLogger(),
  };
}

describe('HealthService', () => {
  it('marks a timed-out probe as down for that check and degrades overall when non-critical', async () => {
    vi.useFakeTimers();
    const deps = buildDeps();
    const hanging = new FakeHealthProbes();
    hanging.jobFailuresAndQueueDepth = (): ReturnType<HealthProbes['jobFailuresAndQueueDepth']> =>
      new Promise(() => undefined);
    const promise = new HealthService(deps, {
      probes: hanging,
      expectedSchemaVersion: '001',
      probeTimeoutMs: 25,
    }).check(ctx);
    await vi.runAllTimersAsync();
    const report = await promise;
    expect(report.status).toBe('degraded');
    const job = report.checks.find((c) => c.id === 'jobs');
    expect(job?.status).toBe('down');
    expect(job?.detail).toBe('timeout');
    vi.useRealTimers();
  });

  it('reports overall down and no secret values when schema version mismatches', async () => {
    const deps = buildDeps();
    const probes = new FakeHealthProbes();
    probes.schemaMatches = false;
    const report = await new HealthService(deps, {
      probes,
      expectedSchemaVersion: '001',
    }).check(ctx);
    expect(report.status).toBe('down');
    const schema = report.checks.find((c) => c.id === 'schema_version');
    expect(schema?.status).toBe('down');
    expect(CRITICAL_HEALTH_CHECK_IDS).toContain('schema_version');
    expect(JSON.stringify(report)).not.toMatch(/sk-[A-Za-z0-9]+/);
  });
});
