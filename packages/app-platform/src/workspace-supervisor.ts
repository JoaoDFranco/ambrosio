// SPDX-License-Identifier: Apache-2.0
// Workspace registry, pool lifecycle and idle hibernation; pools come from a factory port.

import type { AppDeps } from '@ambrosio/app-kit';
import {
  WORKSPACE_KEYCHAIN_PREFIX,
  detectRepoCollision,
  validateWorkspaceSlug,
  workspaceDatabaseName,
  workspaceRootPath,
} from '@ambrosio/domain-platform';
import { appError, err, isErr, ok, toIso, type Result } from '@ambrosio/kernel';
import type {
  WorkspaceRegistry,
  WorkspaceRegistryEntry,
  WorkspaceSlug,
  WorkspaceState,
} from '@ambrosio/schemas';

export const DEFAULT_MAX_ACTIVE_POOLS = 3;
export const POOL_IDLE_HIBERNATE_MS = 1_200_000;

export type WorkspaceRecord = WorkspaceRegistryEntry;

export type WorkspaceSummary = {
  readonly slug: WorkspaceSlug;
  readonly displayName: string;
  readonly state: WorkspaceState;
  readonly isDefault: boolean;
};

export type VersionedWorkspaceRegistry = {
  readonly registry: WorkspaceRegistry;
  readonly revision: number;
};

/** Registry file store; a write succeeds only when the stored revision matches `expectedRevision`. */
export interface WorkspaceRegistryStore {
  read(): Promise<Result<VersionedWorkspaceRegistry>>;
  write(next: WorkspaceRegistry, expectedRevision: number): Promise<Result<void>>;
}

export interface WorkspaceProvisioner {
  provision(slug: WorkspaceSlug): Promise<Result<{ database: string; root: string }>>;
  migrate(slug: WorkspaceSlug): Promise<Result<void>>;
}

export interface WorkspacePoolHandle {
  readonly slug: WorkspaceSlug;
  close(): Promise<Result<void>>;
}

export interface WorkspacePoolFactory {
  open(slug: WorkspaceSlug): Promise<Result<WorkspacePoolHandle>>;
}

export type SupervisorHooks = {
  onActivated?(handle: WorkspacePoolHandle): Promise<void>;
  onBeforeHibernate?(handle: WorkspacePoolHandle): Promise<void>;
};

interface SupervisorPorts {
  readonly registry: WorkspaceRegistryStore;
  readonly provisioner: WorkspaceProvisioner;
  readonly pools: WorkspacePoolFactory;
}

type SupervisorOptions = {
  readonly home: string;
  readonly maxActivePools?: number;
  readonly idleHibernateMs?: number;
};

type PoolEntry = {
  readonly handle: WorkspacePoolHandle;
  lastUsedMs: number;
  leases: number;
  closing: boolean;
};

export class WorkspaceSupervisor {
  private readonly deps: Pick<AppDeps, 'clock' | 'ids' | 'logger' | 'toggles'>;
  private readonly ports: SupervisorPorts;
  private readonly home: string;
  private readonly maxActivePools: number;
  private readonly idleHibernateMs: number;
  private readonly pools = new Map<WorkspaceSlug, PoolEntry>();
  private readonly opening = new Map<WorkspaceSlug, Promise<Result<PoolEntry>>>();
  private lifecycle: Promise<unknown> = Promise.resolve();
  private currentHooks: SupervisorHooks = {};

  constructor(
    deps: Pick<AppDeps, 'clock' | 'ids' | 'logger' | 'toggles'>,
    ports: SupervisorPorts,
    options: SupervisorOptions,
  ) {
    this.deps = deps;
    this.ports = ports;
    this.home = options.home;
    this.maxActivePools = options.maxActivePools ?? DEFAULT_MAX_ACTIVE_POOLS;
    this.idleHibernateMs = options.idleHibernateMs ?? POOL_IDLE_HIBERNATE_MS;
  }

  hooks(h: SupervisorHooks): void {
    this.currentHooks = h;
  }

  async init(input: {
    slug: string;
    displayName: string;
    gitEmail?: string;
  }): Promise<Result<WorkspaceRecord>> {
    const slug = validateWorkspaceSlug(input.slug);
    if (isErr(slug)) {
      return slug;
    }
    const snapshot = await this.ports.registry.read();
    if (isErr(snapshot)) {
      return snapshot;
    }
    const { registry, revision } = snapshot.value;
    if (registry.workspaces.some((entry) => entry.slug === slug.value)) {
      return err(
        appError('conflict', 'A workspace with this slug already exists.', { slug: slug.value }),
      );
    }
    const provisioned = await this.ports.provisioner.provision(slug.value);
    if (isErr(provisioned)) {
      return provisioned;
    }
    const migrated = await this.ports.provisioner.migrate(slug.value);
    if (isErr(migrated)) {
      return migrated;
    }
    const record: WorkspaceRecord = {
      slug: slug.value,
      displayName: input.displayName,
      root: workspaceRootPath(this.home, slug.value),
      databaseName: workspaceDatabaseName(slug.value),
      keychainPrefix: `${WORKSPACE_KEYCHAIN_PREFIX}.${slug.value}`,
      ...(input.gitEmail === undefined ? {} : { gitIdentity: { email: input.gitEmail } }),
      repoRealpaths: [],
      state: 'hibernated',
      createdAt: toIso(this.deps.clock.now()),
    };
    const written = await this.ports.registry.write(
      {
        version: 1,
        defaultSlug: registry.defaultSlug ?? slug.value,
        workspaces: [...registry.workspaces, record],
      },
      revision,
    );
    if (isErr(written)) {
      return written;
    }
    return ok(record);
  }

  async list(): Promise<Result<readonly WorkspaceSummary[]>> {
    const snapshot = await this.ports.registry.read();
    if (isErr(snapshot)) {
      return snapshot;
    }
    const { registry } = snapshot.value;
    return ok(
      registry.workspaces.map((entry) => ({
        slug: entry.slug,
        displayName: entry.displayName,
        state:
          entry.state === 'archived'
            ? entry.state
            : this.pools.has(entry.slug)
              ? 'active'
              : 'hibernated',
        isDefault: registry.defaultSlug === entry.slug,
      })),
    );
  }

  async defaultSlug(): Promise<Result<WorkspaceSlug>> {
    const snapshot = await this.ports.registry.read();
    if (isErr(snapshot)) {
      return snapshot;
    }
    const slug = snapshot.value.registry.defaultSlug;
    if (slug === null) {
      return err(appError('not_found', 'No workspace has been created yet.'));
    }
    return ok(slug);
  }

  async get(rawSlug: string): Promise<Result<WorkspaceRecord>> {
    const slug = validateWorkspaceSlug(rawSlug);
    if (isErr(slug)) {
      return slug;
    }
    const snapshot = await this.ports.registry.read();
    if (isErr(snapshot)) {
      return snapshot;
    }
    const entry = snapshot.value.registry.workspaces.find(
      (candidate) => candidate.slug === slug.value,
    );
    if (entry === undefined) {
      return err(appError('not_found', 'Workspace not found.', { slug: slug.value }));
    }
    return ok(entry);
  }

  /** Whether the workspace currently holds open pools. */
  isActive(slug: WorkspaceSlug): boolean {
    const entry = this.pools.get(slug);
    return entry !== undefined && !entry.closing;
  }

  async update(
    rawSlug: string,
    patch: { displayName?: string; gitEmail?: string },
  ): Promise<Result<WorkspaceRecord>> {
    const slug = validateWorkspaceSlug(rawSlug);
    if (isErr(slug)) {
      return slug;
    }
    const snapshot = await this.ports.registry.read();
    if (isErr(snapshot)) {
      return snapshot;
    }
    const { registry, revision } = snapshot.value;
    const current = registry.workspaces.find((candidate) => candidate.slug === slug.value);
    if (current === undefined) {
      return err(appError('not_found', 'Workspace not found.', { slug: slug.value }));
    }
    const { gitIdentity: previousIdentity, ...rest } = current;
    const nextIdentity =
      patch.gitEmail === undefined
        ? previousIdentity
        : { ...previousIdentity, email: patch.gitEmail };
    const updated: WorkspaceRecord = {
      ...rest,
      displayName: patch.displayName ?? current.displayName,
      ...(nextIdentity === undefined ? {} : { gitIdentity: nextIdentity }),
    };
    const written = await this.ports.registry.write(
      {
        ...registry,
        workspaces: registry.workspaces.map((candidate) =>
          candidate.slug === slug.value ? updated : candidate,
        ),
      },
      revision,
    );
    if (isErr(written)) {
      return written;
    }
    return ok(updated);
  }

  /** Marks a registered workspace as the default and wakes it when it is hibernated. */
  async setDefault(rawSlug: string): Promise<Result<void>> {
    const slug = validateWorkspaceSlug(rawSlug);
    if (isErr(slug)) {
      return slug;
    }
    const snapshot = await this.ports.registry.read();
    if (isErr(snapshot)) {
      return snapshot;
    }
    const { registry, revision } = snapshot.value;
    const entry = registry.workspaces.find((candidate) => candidate.slug === slug.value);
    if (entry === undefined) {
      return err(appError('not_found', 'Workspace not found.', { slug: slug.value }));
    }
    if (entry.state === 'archived') {
      return err(appError('precondition_failed', 'Workspace is archived.', { slug: slug.value }));
    }
    const woken = await this.acquire(slug.value);
    if (isErr(woken)) {
      return woken;
    }
    this.release(slug.value);
    if (registry.defaultSlug === slug.value) {
      return ok(undefined);
    }
    return this.ports.registry.write({ ...registry, defaultSlug: slug.value }, revision);
  }

  /** Closes the workspace pools when no request holds a lease on them. */
  async hibernateWorkspace(rawSlug: string): Promise<Result<void>> {
    const slug = validateWorkspaceSlug(rawSlug);
    if (isErr(slug)) {
      return slug;
    }
    const known = await this.get(slug.value);
    if (isErr(known)) {
      return known;
    }
    const outcome = await this.enqueue(() => this.hibernate(slug.value));
    if (isErr(outcome)) {
      return outcome;
    }
    if (this.pools.has(slug.value)) {
      return err(
        appError('conflict', 'The workspace is in use and cannot hibernate now.', {
          slug: slug.value,
        }),
      );
    }
    return ok(undefined);
  }

  async acquire(rawSlug: string): Promise<Result<WorkspacePoolHandle>> {
    const slug = validateWorkspaceSlug(rawSlug);
    if (isErr(slug)) {
      return slug;
    }
    const existing = this.pools.get(slug.value);
    if (existing !== undefined && !existing.closing) {
      return ok(this.lease(existing));
    }
    const pending = this.opening.get(slug.value);
    if (pending !== undefined) {
      const shared = await pending;
      return shared.ok ? ok(this.lease(shared.value)) : shared;
    }
    const started = this.enqueue(() => this.activate(slug.value));
    this.opening.set(slug.value, started);
    const outcome = await started;
    this.opening.delete(slug.value);
    return outcome.ok ? ok(this.lease(outcome.value)) : outcome;
  }

  touch(slug: WorkspaceSlug): void {
    const entry = this.pools.get(slug);
    if (entry !== undefined) {
      entry.lastUsedMs = this.deps.clock.now().getTime();
    }
  }

  release(slug: WorkspaceSlug): void {
    const entry = this.pools.get(slug);
    if (entry !== undefined) {
      entry.leases = Math.max(0, entry.leases - 1);
      entry.lastUsedMs = this.deps.clock.now().getTime();
    }
  }

  async sweepIdle(): Promise<Result<readonly WorkspaceSlug[]>> {
    const nowMs = this.deps.clock.now().getTime();
    const idle = [...this.pools.entries()]
      .filter(([, entry]) => entry.leases === 0 && nowMs - entry.lastUsedMs >= this.idleHibernateMs)
      .map(([slug]) => slug);
    const closed: WorkspaceSlug[] = [];
    for (const slug of idle) {
      const hibernated = await this.enqueue(() => this.hibernate(slug));
      if (isErr(hibernated)) {
        return hibernated;
      }
      if (!this.pools.has(slug)) {
        closed.push(slug);
      }
    }
    return ok(closed);
  }

  async registerRepo(input: {
    slug: WorkspaceSlug;
    realpath: string;
    remote?: string;
  }): Promise<Result<void>> {
    const snapshot = await this.ports.registry.read();
    if (isErr(snapshot)) {
      return snapshot;
    }
    const { registry, revision } = snapshot.value;
    const entry = registry.workspaces.find((candidate) => candidate.slug === input.slug);
    if (entry === undefined) {
      return err(appError('not_found', 'Workspace not found.', { slug: input.slug }));
    }
    const collision = detectRepoCollision(registry, input.slug, input.realpath);
    if (isErr(collision)) {
      return collision;
    }
    if (entry.repoRealpaths.includes(input.realpath)) {
      return ok(undefined);
    }
    const workspaces = registry.workspaces.map((candidate) =>
      candidate.slug === input.slug
        ? { ...candidate, repoRealpaths: [...candidate.repoRealpaths, input.realpath] }
        : candidate,
    );
    return this.ports.registry.write({ ...registry, workspaces }, revision);
  }

  async close(): Promise<Result<void>> {
    let failure: Result<void> = ok(undefined);
    for (const slug of [...this.pools.keys()]) {
      const closed = await this.enqueue(() => this.hibernate(slug, true));
      if (isErr(closed) && failure.ok) {
        failure = closed;
      }
    }
    return failure;
  }

  private lease(entry: PoolEntry): WorkspacePoolHandle {
    entry.leases += 1;
    entry.lastUsedMs = this.deps.clock.now().getTime();
    return entry.handle;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.lifecycle.then(task, task);
    this.lifecycle = next.catch(() => undefined);
    return next;
  }

  private async activate(slug: WorkspaceSlug): Promise<Result<PoolEntry>> {
    const already = this.pools.get(slug);
    if (already !== undefined && !already.closing) {
      return ok(already);
    }
    const snapshot = await this.ports.registry.read();
    if (isErr(snapshot)) {
      return snapshot;
    }
    const entry = snapshot.value.registry.workspaces.find((candidate) => candidate.slug === slug);
    if (entry === undefined) {
      return err(appError('not_found', 'Workspace not found.', { slug }));
    }
    if (entry.state === 'archived') {
      return err(appError('precondition_failed', 'Workspace is archived.', { slug }));
    }

    const room = await this.makeRoom();
    if (isErr(room)) {
      return room;
    }
    const opened = await this.ports.pools.open(slug);
    if (isErr(opened)) {
      return opened;
    }
    if (opened.value.slug !== slug) {
      return err(
        appError('workspace_mismatch', 'The pool factory returned a pool for another workspace.', {
          requested: slug,
          received: opened.value.slug,
        }),
      );
    }
    const pool: PoolEntry = {
      handle: opened.value,
      lastUsedMs: this.deps.clock.now().getTime(),
      leases: 0,
      closing: false,
    };
    this.pools.set(slug, pool);
    await this.currentHooks.onActivated?.(opened.value);
    return ok(pool);
  }

  private async makeRoom(): Promise<Result<void>> {
    if (!this.deps.toggles.isOn('supervisor.concurrentWorkspaces')) {
      for (const slug of [...this.pools.keys()]) {
        const closed = await this.hibernate(slug);
        if (isErr(closed)) {
          return closed;
        }
        if (this.pools.has(slug)) {
          return err(
            appError('unavailable', 'Another workspace pool is still in use.', {
              reason: 'pool_in_use',
              slug,
            }),
          );
        }
      }
      return ok(undefined);
    }
    while (this.pools.size >= this.maxActivePools) {
      const victim = [...this.pools.entries()]
        .filter(([, entry]) => entry.leases === 0)
        .sort((a, b) => a[1].lastUsedMs - b[1].lastUsedMs)[0];
      if (victim === undefined) {
        return err(
          appError('unavailable', 'Every active workspace pool is in use.', {
            reason: 'max_active_pools',
            maxActivePools: this.maxActivePools,
          }),
        );
      }
      const closed = await this.hibernate(victim[0]);
      if (isErr(closed)) {
        return closed;
      }
    }
    return ok(undefined);
  }

  private async hibernate(slug: WorkspaceSlug, force = false): Promise<Result<void>> {
    const entry = this.pools.get(slug);
    if (entry === undefined || entry.closing) {
      return ok(undefined);
    }
    if (!force && entry.leases > 0) {
      return ok(undefined);
    }
    entry.closing = true;
    await this.currentHooks.onBeforeHibernate?.(entry.handle);
    if (!force && entry.leases > 0) {
      entry.closing = false;
      return ok(undefined);
    }
    const closed = await entry.handle.close();
    if (isErr(closed)) {
      entry.closing = false;
      this.deps.logger.warn('workspace pool failed to close', { slug });
      return closed;
    }
    this.pools.delete(slug);
    return ok(undefined);
  }
}
