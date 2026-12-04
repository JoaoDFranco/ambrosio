// SPDX-License-Identifier: Apache-2.0
// The server's startup, run and shutdown sequence. `main.ts` runs it with the real machine and the
// dev entry points run it with in-process adapters; every step is replaceable so the order can be
// tested without a database or a port.

import type { FastifyInstance } from 'fastify';

import { ensureHomeLayout, writeFileAtomic } from '@ambrosio/adapters/fs';
import { capacityCheck } from '@ambrosio/adapters/postgres';
import { createLogger, redactSecrets } from '@ambrosio/adapters/system';
import type { Logger } from '@ambrosio/app-kit';
import { appError, type AppError, type Result } from '@ambrosio/kernel';

import {
  buildContainer,
  workspaceOfHandle,
  type AdapterOverrides,
  type Container,
  type ContainerOptions,
} from './container.js';
import { createStartupProbes } from './container/startup-probes.js';
import {
  FileWorkspaceRegistryStore,
  listRegisteredWorkspaces,
} from './container/registry-store.js';
import { resolveSlots } from './container/slots.js';
import { createWorkspaceLoop } from './container/worker.js';
import { loadConfig, type LoadedConfig } from './config.js';
import { createHttpApp, listenLocal } from './http/app.js';
import { registerAllRoutes } from './routes/index.js';
import { runStartup } from './startup.js';
import { createWorkerPool, type WorkerPool } from './workers/worker-loop.js';

export type SignalName = 'SIGINT' | 'SIGTERM';

/** Subscribes to process signals; the returned function removes the subscription. */
export type SignalHub = {
  on(signal: SignalName, handler: () => void): () => void;
};

export type ServerSteps = {
  readonly loadConfig: typeof loadConfig;
  readonly runStartup: typeof runStartup;
  readonly buildContainer: (
    config: LoadedConfig,
    overrides?: AdapterOverrides,
    options?: ContainerOptions,
  ) => Promise<Result<Container>>;
  readonly createHttpApp: typeof createHttpApp;
  readonly registerAllRoutes: typeof registerAllRoutes;
  readonly listenLocal: typeof listenLocal;
  readonly createWorkerPool: typeof createWorkerPool;
};

export type ServerDeps = {
  readonly readFile: (path: string) => Promise<Result<string>>;
  readonly webDistDir: string;
  /** Receives one redacted line when startup fails or shutdown is forced. */
  readonly stderr: (line: string) => void;
  readonly signals: SignalHub;
  /** Adapter overrides, or a function of the loaded configuration when they depend on it. */
  readonly overrides?: AdapterOverrides | ((config: LoadedConfig) => AdapterOverrides);
  readonly steps?: Partial<ServerSteps>;
};

export type ServeOptions = {
  readonly buildContainer?: ServerSteps['buildContainer'];
  /** Runs after configuration loads and before startup checks, for example to seed workspaces. */
  readonly prepare?: (
    config: LoadedConfig,
    overrides: AdapterOverrides | undefined,
  ) => Promise<Result<unknown>>;
};

export const REAL_STEPS: ServerSteps = {
  loadConfig,
  runStartup,
  buildContainer,
  createHttpApp,
  registerAllRoutes,
  listenLocal,
  createWorkerPool,
};

function describeFailure(error: AppError): string {
  const detail = error.details;
  const checks = detail === undefined ? undefined : detail['checks'];
  const suffix = Array.isArray(checks) ? ` (${checks.length} startup checks ran)` : '';
  return redactSecrets(`${error.code}: ${error.message}${suffix}`);
}

function fail(deps: ServerDeps, error: AppError): number {
  deps.stderr(describeFailure(error));
  return 1;
}

type Running = {
  readonly app: FastifyInstance;
  readonly container: Container;
  readonly workers: WorkerPool;
  readonly logger: Logger;
};

async function shutDown(running: Running): Promise<Result<void>> {
  await running.app.close();
  await running.workers.stopAll();
  return running.container.close();
}

/** Closes a container on a startup failure path and reports a failed release on stderr. */
async function releaseContainer(container: Container, deps: ServerDeps): Promise<void> {
  const closed = await container.close();
  if (!closed.ok) {
    deps.stderr(describeFailure(closed.error));
  }
}

/**
 * Runs the server until the first interrupt or termination signal, then shuts down in order:
 * HTTP, workers, container. A second signal during shutdown ends the run with a non-zero code.
 */
export async function serve(
  env: Readonly<Record<string, string | undefined>>,
  deps: ServerDeps,
  options: ServeOptions = {},
): Promise<number> {
  const steps: ServerSteps = { ...REAL_STEPS, ...(deps.steps ?? {}) };
  const build = options.buildContainer ?? steps.buildContainer;

  const loaded = await steps.loadConfig({ env, readFile: deps.readFile });
  if (!loaded.ok) {
    return fail(deps, loaded.error);
  }
  const config = loaded.value;
  const overrides = typeof deps.overrides === 'function' ? deps.overrides(config) : deps.overrides;
  if (options.prepare !== undefined) {
    const prepared = await options.prepare(config, overrides);
    if (!prepared.ok) {
      return fail(deps, prepared.error);
    }
  }
  const slots = resolveSlots(overrides);
  const logger = createLogger({
    level: config.config.logging.level,
    ...(slots.logDestination === undefined ? {} : { destination: slots.logDestination }),
  });
  const probes = createStartupProbes(config, slots);
  const registry = new FileWorkspaceRegistryStore(config.home, slots.files);
  const tokens = new Map<string, string>();

  const started = await steps.runStartup({
    config,
    ensureHomeLayout,
    writeFileAtomic,
    listWorkspaces: () => listRegisteredWorkspaces(registry),
    acceptSessionToken: (slug, token) => {
      tokens.set(slug, token);
    },
    checkDatabase: probes.checkDatabase,
    checkSchemaVersion: probes.checkSchemaVersion,
    randomBytes: slots.randomBytes,
    clock: slots.clock,
    logger,
  });
  if (!started.ok) {
    return fail(deps, started.error);
  }

  const listing = await listRegisteredWorkspaces(registry);
  if (!listing.ok) {
    return fail(deps, listing.error);
  }
  const { defaultSlug, slugs } = listing.value;
  if (defaultSlug === null) {
    return fail(deps, appError('precondition_failed', 'No default workspace is registered'));
  }
  const maxConnections = await probes.maxConnections(defaultSlug);
  if (!maxConnections.ok) {
    return fail(deps, maxConnections.error);
  }
  const maxActivePools = await probes.maxActivePools(defaultSlug);
  if (!maxActivePools.ok) {
    return fail(deps, maxActivePools.error);
  }
  const capacity = capacityCheck(
    maxConnections.value,
    Math.min(slugs.length, maxActivePools.value),
  );
  if (!capacity.ok) {
    return fail(deps, capacity.error);
  }

  const built = await build(config, overrides, { maxActivePools: maxActivePools.value });
  if (!built.ok) {
    return fail(deps, built.error);
  }
  const container = built.value;
  for (const [slug, token] of tokens) {
    container.sessionManager.registerWorkspace(slug, token);
  }

  let app: FastifyInstance;
  try {
    app = await steps.createHttpApp({
      port: config.config.server.port,
      webDistDir: deps.webDistDir,
      logger: container.logger,
      clock: container.slots.clock,
      ids: container.ids,
      randomBytes: container.slots.randomBytes,
      actor: container.actor,
      supervisor: container.supervisor,
      sessionManager: container.sessionManager,
      registerRoutes: (instance) => {
        steps.registerAllRoutes(instance, container);
      },
    });
  } catch (cause) {
    await releaseContainer(container, deps);
    return fail(
      deps,
      appError('invariant_violated', 'The HTTP application could not be built', {}, cause),
    );
  }

  await recoverInterruptedRuns(container, slugs);

  const listening = await steps.listenLocal(app, config.config.server.port);
  if (!listening.ok) {
    await app.close();
    await releaseContainer(container, deps);
    return fail(deps, listening.error);
  }

  const workers = steps.createWorkerPool(
    container.hooks,
    (handle) => {
      const workspace = workspaceOfHandle(handle);
      if (workspace === undefined) {
        throw new Error('The worker pool received a pool this server did not open');
      }
      return createWorkspaceLoop(workspace);
    },
    container.logger,
  );
  const running: Running = { app, container, workers, logger: container.logger };

  for (const slug of slugs) {
    const acquired = await container.supervisor.acquire(slug);
    if (acquired.ok) {
      container.supervisor.release(acquired.value.slug);
    } else {
      container.logger.warn('workspace could not be loaded at startup', {
        slug,
        code: acquired.error.code,
      });
    }
  }

  return new Promise<number>((resolve) => {
    let shuttingDown = false;
    const offs: Array<() => void> = [];
    const onSignal = (): void => {
      if (shuttingDown) {
        deps.stderr('Second signal received; exiting without waiting for shutdown');
        for (const off of offs) {
          off();
        }
        resolve(1);
        return;
      }
      shuttingDown = true;
      void shutDown(running).then(
        (closed) => {
          for (const off of offs) {
            off();
          }
          resolve(closed.ok ? 0 : fail(deps, closed.error));
        },
        (cause: unknown) => {
          deps.stderr(
            redactSecrets(
              `Shutdown failed: ${cause instanceof Error ? cause.message : 'unknown failure'}`,
            ),
          );
          for (const off of offs) {
            off();
          }
          resolve(1);
        },
      );
    };
    offs.push(deps.signals.on('SIGINT', onSignal), deps.signals.on('SIGTERM', onSignal));
  });
}

async function recoverInterruptedRuns(
  container: Container,
  slugs: readonly string[],
): Promise<void> {
  for (const slug of slugs) {
    const workspace = await container.forWorkspace(slug);
    if (!workspace.ok) {
      container.logger.warn('interrupted runs were not recovered', {
        slug,
        code: workspace.error.code,
      });
      continue;
    }
    const recovered = await workspace.value.services.runs.recoverInterrupted(
      workspace.value.services.ctx,
    );
    if (!recovered.ok && recovered.error.code !== 'unavailable') {
      container.logger.warn('interrupted runs were not recovered', {
        slug,
        code: recovered.error.code,
      });
    }
  }
}
