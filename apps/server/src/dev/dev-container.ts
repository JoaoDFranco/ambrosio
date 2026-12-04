// SPDX-License-Identifier: Apache-2.0
// The offline dev and demo container. It is the production container with adapter overrides only:
// deterministic in-process tickets, GitHub, Slack and harnesses, an environment-backed secret
// store and a network that always refuses. No service is replaced, so the approval gate, the
// hash-bound tokens and the per-workspace isolation behave exactly as in production.

import { ensureWorkspaceRoot } from '@ambrosio/adapters/fs';
import { createWorkspaceSecretStore } from '@ambrosio/adapters/secrets';
import type { WorkspaceProvisioner } from '@ambrosio/app-platform';
import { workspaceDatabaseName } from '@ambrosio/domain-platform';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import type { WorkspaceSlug } from '@ambrosio/schemas';

import type { LoadedConfig } from '../config.js';
import {
  buildContainer,
  type AdapterOverrides,
  type Container,
  type ContainerOptions,
} from '../container.js';
import { DEFAULT_ADAPTER_FACTORIES } from '../container/adapter-set.js';
import { createStartupProbes } from '../container/startup-probes.js';
import { resolveSlots } from '../container/slots.js';

import { FakeGitHub } from './fake-github.js';
import { FakeHarnesses } from './fake-harnesses.js';
import { FakeSlack } from './fake-slack.js';
import { FakeTicketProviders } from './fake-ticket-providers.js';

export const DEV_ENV_FLAG = 'AMBROSIO_DEV';
export const OSS_DEMO_ENV_FLAG = 'AMBROSIO_OSS_DEMO';

/** Slack destinations the dev poster delivers to; everything else is refused. */
export const DEV_SLACK_ALLOWLIST: readonly string[] = ['#ambrosio-dev'];

type Environment = Readonly<Record<string, string | undefined>>;

function flagged(env: Environment, name: string): boolean {
  return env[name] === '1';
}

export function isDevMode(env: Environment): boolean {
  return flagged(env, DEV_ENV_FLAG);
}

export function isOssDemo(env: Environment): boolean {
  return flagged(env, OSS_DEMO_ENV_FLAG);
}

export const refuseNetwork: typeof fetch = () =>
  Promise.reject(new Error('Network access is disabled in the dev container'));

/** Creates the workspace directory; the database itself is prepared by the dev setup. */
class DevProvisioner implements WorkspaceProvisioner {
  private readonly home: string;
  private readonly checkSchema: (slug: string) => Promise<Result<unknown>>;

  constructor(home: string, checkSchema: (slug: string) => Promise<Result<unknown>>) {
    this.home = home;
    this.checkSchema = checkSchema;
  }

  async provision(slug: WorkspaceSlug): Promise<Result<{ database: string; root: string }>> {
    const root = await ensureWorkspaceRoot(this.home, slug);
    if (!root.ok) {
      return root;
    }
    return ok({ database: workspaceDatabaseName(slug), root: root.value });
  }

  async migrate(slug: WorkspaceSlug): Promise<Result<void>> {
    const checked = await this.checkSchema(slug);
    if (!checked.ok) {
      return err(
        appError(
          'precondition_failed',
          'The dev workspace database must exist and be migrated before it is registered',
          { slug },
          checked.error,
        ),
      );
    }
    return ok(undefined);
  }
}

export type DevAdapters = {
  readonly overrides: AdapterOverrides;
  /** The ticket registry each workspace was given, by slug. */
  readonly tickets: ReadonlyMap<string, FakeTicketProviders>;
  readonly github: FakeGitHub;
  readonly slack: FakeSlack;
  readonly harnesses: FakeHarnesses;
};

/** Builds the dev adapters; explicit `base` overrides win over every generated value. */
export function createDevAdapters(
  config: LoadedConfig,
  env: Environment,
  base: AdapterOverrides = {},
): DevAdapters {
  const slots = resolveSlots({ ...base, env });
  const tickets = new Map<string, FakeTicketProviders>();
  const github = new FakeGitHub(slots.clock);
  const slack = new FakeSlack(DEV_SLACK_ALLOWLIST);
  const harnesses = new FakeHarnesses(slots.clock);
  const probes = createStartupProbes(config, slots);
  const generated: AdapterOverrides = {
    env,
    secretStore: (slug, options) =>
      createWorkspaceSecretStore(slug, {
        ...options,
        devEnvFallback: true,
        readEnv: (key) => env[key],
        onDevEnvFallback: () => undefined,
      }),
    cursorCliPresent: () => Promise.resolve(true),
    fetch: refuseNetwork,
    provisioner: new DevProvisioner(config.home, (slug) => probes.checkSchemaVersion(slug)),
    adapters: {
      tickets: (context) => {
        const registry = new FakeTicketProviders(
          context.clock,
          DEFAULT_ADAPTER_FACTORIES.tickets(context),
        );
        tickets.set(context.slug, registry);
        return registry;
      },
      github: () => github,
      slack: () => slack,
      harnesses: () => harnesses.adapters,
    },
  };
  return { overrides: { ...generated, ...base }, tickets, github, slack, harnesses };
}

/** Builds the container with dev adapters; refuses to run unless a dev flag is set. */
export function buildDevContainer(
  config: LoadedConfig,
  env: Environment,
  overrides: AdapterOverrides = {},
  options: ContainerOptions = {},
): Promise<Result<Container>> {
  if (!isDevMode(env) && !isOssDemo(env)) {
    return Promise.resolve(
      err(
        appError(
          'precondition_failed',
          `The dev container needs ${DEV_ENV_FLAG}=1 or ${OSS_DEMO_ENV_FLAG}=1`,
        ),
      ),
    );
  }
  return buildContainer(
    config,
    createDevAdapters(config, env, overrides).overrides,
    options,
  );
}
