// SPDX-License-Identifier: Apache-2.0
import type { CompiledSensorRow } from '@ambrosio/app-reviews';
import { beforeAll, describe, expect, it } from 'vitest';

import { MAX_REPLAY_FP_RATE, PgCompiledSensorRepository } from './compiled-sensors.js';
import {
  FIXTURE_WORKSPACE_ID,
  databaseTestsConfigured,
  ensureFixtureRows,
  rolledBackAs,
} from './repository-db-test.js';

const BUNDLE = 'f'.repeat(64);

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function sensor(n: number, overrides: Partial<CompiledSensorRow> = {}): CompiledSensorRow {
  const version = overrides.version ?? 1;
  return {
    id: uuid(n),
    workspaceId: FIXTURE_WORKSPACE_ID,
    preferenceKey: 'pref-a',
    version,
    status: 'candidate',
    sensor: { id: `sensor-${n}`, version, rules: [], bundleSha256: BUNDLE },
    replay: null,
    origin: 'confirmed_instances',
    createdAt: '2030-01-01T00:00:00.000Z',
    ...overrides,
  };
}

const replayed = { prs: 40, falsePositives: 0, fpRate: 0.01 };
const replayRecord = { fpRate: 0.01, prCount: 40, replayedAt: '2030-01-02T00:00:00.000Z' };

describe.skipIf(!databaseTestsConfigured())('PgCompiledSensorRepository', () => {
  const sensors = new PgCompiledSensorRepository();

  beforeAll(ensureFixtureRows);

  it('stores a candidate sensor unreplayed and reads it back', async () => {
    const read = await rolledBackAs('review', async (tx) => {
      await sensors.stage(tx, sensor(1));
      return sensors.get(tx, uuid(1));
    });
    expect(read).toEqual({ ok: true, value: sensor(1) });
  });

  it('keeps the replay evidence that was stored with a sensor', async () => {
    const read = await rolledBackAs('review', async (tx) => {
      await sensors.insert(tx, sensor(1, { replay: { prs: 40, falsePositives: 0, fpRate: 0.01 } }));
      return sensors.get(tx, uuid(1));
    });
    expect(read.ok && read.value?.replay).toEqual({ prs: 40, falsePositives: 0, fpRate: 0.01 });
  });

  it('refuses a replay false-positive rate above the limit', async () => {
    const tooHigh = MAX_REPLAY_FP_RATE + 0.001;
    const outcome = await rolledBackAs('review', async (tx) => {
      const insert = await sensors.insert(
        tx,
        sensor(1, { replay: { prs: 10, falsePositives: 1, fpRate: tooHigh } }),
      );
      await sensors.stage(tx, sensor(2));
      const record = await sensors.recordReplay(tx, uuid(2), { ...replayRecord, fpRate: tooHigh });
      const update = await sensors.update(
        tx,
        sensor(2, { replay: { prs: 10, falsePositives: 1, fpRate: tooHigh } }),
        1,
      );
      return { insert, record, update };
    });
    expect(!outcome.insert.ok && outcome.insert.error.code).toBe('precondition_failed');
    expect(!outcome.record.ok && outcome.record.error.code).toBe('precondition_failed');
    expect(!outcome.update.ok && outcome.update.error.code).toBe('precondition_failed');
  });

  it('refuses staging a sensor that is already active', async () => {
    const result = await rolledBackAs('review', (tx) =>
      sensors.stage(tx, sensor(1, { status: 'active' })),
    );
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('refuses a second sensor with the same id or the same preference version', async () => {
    const outcome = await rolledBackAs('review', async (tx) => {
      await sensors.stage(tx, sensor(1));
      const sameId = await sensors.stage(tx, sensor(1, { preferenceKey: 'pref-b' }));
      const sameVersion = await sensors.stage(tx, sensor(2));
      return { sameId, sameVersion };
    });
    expect(!outcome.sameId.ok && outcome.sameId.error.code).toBe('conflict');
    expect(!outcome.sameVersion.ok && outcome.sameVersion.error.code).toBe('conflict');
  });

  it('activates only a staged sensor that has been replayed within the limit', async () => {
    const outcome = await rolledBackAs('review', async (tx) => {
      await sensors.stage(tx, sensor(1));
      const early = await sensors.activate(tx, uuid(1));
      await sensors.recordReplay(tx, uuid(1), replayRecord);
      const activated = await sensors.activate(tx, uuid(1));
      const again = await sensors.activate(tx, uuid(1));
      const missing = await sensors.activate(tx, uuid(404));
      return { early, activated, again, missing, read: await sensors.get(tx, uuid(1)) };
    });
    expect(!outcome.early.ok && outcome.early.error.code).toBe('precondition_failed');
    expect(outcome.activated.ok).toBe(true);
    expect(!outcome.again.ok && outcome.again.error.code).toBe('conflict');
    expect(!outcome.missing.ok && outcome.missing.error.code).toBe('not_found');
    expect(outcome.read.ok && outcome.read.value?.status).toBe('active');
    expect(outcome.read.ok && outcome.read.value?.replay?.prs).toBe(40);
  });

  it('refuses to record replay evidence on a sensor that is no longer staged', async () => {
    const outcome = await rolledBackAs('review', async (tx) => {
      await sensors.stage(tx, sensor(1));
      await sensors.retire(tx, uuid(1));
      return {
        retired: await sensors.recordReplay(tx, uuid(1), replayRecord),
        missing: await sensors.recordReplay(tx, uuid(404), replayRecord),
        badCount: await sensors.recordReplay(tx, uuid(1), { ...replayRecord, prCount: -1 }),
      };
    });
    expect(!outcome.retired.ok && outcome.retired.error.code).toBe('conflict');
    expect(!outcome.missing.ok && outcome.missing.error.code).toBe('not_found');
    expect(!outcome.badCount.ok && outcome.badCount.error.code).toBe('validation_failed');
  });

  it('lists the active bundle of a workspace in preference and version order', async () => {
    const outcome = await rolledBackAs('review', async (tx) => {
      await sensors.insert(
        tx,
        sensor(1, { preferenceKey: 'pref-b', status: 'active', replay: replayed }),
      );
      await sensors.insert(
        tx,
        sensor(2, { preferenceKey: 'pref-a', version: 2, status: 'active', replay: replayed }),
      );
      await sensors.insert(
        tx,
        sensor(3, { preferenceKey: 'pref-a', version: 1, status: 'active', replay: replayed }),
      );
      await sensors.stage(tx, sensor(4, { preferenceKey: 'pref-c' }));
      await sensors.insert(
        tx,
        sensor(5, { preferenceKey: 'pref-d', status: 'retired', replay: replayed }),
      );
      return {
        active: await sensors.active(tx, FIXTURE_WORKSPACE_ID),
        listed: await sensors.listActive(tx, { workspaceId: FIXTURE_WORKSPACE_ID }),
        other: await sensors.active(tx, uuid(9999)),
      };
    });
    expect(outcome.active.ok && outcome.active.value.map((s) => s.id)).toEqual([
      uuid(3),
      uuid(2),
      uuid(1),
    ]);
    expect(outcome.listed).toEqual(outcome.active);
    expect(outcome.other).toEqual({ ok: true, value: [] });
  });

  it('updates the status of the version that was read and refuses a version change', async () => {
    const outcome = await rolledBackAs('review', async (tx) => {
      await sensors.stage(tx, sensor(1));
      const retire = await sensors.update(tx, sensor(1, { status: 'retired' }), 1);
      const changed = await sensors.update(tx, sensor(1, { version: 2 }), 1);
      const stale = await sensors.update(tx, sensor(404, { status: 'retired' }), 1);
      return { retire, changed, stale, read: await sensors.get(tx, uuid(1)) };
    });
    expect(outcome.retire.ok).toBe(true);
    expect(!outcome.changed.ok && outcome.changed.error.code).toBe('validation_failed');
    expect(!outcome.stale.ok && outcome.stale.error.code).toBe('not_found');
    expect(outcome.read.ok && outcome.read.value?.status).toBe('retired');
  });

  it('refuses to store or update a sensor as active without a replay within the limit', async () => {
    const outcome = await rolledBackAs('review', async (tx) => {
      const insertActive = await sensors.insert(tx, sensor(1, { status: 'active' }));
      const insertNoPrs = await sensors.insert(
        tx,
        sensor(1, { status: 'active', replay: { prs: 0, falsePositives: 0, fpRate: 0 } }),
      );
      await sensors.stage(tx, sensor(2));
      const updateActive = await sensors.update(tx, sensor(2, { status: 'active' }), 1);
      return { insertActive, insertNoPrs, updateActive, read: await sensors.get(tx, uuid(2)) };
    });
    expect(!outcome.insertActive.ok && outcome.insertActive.error.code).toBe('precondition_failed');
    expect(!outcome.insertNoPrs.ok && outcome.insertNoPrs.error.code).toBe('precondition_failed');
    expect(!outcome.updateActive.ok && outcome.updateActive.error.code).toBe('precondition_failed');
    expect(outcome.read.ok && outcome.read.value?.status).toBe('candidate');
  });

  it('refuses a status transition the lifecycle does not allow', async () => {
    const outcome = await rolledBackAs('review', async (tx) => {
      await sensors.insert(tx, sensor(1, { status: 'active', replay: replayed }));
      await sensors.retire(tx, uuid(1));
      const reactivate = await sensors.update(
        tx,
        sensor(1, { status: 'active', replay: replayed }),
        1,
      );
      const restage = await sensors.update(tx, sensor(1, { status: 'candidate' }), 1);
      return { reactivate, restage, read: await sensors.get(tx, uuid(1)) };
    });
    expect(!outcome.reactivate.ok && outcome.reactivate.error.code).toBe('conflict');
    expect(!outcome.restage.ok && outcome.restage.error.code).toBe('conflict');
    expect(outcome.read.ok && outcome.read.value?.status).toBe('retired');
  });

  it('refuses a sensor whose bundle hash is not 64 lowercase hex', async () => {
    const result = await rolledBackAs('review', (tx) =>
      sensors.stage(
        tx,
        sensor(1, { sensor: { id: 's', version: 1, rules: [], bundleSha256: 'sha256:abc' } }),
      ),
    );
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('retires a sensor and accepts retiring it again', async () => {
    const outcome = await rolledBackAs('review', async (tx) => {
      await sensors.insert(tx, sensor(1, { status: 'active', replay: replayed }));
      const first = await sensors.retire(tx, uuid(1));
      const second = await sensors.retire(tx, uuid(1));
      const missing = await sensors.retire(tx, uuid(404));
      return { first, second, missing, active: await sensors.active(tx, FIXTURE_WORKSPACE_ID) };
    });
    expect(outcome.first.ok).toBe(true);
    expect(outcome.second.ok).toBe(true);
    expect(!outcome.missing.ok && outcome.missing.error.code).toBe('not_found');
    expect(outcome.active).toEqual({ ok: true, value: [] });
  });

  it('returns null for an unknown sensor', async () => {
    const read = await rolledBackAs('review', (tx) => sensors.get(tx, uuid(404)));
    expect(read).toEqual({ ok: true, value: null });
  });

  it('lets the read role list the active bundle but not stage a sensor', async () => {
    const outcome = await rolledBackAs('read', async (tx) => {
      const listed = await sensors.listActive(tx, { workspaceId: FIXTURE_WORKSPACE_ID });
      const staged = await sensors.stage(tx, sensor(1));
      return { listed, staged };
    });
    expect(outcome.listed).toEqual({ ok: true, value: [] });
    expect(!outcome.staged.ok && outcome.staged.error.code).toBe('forbidden');
  });

  it('gives the app role no access to compiled sensors', async () => {
    const result = await rolledBackAs('app', (tx) => sensors.get(tx, uuid(1)));
    expect(!result.ok && result.error.code).toBe('forbidden');
  });
});
