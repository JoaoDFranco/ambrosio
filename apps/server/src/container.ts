// SPDX-License-Identifier: Apache-2.0
// The composition root. It is the only place that builds adapters, opens database pools, reads the
// keychain and connects services to one another. A workspace gets its own pools, keychain
// namespace, filesystem root and services; the supervisor, the session manager, the logger and the
// host-level local runtime monitor are shared across workspaces.

import {
  createLoopbackGuard,
  createLocalRuntimeMonitor,
  createNodeFsProbe,
  loopbackRequest,
  type LocalRuntimeAdapterDeps,
  type LocalRuntimeMonitor,
  type LoopbackGuard,
} from '@ambrosio/adapters/local-models';
import { ensureWorkspaceRoot } from '@ambrosio/adapters/fs';
import { PgWorkspaceRepository } from '@ambrosio/adapters/postgres';
import type { SecretStore } from '@ambrosio/adapters/secrets';
import { UuidV7Generator, createLogger } from '@ambrosio/adapters/system';
import type { ApprovalGate, Logger, UseCaseContext } from '@ambrosio/app-kit';
import {
  WorkspaceSupervisor,
  type WorkspacePoolFactory,
  type WorkspacePoolHandle,
  type SupervisorHooks,
  type WorkspaceRegistryStore,
} from '@ambrosio/app-platform';
import { checkLocalLicense, minimumMemoryGbFor } from '@ambrosio/domain-platform';
import { appError, err, ok, type Clock, type IdGenerator, type Result } from '@ambrosio/kernel';
import type { WorkspaceSlug } from '@ambrosio/schemas';

import type { LoadedConfig } from './config.js';
import { openWorkspacePools, type WorkspacePools } from './container/pools.js';
import {
  buildPlatformServices,
  LateBoundToggles,
  SYSTEM_ACTOR,
  type PlatformServices,
} from './container/platform.js';
import type { EvaluationServices } from './container/eval-services.js';
import type { KnowledgeServices } from './container/knowledge-services.js';
import type { BindingLedger } from './container/ledger.js';
import type { ModelStack } from './container/model-stack.js';
import {
  buildWorkspaceStacks,
  unavailableGaps,
  type CapabilityStatus,
} from './container/workspace-stacks.js';
import { BrainWorkspaceResolver } from './container/brain-workspace.js';
import { buildEvalRouteServices, EvalPoolMarker } from './container/eval-routes.js';
import { buildMcpServices, type McpServices } from './container/mcp-services.js';
import { buildSqlServices, type SqlServices } from './container/sql-services.js';
import { DreamRunRouteBridge } from './wiring/dream-bridges.js';
import { buildAdapterSet, type AdapterSet } from './container/adapter-set.js';
import {
  FileWorkspaceRegistryStore,
  listRegisteredWorkspaces,
} from './container/registry-store.js';
import { resolveSlots, type AdapterOverrides, type AdapterSlots } from './container/slots.js';
import { unavailablePort } from './container/unavailable.js';
import { createHttpSessionManager } from './container/session-manager.js';
import { createSessionSupport, type SessionSupport } from './container/session-support.js';
import type { SessionManager } from './http/security.js';
import type { McpCallDispatcher } from './routes/platform-ops.js';

export type { AdapterOverrides, AdapterSlots } from './container/slots.js';
export type { CapabilityStatus } from './container/workspace-stacks.js';

/** The actor recorded for the person who owns this installation. */
export const OWNER_ACTOR = 'human';

/** The shared local runtime: one monitor and one loopback guard serve every workspace. */
export type LocalRuntimeHost = {
  readonly monitor: LocalRuntimeMonitor;
  readonly guard: LoopbackGuard;
  /** The one licence rule every local runtime call passes before any byte is sent. */
  readonly checkLicense: (license: string) => Result<void>;
  /** What a runtime adapter needs from the host, for the engine at one loopback locator. */
  adapterDeps(runtimeLocator: string): LocalRuntimeAdapterDeps;
};

/** Marks runs a previous server process left running as interrupted. */
export type RunRecovery = {
  recoverInterrupted(ctx: UseCaseContext): Promise<Result<number>>;
};

export type WorkspaceServices = PlatformServices & {
  readonly slug: WorkspaceSlug;
  readonly root: string;
  readonly pools: WorkspacePools;
  readonly secrets: SecretStore;
  /** The approval service every external write goes through; there is no other gate. */
  readonly gate: ApprovalGate;
  readonly localRuntime: LocalRuntimeHost;
  readonly runs: RunRecovery;
  readonly adapters: AdapterSet;
  readonly models: ModelStack;
  readonly evaluation: EvaluationServices;
  readonly knowledge: KnowledgeServices;
  /** Resolves the brain workspace UUID behind a platform slug. */
  readonly brain: BrainWorkspaceResolver;
  readonly sql: SqlServices;
  readonly mcp: McpServices;
  /** The Dream routes' view of the Dream orchestrator. */
  readonly dreamRoutes: DreamRunRouteBridge;
  /** Every port binding of this workspace with the pool its consumer runs it on. */
  readonly bindings: BindingLedger;
  readonly capabilities: Readonly<Record<string, CapabilityStatus>>;
};

export type WorkspaceContainer = {
  readonly slug: WorkspaceSlug;
  readonly services: WorkspaceServices;
  readonly dispatcher: McpCallDispatcher;
  close(): Promise<Result<void>>;
};

export type Container = {
  readonly supervisor: WorkspaceSupervisor;
  readonly sessionManager: SessionManager;
  /** Credential and exchange-file operations that need the home directory and random bytes. */
  readonly session: SessionSupport;
  /** The person every request acts as; Ambrosio serves one owner per installation. */
  readonly actor: string;
  readonly logger: Logger;
  readonly ids: IdGenerator;
  readonly slots: AdapterSlots;
  /**
   * Adds supervisor hooks without dropping the ones the container itself needs; the supervisor
   * keeps a single hook set, so callers must register through here.
   */
  readonly hooks: { hooks(extra: SupervisorHooks): void };
  forWorkspace(slug: string): Promise<Result<WorkspaceContainer>>;
  close(): Promise<Result<void>>;
};

type Disposer = { readonly name: string; run(): Promise<void> };

/**
 * The pool handle the supervisor keeps and the workspace container in one object, so hibernating
 * a workspace closes exactly the services that were built for it.
 */
class WorkspaceHandle implements WorkspacePoolHandle, WorkspaceContainer {
  readonly slug: WorkspaceSlug;
  readonly services: WorkspaceServices;
  /** The pools a route may reach through the handle: the evaluation pool marker only. */
  readonly pools: { readonly eval: EvalPoolMarker };
  readonly dispatcher: McpCallDispatcher;
  readonly closeLog: string[] = [];
  readonly #disposers: readonly Disposer[];
  #closing: Promise<Result<void>> | undefined;

  constructor(
    services: WorkspaceServices,
    dispatcher: McpCallDispatcher,
    disposers: readonly Disposer[],
    clock: Clock,
  ) {
    this.pools = { eval: new EvalPoolMarker(buildEvalRouteServices(clock)) };
    this.slug = services.slug;
    this.services = services;
    this.dispatcher = dispatcher;
    this.#disposers = disposers;
  }

  close(): Promise<Result<void>> {
    this.#closing ??= this.#closeOnce();
    return this.#closing;
  }

  async #closeOnce(): Promise<Result<void>> {
    let failure: Result<void> = ok(undefined);
    for (const disposer of [...this.#disposers].reverse()) {
      try {
        await disposer.run();
        this.closeLog.push(disposer.name);
      } catch (cause) {
        if (failure.ok) {
          failure = err(
            appError(
              'external_failed',
              `Workspace ${this.slug} could not release ${disposer.name}`,
              { slug: this.slug },
              cause,
            ),
          );
        }
      }
    }
    return failure;
  }
}

const UNWIRED_CAPABILITY_REASON =
  'Its adapters are not connected in this build of the composition root';

function capabilityReport(
  adapters: AdapterSet,
  gaps: Readonly<Record<string, CapabilityStatus>>,
): Readonly<Record<string, CapabilityStatus>> {
  const wired: CapabilityStatus = { state: 'wired' };
  const unavailable: CapabilityStatus = { state: 'unavailable', reason: UNWIRED_CAPABILITY_REASON };
  return {
    ...gaps,
    approvals: wired,
    events: wired,
    jobs: wired,
    scheduler: wired,
    packs: wired,
    toggles: wired,
    health: wired,
    knowledge: wired,
    evaluation: wired,
    work: unavailable,
    tickets: unavailable,
    sql: wired,
    mcp: wired,
    ticketProviders: wired,
    github: wired,
    slack: adapters.slack === null ? unavailable : wired,
    harnesses: adapters.harnesses.size === 0 ? unavailable : wired,
  };
}

type WorkspaceFactoryInput = {
  readonly config: LoadedConfig;
  readonly slots: AdapterSlots;
  readonly shared: {
    readonly clock: AdapterSlots['clock'];
    readonly ids: UuidV7Generator;
    readonly logger: Logger;
  };
  readonly localRuntime: LocalRuntimeHost;
  readonly registry: WorkspaceRegistryStore;
};

async function openWorkspace(
  slug: WorkspaceSlug,
  input: WorkspaceFactoryInput,
): Promise<Result<WorkspaceHandle>> {
  const { config, slots, shared } = input;
  const secrets = slots.secretStore(slug, {
    platform: slots.platform,
    cwd: slots.cwd,
  });
  const root = await ensureWorkspaceRoot(config.home, slug);
  if (!root.ok) {
    return root;
  }
  const pools = await openWorkspacePools({
    slug,
    config,
    secrets,
    ...(slots.createPool === undefined ? {} : { createPool: slots.createPool }),
  });
  if (!pools.ok) {
    return pools;
  }
  const platform = await buildPlatformServices({
    slug,
    config,
    slots,
    shared,
    pools: pools.value,
    secrets,
  });
  if (!platform.ok) {
    await pools.value.close();
    return platform;
  }
  const stacks = await buildWorkspaceStacks({
    slug,
    root: root.value,
    config,
    slots,
    secrets,
    pools: pools.value,
    platform: platform.value,
    clock: slots.clock,
    localRuntime: input.localRuntime,
    systemActor: SYSTEM_ACTOR,
  });
  if (!stacks.ok) {
    await pools.value.close();
    return stacks;
  }
  const entries = await input.registry.read();
  const repoRoots = entries.ok
    ? (entries.value.registry.workspaces.find((entry) => entry.slug === slug)?.repoRealpaths ?? [])
    : [];
  const adapters = buildAdapterSet(slots.adapters, {
    slug,
    root: root.value,
    repoRoots,
    secrets,
    clock: slots.clock,
    ids: shared.ids,
    logger: shared.logger,
    toggles: platform.value.toggles,
    fetch: slots.fetch,
    sleep: slots.sleep,
  });
  const sql = buildSqlServices({
    slug,
    deps: platform.value.deps,
    pools: pools.value,
    gate: platform.value.approvals,
    ledger: stacks.value.bindings,
  });
  const brain = new BrainWorkspaceResolver(new PgWorkspaceRepository(pools.value.databases.read));
  const mcp = buildMcpServices({ deps: platform.value.deps, workspaces: brain });
  const services: WorkspaceServices = {
    ...platform.value,
    slug,
    root: root.value,
    pools: pools.value,
    secrets,
    gate: platform.value.approvals,
    localRuntime: input.localRuntime,
    runs: unavailablePort<RunRecovery>('Run recovery'),
    adapters,
    models: stacks.value.models,
    evaluation: stacks.value.evaluation,
    knowledge: stacks.value.knowledge,
    brain,
    sql,
    mcp,
    dreamRoutes: new DreamRunRouteBridge(stacks.value.knowledge.dreamRuns, brain),
    bindings: stacks.value.bindings,
    capabilities: capabilityReport(adapters, {
      ...stacks.value.gaps,
      ...unavailableGaps({ ...sql.gaps, ...mcp.gaps }),
    }),
  };
  const disposers: Disposer[] = [
    { name: 'pools', run: () => pools.value.close() },
    { name: 'services', run: () => Promise.resolve() },
  ];
  return ok(new WorkspaceHandle(services, mcp.dispatcher, disposers, slots.clock));
}

/** The workspace container behind a pool handle, or `undefined` for a pool this root did not open. */
export function workspaceOfHandle(handle: WorkspacePoolHandle): WorkspaceContainer | undefined {
  return handle instanceof WorkspaceHandle ? handle : undefined;
}

function isWorkspaceHandle(handle: WorkspacePoolHandle): handle is WorkspaceHandle {
  return handle instanceof WorkspaceHandle;
}

/** Settings of one container that come from the running installation, not from adapters. */
export type ContainerOptions = {
  /** Workspaces whose pools may be open at once; the supervisor default applies when absent. */
  readonly maxActivePools?: number;
};

export function buildContainer(
  config: LoadedConfig,
  overrides?: AdapterOverrides,
  options: ContainerOptions = {},
): Promise<Result<Container>> {
  const slots = resolveSlots(overrides);
  const logger = createLogger({
    level: config.config.logging.level,
    ...(slots.logDestination === undefined ? {} : { destination: slots.logDestination }),
  });
  const ids = new UuidV7Generator(slots.clock, slots.randomBytes);
  const monitor = createLocalRuntimeMonitor({
    clock: slots.clock,
    probes: slots.runtimeProbes,
    logger,
    minimumMemoryGbFor,
  });
  const guard = createLoopbackGuard({ env: slots.env, fsProbe: createNodeFsProbe() });
  const localRuntime: LocalRuntimeHost = {
    monitor,
    guard,
    checkLicense: checkLocalLicense,
    adapterDeps: (runtimeLocator) => ({
      runtimeLocator,
      guard,
      monitor,
      transport: loopbackRequest,
      clock: slots.clock,
      checkLicense: checkLocalLicense,
    }),
  };
  const shared = { clock: slots.clock, ids, logger };
  const registry = new FileWorkspaceRegistryStore(config.home, slots.files);
  const poolFactory: WorkspacePoolFactory = {
    open: (slug) => openWorkspace(slug, { config, slots, shared, localRuntime, registry }),
  };
  const hostToggles = new LateBoundToggles();
  const supervisor = new WorkspaceSupervisor(
    { clock: slots.clock, ids, logger, toggles: hostToggles },
    { registry, provisioner: slots.provisioner, pools: poolFactory },
    {
      home: config.home,
      ...(options.maxActivePools === undefined ? {} : { maxActivePools: options.maxActivePools }),
    },
  );
  const ownHooks: SupervisorHooks = {
    onActivated: async (handle) => {
      if (!isWorkspaceHandle(handle)) {
        return;
      }
      const listing = await listRegisteredWorkspaces(registry);
      if (listing.ok && listing.value.defaultSlug === handle.slug) {
        hostToggles.bind(handle.services.toggles);
      }
    },
  };
  supervisor.hooks(ownHooks);
  const addSupervisorHooks = (extra: SupervisorHooks): void => {
    supervisor.hooks({
      onActivated: async (handle) => {
        await ownHooks.onActivated?.(handle);
        await extra.onActivated?.(handle);
      },
      onBeforeHibernate: async (handle) => {
        await extra.onBeforeHibernate?.(handle);
      },
    });
  };
  const sessionManager = createHttpSessionManager({
    clock: slots.clock,
    ids,
    randomBytes: slots.randomBytes,
  });

  const forWorkspace = async (slug: string): Promise<Result<WorkspaceContainer>> => {
    const acquired = await supervisor.acquire(slug);
    if (!acquired.ok) {
      return acquired;
    }
    supervisor.release(acquired.value.slug);
    if (!isWorkspaceHandle(acquired.value)) {
      return err(
        appError('invariant_violated', 'The supervisor returned a pool this root did not open', {
          slug,
        }),
      );
    }
    return ok(acquired.value);
  };
  const session = createSessionSupport({
    home: config.home,
    slots,
    sessionManager,
    services: async (slug) => {
      const workspace = await forWorkspace(slug);
      return workspace.ok ? ok(workspace.value.services) : workspace;
    },
  });

  let closing: Promise<Result<void>> | undefined;
  return Promise.resolve(
    ok({
      supervisor,
      sessionManager,
      session,
      actor: OWNER_ACTOR,
      logger,
      ids,
      slots,
      hooks: { hooks: addSupervisorHooks },
      forWorkspace,
      close(): Promise<Result<void>> {
        closing ??= supervisor.close();
        return closing;
      },
    }),
  );
}
