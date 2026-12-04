// SPDX-License-Identifier: Apache-2.0
// Ports for local health aggregation.

import type { Result } from '@ambrosio/kernel';

export type HealthCheckStatus = 'ok' | 'down';

export interface HealthCheck {
  readonly id: string;
  readonly label: string;
  readonly status: HealthCheckStatus;
  readonly detail: string;
}

export interface SchemaVersionProbeResult {
  readonly reachable: boolean;
  readonly matchesExpected: boolean;
  readonly detail: string;
}

export interface HealthProbes {
  databaseReachable(): Promise<Result<void>>;
  schemaVersion(expectedVersion: string): Promise<Result<SchemaVersionProbeResult>>;
  jobFailuresAndQueueDepth(): Promise<Result<HealthCheck>>;
  lastSweep(): Promise<Result<HealthCheck>>;
  dreamOutcome(): Promise<Result<HealthCheck>>;
  prSyncOutcome(): Promise<Result<HealthCheck>>;
  cursorCliPresent(): Promise<Result<HealthCheck>>;
  secretsPresentByName(): Promise<Result<HealthCheck>>;
}
