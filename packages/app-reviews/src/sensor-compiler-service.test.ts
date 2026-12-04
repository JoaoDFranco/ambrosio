// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import type { ChangedFile, SensorRule } from '@ambrosio/sensor-dsl';
import { describe, expect, it } from 'vitest';

import { SensorCompilerService, SENSOR_REPLAY_PRS } from './sensor-compiler-service';
import {
  EmptySyntaxEngineSource,
  InMemoryCompiledSensorRepository,
  StaticMergedPrCorpus,
  StaticPreferenceEvidence,
} from './testing/sensors-fakes';

const ctx: UseCaseContext = {
  actor: 'user:owner',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

const RULES: readonly SensorRule[] = [
  {
    dsl: 'diff_path',
    pathGlob: 'src/**/*.ts',
    forbidAddedLinePattern: 'console\\.log',
    message: 'Remove console.log calls.',
  },
];

function file(path: string, added: string): ChangedFile {
  return { path, content: added, addedLines: [{ line: 1, text: added }] };
}

function cleanPrs(count: number, dirty: number): { prNumber: number; files: ChangedFile[] }[] {
  return Array.from({ length: count }, (_, index) => ({
    prNumber: index + 1,
    files: [file('src/a.ts', index < dirty ? 'console.log(1);' : 'const a = 1;')],
  }));
}

function setup(): {
  service: SensorCompilerService;
  sensors: InMemoryCompiledSensorRepository;
  evidence: StaticPreferenceEvidence;
  corpus: StaticMergedPrCorpus;
} {
  let counter = 0;
  const deps: AppDeps = {
    clock: { now: () => new Date('2026-01-20T12:00:00.000Z') },
    ids: {
      next: () => {
        counter += 1;
        return `sensor-${String(counter).padStart(3, '0')}`;
      },
    },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    toggles: new StaticToggles(),
    settings: new StaticSettings(),
    logger: newRecordingLogger(),
  };
  const sensors = new InMemoryCompiledSensorRepository();
  const evidence = new StaticPreferenceEvidence();
  const corpus = new StaticMergedPrCorpus();
  const service = new SensorCompilerService(deps, {
    sensors,
    evidence,
    corpus,
    syntax: new EmptySyntaxEngineSource(),
  });
  return { service, sensors, evidence, corpus };
}

describe('SensorCompilerService staging', () => {
  it('blocks staging at two confirmed instances and allows it at three', async () => {
    const { service, evidence } = setup();
    evidence.instances.set('pref-a', 2);
    const blocked = await service.stage(ctx, {
      preferenceKey: 'pref-a',
      rules: RULES,
      origin: 'confirmed_instances',
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.error.code).toBe('precondition_failed');
    }
    evidence.instances.set('pref-a', 3);
    const staged = await service.stage(ctx, {
      preferenceKey: 'pref-a',
      rules: RULES,
      origin: 'confirmed_instances',
    });
    expect(staged.ok).toBe(true);
    if (staged.ok) {
      expect(staged.value.status).toBe('candidate');
    }
  });

  it('allows staging after an owner lock', async () => {
    const { service, evidence } = setup();
    evidence.locked.add('pref-b');
    const staged = await service.stage(ctx, {
      preferenceKey: 'pref-b',
      rules: RULES,
      origin: 'owner_lock',
    });
    expect(staged.ok).toBe(true);
  });

  it('allows staging for a debate constraint without other evidence', async () => {
    const { service } = setup();
    const staged = await service.stage(ctx, {
      preferenceKey: 'pref-c',
      rules: RULES,
      origin: 'debate_constraint',
    });
    expect(staged.ok).toBe(true);
  });

  it('refuses a rule whose regex can backtrack without bound', async () => {
    const { service, evidence } = setup();
    evidence.locked.add('pref-d');
    const staged = await service.stage(ctx, {
      preferenceKey: 'pref-d',
      rules: [
        {
          dsl: 'diff_path',
          pathGlob: 'src/**/*.ts',
          forbidAddedLinePattern: '(a+)+$',
          message: 'Avoid this pattern.',
        },
      ],
      origin: 'owner_lock',
    });
    expect(staged.ok).toBe(false);
    if (!staged.ok) {
      expect(staged.error.code).toBe('validation_failed');
    }
  });
});

describe('SensorCompilerService replay', () => {
  async function stagedId(
    service: SensorCompilerService,
    evidence: StaticPreferenceEvidence,
  ): Promise<string> {
    evidence.locked.add('pref');
    const staged = await service.stage(ctx, {
      preferenceKey: 'pref',
      rules: RULES,
      origin: 'owner_lock',
    });
    if (!staged.ok) {
      throw new Error('staging failed');
    }
    return staged.value.id;
  }

  it('rejects a sensor that flags three of fifty clean pull requests', async () => {
    const { service, evidence, corpus } = setup();
    const id = await stagedId(service, evidence);
    corpus.prs = cleanPrs(SENSOR_REPLAY_PRS, 3);
    const replayed = await service.replayAndActivate(ctx, id);
    expect(replayed.ok).toBe(true);
    if (replayed.ok) {
      expect(replayed.value.status).toBe('rejected');
      expect(replayed.value.replay).toEqual({ prs: 50, falsePositives: 3, fpRate: 0.06 });
    }
  });

  it('activates a sensor that flags one of fifty clean pull requests', async () => {
    const { service, evidence, corpus } = setup();
    const id = await stagedId(service, evidence);
    corpus.prs = cleanPrs(SENSOR_REPLAY_PRS, 1);
    const replayed = await service.replayAndActivate(ctx, id);
    expect(replayed.ok).toBe(true);
    if (replayed.ok) {
      expect(replayed.value.status).toBe('active');
      expect(replayed.value.replay?.fpRate).toBe(0.02);
    }
  });

  it('refuses to retire a sensor while replay is in progress', async () => {
    const { service, evidence, sensors } = setup();
    const id = await stagedId(service, evidence);
    const row = sensors.rows.get(id);
    if (row === undefined) {
      throw new Error('sensor missing');
    }
    sensors.rows.set(id, { ...row, status: 'replaying', version: row.version + 1 });
    const retired = await service.retire(ctx, id);
    expect(retired.ok).toBe(false);
    if (!retired.ok) {
      expect(retired.error.code).toBe('conflict');
    }
  });

  it('keeps the sensor a candidate when the corpus has fewer than fifty pull requests', async () => {
    const { service, evidence, corpus, sensors } = setup();
    const id = await stagedId(service, evidence);
    corpus.prs = cleanPrs(49, 0);
    const replayed = await service.replayAndActivate(ctx, id);
    expect(replayed.ok).toBe(false);
    if (!replayed.ok) {
      expect(replayed.error.code).toBe('precondition_failed');
      expect(replayed.error.details?.['reason']).toBe('insufficient_replay_corpus');
    }
    expect(sensors.rows.get(id)?.status).toBe('candidate');
  });
});

describe('SensorCompilerService runForChange', () => {
  it('gives the writer and the reviewer an identical bundle hash and the same hits', async () => {
    const { service, evidence, corpus } = setup();
    evidence.locked.add('pref');
    const staged = await service.stage(ctx, {
      preferenceKey: 'pref',
      rules: RULES,
      origin: 'owner_lock',
    });
    if (!staged.ok) {
      throw new Error('staging failed');
    }
    corpus.prs = cleanPrs(SENSOR_REPLAY_PRS, 0);
    await service.replayAndActivate(ctx, staged.value.id);
    const files = [file('src/b.ts', 'console.log("x");')];
    const writer = await service.runForChange(ctx, { files, role: 'writer_preflight' });
    const reviewer = await service.runForChange(ctx, { files, role: 'reviewer_cockpit' });
    expect(writer.ok && reviewer.ok).toBe(true);
    if (writer.ok && reviewer.ok) {
      expect(writer.value.bundleSha256).toBe(reviewer.value.bundleSha256);
      expect(writer.value.hits).toEqual(reviewer.value.hits);
      expect(writer.value.hits).toHaveLength(1);
    }
  });

  it('does not run a retired sensor', async () => {
    const { service, evidence, corpus } = setup();
    evidence.locked.add('pref');
    const staged = await service.stage(ctx, {
      preferenceKey: 'pref',
      rules: RULES,
      origin: 'owner_lock',
    });
    if (!staged.ok) {
      throw new Error('staging failed');
    }
    corpus.prs = cleanPrs(SENSOR_REPLAY_PRS, 0);
    await service.replayAndActivate(ctx, staged.value.id);
    expect((await service.retire(ctx, staged.value.id)).ok).toBe(true);
    const run = await service.runForChange(ctx, {
      files: [file('src/b.ts', 'console.log("x");')],
      role: 'writer_preflight',
    });
    expect(run.ok && run.value.hits.length === 0).toBe(true);
  });
});
