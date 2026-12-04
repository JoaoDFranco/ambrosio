// SPDX-License-Identifier: Apache-2.0
// Role and family routing for frontier and local work; tier and model selection stays in the job router.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  TASK_CAPABILITIES,
  checkLocalLicense,
  routeFrontierTask,
  selectCrossFamilyCritic,
  type AvailableModel,
  type RouteOutcome,
  type RouterContext,
  type TaskCapability,
} from '@ambrosio/domain-platform';
import { appError, err, isErr, ok, type AppError, type Result } from '@ambrosio/kernel';
import type {
  LocalModelProfile,
  ModelFamilyRef,
  ModelRole,
  ReasoningTier,
} from '@ambrosio/schemas';

import type { FrontierFamilies, LocalModelProfiles, StorageScope } from './ports/local-models';

export type FrontierRouteChoice = 'carbon_max' | 'opus_max';

/** Operator-defined capability routes; `null` means the built-in defaults apply. */
export interface RoutingPolicySource {
  load(): Promise<Result<Readonly<Record<TaskCapability, FrontierRouteChoice>> | null>>;
}

export type RoutingExplanation = {
  readonly routes: Readonly<Record<TaskCapability, RouteOutcome | AppError>>;
  readonly banners: readonly string[];
};

interface ModelRoutingPorts {
  readonly families: FrontierFamilies;
  readonly profiles: LocalModelProfiles;
  readonly policy: RoutingPolicySource;
}

const FRONTIER_ROLES: readonly FrontierRouteChoice[] = ['carbon_max', 'opus_max'];

function localRole(profile: LocalModelProfile): ModelRole {
  return profile.assignedTier === 'L2' ? 'local_l2' : 'local_l1';
}

function isCapability(key: string): key is TaskCapability {
  return (TASK_CAPABILITIES as readonly string[]).includes(key);
}

export class ModelRoutingService {
  private readonly deps: AppDeps;
  private readonly ports: ModelRoutingPorts;

  constructor(deps: AppDeps, ports: ModelRoutingPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async route(
    ctx: UseCaseContext,
    input: {
      capability: TaskCapability;
      storageScope: StorageScope;
      reasoningTier?: ReasoningTier;
    },
  ): Promise<Result<RouteOutcome>> {
    const built = await this.buildContext(ctx, input.storageScope);
    if (isErr(built)) {
      return built;
    }
    return routeFrontierTask(
      input.capability,
      built.value,
      input.reasoningTier === undefined ? undefined : { reasoningTier: input.reasoningTier },
    );
  }

  async critic(
    ctx: UseCaseContext,
    input: { author: ModelFamilyRef; storageScope: StorageScope },
  ): Promise<Result<RouteOutcome>> {
    const built = await this.buildContext(ctx, input.storageScope);
    if (isErr(built)) {
      return built;
    }
    return selectCrossFamilyCritic(input.author, built.value);
  }

  async explain(ctx: UseCaseContext): Promise<Result<RoutingExplanation>> {
    const built = await this.buildContext(ctx, 'brain');
    if (isErr(built)) {
      return built;
    }
    const routes: Partial<Record<TaskCapability, RouteOutcome | AppError>> = {};
    const banners = new Set<string>();
    for (const capability of TASK_CAPABILITIES) {
      const routed = routeFrontierTask(capability, built.value);
      if (routed.ok) {
        routes[capability] = routed.value;
        for (const banner of routed.value.banners) {
          banners.add(banner);
        }
      } else {
        routes[capability] = routed.error;
      }
    }
    return ok({
      routes: routes as Readonly<Record<TaskCapability, RouteOutcome | AppError>>,
      banners: [...banners].sort(),
    });
  }

  private async buildContext(
    ctx: UseCaseContext,
    storageScope: StorageScope,
  ): Promise<Result<RouterContext>> {
    const airgapped = this.deps.toggles.isOn('workspace.airgap');
    const modelsLocal = this.deps.toggles.isOn('models.local');
    const custom = this.deps.settings.get('harnesses.routingPolicy') === 'custom';

    const available: AvailableModel[] = [];

    if (!airgapped) {
      const families = await this.ports.families.configured(ctx);
      if (isErr(families)) {
        return families;
      }
      for (const family of families.value) {
        if (family.kind !== 'frontier_cloud') {
          continue;
        }
        for (const role of FRONTIER_ROLES) {
          available.push({ role, family, verified: true });
        }
      }
    }

    if (modelsLocal) {
      const profiles = await this.deps.uow.read((tx) => this.ports.profiles.list(tx));
      if (isErr(profiles)) {
        return profiles;
      }
      for (const profile of profiles.value) {
        if (profile.verifiedAt === undefined || !profile.licenseApproved) {
          continue;
        }
        if (!checkLocalLicense(profile.license).ok) {
          continue;
        }
        available.push({ role: localRole(profile), family: profile.family, verified: true });
      }
    }

    let customRoutes: Partial<Record<TaskCapability, ModelRole>> | undefined;
    if (custom) {
      const loaded = await this.ports.policy.load();
      if (isErr(loaded)) {
        return loaded;
      }
      if (loaded.value !== null) {
        const parsed: Partial<Record<TaskCapability, ModelRole>> = {};
        for (const [key, role] of Object.entries(loaded.value)) {
          if (!isCapability(key)) {
            return err(
              appError('validation_failed', 'Routing policy names an unknown capability.', {
                capability: key,
              }),
            );
          }
          parsed[key] = role;
        }
        customRoutes = parsed;
      }
    }

    return ok({
      routingPolicy: custom ? 'custom' : 'benchmark_max',
      ...(customRoutes === undefined ? {} : { customRoutes }),
      available,
      airgapped,
      externalSidecar: storageScope === 'external_sidecar',
    });
  }
}
