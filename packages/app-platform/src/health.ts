// SPDX-License-Identifier: Apache-2.0
// Local health checks aggregated for status surfaces.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import type { Result } from '@ambrosio/kernel';
import { ok } from '@ambrosio/kernel';

import type { HealthCheck, HealthProbes } from './ports/health';

/**
 * Default chosen: five second wall-clock budget per probe.
 *
 * Every probe runs within this wall-clock budget; overruns fail closed as {@code down} for that probe.
 */
export const HEALTH_CHECK_TIMEOUT_MS = 5_000;

/** When any of these probes is {@code down}, the overall status is {@code down}. */
export const CRITICAL_HEALTH_CHECK_IDS: readonly string[] = ['database', 'schema_version'];

export type OverallHealthStatus = 'ok' | 'degraded' | 'down';

export interface HealthReport {
  readonly status: OverallHealthStatus;
  readonly checks: readonly HealthCheck[];
}

export class HealthService {
  private readonly probes: HealthProbes;
  private readonly expectedSchemaVersion: string;
  private readonly probeTimeoutMs: number;

  constructor(
    deps: AppDeps,
    ports: {
      readonly probes: HealthProbes;
      readonly expectedSchemaVersion: string;
      readonly probeTimeoutMs?: number;
    },
  ) {
    void deps;
    this.probes = ports.probes;
    this.expectedSchemaVersion = ports.expectedSchemaVersion;
    this.probeTimeoutMs = ports.probeTimeoutMs ?? HEALTH_CHECK_TIMEOUT_MS;
  }

  async check(ctx: UseCaseContext): Promise<HealthReport> {
    void ctx;
    const probeRuns: readonly {
      readonly id: string;
      readonly label: string;
      readonly run: () => Promise<Result<HealthCheck>>;
    }[] = [
      {
        id: 'database',
        label: 'Database reachable',
        run: async () => {
          const r = await this.probes.databaseReachable();
          if (!r.ok) {
            return ok(downCheck('database', 'Database reachable', r.error.message));
          }
          return ok(okCheck('database', 'Database reachable'));
        },
      },
      {
        id: 'schema_version',
        label: 'Schema version',
        run: async () => {
          const r = await this.probes.schemaVersion(this.expectedSchemaVersion);
          if (!r.ok) {
            return ok(downCheck('schema_version', 'Schema version', r.error.message));
          }
          const v = r.value;
          if (!v.reachable) {
            return ok(downCheck('schema_version', 'Schema version', v.detail));
          }
          if (!v.matchesExpected) {
            return ok(downCheck('schema_version', 'Schema version', v.detail));
          }
          return ok(okCheck('schema_version', 'Schema version'));
        },
      },
      {
        id: 'jobs',
        label: 'Job queue',
        run: () => this.probes.jobFailuresAndQueueDepth(),
      },
      {
        id: 'sweep',
        label: 'Last code sweep',
        run: () => this.probes.lastSweep(),
      },
      {
        id: 'dream',
        label: 'Dream cycle',
        run: () => this.probes.dreamOutcome(),
      },
      {
        id: 'pr_sync',
        label: 'PR sync',
        run: () => this.probes.prSyncOutcome(),
      },
      {
        id: 'cursor_cli',
        label: 'Cursor CLI',
        run: () => this.probes.cursorCliPresent(),
      },
      {
        id: 'secrets',
        label: 'Keychain secret names',
        run: () => this.probes.secretsPresentByName(),
      },
    ];

    const checks: HealthCheck[] = [];
    for (const def of probeRuns) {
      const checkResult = await withTimeout(def.run, def.id, def.label, this.probeTimeoutMs);
      checks.push(checkResult);
    }

    const criticalDown = checks.some(
      (c) => c.status === 'down' && CRITICAL_HEALTH_CHECK_IDS.includes(c.id),
    );
    const anyDown = checks.some((c) => c.status === 'down');
    let status: OverallHealthStatus = 'ok';
    if (criticalDown) {
      status = 'down';
    } else if (anyDown) {
      status = 'degraded';
    }

    return { status, checks };
  }
}

function okCheck(id: string, label: string): HealthCheck {
  return { id, label, status: 'ok', detail: 'ok' };
}

function downCheck(id: string, label: string, detail: string): HealthCheck {
  return { id, label, status: 'down', detail: redactSecretMentions(detail) };
}

function redactSecretMentions(message: string): string {
  let out = message;
  out = out.replace(/sk-[A-Za-z0-9]+/g, '[redacted]');
  out = out.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
  return out;
}

async function withTimeout(
  fn: () => Promise<Result<HealthCheck>>,
  id: string,
  label: string,
  ms: number,
): Promise<HealthCheck> {
  return new Promise((resolve) => {
    const handle = setTimeout(() => {
      resolve(downCheck(id, label, 'timeout'));
    }, ms);
    void (async () => {
      try {
        const r = await fn();
        clearTimeout(handle);
        if (!r.ok) {
          resolve(downCheck(id, label, r.error.message));
        } else {
          resolve(r.value);
        }
      } catch (error) {
        clearTimeout(handle);
        const message = error instanceof Error ? error.message : String(error);
        resolve(downCheck(id, label, message));
      }
    })();
  });
}
