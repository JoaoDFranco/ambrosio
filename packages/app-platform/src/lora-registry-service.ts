// SPDX-License-Identifier: Apache-2.0
// Registry of confidential local adapters: human-only registration, bake-off gated activation.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  assertLoraExportBlocked,
  checkFinetuneToggle,
  checkLocalLicense,
  validateLoraRegistration,
  verifyChronologicalBakeoff,
  type BakeoffScores,
} from '@ambrosio/domain-platform';
import { appError, err, isErr, ok, toIso, type Iso8601, type Result } from '@ambrosio/kernel';
import type { LoraAdapterManifest } from '@ambrosio/schemas';

import type {
  LocalModelProfiles,
  LoraAdapterRepository,
  OwnerDecisionCounter,
} from './ports/local-models';

export type LoraRegistrationInput = {
  readonly job: string;
  readonly role?: string;
  readonly datasetKind: 'mechanical_labels' | 'domain_facts' | 'unit_statement_qa';
  readonly license: string;
  readonly manifest: LoraAdapterManifest;
};

export type ChronologicalBakeoffInput = {
  readonly cutoffAt: Iso8601;
  readonly trainingTimestamps: readonly Iso8601[];
  readonly heldOutTimestamps: readonly Iso8601[];
  readonly base: BakeoffScores;
  readonly adapted: BakeoffScores;
  readonly latencyBudgetMs: number;
};

interface LoraRegistryPorts {
  readonly adapters: LoraAdapterRepository;
  readonly decisions: OwnerDecisionCounter;
  readonly profiles: LocalModelProfiles;
}

function isHumanOwner(actor: string): boolean {
  return actor === 'owner' || /^human:.+/.test(actor);
}

export class LoraRegistryService {
  private readonly deps: AppDeps;
  private readonly ports: LoraRegistryPorts;

  constructor(deps: AppDeps, ports: LoraRegistryPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async register(
    ctx: UseCaseContext,
    input: LoraRegistrationInput,
  ): Promise<Result<{ adapterId: string }>> {
    if (!isHumanOwner(ctx.actor)) {
      return err(appError('forbidden', 'Only a human owner may register a LoRA adapter.'));
    }
    const toggles = this.checkToggles();
    if (isErr(toggles)) {
      return toggles;
    }
    return this.deps.uow.run(async (tx) => {
      const count = await this.ports.decisions.count(tx);
      if (isErr(count)) {
        return count;
      }
      const base = await this.ports.profiles.get(tx, input.manifest.baseModelId);
      if (isErr(base)) {
        return base;
      }
      if (base.value === null) {
        return err(
          appError('not_found', 'The base model profile is not registered.', {
            baseModelId: input.manifest.baseModelId,
          }),
        );
      }
      const baseLicense = checkLocalLicense(base.value.license);
      if (isErr(baseLicense)) {
        return baseLicense;
      }
      if (base.value.license !== input.manifest.osiLicense) {
        return err(
          appError('validation_failed', 'The adapter licence must match its base model licence.', {
            baseLicense: base.value.license,
            adapterLicense: input.manifest.osiLicense,
          }),
        );
      }
      const valid = validateLoraRegistration({
        caller: 'human_owner',
        job: input.job,
        ...(input.role === undefined ? {} : { role: input.role }),
        datasetKind: input.datasetKind,
        ownerDecisionCount: count.value,
        license: input.license,
        manifest: input.manifest,
      });
      if (isErr(valid)) {
        return valid;
      }
      const id = this.deps.ids.next();
      const inserted = await this.ports.adapters.insert(tx, {
        id,
        manifest: input.manifest,
        job: input.job,
        classification: 'confidential',
        active: false,
        createdAt: toIso(this.deps.clock.now()),
      });
      if (isErr(inserted)) {
        return inserted;
      }
      return ok({ adapterId: id });
    });
  }

  async activate(
    ctx: UseCaseContext,
    adapterId: string,
    bakeoff: ChronologicalBakeoffInput,
  ): Promise<Result<void>> {
    if (!isHumanOwner(ctx.actor)) {
      return err(appError('forbidden', 'Only a human owner may activate a LoRA adapter.'));
    }
    const toggles = this.checkToggles();
    if (isErr(toggles)) {
      return toggles;
    }
    return this.deps.uow.run(async (tx) => {
      const row = await this.ports.adapters.get(tx, adapterId);
      if (isErr(row)) {
        return row;
      }
      if (row.value === null) {
        return err(appError('not_found', 'Adapter not found.', { adapterId }));
      }
      const verdict = verifyChronologicalBakeoff(bakeoff);
      if (isErr(verdict)) {
        return err(
          appError(
            'validation_failed',
            'The adapter did not pass the chronological bake-off.',
            verdict.error.details,
          ),
        );
      }
      return this.ports.adapters.setActive(tx, adapterId, true);
    });
  }

  async deactivate(ctx: UseCaseContext, adapterId: string): Promise<Result<void>> {
    if (!isHumanOwner(ctx.actor)) {
      return err(appError('forbidden', 'Only a human owner may deactivate a LoRA adapter.'));
    }
    return this.deps.uow.run(async (tx) => {
      const row = await this.ports.adapters.get(tx, adapterId);
      if (isErr(row)) {
        return row;
      }
      if (row.value === null) {
        return err(appError('not_found', 'Adapter not found.', { adapterId }));
      }
      return this.ports.adapters.setActive(tx, adapterId, false);
    });
  }

  async exportManifest(
    _ctx: UseCaseContext,
    adapterId: string,
    target: 'local' | 'federated' | 'external',
  ): Promise<Result<LoraAdapterManifest>> {
    const allowed = assertLoraExportBlocked(target);
    if (isErr(allowed)) {
      return allowed;
    }
    const row = await this.deps.uow.read((tx) => this.ports.adapters.get(tx, adapterId));
    if (isErr(row)) {
      return row;
    }
    if (row.value === null) {
      return err(appError('not_found', 'Adapter not found.', { adapterId }));
    }
    return ok(row.value.manifest);
  }

  private checkToggles(): Result<void> {
    const modelsLocal = this.deps.toggles.isOn('models.local') ? 'on' : 'off';
    const modelsFinetune = this.deps.toggles.isOn('models.finetune') ? 'on' : 'off';
    const pair = checkFinetuneToggle({ modelsLocal, modelsFinetune });
    if (isErr(pair)) {
      return pair;
    }
    if (modelsFinetune === 'off') {
      return err(
        appError('toggle_off', 'Fine-tuned adapters are switched off.', {
          toggle: 'models.finetune',
        }),
      );
    }
    return ok(undefined);
  }
}
