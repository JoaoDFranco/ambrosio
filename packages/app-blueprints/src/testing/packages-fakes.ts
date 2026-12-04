// SPDX-License-Identifier: Apache-2.0
// In-memory fakes for the package catalogue and skill quarantine gate ports.

import type {
  ApprovalConsumeRequest,
  ApprovalGate,
  ApprovalReceipt,
  Tx,
  UseCaseContext,
} from '@ambrosio/app-kit';
import { appError, err, hashPayload, ok, type Iso8601, type Result } from '@ambrosio/kernel';
import type { PackageFlavourOverlay, PackageManifestV2 } from '@ambrosio/schemas';

import type {
  FlavourRepository,
  InstallScriptRunner,
  PackageBundleIo,
  PackageFilter,
  PackageRepository,
  PackageRow,
} from '../ports/packages-v2.js';
import type {
  FlavourMergeProposals,
  ScanRepository,
  Tier1Scanner,
  Tier2Gate,
  Tier3Evaluator,
} from '../skill-quarantine-gate-service.js';

function versionParts(version: string): readonly number[] {
  return version.split('.').map((part) => Number(part));
}

function compareVersions(left: string, right: string): number {
  const a = versionParts(left);
  const b = versionParts(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const delta = (a[index] ?? 0) - (b[index] ?? 0);
    if (delta !== 0) {
      return delta;
    }
  }
  return 0;
}

export class InMemoryPackageRepository implements PackageRepository {
  readonly rows = new Map<string, PackageRow>();

  seed(row: PackageRow): void {
    this.rows.set(row.id, row);
  }

  byKey(key: string): readonly PackageRow[] {
    return [...this.rows.values()].filter((row) => row.key === key);
  }

  async upsert(tx: Tx, row: PackageRow): Promise<Result<void>> {
    void tx;
    const existing = [...this.rows.values()].find(
      (candidate) => candidate.key === row.key && candidate.version === row.version,
    );
    if (existing !== undefined) {
      this.rows.delete(existing.id);
      this.rows.set(existing.id, Object.freeze({ ...row, id: existing.id }));
    } else {
      this.rows.set(row.id, row);
    }
    return await Promise.resolve(ok(undefined));
  }

  async get(tx: Tx, key: string, version?: string): Promise<Result<PackageRow | null>> {
    void tx;
    const matches = this.byKey(key)
      .filter((row) => version === undefined || row.version === version)
      .sort((left, right) => compareVersions(right.version, left.version));
    return await Promise.resolve(ok(matches[0] ?? null));
  }

  async list(tx: Tx, filter: PackageFilter): Promise<Result<readonly PackageRow[]>> {
    void tx;
    const text = filter.text?.toLowerCase();
    const rows = [...this.rows.values()]
      .filter((row) => filter.category === undefined || row.manifest.category === filter.category)
      .filter(
        (row) =>
          filter.featureTag === undefined || row.manifest.featureTags.includes(filter.featureTag),
      )
      .filter(
        (row) => filter.repoTag === undefined || row.manifest.repoTags.includes(filter.repoTag),
      )
      .filter(
        (row) =>
          filter.quarantineStatus === undefined || row.quarantineStatus === filter.quarantineStatus,
      )
      .filter(
        (row) =>
          text === undefined ||
          row.key.toLowerCase().includes(text) ||
          row.manifest.description.toLowerCase().includes(text),
      )
      .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
    return await Promise.resolve(ok(rows));
  }

  async setStatus(
    tx: Tx,
    id: string,
    status: PackageRow['quarantineStatus'],
  ): Promise<Result<void>> {
    void tx;
    const row = this.rows.get(id);
    if (row === undefined) {
      return await Promise.resolve(err(appError('not_found', 'package not found')));
    }
    this.rows.set(id, Object.freeze({ ...row, quarantineStatus: status }));
    return await Promise.resolve(ok(undefined));
  }

  async setActivated(tx: Tx, id: string, activated: boolean): Promise<Result<void>> {
    void tx;
    const row = this.rows.get(id);
    if (row === undefined) {
      return await Promise.resolve(err(appError('not_found', 'package not found')));
    }
    this.rows.set(id, Object.freeze({ ...row, activated }));
    return await Promise.resolve(ok(undefined));
  }
}

export class InMemoryFlavourRepository implements FlavourRepository {
  readonly overlays = new Map<string, PackageFlavourOverlay>();

  async put(
    tx: Tx,
    row: { packageKey: string; overlay: PackageFlavourOverlay },
  ): Promise<Result<void>> {
    void tx;
    this.overlays.set(row.packageKey, row.overlay);
    return await Promise.resolve(ok(undefined));
  }

  async get(tx: Tx, packageKey: string): Promise<Result<PackageFlavourOverlay | null>> {
    void tx;
    return await Promise.resolve(ok(this.overlays.get(packageKey) ?? null));
  }
}

/** Keeps bundles by path; an export is readable by a later import of the same path. */
export class InMemoryBundleIo implements PackageBundleIo {
  readonly files = new Map<string, readonly unknown[]>();

  async read(input: { path: string }): Promise<Result<readonly unknown[]>> {
    const file = this.files.get(input.path);
    if (file === undefined) {
      return await Promise.resolve(err(appError('not_found', 'bundle not found')));
    }
    return await Promise.resolve(ok(file));
  }

  async write(input: {
    manifests: readonly PackageManifestV2[];
    out: string;
  }): Promise<Result<{ sha256: string }>> {
    this.files.set(input.out, input.manifests);
    return await Promise.resolve(ok({ sha256: hashPayload(input.manifests) }));
  }
}

export class RecordingInstaller implements InstallScriptRunner {
  readonly runs: { packageKey: string; scriptSha256: string }[] = [];
  exitCode = 0;

  async run(input: {
    packageKey: string;
    scriptSha256: string;
  }): Promise<Result<{ exitCode: number }>> {
    this.runs.push(input);
    return await Promise.resolve(ok({ exitCode: this.exitCode }));
  }
}

/** Approves one registered payload per token and consumes each token once. */
export class PackageActivationApprovalGate implements ApprovalGate {
  private readonly expected = new Map<string, string>();
  private readonly consumedIds = new Set<string>();
  readonly calls: ApprovalConsumeRequest[] = [];

  register(approvalId: string, payload: unknown): void {
    this.expected.set(approvalId, hashPayload(payload));
  }

  async consume(tx: Tx, request: ApprovalConsumeRequest): Promise<Result<ApprovalReceipt>> {
    void tx;
    this.calls.push(request);
    const id = request.approvalId;
    if (id === undefined) {
      return await Promise.resolve(err(appError('approval_required', 'approval id is required')));
    }
    if (this.consumedIds.has(id)) {
      return await Promise.resolve(
        err(appError('approval_used', 'approval token was already consumed')),
      );
    }
    const expected = this.expected.get(id);
    if (
      expected === undefined ||
      request.action !== 'package.activate' ||
      hashPayload(request.payload) !== expected
    ) {
      return await Promise.resolve(
        err(appError('approval_invalid', 'approval does not match the payload')),
      );
    }
    this.consumedIds.add(id);
    return await Promise.resolve(
      ok({ approvalId: id, payloadHash: expected, consumedAt: '2026-01-20T12:00:00.000Z' }),
    );
  }
}

type Scripted<T> = { value: T } | { error: ReturnType<typeof appError> };

function scripted<T>(outcome: Scripted<T>): Result<T> {
  return 'error' in outcome ? err(outcome.error) : ok(outcome.value);
}

export class ScriptedTier1Scanner implements Tier1Scanner {
  outcome: Scripted<{
    sarif: unknown;
    findings: readonly { ruleId: string; severity: 'critical' | 'high' | 'medium' | 'low' }[];
    declaredIntentMismatch: boolean;
  }> = { value: { sarif: { runs: [] }, findings: [], declaredIntentMismatch: false } };
  calls = 0;

  async scan(): ReturnType<Tier1Scanner['scan']> {
    this.calls += 1;
    return await Promise.resolve(scripted(this.outcome));
  }
}

export class ScriptedTier2Gate implements Tier2Gate {
  outcome: Scripted<{
    instructionTokens: number;
    nearest: { key: string; similarity: number } | null;
  }> = { value: { instructionTokens: 300, nearest: null } };
  calls = 0;

  async check(): ReturnType<Tier2Gate['check']> {
    this.calls += 1;
    return await Promise.resolve(scripted(this.outcome));
  }
}

export class ScriptedTier3Evaluator implements Tier3Evaluator {
  outcome: Scripted<{ skillLift: number; securityRegressions: number; passAt3: number }> = {
    value: { skillLift: 0.12, securityRegressions: 0, passAt3: 0.9 },
  };
  calls = 0;

  async evaluate(): ReturnType<Tier3Evaluator['evaluate']> {
    this.calls += 1;
    return await Promise.resolve(scripted(this.outcome));
  }
}

export class InMemoryScanRepository implements ScanRepository {
  readonly rows: {
    id: string;
    packageId: string;
    tier: 1 | 2 | 3;
    passed: boolean;
    report: unknown;
    at: Iso8601;
  }[] = [];

  async record(
    tx: Tx,
    row: {
      id: string;
      packageId: string;
      tier: 1 | 2 | 3;
      passed: boolean;
      report: unknown;
      at: Iso8601;
    },
  ): Promise<Result<void>> {
    void tx;
    this.rows.push(row);
    return await Promise.resolve(ok(undefined));
  }
}

export class RecordingFlavourMergeProposals implements FlavourMergeProposals {
  readonly proposals: { packageKey: string; nearestKey: string; similarity: number }[] = [];

  async proposeMergeOrFlavour(
    ctx: UseCaseContext,
    input: { packageKey: string; nearestKey: string; similarity: number },
  ): Promise<Result<{ proposalId: string }>> {
    void ctx;
    this.proposals.push(input);
    return await Promise.resolve(ok({ proposalId: `merge-proposal-${this.proposals.length}` }));
  }
}
