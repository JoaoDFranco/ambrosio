// SPDX-License-Identifier: Apache-2.0
// Application service for workspace configuration packs.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  appError,
  canonicalJson,
  err,
  ok,
  sha256Hex,
  type AppError,
  type Result,
} from '@ambrosio/kernel';
import type { Layer, PackManifest } from '@ambrosio/schemas';
import { LOCKED_POLICY_KEYS } from '@ambrosio/schemas';

import { checkPackCompat, type InstalledPack } from '@ambrosio/domain-packs';
import { explainEffective, type ProvenanceEntry } from '@ambrosio/domain-packs';
import { lintPacks } from '@ambrosio/domain-packs';
import { layerRank, type LayerInput } from '@ambrosio/domain-packs';
import type { LockedKeyViolation } from '@ambrosio/domain-packs';
import { mergeLayers, type MergeResult, type ProvenanceTrace } from '@ambrosio/domain-packs';
import {
  validatePackManifest,
  type LoadedPack,
  type LoadedPackFile,
  type LintReport,
} from '@ambrosio/domain-packs';

import type { PackInstallInsert, PacksPorts, WorkspacePackLoad } from './ports/packs';

export type LoadLayersResult = {
  readonly merge: MergeResult;
  readonly layerInputs: readonly LayerInput[];
  readonly excluded: readonly PackExclusion[];
  readonly hookStrippedPacks: readonly {
    readonly packId: string;
    readonly removedPaths: readonly string[];
  }[];
};

export type PackExclusion = {
  readonly packId: string;
  readonly layer: Layer;
  readonly reasons: readonly string[];
};

/** Lint findings plus the packs that never reached the linter; any exclusion counts as an error. */
export type PackLintReport = LintReport & {
  readonly excluded: readonly PackExclusion[];
};

export type PackInstallSource = {
  readonly manifestRaw: unknown;
  readonly files: readonly LoadedPackFile[];
  readonly declaredHash: string;
  readonly source: string;
};

const HOOK_PATH_MARKERS = ['/hooks/', '/scripts/', 'hooks/', 'scripts/'] as const;

const SYNTHETIC_POLICY_PACK_ID = 'ambrosio:locked-policies';

/** Implicit core locks and values for policy switches that must stay true globally. */
const SYNTHETIC_CORE_POLICY_INPUT: LayerInput = {
  layer: 'core',
  packId: SYNTHETIC_POLICY_PACK_ID,
  lockedKeys: [...LOCKED_POLICY_KEYS],
  config: {
    policies: {
      externalWrites: { requireApproval: true },
      classification: { blockRestricted: true },
      gates: { preventRemoval: true },
    },
  },
};

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readEffectivePath(root: unknown, segments: readonly string[]): unknown {
  let current: unknown = root;
  for (const segment of segments) {
    if (!isPlainRecord(current) || !Object.hasOwn(current, segment)) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

/** The value a layer writes at `segments`, including a non-object that replaces an ancestor. */
function contributionAt(
  config: unknown,
  segments: readonly string[],
): { readonly touches: boolean; readonly value: unknown } {
  let current: unknown = config;
  for (const segment of segments) {
    if (!isPlainRecord(current)) {
      return { touches: current !== config && current !== undefined, value: current };
    }
    if (!Object.hasOwn(current, segment)) {
      return { touches: false, value: undefined };
    }
    current = current[segment];
  }
  return { touches: current !== undefined, value: current };
}

function withTrueAt(root: unknown, segments: readonly string[]): unknown {
  const [head, ...rest] = segments;
  if (head === undefined) {
    return true;
  }
  const base = isPlainRecord(root) ? root : {};
  const child = Object.hasOwn(base, head) ? base[head] : undefined;
  return Object.freeze({ ...base, [head]: withTrueAt(child, rest) });
}

/**
 * Locks only bind layers after the declaring one, so a core pack could still weaken the
 * always-true policy switches. They are pinned to true here whatever layer tried to change them.
 */
function enforceAlwaysTruePolicies(merge: MergeResult, inputs: readonly LayerInput[]): MergeResult {
  const ordered = inputs
    .map((input, index) => ({ input, index }))
    .sort(
      (left, right) =>
        layerRank(left.input.layer) - layerRank(right.input.layer) || left.index - right.index,
    )
    .map((entry) => entry.input);
  let effective: unknown = merge.effective;
  const violations: LockedKeyViolation[] = [...merge.violations];
  const trace = Object.assign(Object.create(null) as Record<string, ProvenanceTrace>, merge.trace);
  let changed = false;

  for (const path of LOCKED_POLICY_KEYS) {
    const segments = path.split('.');
    if (readEffectivePath(effective, segments) === true) {
      continue;
    }
    changed = true;
    let culprit: { readonly input: LayerInput; readonly value: unknown } | undefined;
    for (const input of ordered) {
      const contribution = contributionAt(input.config, segments);
      if (contribution.touches) {
        culprit = { input, value: contribution.value };
      }
    }
    violations.push(
      Object.freeze({
        path,
        layer: culprit?.input.layer ?? 'core',
        packId: culprit?.input.packId ?? SYNTHETIC_POLICY_PACK_ID,
        attemptedValue: culprit?.value,
      }),
    );
    effective = withTrueAt(effective, segments);
    const previous = trace[path];
    trace[path] = Object.freeze({
      value: true,
      setBy: Object.freeze({ layer: 'core', packId: SYNTHETIC_POLICY_PACK_ID }),
      overridden: Object.freeze(
        previous === undefined
          ? []
          : [
              ...previous.overridden,
              Object.freeze({
                layer: previous.setBy.layer,
                packId: previous.setBy.packId,
                value: previous.value,
              }),
            ],
      ),
      locked: true,
    });
  }

  if (!changed) {
    return merge;
  }
  return {
    effective: effective as Readonly<unknown>,
    violations: Object.freeze(violations),
    trace: Object.freeze(trace),
  };
}

function packContentHash(manifestRaw: unknown, files: readonly LoadedPackFile[]): string {
  return `sha256:${sha256Hex(canonicalJson({ manifest: manifestRaw, files }))}`;
}

function isHookOrScriptPath(path: string): boolean {
  const normalized = path.replace(/\\/g, '/');
  for (const marker of HOOK_PATH_MARKERS) {
    if (normalized.includes(marker)) {
      return true;
    }
  }
  return false;
}

function sortWorkspaceLoads(loads: readonly WorkspacePackLoad[]): WorkspacePackLoad[] {
  const layerOrder: Readonly<Record<Layer, number>> = {
    core: 0,
    org: 1,
    brain: 2,
    project: 3,
    personal: 4,
    run: 5,
  };
  return [...loads].sort((left, right) => {
    const lr = layerOrder[left.layer];
    const rr = layerOrder[right.layer];
    if (lr !== rr) {
      return lr - rr;
    }
    return left.declaredContentHash.localeCompare(right.declaredContentHash);
  });
}

function installedFromValidManifests(manifests: readonly PackManifest[]): readonly InstalledPack[] {
  return Object.freeze(
    manifests.map((manifest) => ({
      id: manifest.metadata.id,
      version: manifest.metadata.version,
    })),
  );
}

export class PacksService {
  private readonly deps: AppDeps;
  private readonly ports: PacksPorts;
  private lastLoad: { readonly workspaceId: string; readonly result: LoadLayersResult } | undefined;

  constructor(deps: AppDeps, ports: PacksPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async loadLayers(ctx: UseCaseContext): Promise<Result<LoadLayersResult, AppError>> {
    const loads = await this.ports.packs.loadWorkspacePacks(ctx);
    if (!loads.ok) {
      return loads;
    }
    const ordered = sortWorkspaceLoads(loads.value);
    const validManifests: PackManifest[] = [];
    const exclusions: PackExclusion[] = [];
    const layerInputs: LayerInput[] = [{ ...SYNTHETIC_CORE_POLICY_INPUT }];
    const hookStripped: { packId: string; removedPaths: string[] }[] = [];

    for (const load of ordered) {
      const manifestResult = validatePackManifest(load.manifestRaw);
      if (!manifestResult.ok) {
        exclusions.push({
          packId: '(invalid manifest)',
          layer: load.layer,
          reasons: [manifestResult.error.message],
        });
        continue;
      }
      const manifest = manifestResult.value;
      const packId = manifest.metadata.id;
      if (manifest.spec.layer !== load.layer) {
        exclusions.push({
          packId,
          layer: load.layer,
          reasons: [
            `Manifest declares layer '${manifest.spec.layer}' but the workspace loads this pack in '${load.layer}'`,
          ],
        });
        continue;
      }
      const compatIssues = checkPackCompat(
        manifest,
        this.ports.coreVersion,
        installedFromValidManifests(validManifests),
      );
      const blockingCompat = compatIssues.filter(
        (issue) => issue.rule === 'incompatible-core' || issue.rule === 'unresolved-dependency',
      );
      if (blockingCompat.length > 0) {
        exclusions.push({
          packId,
          layer: load.layer,
          reasons: blockingCompat.map((issue) => issue.message),
        });
        continue;
      }

      const computedHash = packContentHash(load.manifestRaw, load.files);
      const installRow = await this.ports.installs.findByPackAndVersion(
        ctx.workspaceId,
        packId,
        manifest.metadata.version,
      );
      if (!installRow.ok) {
        return installRow;
      }
      const trustedForThisHash =
        installRow.value !== null &&
        installRow.value.trusted === true &&
        installRow.value.contentHash === computedHash;

      const filteredFiles: LoadedPackFile[] = [];
      const removed: string[] = [];
      if (!trustedForThisHash) {
        for (const file of load.files) {
          if (isHookOrScriptPath(file.path)) {
            removed.push(file.path);
            continue;
          }
          filteredFiles.push(file);
        }
        if (removed.length > 0) {
          hookStripped.push({ packId, removedPaths: [...removed] });
        }
      } else {
        filteredFiles.push(...load.files);
      }

      if (filteredFiles.length === 0) {
        exclusions.push({
          packId,
          layer: load.layer,
          reasons: ['No configuration files remain after stripping hooks from an untrusted pack'],
        });
        continue;
      }

      validManifests.push(manifest);
      let fileIndex = 0;
      for (const file of filteredFiles) {
        layerInputs.push({
          layer: load.layer,
          packId,
          file: file.path,
          lockedKeys: fileIndex === 0 ? manifest.spec.locked : undefined,
          config: file.data,
        });
        fileIndex += 1;
      }
    }

    const merged = mergeLayers(layerInputs);
    if (!merged.ok) {
      return merged;
    }

    const result: LoadLayersResult = {
      merge: enforceAlwaysTruePolicies(merged.value, layerInputs),
      layerInputs: Object.freeze([...layerInputs]),
      excluded: Object.freeze([...exclusions]),
      hookStrippedPacks: Object.freeze([...hookStripped]),
    };
    this.lastLoad = { workspaceId: ctx.workspaceId, result };
    return ok(result);
  }

  async effectiveConfig(ctx: UseCaseContext): Promise<Result<unknown, AppError>> {
    const loaded = await this.loadLayers(ctx);
    if (!loaded.ok) {
      return loaded;
    }
    return ok(loaded.value.merge.effective);
  }

  async explain(
    ctx: UseCaseContext,
    pathPrefix?: string,
  ): Promise<Result<readonly ProvenanceEntry[], AppError>> {
    const loaded = await this.loadLayers(ctx);
    if (!loaded.ok) {
      return loaded;
    }
    const entries = explainEffective(loaded.value.merge);
    if (pathPrefix === undefined || pathPrefix === '') {
      return ok(entries);
    }
    const filtered = entries.filter(
      (entry) => entry.path === pathPrefix || entry.path.startsWith(`${pathPrefix}.`),
    );
    return ok(Object.freeze([...filtered]));
  }

  async lint(ctx: UseCaseContext, pathPrefix?: string): Promise<Result<PackLintReport, AppError>> {
    const loads = await this.ports.packs.loadWorkspacePacks(ctx);
    if (!loads.ok) {
      return loads;
    }
    const ordered = sortWorkspaceLoads(loads.value);
    const packs: LoadedPack[] = [];
    const exclusions: PackExclusion[] = [];
    for (const load of ordered) {
      const manifestResult = validatePackManifest(load.manifestRaw);
      if (!manifestResult.ok) {
        exclusions.push({
          packId: '(invalid manifest)',
          layer: load.layer,
          reasons: [manifestResult.error.message],
        });
        continue;
      }
      const manifest = manifestResult.value;
      const packId = manifest.metadata.id;
      if (manifest.spec.layer !== load.layer) {
        exclusions.push({
          packId,
          layer: load.layer,
          reasons: [
            `Manifest declares layer '${manifest.spec.layer}' but the workspace loads this pack in '${load.layer}'`,
          ],
        });
        continue;
      }
      const computedHash = packContentHash(load.manifestRaw, load.files);
      const installRow = await this.ports.installs.findByPackAndVersion(
        ctx.workspaceId,
        packId,
        manifest.metadata.version,
      );
      if (!installRow.ok) {
        return installRow;
      }
      const trustedForThisHash =
        installRow.value !== null &&
        installRow.value.trusted === true &&
        installRow.value.contentHash === computedHash;

      const filteredFiles: LoadedPackFile[] = [];
      if (!trustedForThisHash) {
        for (const file of load.files) {
          if (!isHookOrScriptPath(file.path)) {
            filteredFiles.push({ path: file.path, data: file.data });
          }
        }
      } else {
        filteredFiles.push(...load.files);
      }
      packs.push({ manifest, files: filteredFiles });
    }
    const report = lintPacks(packs, { coreVersion: this.ports.coreVersion });
    const excluded = Object.freeze([...exclusions]);
    if (pathPrefix === undefined || pathPrefix === '') {
      return ok(
        Object.freeze({
          issues: report.issues,
          hasErrors: report.hasErrors || excluded.length > 0,
          excluded,
        }),
      );
    }
    const filteredIssues = report.issues.filter((issue) => {
      const p = issue.path.replaceAll('/', '.');
      const prefix = pathPrefix.replaceAll('/', '.');
      return p === prefix || p.startsWith(`${prefix}.`) || issue.path.startsWith(pathPrefix);
    });
    const hasErrors =
      filteredIssues.some((issue) => issue.severity === 'error') || excluded.length > 0;
    return ok(Object.freeze({ issues: Object.freeze([...filteredIssues]), hasErrors, excluded }));
  }

  async install(ctx: UseCaseContext, source: PackInstallSource): Promise<Result<void, AppError>> {
    let computed: string;
    try {
      computed = `sha256:${sha256Hex(canonicalJson({ manifest: source.manifestRaw, files: source.files }))}`;
    } catch {
      return err(appError('validation_failed', 'Pack content cannot be hashed'));
    }
    if (computed !== source.declaredHash) {
      return err(appError('validation_failed', 'Declared hash does not match computed content'));
    }
    const manifestResult = validatePackManifest(source.manifestRaw);
    if (!manifestResult.ok) {
      return manifestResult;
    }
    const manifest = manifestResult.value;
    const insert: PackInstallInsert = {
      packId: manifest.metadata.id,
      version: manifest.metadata.version,
      source: source.source,
      declaredHash: source.declaredHash,
      computedHash: computed,
    };
    return this.deps.uow.run(async () => {
      const existing = await this.ports.installs.findByPackAndVersion(
        ctx.workspaceId,
        insert.packId,
        insert.version,
      );
      if (!existing.ok) {
        return existing;
      }
      if (existing.value !== null && existing.value.contentHash !== insert.computedHash) {
        return err(appError('conflict', 'Pack version already installed with a different hash'));
      }
      return this.ports.installs.insert(ctx.workspaceId, insert);
    });
  }

  async trust(
    ctx: UseCaseContext,
    packId: string,
    version: string,
  ): Promise<Result<void, AppError>> {
    return this.deps.uow.run(async () => {
      const row = await this.ports.installs.findByPackAndVersion(ctx.workspaceId, packId, version);
      if (!row.ok) {
        return row;
      }
      if (row.value === null) {
        return err(appError('not_found', 'Pack is not installed'));
      }
      const trustedAt = this.deps.clock.now();
      return this.ports.installs.setTrusted(
        ctx.workspaceId,
        packId,
        version,
        row.value.contentHash,
        ctx.actor,
        trustedAt,
      );
    });
  }

  /** Latest successful load for the workspace, for layered toggle resolution. */
  getLastLoad(workspaceId: string): LoadLayersResult | undefined {
    if (this.lastLoad?.workspaceId !== workspaceId) {
      return undefined;
    }
    return this.lastLoad.result;
  }
}
