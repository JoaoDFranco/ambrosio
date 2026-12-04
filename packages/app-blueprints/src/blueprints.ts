// SPDX-License-Identifier: Apache-2.0
// Blueprint registry: list, effective view, publish and pin resolution.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  clampLimit,
  createEvent,
  appError,
  type AppError,
  type Page,
  type Result,
  err,
  ok,
} from '@ambrosio/kernel';
import {
  OVERLAY_LAYER_ORDER,
  composeEffectiveBlueprint,
  transitionBlueprintStatus,
  validateBlueprint,
  verifyPin,
  pinBlueprint,
  type Blueprint,
  type BlueprintPin,
  type BlueprintStatus,
  type EffectiveBlueprint,
} from '@ambrosio/domain-blueprints';
import { checkNoRegression } from '@ambrosio/domain-blueprints';

import type {
  BlueprintListQuery,
  BlueprintPorts,
  EvalRunBagMode,
  StoredBlueprintRecord,
} from './ports/blueprints.js';

const EVAL_BAG_MODES: readonly EvalRunBagMode[] = ['empty', 'starter'];

export type { BlueprintPorts } from './ports/blueprints.js';

export type BlueprintPageQuery = BlueprintListQuery;

export type BlueprintDetail = {
  readonly key: string;
  readonly version: string;
  readonly pack: string;
  readonly status: BlueprintStatus;
  readonly manifest: Blueprint['manifest'];
  readonly contentHash: string;
};

function toBlueprint(row: StoredBlueprintRecord): Blueprint {
  return Object.freeze({
    manifest: row.manifest,
    status: row.status,
  });
}

function toDetail(row: StoredBlueprintRecord): BlueprintDetail {
  return Object.freeze({
    key: row.key,
    version: row.version,
    pack: row.pack,
    status: row.status,
    manifest: row.manifest,
    contentHash: row.contentHash,
  });
}

function overlayRowsToDomain(
  rows: readonly {
    readonly layer: (typeof OVERLAY_LAYER_ORDER)[number];
    readonly patch: Parameters<typeof composeEffectiveBlueprint>[1][number]['patch'];
  }[],
): Parameters<typeof composeEffectiveBlueprint>[1] {
  const order = new Map(OVERLAY_LAYER_ORDER.map((layer, index) => [layer, index]));
  return Object.freeze(
    [...rows]
      .sort((left, right) => (order.get(left.layer) ?? 0) - (order.get(right.layer) ?? 0))
      .map((row) => Object.freeze({ layer: row.layer, patch: row.patch })),
  );
}

export class BlueprintService {
  private readonly clock: AppDeps['clock'];
  private readonly uow: AppDeps['uow'];
  private readonly events: AppDeps['events'];
  private readonly ports: BlueprintPorts;

  constructor(deps: AppDeps, ports: BlueprintPorts) {
    this.clock = deps.clock;
    this.uow = deps.uow;
    this.events = deps.events;
    this.ports = ports;
  }

  async list(
    ctx: UseCaseContext,
    page: BlueprintPageQuery,
  ): Promise<Result<Page<BlueprintDetail>, AppError>> {
    void ctx;
    const limit = clampLimit(page.limit);
    return this.uow.read(async (tx) => {
      const listed = await this.ports.blueprints.list(tx, { ...page, limit });
      if (!listed.ok) {
        return listed;
      }
      const items: BlueprintDetail[] = [];
      for (const entry of listed.value.items) {
        const row = await this.ports.blueprints.get(tx, entry.key, entry.version);
        if (!row.ok) {
          return row;
        }
        if (row.value === null) {
          return err(appError('not_found', 'blueprint row missing for list item'));
        }
        items.push(toDetail(row.value));
      }
      return ok({ items, nextCursor: listed.value.nextCursor });
    });
  }

  async get(
    ctx: UseCaseContext,
    key: string,
    version?: string,
  ): Promise<Result<BlueprintDetail, AppError>> {
    void ctx;
    return this.uow.read(async (tx) => {
      const row = await this.ports.blueprints.get(tx, key, version);
      if (!row.ok) {
        return row;
      }
      if (row.value === null) {
        return err(appError('not_found', 'blueprint not found'));
      }
      return ok(toDetail(row.value));
    });
  }

  async effective(
    ctx: UseCaseContext,
    key: string,
    repo?: string | null,
  ): Promise<Result<EffectiveBlueprint, AppError>> {
    return this.uow.read((tx) => this.loadEffective(tx, ctx, key, undefined, repo));
  }

  /**
   * Re-verifies a pin against the stored version and its effective view. A pin compiled for a
   * repository carries an effective hash that includes that repository's overlays, so pass the
   * same `repo` here; without it the effective view is recomputed without repo overlays and a
   * repo-scoped pin resolves as stale (fail closed).
   */
  async resolvePin(
    ctx: UseCaseContext,
    pin: BlueprintPin,
    repo?: string | null,
  ): Promise<Result<BlueprintDetail, AppError>> {
    return this.uow.read(async (tx) => {
      const row = await this.ports.blueprints.get(tx, pin.key, pin.version);
      if (!row.ok) {
        return row;
      }
      if (row.value === null) {
        return err(appError('not_found', 'pinned blueprint version not found'));
      }
      if (row.value.contentHash !== pin.contentHash) {
        return err(
          appError('stale', 'Pinned blueprint content hash does not match stored version', {
            expected: pin.contentHash,
            actual: row.value.contentHash,
          }),
        );
      }
      const effective = await this.loadEffective(tx, ctx, pin.key, pin.version, repo ?? null);
      if (!effective.ok) {
        return effective;
      }
      const verified = verifyPin(pin, effective.value);
      if (!verified.ok) {
        return verified;
      }
      return ok(toDetail(row.value));
    });
  }

  async publish(
    ctx: UseCaseContext,
    key: string,
    version: string,
  ): Promise<Result<BlueprintDetail, AppError>> {
    return this.uow.run(async (tx) => {
      const row = await this.ports.blueprints.get(tx, key, version);
      if (!row.ok) {
        return row;
      }
      if (row.value === null) {
        return err(appError('not_found', 'blueprint version not found'));
      }
      const evalRun = await this.ports.evalRuns.latestForVersion(tx, key, version);
      if (!evalRun.ok) {
        return evalRun;
      }
      if (evalRun.value === null || evalRun.value.score === null) {
        return err(
          appError('precondition_failed', 'No completed eval run for this blueprint version'),
        );
      }
      const published = await this.ports.blueprints.findLatestPublished(tx, key);
      if (!published.ok) {
        return published;
      }
      if (published.value !== null && published.value.version !== version) {
        const comparison = await this.compareWithPublished(
          tx,
          key,
          version,
          published.value.version,
        );
        if (!comparison.ok) {
          return comparison;
        }
      }
      const transitioned = transitionBlueprintStatus(toBlueprint(row.value), 'published');
      if (!transitioned.ok) {
        return transitioned;
      }
      const statusUpdate = await this.ports.blueprints.updateStatus(tx, key, version, 'published');
      if (!statusUpdate.ok) {
        return statusUpdate;
      }
      const event = createEvent(
        {
          type: 'blueprint.published',
          aggregate: 'blueprint',
          aggregateId: `${key}@${version}`,
          payload: { key, version },
          actor: ctx.actor,
        },
        this.clock,
      );
      await this.events.append(tx, [event]);
      const updated = await this.ports.blueprints.get(tx, key, version);
      if (!updated.ok) {
        return updated;
      }
      if (updated.value === null) {
        return err(appError('not_found', 'blueprint missing after publish'));
      }
      return ok(toDetail(updated.value));
    });
  }

  /**
   * Compares the candidate with the published version like for like: for every bag mode in which
   * the published version has a scored run, the candidate must have a scored run in the same bag
   * mode that covers every published case, and that run must not regress.
   */
  private async compareWithPublished(
    tx: Tx,
    key: string,
    candidateVersion: string,
    publishedVersion: string,
  ): Promise<Result<void, AppError>> {
    let compared = 0;
    for (const bagMode of EVAL_BAG_MODES) {
      const priorRun = await this.ports.evalRuns.latestForVersion(
        tx,
        key,
        publishedVersion,
        bagMode,
      );
      if (!priorRun.ok) {
        return priorRun;
      }
      if (priorRun.value === null || priorRun.value.score === null) {
        continue;
      }
      compared += 1;
      const candidateRun = await this.ports.evalRuns.latestForVersion(
        tx,
        key,
        candidateVersion,
        bagMode,
      );
      if (!candidateRun.ok) {
        return candidateRun;
      }
      if (candidateRun.value === null || candidateRun.value.score === null) {
        return err(
          appError(
            'precondition_failed',
            'Candidate lacks a completed eval run for a bag mode the published version was evaluated in',
            { bagMode },
          ),
        );
      }
      const candidateIds = new Set(candidateRun.value.results.cases.map((entry) => entry.caseId));
      const missing = priorRun.value.results.cases
        .map((entry) => entry.caseId)
        .filter((caseId) => !candidateIds.has(caseId))
        .sort();
      if (missing.length > 0) {
        return err(
          appError(
            'precondition_failed',
            'Candidate eval run does not cover every case of the published eval run',
            { bagMode, missingCaseIds: missing },
          ),
        );
      }
      if (candidateRun.value.results.summary.score < priorRun.value.results.summary.score) {
        return err(
          appError('precondition_failed', 'Evaluation aggregate score regressed versus published', {
            bagMode,
            candidateScore: candidateRun.value.results.summary.score,
            publishedScore: priorRun.value.results.summary.score,
          }),
        );
      }
      const noRegression = checkNoRegression(priorRun.value.results, candidateRun.value.results);
      if (!noRegression.ok) {
        return noRegression;
      }
    }
    if (compared === 0) {
      return err(appError('precondition_failed', 'Published version lacks a scored eval run'));
    }
    return ok(undefined);
  }

  async loadEffectiveForVersion(
    ctx: UseCaseContext,
    key: string,
    version: string,
    repo?: string | null,
  ): Promise<Result<EffectiveBlueprint, AppError>> {
    return this.uow.read((tx) => this.loadEffective(tx, ctx, key, version, repo));
  }

  pinFromEffective(effective: EffectiveBlueprint): BlueprintPin {
    return pinBlueprint(effective);
  }

  private async loadEffective(
    tx: Parameters<BlueprintPorts['blueprints']['get']>[0],
    ctx: UseCaseContext,
    key: string,
    version: string | undefined,
    repo?: string | null,
  ): Promise<Result<EffectiveBlueprint, AppError>> {
    const row = await this.ports.blueprints.get(tx, key, version);
    if (!row.ok) {
      return row;
    }
    if (row.value === null) {
      return err(appError('not_found', 'blueprint not found'));
    }
    const validated = validateBlueprint(row.value.manifest);
    if (!validated.ok) {
      return validated;
    }
    const blueprint = Object.freeze({
      manifest: row.value.manifest,
      status: row.value.status,
    });
    const overlaysLoaded = await this.ports.overlays.listForBlueprint(tx, key, repo);
    if (!overlaysLoaded.ok) {
      return overlaysLoaded;
    }
    const locked = await this.ports.policies.blueprintLockedKeys(ctx, key);
    if (!locked.ok) {
      return locked;
    }
    return composeEffectiveBlueprint(
      blueprint,
      overlayRowsToDomain(overlaysLoaded.value),
      locked.value,
      row.value.contentHash,
    );
  }
}
