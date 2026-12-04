// SPDX-License-Identifier: Apache-2.0
// What the evaluation routes need from one workspace: the marker of its evaluation pool and the
// services built over it. The evaluation route module accepts only a marker it can trace back to
// the workspace it serves, so a request can never reach another workspace's evaluation services.

import { appError, err, ok, type Clock, type Result } from '@ambrosio/kernel';
import os from 'node:os';

import { createReadoutV2Runner, emptyMeasurementDeps } from '../readout/readout-v2-runner.js';
import type { EvalRolePool, EvalServices } from '../routes/v2/eval.js';
import { unavailablePort } from './unavailable.js';

/** The evaluation pool of one workspace, carrying the evaluation services built over it. */
export class EvalPoolMarker implements EvalRolePool {
  readonly kind = 'eval' as const;
  readonly services: EvalServices;

  constructor(services: EvalServices) {
    this.services = services;
  }
}

/**
 * Evaluation route services of a workspace. Golden questions, runs, judge labels and calibration
 * answer `unavailable` until route-shaped adapters over the evaluation services exist. The
 * readout runs over the seed demo data on request; a live readout has no measurement adapters
 * yet, so every check in it reports insufficient data.
 */
export function buildEvalRouteServices(clock: Clock): EvalServices {
  const readout = createReadoutV2Runner(
    emptyMeasurementDeps(clock, () =>
      Promise.resolve(
        ok({
          platform: os.platform(),
          arch: os.arch(),
          cpuModel: os.cpus()[0]?.model ?? 'unknown',
          cpuCores: os.cpus().length,
          memoryGb: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
        }),
      ),
    ),
  );
  return {
    readout: { run: (_ctx, request) => readout.run(request.body) },
    golden: unavailablePort('Golden questions'),
    runs: unavailablePort('Evaluation runs'),
    judges: unavailablePort('Judge labels'),
    calibration: unavailablePort('Judge calibration'),
  };
}

/** The services behind a pool marker, or a refusal for a pool this workspace did not open. */
export function evalServicesOf(pool: EvalRolePool): Result<EvalServices> {
  if (!(pool instanceof EvalPoolMarker)) {
    return err(appError('forbidden', 'The pool is not an evaluation pool of this installation'));
  }
  return ok(pool.services);
}
