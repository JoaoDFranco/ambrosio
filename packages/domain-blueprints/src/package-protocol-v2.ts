// SPDX-License-Identifier: Apache-2.0
// Package manifest v2 validation, flavour overlays and legacy upgrades.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { ModelClass, ModelRole } from '@ambrosio/schemas';
import {
  type AgentPackageManifest,
  type AgentPackageSourceManifest,
  type BlueprintLane,
  PackageManifestV2Schema,
  validate,
  type PackageCategory,
  type PackageFlavourOverlay,
  type PackageManifestV2,
  type PackagePreferredModelRole,
  type BlueprintManifest,
} from '@ambrosio/schemas';

export type PackageProtocolIssue = {
  path: string;
  code:
    | 'sidecar_required'
    | 'sidecar_forbidden'
    | 'install_script_scope'
    | 'full_ingest_forbidden'
    | 'flavour_base_mismatch'
    | 'flavour_widens_policy';
};

export type FlavouredPackageView = {
  readonly basePackage: PackageManifestV2;
  readonly overlay: PackageFlavourOverlay;
  readonly mergedPromptOverlay?: string;
  readonly personaSkin?: PackageFlavourOverlay['personaSkin'];
  readonly tone?: PackageFlavourOverlay['tone'];
  readonly strictness?: PackageFlavourOverlay['strictness'];
};

function issue(path: string, code: PackageProtocolIssue['code']): AppError {
  return appError('validation_failed', 'Package manifest v2 rule failed', { path, code });
}

export function validatePackageV2(manifest: PackageManifestV2): Result<PackageManifestV2, AppError> {
  const schemaResult = validate(PackageManifestV2Schema, manifest);
  if (!schemaResult.ok) {
    return schemaResult;
  }
  if (manifest.storageScope === 'external_sidecar') {
    if (manifest.sidecar === undefined) {
      return err(issue('sidecar', 'sidecar_required'));
    }
    if (manifest.brainIngest === 'full') {
      return err(issue('brainIngest', 'full_ingest_forbidden'));
    }
  } else {
    if (manifest.sidecar !== undefined) {
      return err(issue('sidecar', 'sidecar_forbidden'));
    }
  }
  if (manifest.installScript !== undefined && manifest.storageScope !== 'external_sidecar') {
    return err(issue('installScript', 'install_script_scope'));
  }
  return ok(manifest);
}

function parseVersion(version: string): { major: number; minor: number; patch: number } | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (match === null) {
    return null;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (Number.isNaN(major) || Number.isNaN(minor) || Number.isNaN(patch)) {
    return null;
  }
  return { major, minor, patch };
}

function compareVersions(
  left: { major: number; minor: number; patch: number },
  right: { major: number; minor: number; patch: number },
): number {
  if (left.major !== right.major) {
    return left.major - right.major;
  }
  if (left.minor !== right.minor) {
    return left.minor - right.minor;
  }
  return left.patch - right.patch;
}

function satisfiesCaret(range: string, version: string): boolean {
  if (!range.startsWith('^')) {
    return false;
  }
  const base = parseVersion(range.slice(1));
  const actual = parseVersion(version);
  if (base === null || actual === null) {
    return false;
  }
  if (compareVersions(actual, base) < 0) {
    return false;
  }
  if (base.major > 0) {
    return actual.major === base.major;
  }
  if (base.minor > 0) {
    return actual.major === base.major && actual.minor === base.minor;
  }
  return actual.major === 0 && actual.minor === 0;
}

function satisfiesTilde(range: string, version: string): boolean {
  if (!range.startsWith('~')) {
    return false;
  }
  const base = parseVersion(range.slice(1));
  const actual = parseVersion(version);
  if (base === null || actual === null) {
    return false;
  }
  if (compareVersions(actual, base) < 0) {
    return false;
  }
  return actual.major === base.major && actual.minor === base.minor;
}

function satisfiesExact(range: string, version: string): boolean {
  return range === version;
}

export function versionSatisfiesRange(version: string, versionRange: string): boolean {
  if (satisfiesExact(versionRange, version)) {
    return true;
  }
  if (versionRange.startsWith('^')) {
    return satisfiesCaret(versionRange, version);
  }
  if (versionRange.startsWith('~')) {
    return satisfiesTilde(versionRange, version);
  }
  return false;
}

const WIDENING_OVERLAY_KEYS = [
  'spec.tools',
  'storageScope',
  'brainIngest',
  'requiredPorts',
] as const;

function overlayWidensPolicy(overlay: PackageFlavourOverlay): boolean {
  const record = overlay as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (
      key === 'apiVersion' ||
      key === 'kind' ||
      key === 'key' ||
      key === 'basePackage' ||
      key === 'tone' ||
      key === 'strictness' ||
      key === 'personaSkin' ||
      key === 'promptOverlay'
    ) {
      continue;
    }
    return true;
  }
  const overlayText = overlay.promptOverlay ?? '';
  for (const forbidden of WIDENING_OVERLAY_KEYS) {
    if (overlayText.includes(forbidden)) {
      return true;
    }
  }
  return false;
}

export function applyFlavourOverlay(
  base: PackageManifestV2,
  overlay: PackageFlavourOverlay,
): Result<FlavouredPackageView, AppError> {
  if (overlay.basePackage.key !== base.key) {
    return err(issue('basePackage.key', 'flavour_base_mismatch'));
  }
  if (!versionSatisfiesRange(base.version, overlay.basePackage.versionRange)) {
    return err(issue('basePackage.versionRange', 'flavour_base_mismatch'));
  }
  if (overlayWidensPolicy(overlay)) {
    return err(issue('overlay', 'flavour_widens_policy'));
  }
  return ok(
    Object.freeze({
      basePackage: base,
      overlay,
      mergedPromptOverlay: overlay.promptOverlay,
      personaSkin: overlay.personaSkin,
      tone: overlay.tone,
      strictness: overlay.strictness,
    }),
  );
}

export function legacyRoleToCategory(
  role: string,
  _lane: BlueprintLane,
  modelClass: ModelClass,
): PackageCategory {
  const lower = role.toLowerCase();
  if (modelClass === 'reviewer' || lower.includes('review')) {
    return 'Reviewer';
  }
  if (lower.includes('plan')) {
    return 'Planner';
  }
  if (lower.includes('fix')) {
    return 'Fixer';
  }
  if (lower.includes('investigat')) {
    return 'Investigator';
  }
  if (lower.includes('summar') || lower.includes('digest') || lower.includes('curat')) {
    return 'Synthesizer/Curator';
  }
  if (lower.includes('communicat') || lower.includes('message')) {
    return 'Communicator';
  }
  if (lower.includes('verif') || lower.includes('test')) {
    return 'Verifier';
  }
  return 'Implementer';
}

function modelClassToPreferred(modelClass: ModelClass): PackagePreferredModelRole {
  if (modelClass === 'fast-coder') {
    return 'opus_max';
  }
  return 'carbon_max';
}

export function preferredRoleToRouterRole(role: PackagePreferredModelRole): ModelRole {
  if (role === 'local_jev') {
    return 'local_l2';
  }
  if (role === 'opus_max') {
    return 'opus_max';
  }
  return 'carbon_max';
}

function blueprintToV2(
  blueprint: BlueprintManifest,
  license: string,
  upgradeNotes: string[],
): PackageManifestV2 {
  const manifest: PackageManifestV2 = {
    apiVersion: 'ambrosio/v2',
    kind: 'AgentPackage',
    key: blueprint.metadata.key,
    version: blueprint.metadata.version,
    description: blueprint.metadata.description,
    license,
    category: legacyRoleToCategory(
      blueprint.metadata.role,
      blueprint.spec.lane,
      blueprint.spec.modelClass,
    ),
    writingStandard: 'ASD-STE100',
    preferredModelRole: modelClassToPreferred(blueprint.spec.modelClass),
    featureTags: [],
    repoTags: [],
    requiredPorts: [],
    storageScope: 'brain',
    brainIngest: 'full',
    spec: blueprint.spec,
  };
  if (manifest.featureTags.length === 0) {
    upgradeNotes.push('featureTags defaulted to []');
  }
  if (manifest.repoTags.length === 0) {
    upgradeNotes.push('repoTags defaulted to []');
  }
  if (manifest.requiredPorts.length === 0) {
    upgradeNotes.push('requiredPorts defaulted to []');
  }
  upgradeNotes.push('storageScope defaulted to brain');
  upgradeNotes.push('brainIngest defaulted to full');
  upgradeNotes.push('writingStandard set to ASD-STE100');
  return manifest;
}

export function upgradeLegacyManifests(input: {
  blueprint?: BlueprintManifest;
  agent?: AgentPackageManifest | AgentPackageSourceManifest;
}): Result<{ manifest: PackageManifestV2; upgradeNotes: readonly string[] }, AppError> {
  if (input.blueprint === undefined) {
    return err(appError('validation_failed', 'Legacy upgrade requires a blueprint manifest'));
  }
  const blueprint = input.blueprint;
  const agent = input.agent;
  if (agent !== undefined) {
    const agentKey = agent.metadata.key;
    const agentVersion = agent.metadata.version;
    if (agentKey !== blueprint.metadata.key || agentVersion !== blueprint.metadata.version) {
      return err(appError('conflict', 'Blueprint and agent manifest disagree on key or version'));
    }
  }
  const upgradeNotes: string[] = [];
  let license: string;
  if (agent !== undefined && agent.metadata.license.length > 0) {
    license = agent.metadata.license;
  } else if (agent !== undefined) {
    return err(
      appError('validation_failed', 'Legacy upgrade requires a non-empty license on the agent', {
        reason: 'license_missing',
      }),
    );
  } else {
    license = 'Apache-2.0';
    upgradeNotes.push('license defaulted to Apache-2.0');
  }
  const manifest = blueprintToV2(blueprint, license, upgradeNotes);
  const validated = validatePackageV2(manifest);
  if (!validated.ok) {
    return validated;
  }
  const schemaCheck = validate(PackageManifestV2Schema, validated.value);
  if (!schemaCheck.ok) {
    return schemaCheck;
  }
  return ok(
    Object.freeze({
      manifest: validated.value,
      upgradeNotes: Object.freeze(upgradeNotes),
    }),
  );
}