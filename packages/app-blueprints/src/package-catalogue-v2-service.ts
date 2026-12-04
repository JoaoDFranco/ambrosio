// SPDX-License-Identifier: Apache-2.0
// Package catalogue v2: manifest validation, non-mutating flavour overlays, listing with facets,
// bundle import and export, approval-gated activation and sidecar isolation.

import type { AppDeps, ApprovalGate, UseCaseContext } from '@ambrosio/app-kit';
import {
  applyFlavourOverlay,
  upgradeLegacyManifests,
  validatePackageV2,
  type FlavouredPackageView,
} from '@ambrosio/domain-blueprints';
import {
  appError,
  canonicalJson,
  err,
  ok,
  SECRET_PATTERNS,
  sha256Hex,
  type AppError,
  type Result,
} from '@ambrosio/kernel';
import {
  BlueprintManifest,
  PackageFlavourOverlaySchema,
  PackageManifestV2Schema,
  validate,
  type PackageCategory,
  type PackageFlavourOverlay,
  type PackageManifestV2,
} from '@ambrosio/schemas';

import type {
  FlavourRepository,
  InstallScriptRunner,
  PackageBundleIo,
  PackageFilter,
  PackageQuarantineStatus,
  PackageRepository,
  PackageRow,
} from './ports/packages-v2.js';
import type { ScanOutcome, SkillQuarantineGateService } from './skill-quarantine-gate-service.js';

export type PackageCatalogueV2Ports = {
  readonly packages: PackageRepository;
  readonly flavours: FlavourRepository;
  readonly bundles: PackageBundleIo;
  readonly installer: InstallScriptRunner;
  readonly approvals: ApprovalGate;
  readonly gate: SkillQuarantineGateService;
};

export type CatalogueCard = {
  readonly key: string;
  readonly version: string;
  readonly description: string;
  readonly category: PackageCategory;
  readonly featureTags: readonly string[];
  readonly repoTags: readonly string[];
  readonly quarantineStatus: PackageQuarantineStatus;
  readonly activated: boolean;
  readonly securityBadge: 'passed' | 'blocked' | 'pending';
  readonly liftBadge: 'evaluated' | 'unevaluated';
};

export type ImportRejection = {
  readonly index: number;
  readonly key: string | null;
  readonly message: string;
  readonly code: string;
};

export type ImportOutcome = {
  readonly staged: readonly string[];
  readonly rejected: readonly ImportRejection[];
};

export type PackageOutput = {
  readonly kind: 'raw_payload' | 'lesson';
  readonly content: string;
  /** True once the caller ran the redaction step on `content`. */
  readonly redacted: boolean;
};

export type AdmittedOutput = {
  readonly destination: 'brain' | 'discard';
  readonly content: string;
};

export type { FlavouredPackageView };

function keyOf(raw: unknown): string | null {
  if (typeof raw === 'object' && raw !== null) {
    const key = (raw as Record<string, unknown>)['key'];
    if (typeof key === 'string') {
      return key;
    }
    const metadata = (raw as Record<string, unknown>)['metadata'];
    if (typeof metadata === 'object' && metadata !== null) {
      const nested = (metadata as Record<string, unknown>)['key'];
      if (typeof nested === 'string') {
        return nested;
      }
    }
  }
  return null;
}

function installScriptHash(manifest: PackageManifestV2): string | null {
  if (manifest.installScript === undefined) {
    return null;
  }
  return sha256Hex(
    canonicalJson({
      installScript: manifest.installScript,
      contentHash: manifest.contentHash ?? null,
    }),
  );
}

function containsSecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) =>
    new RegExp(pattern.regex.source, pattern.regex.flags.replace('g', '')).test(text),
  );
}

function toCard(row: PackageRow): CatalogueCard {
  const manifest = row.manifest;
  return Object.freeze({
    key: row.key,
    version: row.version,
    description: manifest.description,
    category: manifest.category,
    featureTags: manifest.featureTags,
    repoTags: manifest.repoTags,
    quarantineStatus: row.quarantineStatus,
    activated: row.activated,
    securityBadge:
      row.quarantineStatus === 'verified'
        ? 'passed'
        : row.quarantineStatus === 'blocked'
          ? 'blocked'
          : 'pending',
    liftBadge: row.quarantineStatus === 'verified' ? 'evaluated' : 'unevaluated',
  });
}

/** Manages package manifests. Nothing here mounts a package that is not verified. */
export class PackageCatalogueV2Service {
  private readonly deps: AppDeps;
  private readonly ports: PackageCatalogueV2Ports;

  constructor(deps: AppDeps, ports: PackageCatalogueV2Ports) {
    this.deps = deps;
    this.ports = ports;
  }

  async list(
    ctx: UseCaseContext,
    filter: PackageFilter,
  ): Promise<Result<readonly CatalogueCard[], AppError>> {
    void ctx;
    const rows = await this.deps.uow.read((tx) => this.ports.packages.list(tx, filter));
    if (!rows.ok) {
      return err(rows.error);
    }
    return ok(Object.freeze(rows.value.map(toCard)));
  }

  async import(
    ctx: UseCaseContext,
    input: { path: string },
  ): Promise<Result<ImportOutcome, AppError>> {
    void ctx;
    const raws = await this.ports.bundles.read({ path: input.path });
    if (!raws.ok) {
      return err(raws.error);
    }
    const accepted: PackageManifestV2[] = [];
    const rejected: ImportRejection[] = [];
    for (const [index, raw] of raws.value.entries()) {
      const manifest = this.toManifest(raw);
      if (!manifest.ok) {
        rejected.push({
          index,
          key: keyOf(raw),
          message: manifest.error.message,
          code: manifest.error.code,
        });
        continue;
      }
      accepted.push(manifest.value);
    }
    const staged: string[] = [];
    if (accepted.length > 0) {
      const written = await this.deps.uow.run(async (tx) => {
        for (const manifest of accepted) {
          const row: PackageRow = Object.freeze({
            id: this.deps.ids.next(),
            key: manifest.key,
            version: manifest.version,
            manifest,
            quarantineStatus: 'quarantined',
            installScriptSha256: installScriptHash(manifest),
            activated: false,
            source: 'import',
          });
          const stored = await this.ports.packages.upsert(tx, row);
          if (!stored.ok) {
            return err(stored.error);
          }
          staged.push(manifest.key);
        }
        return ok(undefined);
      });
      if (!written.ok) {
        return err(written.error);
      }
    }
    return ok(Object.freeze({ staged: Object.freeze(staged), rejected: Object.freeze(rejected) }));
  }

  async export(
    ctx: UseCaseContext,
    input: { featureTag?: string; keys?: readonly string[]; out: string },
  ): Promise<Result<{ sha256: string }, AppError>> {
    void ctx;
    const rows = await this.deps.uow.read((tx) =>
      this.ports.packages.list(
        tx,
        input.featureTag === undefined ? {} : { featureTag: input.featureTag },
      ),
    );
    if (!rows.ok) {
      return err(rows.error);
    }
    const wanted = input.keys === undefined ? null : new Set(input.keys);
    const manifests = rows.value
      .filter((row) => wanted === null || wanted.has(row.key))
      .map((row) => row.manifest);
    if (manifests.length === 0) {
      return err(appError('not_found', 'no package matches the export selection'));
    }
    return await this.ports.bundles.write({ manifests, out: input.out });
  }

  async setFlavour(
    ctx: UseCaseContext,
    packageKey: string,
    overlay: PackageFlavourOverlay,
  ): Promise<Result<FlavouredPackageView, AppError>> {
    void ctx;
    const shape = validate(PackageFlavourOverlaySchema, overlay);
    if (!shape.ok) {
      return err(shape.error);
    }
    const loaded = await this.deps.uow.read((tx) => this.ports.packages.get(tx, packageKey));
    if (!loaded.ok) {
      return err(loaded.error);
    }
    if (loaded.value === null) {
      return err(appError('not_found', 'package not found', { key: packageKey }));
    }
    const view = applyFlavourOverlay(loaded.value.manifest, overlay);
    if (!view.ok) {
      return err(view.error);
    }
    const stored = await this.deps.uow.run((tx) =>
      this.ports.flavours.put(tx, { packageKey, overlay }),
    );
    if (!stored.ok) {
      return err(stored.error);
    }
    return ok(view.value);
  }

  async flavoured(
    ctx: UseCaseContext,
    packageKey: string,
  ): Promise<Result<FlavouredPackageView | null, AppError>> {
    void ctx;
    const loaded = await this.deps.uow.read(async (tx) => {
      const row = await this.ports.packages.get(tx, packageKey);
      if (!row.ok) {
        return err(row.error);
      }
      const overlay = await this.ports.flavours.get(tx, packageKey);
      if (!overlay.ok) {
        return err(overlay.error);
      }
      return ok({ row: row.value, overlay: overlay.value });
    });
    if (!loaded.ok) {
      return err(loaded.error);
    }
    if (loaded.value.row === null) {
      return err(appError('not_found', 'package not found', { key: packageKey }));
    }
    if (loaded.value.overlay === null) {
      return ok(null);
    }
    return applyFlavourOverlay(loaded.value.row.manifest, loaded.value.overlay);
  }

  async activate(
    ctx: UseCaseContext,
    packageKey: string,
    input: { approvalId?: string },
  ): Promise<Result<void, AppError>> {
    void ctx;
    const loaded = await this.deps.uow.read((tx) => this.ports.packages.get(tx, packageKey));
    if (!loaded.ok) {
      return err(loaded.error);
    }
    const row = loaded.value;
    if (row === null) {
      return err(appError('not_found', 'package not found', { key: packageKey }));
    }
    if (row.quarantineStatus !== 'verified') {
      return err(
        appError('forbidden', 'only a verified package can be activated', {
          reason: 'not_verified',
        }),
      );
    }
    if (row.installScriptSha256 !== null) {
      const scriptSha256 = row.installScriptSha256;
      const consumed = await this.deps.uow.run((tx) =>
        this.ports.approvals.consume(tx, {
          approvalId: input.approvalId,
          action: 'package.activate',
          payload: {
            packageKey: row.key,
            version: row.version,
            installScriptSha256: scriptSha256,
          },
        }),
      );
      if (!consumed.ok) {
        return err(consumed.error);
      }
      const ran = await this.ports.installer.run({ packageKey: row.key, scriptSha256 });
      if (!ran.ok) {
        return err(ran.error);
      }
      if (ran.value.exitCode !== 0) {
        return err(
          appError('external_failed', 'the install script failed', {
            exitCode: ran.value.exitCode,
          }),
        );
      }
    }
    return await this.deps.uow.run((tx) => this.ports.packages.setActivated(tx, row.id, true));
  }

  /** Runs the quarantine gate for a staged package. */
  scan(
    ctx: UseCaseContext,
    packageKey: string,
    tiers: 'all' | 'static_only' = 'all',
  ): Promise<Result<ScanOutcome, AppError>> {
    return this.ports.gate.scan(ctx, packageKey, { tiers });
  }

  async assertMountable(
    ctx: UseCaseContext,
    packageKey: string,
  ): Promise<Result<PackageRow, AppError>> {
    void ctx;
    const loaded = await this.deps.uow.read((tx) => this.ports.packages.get(tx, packageKey));
    if (!loaded.ok) {
      return err(loaded.error);
    }
    const row = loaded.value;
    if (row === null) {
      return err(appError('not_found', 'package not found', { key: packageKey }));
    }
    if (row.quarantineStatus !== 'verified' || !row.activated) {
      return err(
        appError('forbidden', 'the package is not verified and activated', {
          key: packageKey,
          status: row.quarantineStatus,
          activated: row.activated,
        }),
      );
    }
    return ok(row);
  }

  /**
   * Decides whether package output may be persisted. A sidecar package never routes a raw payload
   * onward; only a redacted lesson from a lessons-only package passes. Content is never logged.
   */
  async admitOutput(
    ctx: UseCaseContext,
    packageKey: string,
    output: PackageOutput,
  ): Promise<Result<AdmittedOutput, AppError>> {
    void ctx;
    const loaded = await this.deps.uow.read((tx) => this.ports.packages.get(tx, packageKey));
    if (!loaded.ok) {
      return err(loaded.error);
    }
    const row = loaded.value;
    if (row === null) {
      return err(appError('not_found', 'package not found', { key: packageKey }));
    }
    const manifest = row.manifest;
    if (manifest.brainIngest === 'none') {
      return ok({ destination: 'discard', content: '' });
    }
    if (manifest.storageScope === 'external_sidecar') {
      if (output.kind === 'raw_payload') {
        return err(
          appError('forbidden', 'a sidecar package never routes a raw payload onward', {
            key: packageKey,
            reason: 'sidecar_raw_payload',
          }),
        );
      }
      if (manifest.brainIngest !== 'lessons_only') {
        return err(
          appError('forbidden', 'a sidecar package may only share lessons', { key: packageKey }),
        );
      }
      if (!output.redacted || containsSecret(output.content)) {
        return err(
          appError('forbidden', 'a lesson must be redacted before it leaves the sidecar', {
            key: packageKey,
            reason: 'not_redacted',
          }),
        );
      }
    }
    return ok({ destination: 'brain', content: output.content });
  }

  private toManifest(raw: unknown): Result<PackageManifestV2, AppError> {
    let manifestResult: Result<PackageManifestV2, AppError>;
    if (validate(PackageManifestV2Schema, raw).ok) {
      manifestResult = validatePackageV2(raw as PackageManifestV2);
    } else {
      const legacy = validate(BlueprintManifest, raw);
      if (!legacy.ok) {
        return err(
          appError(
            'validation_failed',
            'the manifest is neither a v2 package nor a legacy blueprint',
          ),
        );
      }
      const upgraded = upgradeLegacyManifests({ blueprint: legacy.value });
      if (!upgraded.ok) {
        return err(upgraded.error);
      }
      manifestResult = validatePackageV2(upgraded.value.manifest);
    }
    if (!manifestResult.ok) {
      return manifestResult;
    }
    const manifest = manifestResult.value;
    if (
      manifest.installScript !== undefined &&
      (manifest.contentHash === undefined || manifest.contentHash.trim().length === 0)
    ) {
      return err(
        appError(
          'validation_failed',
          'a package with an install script must declare a content digest',
        ),
      );
    }
    return ok(manifest);
  }
}
