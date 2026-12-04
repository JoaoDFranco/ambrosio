// SPDX-License-Identifier: Apache-2.0
// Local learning metrics application service.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import type { AppError, Result } from '@ambrosio/kernel';
import { appError, err } from '@ambrosio/kernel';
import { computeLearningMetrics, type LearningMetrics } from '@ambrosio/domain-learning';

import type { LearningPorts } from './ports/learning';

export type { LearningPorts } from './ports/learning';

export type MetricsComputeInput = {
  readonly from: Date;
  readonly to: Date;
};

export class MetricsService {
  private readonly uow: AppDeps['uow'];
  private readonly ports: LearningPorts;

  constructor(deps: AppDeps, ports: LearningPorts) {
    this.uow = deps.uow;
    this.ports = ports;
  }

  async compute(
    ctx: UseCaseContext,
    input: MetricsComputeInput,
  ): Promise<Result<LearningMetrics, AppError>> {
    if (Number.isNaN(input.from.getTime()) || Number.isNaN(input.to.getTime())) {
      return err(appError('validation_failed', 'date range must contain valid dates'));
    }
    if (input.from.getTime() > input.to.getTime()) {
      return err(appError('validation_failed', 'from must not be after to'));
    }
    return this.uow.read(async (tx) => {
      const counts = await this.ports.sources.loadMetricCounts(tx, ctx, {
        from: input.from,
        to: input.to,
      });
      if (!counts.ok) {
        return counts;
      }
      return computeLearningMetrics(counts.value);
    });
  }
}
