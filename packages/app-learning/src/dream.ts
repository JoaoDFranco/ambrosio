// SPDX-License-Identifier: Apache-2.0
// Dream Cycle facade: checks the capability toggle and the budget, then hands every call to the
// consolidation engine behind the `DreamRunner` port.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, type AppError, type Result } from '@ambrosio/kernel';

import type { DreamPorts, DreamRunInput, StoredDreamRun } from './ports/dream';

/** Default chosen: nightly allowance in US dollars and minutes, overridable per run. */
export const DEFAULT_DREAM_BUDGET = { usd: 5, minutes: 120 } as const;

export type StartDreamInput = DreamRunInput;

function isValidBudgetAmount(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

export class DreamService {
  private readonly toggles: AppDeps['toggles'];
  private readonly ports: DreamPorts;

  constructor(deps: AppDeps, ports: DreamPorts) {
    this.toggles = deps.toggles;
    this.ports = ports;
  }

  async start(
    ctx: UseCaseContext,
    input: StartDreamInput,
  ): Promise<Result<StoredDreamRun, AppError>> {
    if (this.toggles.mode('dream.enabled') === 'off') {
      return err(appError('toggle_off', 'dream cycle is disabled'));
    }
    const budget = input.budget ?? DEFAULT_DREAM_BUDGET;
    if (!isValidBudgetAmount(budget.usd) || !isValidBudgetAmount(budget.minutes)) {
      return err(appError('validation_failed', 'dream budget must be finite and not negative'));
    }
    return this.ports.runner.run(ctx, { trigger: input.trigger, budget });
  }

  async resume(ctx: UseCaseContext, runId: string): Promise<Result<StoredDreamRun, AppError>> {
    return this.ports.runner.resume(ctx, runId);
  }

  async list(ctx: UseCaseContext): Promise<Result<readonly StoredDreamRun[], AppError>> {
    return this.ports.runner.list(ctx);
  }

  async get(ctx: UseCaseContext, runId: string): Promise<Result<StoredDreamRun | null, AppError>> {
    return this.ports.runner.get(ctx, runId);
  }
}
