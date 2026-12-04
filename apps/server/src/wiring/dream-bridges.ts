// SPDX-License-Identifier: Apache-2.0
// The Dream routes over the Dream orchestrator. Listing, status and pausing read and update the
// recorded runs; starting and resuming execute whole stages inside the request, which needs the
// unit reader, models and host snapshot a workspace does not have yet, so they answer
// `unavailable` instead of starting a run that cannot finish.

import type { UseCaseContext } from '@ambrosio/app-kit';
import type { DreamOrchestratorV2, DreamRunRow } from '@ambrosio/app-knowledge';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import {
  PAGE_LIMIT_DEFAULT,
  type DreamRunListResponse,
  type DreamStatusResponse,
} from '@ambrosio/schemas';

import type { BrainWorkspaceResolver } from '../container/brain-workspace.js';
import { unavailableResult } from '../container/unavailable.js';
import type { DreamRunPort } from '../routes/v2/dream.js';

export type DreamRunOperations = Pick<DreamOrchestratorV2, 'list' | 'status' | 'pause'>;

type ListedStatus = DreamRunListResponse['items'][number]['status'];

/**
 * The list shape has no paused value. A paused run is unfinished and still holds its place, so it
 * lists as running; the status route reports the paused state.
 */
function listedStatusOf(status: DreamRunRow['status']): ListedStatus {
  switch (status) {
    case 'running':
    case 'paused':
      return 'running';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'budget_stopped':
      return 'budget_stopped';
  }
}

function stateOf(status: DreamRunRow['status']): DreamStatusResponse['state'] {
  switch (status) {
    case 'running':
      return 'running';
    case 'paused':
      return 'paused';
    case 'completed':
    case 'failed':
    case 'budget_stopped':
      return 'idle';
  }
}

const IDLE_STATUS: DreamStatusResponse = { state: 'idle', stage: null, cursor: null, leaseEpoch: 0 };

export class DreamRunRouteBridge implements DreamRunPort {
  readonly #runs: DreamRunOperations;
  readonly #workspaces: Pick<BrainWorkspaceResolver, 'contextOf'>;

  constructor(runs: DreamRunOperations, workspaces: Pick<BrainWorkspaceResolver, 'contextOf'>) {
    this.#runs = runs;
    this.#workspaces = workspaces;
  }

  readonly list: DreamRunPort['list'] = async (ctx, input) => {
    if (input.query.cursor !== undefined) {
      return err(appError('validation_failed', 'The cursor does not belong to this listing'));
    }
    const scoped = await this.#workspaces.contextOf(ctx);
    if (!scoped.ok) {
      return scoped;
    }
    const listed = await this.#runs.list(scoped.value, input.query.limit ?? PAGE_LIMIT_DEFAULT);
    if (!listed.ok) {
      return listed;
    }
    return ok({
      items: listed.value.map((run) => ({
        id: run.id,
        status: listedStatusOf(run.status),
        startedAt: run.startedAt,
      })),
      nextCursor: null,
    });
  };

  readonly status: DreamRunPort['status'] = async (ctx) => {
    const scoped = await this.#workspaces.contextOf(ctx);
    return scoped.ok ? this.#statusOf(scoped.value) : scoped;
  };

  readonly pause: DreamRunPort['pause'] = async (ctx) => {
    const scoped = await this.#workspaces.contextOf(ctx);
    if (!scoped.ok) {
      return scoped;
    }
    const latest = await this.#latest(scoped.value);
    if (!latest.ok) {
      return latest;
    }
    if (latest.value === null) {
      return err(appError('not_found', 'There is no dream run to pause'));
    }
    const paused = await this.#runs.pause(scoped.value, latest.value.id);
    if (!paused.ok) {
      return paused;
    }
    return this.#statusOf(scoped.value);
  };

  readonly start: DreamRunPort['start'] = () =>
    Promise.resolve(unavailableResult('Dream run execution', 'start'));

  readonly resume: DreamRunPort['resume'] = () =>
    Promise.resolve(unavailableResult('Dream run execution', 'resume'));

  async #latest(ctx: UseCaseContext): Promise<Result<DreamRunRow | null>> {
    const listed = await this.#runs.list(ctx, 1);
    return listed.ok ? ok(listed.value[0] ?? null) : listed;
  }

  async #statusOf(ctx: UseCaseContext): Promise<Result<DreamStatusResponse>> {
    const latest = await this.#latest(ctx);
    if (!latest.ok) {
      return latest;
    }
    const run = latest.value;
    if (run === null) {
      return ok(IDLE_STATUS);
    }
    const state = stateOf(run.status);
    if (state === 'idle') {
      return ok({ state, stage: null, cursor: null, leaseEpoch: run.leaseEpoch });
    }
    const view = await this.#runs.status(ctx, run.id);
    if (!view.ok) {
      return view;
    }
    return ok({
      state,
      stage: view.value.run.stage,
      cursor: view.value.checkpoint?.lastSourceId ?? null,
      leaseEpoch: view.value.run.leaseEpoch,
    });
  }
}
