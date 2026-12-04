// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { WorkerPool } from './workers/worker-loop.js';
import { appError, err, ok } from '@ambrosio/kernel';

import { buildContainer, type AdapterOverrides, type ContainerOptions } from './container.js';
import { createHttpApp } from './http/app.js';
import { prepareWebDist } from './http/test-support.js';
import { runServer } from './main.js';
import { registerAllRoutes } from './routes/index.js';
import {
  REAL_STEPS,
  type ServerDeps,
  type ServerSteps,
  type SignalHub,
  type SignalName,
} from './server-core.js';
import {
  createFakeGit,
  createServerFakes,
  createTempHome,
  loadTestConfig,
  registerTestWorkspaces,
  type ServerFakes,
  type TempHome,
} from './test-support/server-fakes.js';
import { runStartup } from './startup.js';

class FakeSignals implements SignalHub {
  readonly handlers = new Map<SignalName, Array<() => void>>();

  on(signal: SignalName, handler: () => void): () => void {
    const list = this.handlers.get(signal) ?? [];
    list.push(handler);
    this.handlers.set(signal, list);
    return () => {
      this.handlers.set(
        signal,
        (this.handlers.get(signal) ?? []).filter((candidate) => candidate !== handler),
      );
    };
  }

  emit(signal: SignalName): void {
    for (const handler of [...(this.handlers.get(signal) ?? [])]) {
      handler();
    }
  }
}

type Harness = {
  readonly temp: TempHome;
  readonly fakes: ServerFakes;
  readonly signals: FakeSignals;
  readonly order: string[];
  readonly stderr: string[];
  readonly stopped: string[];
  readonly containerOptionsSeen: ReadonlyArray<ContainerOptions | undefined>;
  readonly deps: ServerDeps;
  readonly env: Record<string, string>;
};

type HarnessOptions = {
  readonly overrides?: AdapterOverrides;
  readonly slugs?: readonly string[];
  readonly steps?: Partial<ServerSteps>;
  readonly readFile?: ServerDeps['readFile'];
};

async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const slugs = options.slugs ?? ['acme-core'];
  const temp = await createTempHome();
  const fakes = createServerFakes();
  await registerTestWorkspaces(fakes.files, temp.home, slugs);
  const signals = new FakeSignals();
  const order: string[] = [];
  const stderr: string[] = [];
  const stopped: string[] = [];
  const containerOptionsSeen: Array<ContainerOptions | undefined> = [];
  fakes.pools.onStatement = (text) => {
    if (text.includes('max_connections')) {
      order.push('showMaxConnections');
    }
  };
  const steps: Partial<ServerSteps> = {
    loadConfig: (input) => {
      order.push('loadConfig');
      return REAL_STEPS.loadConfig(input);
    },
    runStartup: (deps) => {
      order.push('runStartup');
      return runStartup(deps);
    },
    buildContainer: (config, overrides, containerOptions) => {
      order.push('buildContainer');
      containerOptionsSeen.push(containerOptions);
      return buildContainer(config, overrides, containerOptions);
    },
    createHttpApp: (options) => {
      order.push('createHttpApp');
      return createHttpApp(options);
    },
    registerAllRoutes: (app, container) => {
      order.push('registerAllRoutes');
      registerAllRoutes(app, container);
    },
    listenLocal: () => {
      order.push('listenLocal');
      return Promise.resolve(ok('http://127.0.0.1:0'));
    },
    createWorkerPool: () => {
      order.push('createWorkerPool');
      const pool: WorkerPool = {
        stopAll: () => {
          stopped.push('workers');
          return Promise.resolve();
        },
      } as WorkerPool;
      return pool;
    },
  };
  const deps: ServerDeps = {
    readFile: options.readFile ?? (() => Promise.resolve(err(appError('not_found', 'missing')))),
    webDistDir: await prepareWebDist(),
    stderr: (line) => {
      stderr.push(line);
    },
    signals,
    overrides: { ...fakes.overrides, ...(options.overrides ?? {}) },
    steps: { ...steps, ...(options.steps ?? {}) },
  };
  return {
    temp,
    fakes,
    signals,
    order,
    stderr,
    stopped,
    containerOptionsSeen,
    deps,
    env: { AMBROSIO_HOME: temp.home },
  };
}

async function untilListening(harness: Harness): Promise<void> {
  for (let turn = 0; turn < 1_200; turn += 1) {
    if (harness.order.includes('createWorkerPool') && harness.signals.handlers.size > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`the server never reached its serving state: ${harness.order.join(',')}`);
}

describe('runServer', { timeout: 30_000 }, () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await createHarness();
  });

  afterEach(async () => {
    await harness.temp.remove();
  });

  it('starts in order and stops cleanly on the first signal', async () => {
    const done = runServer(harness.env, harness.deps);
    await untilListening(harness);

    expect(harness.order).toEqual([
      'loadConfig',
      'runStartup',
      'showMaxConnections',
      'buildContainer',
      'createHttpApp',
      'registerAllRoutes',
      'listenLocal',
      'createWorkerPool',
    ]);

    harness.signals.emit('SIGTERM');
    expect(await done).toBe(0);
    expect(harness.stopped).toEqual(['workers']);
    expect(harness.fakes.pools.pools.every((pool) => pool.ended === 1)).toBe(true);
    expect(harness.stderr).toEqual([]);
  });

  it('exits non-zero without waiting when a second signal arrives', async () => {
    const done = runServer(harness.env, harness.deps);
    await untilListening(harness);

    harness.signals.emit('SIGINT');
    harness.signals.emit('SIGINT');

    expect(await done).toBe(1);
    expect(harness.stderr.join('\n')).toContain('Second signal received');
  });

  it('exits non-zero naming both numbers when the database cannot hold the pools', async () => {
    harness.fakes.pools.maxConnections = 5;

    const code = await runServer(harness.env, harness.deps);

    expect(code).toBe(1);
    expect(harness.order).not.toContain('buildContainer');
    const message = harness.stderr.join('\n');
    expect(message).toContain('5');
    expect(message).toMatch(/\b\d{2,}\b/);
  });

  it('exits non-zero and reports on stderr when the container cannot release its pools', async () => {
    const stuck = await createHarness({
      steps: {
        buildContainer: async (config, overrides, containerOptions) => {
          const built = await buildContainer(config, overrides, containerOptions);
          if (!built.ok) {
            return built;
          }
          return ok({
            ...built.value,
            close: async () => {
              await built.value.close();
              return err(appError('external_failed', 'A pool refused to close'));
            },
          });
        },
      },
    });
    const done = runServer(stuck.env, stuck.deps);
    await untilListening(stuck);

    stuck.signals.emit('SIGTERM');

    expect(await done).toBe(1);
    expect(stuck.stderr.join('\n')).toContain('A pool refused to close');
    await stuck.temp.remove();
  });

  it('counts only the configured active pool limit toward connection capacity', async () => {
    const limited = await createHarness({ slugs: ['acme-core', 'acme-study'] });
    limited.fakes.pools.maxConnections = 30;
    limited.fakes.pools.settings['supervisor.maxActivePools'] = 1;
    const done = runServer(limited.env, limited.deps);
    await untilListening(limited);

    expect(limited.containerOptionsSeen).toEqual([{ maxActivePools: 1 }]);

    limited.signals.emit('SIGTERM');
    expect(await done).toBe(0);
    await limited.temp.remove();
  });

  it('refuses two workspaces on a small database when the default limit allows both', async () => {
    const crowded = await createHarness({ slugs: ['acme-core', 'acme-study'] });
    crowded.fakes.pools.maxConnections = 30;

    const code = await runServer(crowded.env, crowded.deps);

    expect(code).toBe(1);
    expect(crowded.order).not.toContain('buildContainer');
    expect(crowded.stderr.join('\n')).toContain('connection capacity exceeded');
    await crowded.temp.remove();
  });

  it('logs a redacted message and exits non-zero when a startup check fails', async () => {
    const failing = await createHarness({
      steps: {
        runStartup: () =>
          Promise.resolve(
            err(
              appError(
                'schema_mismatch',
                'The schema is behind; password=hunter2-example was rejected',
              ),
            ),
          ),
      },
    });

    const code = await runServer(failing.env, failing.deps);

    expect(code).toBe(1);
    expect(failing.stderr).toHaveLength(1);
    expect(failing.stderr[0]).toContain('schema_mismatch');
    expect(failing.stderr[0]).not.toContain('hunter2-example');
    await failing.temp.remove();
  });

  it('fails when no workspace is registered', async () => {
    const empty = await createHarness({ slugs: [] });

    const code = await runServer(empty.env, empty.deps);

    expect(code).toBe(1);
    expect(empty.order).not.toContain('buildContainer');
    await empty.temp.remove();
  });

  it('reports a configuration that cannot be loaded without starting anything', async () => {
    const broken = await createHarness({
      readFile: () => Promise.resolve(ok('server: [unclosed')),
    });

    const code = await runServer(broken.env, broken.deps);

    expect(code).toBe(1);
    expect(broken.order).toEqual(['loadConfig']);
    await broken.temp.remove();
  });

  it('delegates to the dev server and seeds the demo workspaces when a dev flag is set', async () => {
    const git = createFakeGit();
    const dev = await createHarness({ overrides: { git: git.git } });
    const done = runServer({ ...dev.env, AMBROSIO_DEV: '1' }, dev.deps);
    await untilListening(dev);

    const registryText = [...dev.fakes.files.contents.entries()]
      .filter(([file]) => file.endsWith('workspaces.json'))
      .map(([, text]) => text)
      .join('');
    expect(registryText).toContain('ws-oss-feature');
    expect(registryText).toContain('ws-oss-study');
    expect(git.calls.filter((call) => call.startsWith('init '))).toHaveLength(2);

    dev.signals.emit('SIGTERM');
    expect(await done).toBe(0);
    await dev.temp.remove();
  });

  it('refuses the dev container without a dev flag', async () => {
    const { buildDevContainer } = await import('./dev/dev-container.js');
    const temp = await createTempHome();
    const built = await buildDevContainer(await loadTestConfig(temp.home), {});
    expect(built.ok).toBe(false);
    if (!built.ok) {
      expect(built.error.code).toBe('precondition_failed');
    }
    await temp.remove();
  });
});
