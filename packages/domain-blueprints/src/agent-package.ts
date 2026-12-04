// SPDX-License-Identifier: Apache-2.0
// Agent package validation, versioning and install history.

import { appError, err, hashPayload, ok, type AppError, type Result } from '@ambrosio/kernel';
import {
  AgentPackageManifest,
  BlueprintManifest,
  parseJson,
  validate,
  type AgentPermissions,
} from '@ambrosio/schemas';

import { blueprintContentHash, type BlueprintPackageFile } from './content-hash';

export type AgentPackageFile = {
  readonly path: string;
  readonly content: string;
};

export type DeepReadonly<T> = T extends (infer Item)[]
  ? readonly DeepReadonly<Item>[]
  : T extends readonly (infer Item)[]
    ? readonly DeepReadonly<Item>[]
    : T extends object
      ? { readonly [Key in keyof T]: DeepReadonly<T[Key]> }
      : T;

export type AgentPackage = {
  readonly manifest: DeepReadonly<AgentPackageManifest>;
};

export type AgentUpdateDraft = {
  readonly kind: 'draft';
  readonly package: AgentPackage;
  readonly requiresHumanDecision: true;
};

export const AGENT_INSTALL_STATUSES = ['trial', 'trusted', 'disabled'] as const;
export type AgentInstallStatus = (typeof AGENT_INSTALL_STATUSES)[number];

export type AgentInstallVersionEntry = {
  readonly version: string;
  readonly contentHash: string;
  readonly replacedAt: string;
  readonly status?: AgentInstallStatus;
  readonly package: AgentPackage;
};

export type AgentInstall = {
  readonly agentKey: string;
  readonly version: string;
  readonly status: AgentInstallStatus;
  readonly pinned: boolean;
  readonly scriptsTrusted: boolean;
  readonly versionHistory: readonly AgentInstallVersionEntry[];
  readonly package: AgentPackage;
};

export type AgentVersionDiff = {
  readonly instructionsChanged: boolean;
  readonly skillsChanged: boolean;
  readonly permissionsChanged: boolean;
  readonly scriptsChanged: boolean;
  readonly evaluationChanged: boolean;
};

const DEFAULT_KNOWLEDGE_BAG_TOKEN_BUDGET = 1500 as const;
const AGENT_MANIFEST_PATH = 'agent.yaml';

const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

function isSemVer(version: string): boolean {
  return SEMVER_PATTERN.test(version);
}

function splitSemVer(version: string): { readonly core: string; readonly prerelease: string } {
  const withoutBuild = version.split('+')[0] ?? version;
  const dashIndex = withoutBuild.indexOf('-');
  if (dashIndex === -1) {
    return { core: withoutBuild, prerelease: '' };
  }
  return { core: withoutBuild.slice(0, dashIndex), prerelease: withoutBuild.slice(dashIndex + 1) };
}

function comparePrereleaseIdentifier(left: string, right: string): number {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);
  if (leftNumeric && rightNumeric) {
    return Number.parseInt(left, 10) - Number.parseInt(right, 10);
  }
  if (leftNumeric !== rightNumeric) {
    return leftNumeric ? -1 : 1;
  }
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareSemVer(left: string, right: string): number {
  const leftVersion = splitSemVer(left);
  const rightVersion = splitSemVer(right);
  const leftParts = leftVersion.core.split('.').map((part) => Number.parseInt(part, 10));
  const rightParts = rightVersion.core.split('.').map((part) => Number.parseInt(part, 10));
  for (let index = 0; index < 3; index += 1) {
    const leftValue = leftParts[index] ?? 0;
    const rightValue = rightParts[index] ?? 0;
    if (leftValue !== rightValue) {
      return leftValue - rightValue;
    }
  }
  if (leftVersion.prerelease === rightVersion.prerelease) {
    return 0;
  }
  if (leftVersion.prerelease.length === 0) {
    return 1;
  }
  if (rightVersion.prerelease.length === 0) {
    return -1;
  }
  const leftIdentifiers = leftVersion.prerelease.split('.');
  const rightIdentifiers = rightVersion.prerelease.split('.');
  const length = Math.max(leftIdentifiers.length, rightIdentifiers.length);
  for (let index = 0; index < length; index += 1) {
    const leftIdentifier = leftIdentifiers[index];
    const rightIdentifier = rightIdentifiers[index];
    if (leftIdentifier === undefined) {
      return -1;
    }
    if (rightIdentifier === undefined) {
      return 1;
    }
    const compared = comparePrereleaseIdentifier(leftIdentifier, rightIdentifier);
    if (compared !== 0) {
      return compared;
    }
  }
  return 0;
}

function fileByPath(
  files: readonly AgentPackageFile[],
  path: string,
): AgentPackageFile | undefined {
  return files.find((file) => file.path === path);
}

function agentManifestPayload(manifest: AgentPackageManifest): Readonly<Record<string, unknown>> {
  return Object.freeze({
    apiVersion: manifest.apiVersion,
    kind: manifest.kind,
    metadata: Object.freeze({
      key: manifest.metadata.key,
      version: manifest.metadata.version,
      description: manifest.metadata.description,
      license: manifest.metadata.license,
    }),
    spec: manifest.spec,
  });
}

function rejectDuplicatePaths(files: readonly AgentPackageFile[]): Result<void, AppError> {
  const seen = new Set<string>();
  for (const file of files) {
    if (seen.has(file.path)) {
      return err(
        appError('validation_failed', 'Agent package contains duplicate file paths', {
          path: file.path,
        }),
      );
    }
    seen.add(file.path);
  }
  return ok(undefined);
}

function hashPackageFiles(
  manifest: AgentPackageManifest,
  blueprintManifest: BlueprintManifest,
  files: readonly AgentPackageFile[],
): Result<string, AppError> {
  const duplicates = rejectDuplicatePaths(files);
  if (!duplicates.ok) {
    return duplicates;
  }
  const blueprintPath = manifest.spec.blueprint;
  const hashFiles: BlueprintPackageFile[] = [];
  for (const file of files) {
    if (file.path === AGENT_MANIFEST_PATH || file.path === blueprintPath) {
      continue;
    }
    hashFiles.push({ path: file.path, content: file.content });
  }
  const blueprintHash = blueprintContentHash(blueprintManifest, hashFiles);
  if (!blueprintHash.ok) {
    return blueprintHash;
  }
  return ok(
    hashPayload(
      Object.freeze({
        agentManifest: agentManifestPayload(manifest),
        blueprintContentHash: blueprintHash.value,
      }),
    ),
  );
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Fills knowledgeBag.tokenBudget when absent; any other shape is left for schema validation. */
function ensureKnowledgeBagDefaults(manifest: unknown): unknown {
  if (!isPlainRecord(manifest)) {
    return manifest;
  }
  const spec = manifest['spec'];
  if (!isPlainRecord(spec)) {
    return manifest;
  }
  const knowledgeBag = spec['knowledgeBag'];
  if (!isPlainRecord(knowledgeBag) || knowledgeBag['tokenBudget'] !== undefined) {
    return manifest;
  }
  return Object.freeze({
    ...manifest,
    spec: Object.freeze({
      ...spec,
      knowledgeBag: Object.freeze({
        ...knowledgeBag,
        tokenBudget: DEFAULT_KNOWLEDGE_BAG_TOKEN_BUDGET,
      }),
    }),
  });
}

/** Copies plain JSON data into a new, deeply frozen value that shares nothing with the input. */
function cloneDeepFrozen<T>(value: T): DeepReadonly<T> {
  if (Array.isArray(value)) {
    return Object.freeze(value.map((entry: unknown) => cloneDeepFrozen(entry))) as DeepReadonly<T>;
  }
  if (isPlainRecord(value)) {
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      output[key] = cloneDeepFrozen(value[key]);
    }
    return Object.freeze(output) as DeepReadonly<T>;
  }
  return value as DeepReadonly<T>;
}

function permissionsEqual(
  left: DeepReadonly<AgentPermissions>,
  right: DeepReadonly<AgentPermissions>,
): boolean {
  return (
    left.network === right.network &&
    left.shell.length === right.shell.length &&
    left.mcp.length === right.mcp.length &&
    left.scripts.length === right.scripts.length &&
    left.shell.every((entry, index) => entry === right.shell[index]) &&
    left.mcp.every((entry, index) => entry === right.mcp[index]) &&
    left.scripts.every((entry, index) => entry === right.scripts[index])
  );
}

function fileContent(files: readonly AgentPackageFile[], path: string): string | undefined {
  return fileByPath(files, path)?.content;
}

function filesUnderPrefix(
  files: readonly AgentPackageFile[],
  prefix: string,
): readonly AgentPackageFile[] {
  if (prefix.length === 0) {
    return Object.freeze([]);
  }
  return Object.freeze(files.filter((file) => file.path.startsWith(prefix)));
}

function directoryContentSignature(files: readonly AgentPackageFile[], directory: string): string {
  const prefix = directory.endsWith('/') ? directory : `${directory}/`;
  const under = filesUnderPrefix(files, prefix);
  if (prefix.length > 1 && under.length === 0) {
    return '';
  }
  const entries = under
    .map((file) => Object.freeze({ path: file.path, content: file.content }))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return hashPayload(Object.freeze({ directory: prefix, entries }));
}

/**
 * Recomputes the canonical package content hash for a manifest and bundled files, excluding the
 * stored hash field. The value binds the agent manifest together with the blueprint content hash,
 * so it differs from blueprintContentHash alone; export, import and every consumer must use this
 * function to compute or check a package hash.
 */
export function computeAgentPackageContentHash(
  manifest: unknown,
  files: readonly AgentPackageFile[],
): Result<string, AppError> {
  const withDefaults = ensureKnowledgeBagDefaults(manifest);
  const parsed = validate(AgentPackageManifest, withDefaults);
  if (!parsed.ok) {
    return parsed;
  }
  const blueprintPath = parsed.value.spec.blueprint;
  const blueprintFile = fileByPath(files, blueprintPath);
  if (blueprintFile === undefined) {
    return err(
      appError('validation_failed', 'Agent package blueprint path does not resolve in files', {
        blueprint: blueprintPath,
      }),
    );
  }
  const blueprintParsed = parseJson(BlueprintManifest, blueprintFile.content);
  if (!blueprintParsed.ok) {
    return err(
      appError('validation_failed', 'Agent package blueprint manifest is invalid', {
        blueprint: blueprintPath,
        issues: blueprintParsed.error.details?.['issues'],
      }),
    );
  }
  return hashPackageFiles(parsed.value, blueprintParsed.value, files);
}

/** Validates untrusted agent manifest data and bundled files, including content hash integrity. */
export function validateAgentPackage(
  manifest: unknown,
  files: readonly AgentPackageFile[],
): Result<AgentPackage, AppError> {
  const withDefaults = ensureKnowledgeBagDefaults(manifest);
  const parsed = validate(AgentPackageManifest, withDefaults);
  if (!parsed.ok) {
    return parsed;
  }
  if (!isSemVer(parsed.value.metadata.version)) {
    return err(
      appError('validation_failed', 'Agent package metadata.version must be semver', {
        version: parsed.value.metadata.version,
      }),
    );
  }
  if (parsed.value.spec.knowledgeBag.required !== false) {
    return err(
      appError('validation_failed', 'Agent package knowledge bag cannot be required', {
        reason: 'knowledge_bag_required',
      }),
    );
  }

  const blueprintPath = parsed.value.spec.blueprint;
  const blueprintFile = fileByPath(files, blueprintPath);
  if (blueprintFile === undefined) {
    return err(
      appError('validation_failed', 'Agent package blueprint path does not resolve in files', {
        blueprint: blueprintPath,
      }),
    );
  }

  const blueprintParsed = parseJson(BlueprintManifest, blueprintFile.content);
  if (!blueprintParsed.ok) {
    return err(
      appError('validation_failed', 'Agent package blueprint manifest is invalid', {
        blueprint: blueprintPath,
        issues: blueprintParsed.error.details?.['issues'],
      }),
    );
  }

  const recomputed = hashPackageFiles(parsed.value, blueprintParsed.value, files);
  if (!recomputed.ok) {
    return recomputed;
  }
  if (recomputed.value !== parsed.value.metadata.contentHash) {
    return err(
      appError('validation_failed', 'Agent package content hash does not match package files', {
        reason: 'content_hash_mismatch',
      }),
    );
  }

  return ok(
    Object.freeze({
      manifest: cloneDeepFrozen(parsed.value),
    }),
  );
}

/** Returns a draft package at a strictly higher semver without mutating the original. */
export function proposeNewVersion(
  current: AgentPackage,
  nextManifest: DeepReadonly<AgentPackageManifest>,
  files: readonly AgentPackageFile[],
): Result<AgentUpdateDraft, AppError> {
  if (nextManifest.metadata.key !== current.manifest.metadata.key) {
    return err(
      appError('validation_failed', 'Proposed agent package key must match the current package', {
        expected: current.manifest.metadata.key,
        actual: nextManifest.metadata.key,
      }),
    );
  }
  if (compareSemVer(nextManifest.metadata.version, current.manifest.metadata.version) <= 0) {
    return err(
      appError('validation_failed', 'Proposed agent package version must be strictly higher', {
        current: current.manifest.metadata.version,
        proposed: nextManifest.metadata.version,
      }),
    );
  }

  const validated = validateAgentPackage(nextManifest, files);
  if (!validated.ok) {
    return validated;
  }

  return ok(
    Object.freeze({
      kind: 'draft',
      package: validated.value,
      requiresHumanDecision: true,
    }),
  );
}

/** Compares two installed package versions for instruction, skill, permission, script and eval changes. */
export function diffVersions(
  previous: AgentPackage,
  next: AgentPackage,
  previousBlueprint: BlueprintManifest,
  nextBlueprint: BlueprintManifest,
  previousFiles: readonly AgentPackageFile[],
  nextFiles: readonly AgentPackageFile[],
): AgentVersionDiff {
  const previousInstructions = fileContent(previousFiles, previousBlueprint.spec.instructions);
  const nextInstructions = fileContent(nextFiles, nextBlueprint.spec.instructions);
  const instructionsChanged = previousInstructions !== nextInstructions;

  const skillsChanged =
    previousBlueprint.spec.skills.length !== nextBlueprint.spec.skills.length ||
    previousBlueprint.spec.skills.some((skillPath, index) => {
      const nextPath = nextBlueprint.spec.skills[index];
      if (nextPath === undefined || skillPath !== nextPath) {
        return true;
      }
      return (
        directoryContentSignature(previousFiles, skillPath) !==
        directoryContentSignature(nextFiles, nextPath)
      );
    });

  const permissionsChanged = !permissionsEqual(
    previous.manifest.spec.permissions,
    next.manifest.spec.permissions,
  );

  const scriptsChanged =
    previous.manifest.spec.permissions.scripts.length !==
      next.manifest.spec.permissions.scripts.length ||
    previous.manifest.spec.permissions.scripts.some((scriptPath, index) => {
      const nextPath = next.manifest.spec.permissions.scripts[index];
      if (nextPath === undefined || scriptPath !== nextPath) {
        return true;
      }
      return fileContent(previousFiles, scriptPath) !== fileContent(nextFiles, nextPath);
    });

  const evaluationChanged =
    directoryContentSignature(previousFiles, previousBlueprint.spec.evals) !==
    directoryContentSignature(nextFiles, nextBlueprint.spec.evals);

  return Object.freeze({
    instructionsChanged,
    skillsChanged,
    permissionsChanged,
    scriptsChanged,
    evaluationChanged,
  });
}

/** Records a new installed version, returning it to trial and clearing script trust. */
export function installNewVersion(
  install: AgentInstall,
  nextPackage: AgentPackage,
  replacedAt: string,
): Result<AgentInstall, AppError> {
  if (nextPackage.manifest.metadata.key !== install.agentKey) {
    return err(
      appError('validation_failed', 'Installed agent key must match the package key', {
        installKey: install.agentKey,
        packageKey: nextPackage.manifest.metadata.key,
      }),
    );
  }
  if (install.pinned) {
    return err(
      appError('precondition_failed', 'Pinned agent install must be unpinned before an update', {
        agentKey: install.agentKey,
        version: install.version,
      }),
    );
  }
  if (compareSemVer(nextPackage.manifest.metadata.version, install.version) <= 0) {
    return err(
      appError('precondition_failed', 'Installed version must increase on update', {
        installedVersion: install.version,
        nextVersion: nextPackage.manifest.metadata.version,
      }),
    );
  }

  const historyEntry: AgentInstallVersionEntry = Object.freeze({
    version: install.version,
    contentHash: install.package.manifest.metadata.contentHash,
    replacedAt,
    status: install.status,
    package: install.package,
  });
  return ok(
    Object.freeze({
      agentKey: install.agentKey,
      version: nextPackage.manifest.metadata.version,
      status: install.status === 'disabled' ? 'disabled' : 'trial',
      pinned: install.pinned,
      scriptsTrusted: false,
      versionHistory: Object.freeze([historyEntry, ...install.versionHistory]),
      package: nextPackage,
    }),
  );
}

/** Restores the most recently replaced version from install history. */
export function rollbackInstall(install: AgentInstall): Result<AgentInstall, AppError> {
  const [previous, ...rest] = install.versionHistory;
  if (previous === undefined) {
    return err(
      appError('precondition_failed', 'Agent install has no previous version to roll back to'),
    );
  }
  const restoredStatus: AgentInstallStatus =
    install.status === 'disabled' ? 'disabled' : (previous.status ?? 'trial');
  return ok(
    Object.freeze({
      agentKey: install.agentKey,
      version: previous.version,
      status: restoredStatus,
      pinned: install.pinned,
      scriptsTrusted: false,
      versionHistory: Object.freeze(rest),
      package: previous.package,
    }),
  );
}
