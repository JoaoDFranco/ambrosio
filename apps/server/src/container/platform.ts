// SPDX-License-Identifier: Apache-2.0
// Platform services of one workspace: approvals, the event log, jobs, the scheduler, packs,
// toggles and health. Everything here runs on the `app` pool except the exact-accept approval
// service, which shares its tokens through the `review` pool.

import {
  PgApprovalRepository,
  PgEventLogRepository,
  PgEventSink,
  PgJobRepository,
  PgJobScheduleRepository,
  PgPackInstallRepository,
  PgSettingsRepository,
  PgWorkspaceRepository,
} from '@ambrosio/adapters/postgres';
import { FsPackSource, type PackDirectory } from '@ambrosio/adapters/fs';
import type { SecretStore } from '@ambrosio/adapters/secrets';
import type {
  AppDeps,
  Logger,
  SettingsReader,
  ToggleReader,
  UseCaseContext,
} from '@ambrosio/app-kit';
import { PacksService, ToggleService } from '@ambrosio/app-packs';
import {
  ApprovalService,
  EventLogService,
  HealthService,
  JobService,
  SchedulerService,
} from '@ambrosio/app-platform';
import type { EventRecord } from '@ambrosio/app-platform';
import { ok, type Clock, type IdGenerator, type Result } from '@ambrosio/kernel';
import {
  SETTINGS,
  TOGGLES,
  type SettingKey,
  type SettingValue,
  type ToggleKey,
  type ToggleMode,
  type WorkspaceSlug,
} from '@ambrosio/schemas';
import { isToggleModeOn } from '@ambrosio/schemas';

import type { LoadedConfig } from '../config.js';
import { EXPECTED_SCHEMA_VERSION } from '../startup.js';

import { WorkspaceHealthProbes } from './health-probes.js';
import type { WorkspacePools } from './pools.js';
import type { AdapterSlots } from './slots.js';

/** The actor recorded on work that no person started: schedules, workers and recovery. */
export const SYSTEM_ACTOR = 'system';

/**
 * Hands out toggle modes and settings before the toggle service exists. Services are constructed
 * with the forwarder; once the toggle service is built it takes over, and until then every key
 * reads its registry default.
 */
export class LateBoundToggles implements ToggleReader, SettingsReader {
  #target: (ToggleReader & SettingsReader) | undefined;

  bind(target: ToggleReader & SettingsReader): void {
    this.#target = target;
  }

  mode(key: ToggleKey): ToggleMode {
    return this.#target?.mode(key) ?? TOGGLES[key].default;
  }

  isOn(key: ToggleKey): boolean {
    return this.#target?.isOn(key) ?? isToggleModeOn(TOGGLES[key].default);
  }

  get<K extends SettingKey>(key: K): SettingValue<K> {
    return this.#target?.get(key) ?? SETTINGS[key].default;
  }
}

export type SharedInfrastructure = {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly logger: Logger;
};

export type PlatformServices = {
  readonly deps: AppDeps;
  readonly reviewDeps: AppDeps;
  readonly ctx: UseCaseContext;
  readonly approvals: ApprovalService;
  readonly reviewApprovals: ApprovalService;
  readonly events: EventLogService;
  readonly jobs: JobService;
  readonly scheduler: SchedulerService;
  readonly packs: PacksService;
  readonly toggles: ToggleService;
  readonly health: HealthService;
  readonly packSource: FsPackSource;
  /** Id of the newest event in the log, or `null` while the log is empty. */
  readonly eventHead: () => Promise<string | null>;
  /** Events appended after one id, oldest first; `null` starts at the first event of the log. */
  readonly eventsAfter: (
    afterId: string | null,
    limit: number,
  ) => Promise<Result<readonly EventRecord[]>>;
};

export type PlatformInput = {
  readonly slug: WorkspaceSlug;
  readonly config: LoadedConfig;
  readonly slots: AdapterSlots;
  readonly shared: SharedInfrastructure;
  readonly pools: WorkspacePools;
  readonly secrets: SecretStore;
};

export function packDirectoriesOf(config: LoadedConfig, slots: AdapterSlots): PackDirectory[] {
  return [
    { dir: slots.corePackDir, layer: 'core', source: 'core', trusted: true },
    ...config.config.packs.paths.map((dir): PackDirectory => ({
      dir,
      layer: 'org',
      source: dir,
      trusted: false,
      optional: true,
    })),
  ];
}

/** Builds the platform services and primes the toggle snapshot from the loaded packs. */
export async function buildPlatformServices(
  input: PlatformInput,
): Promise<Result<PlatformServices>> {
  const { slug, config, slots, shared, pools } = input;
  const forwarder = new LateBoundToggles();
  const ids = shared.ids;
  const events = new PgEventSink(ids);
  const base = {
    clock: slots.clock,
    ids,
    events,
    toggles: forwarder,
    settings: forwarder,
    logger: shared.logger,
  } as const;
  const deps: AppDeps = { ...base, uow: pools.uows.app };
  const reviewDeps: AppDeps = { ...base, uow: pools.uows.review };

  const approvals = new ApprovalService(deps, { approvals: new PgApprovalRepository() });
  const reviewApprovals = new ApprovalService(reviewDeps, {
    approvals: new PgApprovalRepository(),
  });
  const eventRepository = new PgEventLogRepository();
  const eventLog = new EventLogService(deps, { events: eventRepository });
  const jobs = new JobService(deps, { jobs: new PgJobRepository() });
  const scheduler = new SchedulerService(deps, {
    schedules: new PgJobScheduleRepository(),
    jobs,
    timeZone: slots.timeZone,
  });

  const packSource = new FsPackSource({ directories: packDirectoriesOf(config, slots) });
  const packPorts = {
    packs: packSource,
    installs: new PgPackInstallRepository(pools.databases.app),
    settings: new PgSettingsRepository(pools.databases.app),
    coreVersion: slots.coreVersion,
  };
  const packs = new PacksService(deps, packPorts);
  const toggles = new ToggleService(deps, packPorts, packs);
  forwarder.bind(toggles);

  const ctx: UseCaseContext = { actor: SYSTEM_ACTOR, workspaceId: slug, requestId: ids.next() };
  const workspaces = new PgWorkspaceRepository(pools.databases.app);
  const directory = await workspaces.getBySlug(slug);
  if (!directory.ok) {
    return directory;
  }
  const reloadCtx: UseCaseContext =
    directory.value === null
      ? ctx
      : { ...ctx, workspaceId: directory.value.id };
  const primed = await toggles.reload(reloadCtx);
  if (!primed.ok) {
    return primed;
  }

  const health = new HealthService(deps, {
    probes: new WorkspaceHealthProbes({
      pools,
      readUow: pools.uows.read,
      jobs: new PgJobRepository(),
      secrets: input.secrets,
      cursorCliPresent: slots.cursorCliPresent,
    }),
    expectedSchemaVersion: EXPECTED_SCHEMA_VERSION,
  });

  return {
    ok: true,
    value: {
      deps,
      reviewDeps,
      ctx,
      approvals,
      reviewApprovals,
      events: eventLog,
      jobs,
      scheduler,
      packs,
      toggles,
      health,
      packSource,
      eventHead: () => deps.uow.read((tx) => eventRepository.headId(tx)),
      eventsAfter: (afterId, limit) =>
        deps.uow.read(async (tx): Promise<Result<readonly EventRecord[]>> => {
          if (afterId !== null) {
            return eventRepository.after(tx, afterId, limit);
          }
          const page = await eventRepository.list(tx, {}, null, limit);
          return page.ok ? ok(page.value.items) : page;
        }),
    },
  };
}
