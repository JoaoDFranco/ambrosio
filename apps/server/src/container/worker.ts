// SPDX-License-Identifier: Apache-2.0
// The background loop of one workspace, built from that workspace's own services.

import { RUN_DIR_RETENTION_DAYS, pruneRunDirectories } from '@ambrosio/adapters/fs';
import { ok } from '@ambrosio/kernel';
import path from 'node:path';

import type { WorkspaceContainer } from '../container.js';
import { WorkerLoop, systemTimers, type WorkerLoopHandle } from '../workers/worker-loop.js';

/** Builds the loop of a workspace; the loop is started and stopped by the worker pool. */
export function createWorkspaceLoop(workspace: WorkspaceContainer): WorkerLoopHandle {
  const { services } = workspace;
  const { deps } = services;
  return new WorkerLoop({
    workerId: `worker:${services.slug}`,
    workspaceId: services.slug,
    clock: deps.clock,
    timers: systemTimers,
    ids: deps.ids,
    logger: deps.logger,
    scheduler: services.scheduler,
    jobs: services.jobs,
    subscribers: { runOnce: () => Promise.resolve([]) },
    maintenance: {
      idle: {
        monitor: services.localRuntime.monitor,
        unloaderFor: () => null,
      },
      prune: {
        runs: { list: () => Promise.resolve(ok([])) },
        activeRunDirs: () => new Set<string>(),
        pruneRunDirectories,
        runsRoot: path.join(services.root, 'runs'),
        retentionDays: RUN_DIR_RETENTION_DAYS,
        warnings: {
          append: (_ctx, warning) => {
            deps.logger.warn('run directories use more disk than the warning threshold', {
              totalBytes: warning.totalBytes,
              thresholdBytes: warning.thresholdBytes,
            });
            return Promise.resolve(ok(undefined));
          },
        },
      },
    },
  });
}
