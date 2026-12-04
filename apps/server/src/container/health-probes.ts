// SPDX-License-Identifier: Apache-2.0
// Local health probes of one workspace: database, schema version, job outcomes, the Cursor CLI and
// which keychain entries exist (names only, never values).

import { checkSchemaVersion, pingDatabase } from '@ambrosio/adapters/postgres';
import type { SecretStore } from '@ambrosio/adapters/secrets';
import { TICKET_PROVIDER_SECRET_KEYS } from '@ambrosio/adapters/tickets';
import type { UnitOfWork } from '@ambrosio/app-kit';
import type {
  HealthCheck,
  HealthProbes,
  JobRepository,
  SchemaVersionProbeResult,
} from '@ambrosio/app-platform';
import { err, ok, type Result } from '@ambrosio/kernel';

import type { CursorCliProbe } from './slots.js';
import type { WorkspacePools } from './pools.js';

const REPORTED_SECRET_NAMES: readonly string[] = [
  'github.token',
  'slack.token',
  ...Object.values(TICKET_PROVIDER_SECRET_KEYS).flat(),
];

const PR_SYNC_KIND = 'prsync.poll';
const SWEEP_KIND = 'sweep.daily';
const DREAM_KIND_PREFIX = 'dream.';

export type HealthProbeDeps = {
  readonly pools: Pick<WorkspacePools, 'databases'>;
  readonly readUow: UnitOfWork;
  readonly jobs: JobRepository;
  readonly secrets: Pick<SecretStore, 'has'>;
  readonly cursorCliPresent: CursorCliProbe;
};

function check(
  id: string,
  label: string,
  status: HealthCheck['status'],
  detail: string,
): HealthCheck {
  return { id, label, status, detail };
}

export class WorkspaceHealthProbes implements HealthProbes {
  readonly #deps: HealthProbeDeps;

  constructor(deps: HealthProbeDeps) {
    this.#deps = deps;
  }

  databaseReachable(): Promise<Result<void>> {
    return pingDatabase(this.#deps.pools.databases.app);
  }

  async schemaVersion(expectedVersion: string): Promise<Result<SchemaVersionProbeResult>> {
    const status = await checkSchemaVersion(this.#deps.pools.databases.app, expectedVersion);
    if (status.ok) {
      return ok({
        reachable: true,
        matchesExpected: true,
        detail: `Schema ${status.value.version}`,
      });
    }
    if (status.error.code === 'schema_mismatch') {
      return ok({ reachable: true, matchesExpected: false, detail: status.error.message });
    }
    return ok({ reachable: false, matchesExpected: false, detail: status.error.message });
  }

  async jobFailuresAndQueueDepth(): Promise<Result<HealthCheck>> {
    const rows = await this.#deps.readUow.read((tx) =>
      this.#deps.jobs.listByStatuses(tx, ['queued', 'retry_wait', 'dead']),
    );
    const dead = rows.filter((row) => row.status === 'dead').length;
    const waiting = rows.length - dead;
    return ok(
      check(
        'jobs',
        'Job queue',
        dead > 0 ? 'down' : 'ok',
        `${waiting} waiting, ${dead} failed permanently`,
      ),
    );
  }

  lastSweep(): Promise<Result<HealthCheck>> {
    return this.#lastOutcome('sweep', 'Last code sweep', (kind) => kind === SWEEP_KIND);
  }

  dreamOutcome(): Promise<Result<HealthCheck>> {
    return this.#lastOutcome('dream', 'Dream cycle', (kind) => kind.startsWith(DREAM_KIND_PREFIX));
  }

  prSyncOutcome(): Promise<Result<HealthCheck>> {
    return this.#lastOutcome('pr_sync', 'PR sync', (kind) => kind === PR_SYNC_KIND);
  }

  async cursorCliPresent(): Promise<Result<HealthCheck>> {
    const present = await this.#deps.cursorCliPresent();
    return ok(
      check(
        'cursor_cli',
        'Cursor CLI',
        present ? 'ok' : 'down',
        present ? 'Cursor CLI found' : 'Cursor CLI not found on PATH',
      ),
    );
  }

  async secretsPresentByName(): Promise<Result<HealthCheck>> {
    const present: string[] = [];
    const absent: string[] = [];
    for (const name of REPORTED_SECRET_NAMES) {
      const has = await this.#deps.secrets.has(name);
      if (!has.ok) {
        return err(has.error);
      }
      (has.value ? present : absent).push(name);
    }
    return ok(
      check(
        'secrets',
        'Keychain secret names',
        'ok',
        `present: ${present.length === 0 ? 'none' : present.join(', ')}; absent: ${
          absent.length === 0 ? 'none' : absent.join(', ')
        }`,
      ),
    );
  }

  async #lastOutcome(
    id: string,
    label: string,
    matches: (kind: string) => boolean,
  ): Promise<Result<HealthCheck>> {
    const rows = await this.#deps.readUow.read((tx) =>
      this.#deps.jobs.listByStatuses(tx, ['succeeded', 'dead']),
    );
    const latest = rows
      .filter((row) => matches(row.kind))
      .sort((left, right) => right.runAt.getTime() - left.runAt.getTime())[0];
    if (latest === undefined) {
      return ok(check(id, label, 'ok', 'Has not run yet'));
    }
    return ok(
      check(
        id,
        label,
        latest.status === 'succeeded' ? 'ok' : 'down',
        latest.status === 'succeeded'
          ? `Last run succeeded at ${latest.runAt.toISOString()}`
          : `Last run failed at ${latest.runAt.toISOString()}`,
      ),
    );
  }
}
