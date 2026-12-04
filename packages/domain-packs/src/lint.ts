// SPDX-License-Identifier: Apache-2.0
// Pack lint rules for manifests and overlay content.

import type { Layer } from '@ambrosio/schemas';
import { LOCKED_POLICY_KEYS, validateById } from '@ambrosio/schemas';
import type { ValidationIssue } from '@ambrosio/schemas';

import { checkPackCompat, type InstalledPack } from './compat';
import { layerRank, LOCKING_LAYERS } from './layers';
import { collectLockedKeys, hasLockedDescendant, isPathLocked } from './locked';
import type { LoadedPack, LintIssue, LintReport, LintRuleId } from './pack';

export type { LintIssue, LintReport } from './pack';

type LintRuleDefinition = {
  readonly id: LintRuleId;
  readonly description: string;
};

export const LINT_RULES: readonly LintRuleDefinition[] = Object.freeze([
  {
    id: 'unknown-key',
    description: 'Property is not allowed by the schema for this document kind',
  },
  {
    id: 'missing-reference',
    description: 'Referenced flavour, workflow or policy bundle key is undefined',
  },
  { id: 'duplicate-key', description: 'The same key and version is defined more than once' },
  { id: 'locked-key-violation', description: 'A lower layer touched a locked configuration path' },
  {
    id: 'incompatible-core',
    description: 'spec.requires.ambrosio is not satisfied by the running core',
  },
  {
    id: 'unresolved-dependency',
    description: 'dependsOn entry is not satisfied by installed packs',
  },
]);

const LOCKING_LAYER_SET: ReadonlySet<Layer> = new Set(LOCKING_LAYERS);

const KIND_SCHEMA_IDS: Readonly<Record<string, string>> = {
  TicketFlavour: 'ambrosio.ticket-flavour@1',
  Workflow: 'ambrosio.workflow-definition@1',
  PolicyBundle: 'ambrosio.policy-bundle@1',
  PolicyRule: 'ambrosio.policy-rule@1',
  UnitFlavour: 'ambrosio.unit-flavour@1',
  'org-role-catalogue': 'ambrosio.org-role-catalogue@1',
};

const UNIT_FLAVOUR_V2_SCHEMA_ID = 'ambrosio.unit-flavour@2';

function jsonPathFromIssuePath(path: string): string {
  if (path.length === 0) {
    return '';
  }
  return path
    .split('/')
    .filter((segment) => segment.length > 0)
    .join('/');
}

// The schema validator reports additional properties only through message text; the
// unknown-key test fails if that wording changes, so a change cannot silently drop findings.
function isUnexpectedPropertyIssue(issue: ValidationIssue): boolean {
  return issue.message.toLowerCase().includes('unexpected property');
}

function severityForUnknownKey(layer: Layer): 'error' | 'warning' {
  if (layer === 'personal') {
    // Default chosen: personal overlays treat unknown keys as warnings.
    return 'warning';
  }
  return 'error';
}

function pushIssue(issues: LintIssue[], issue: LintIssue): void {
  issues.push(issue);
}

function compareText(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  return left > right ? 1 : 0;
}

function sortIssues(issues: LintIssue[]): readonly LintIssue[] {
  return Object.freeze(
    issues.sort(
      (left, right) =>
        compareText(left.packId, right.packId) ||
        compareText(left.file, right.file) ||
        compareText(left.path, right.path) ||
        compareText(left.rule, right.rule) ||
        compareText(left.message, right.message),
    ),
  );
}

function readKind(data: unknown): string | undefined {
  if (data === null || typeof data !== 'object') {
    return undefined;
  }
  const kind = (data as Record<string, unknown>).kind;
  return typeof kind === 'string' ? kind : undefined;
}

// Unit flavour files carry no kind marker; a memory type identifies them, and the V1 authority
// block marks the older shape.
function unitFlavourSchemaId(data: unknown): string | undefined {
  if (data === null || typeof data !== 'object') {
    return undefined;
  }
  const record = data as Record<string, unknown>;
  if (typeof record.memoryType !== 'string') {
    return undefined;
  }
  return 'authority' in record ? KIND_SCHEMA_IDS.UnitFlavour : UNIT_FLAVOUR_V2_SCHEMA_ID;
}

function schemaIdForDocument(data: unknown): string | undefined {
  const kind = readKind(data);
  if (kind === undefined) {
    return unitFlavourSchemaId(data);
  }
  return KIND_SCHEMA_IDS[kind];
}

function collectUnknownKeyIssues(pack: LoadedPack, filePath: string, data: unknown): LintIssue[] {
  const schemaId = schemaIdForDocument(data);
  if (schemaId === undefined) {
    return [];
  }
  const result = validateById(schemaId, data);
  if (result.ok) {
    return [];
  }
  const details = result.error.details;
  const rawIssues = details?.issues;
  if (!Array.isArray(rawIssues)) {
    return [];
  }
  const layer = pack.manifest.spec.layer;
  const severity = severityForUnknownKey(layer);
  const issues: LintIssue[] = [];
  for (const entry of rawIssues) {
    if (entry === null || typeof entry !== 'object') {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const pathValue = record['path'];
    const messageValue = record['message'];
    const path = typeof pathValue === 'string' ? jsonPathFromIssuePath(pathValue) : '';
    const message = typeof messageValue === 'string' ? messageValue : 'Validation failed';
    if (!isUnexpectedPropertyIssue({ path, message })) {
      continue;
    }
    pushIssue(issues, {
      rule: 'unknown-key',
      severity,
      packId: pack.manifest.metadata.id,
      file: filePath,
      path,
      message,
    });
  }
  return issues;
}

type PackIndexes = {
  readonly flavours: ReadonlyMap<string, string>;
  readonly workflows: ReadonlyMap<string, string>;
  readonly policyBundles: ReadonlyMap<string, string>;
  readonly workKinds: ReadonlyMap<string, string>;
};

function flavourIdentity(key: string, version: string): string {
  return `${key}@${version}`;
}

function isCoreWorkKindsDocument(data: unknown): boolean {
  if (data === null || typeof data !== 'object') {
    return false;
  }
  if (readKind(data) !== undefined) {
    return false;
  }
  return Array.isArray((data as Record<string, unknown>).workKinds);
}

function isCorePolicyBundleDocument(data: unknown): boolean {
  if (data === null || typeof data !== 'object') {
    return false;
  }
  if (readKind(data) !== undefined) {
    return false;
  }
  const record = data as Record<string, unknown>;
  if (Array.isArray(record.workKinds)) {
    return false;
  }
  return typeof record.key === 'string' && typeof record.version === 'string';
}

function indexPolicyBundle(
  data: unknown,
  packId: string,
  policyBundles: Map<string, string>,
): void {
  if (data === null || typeof data !== 'object') {
    return;
  }
  const kind = readKind(data);
  if (kind === 'PolicyBundle') {
    const record = data as Record<string, unknown>;
    const key = record.key;
    if (typeof key === 'string') {
      policyBundles.set(key, packId);
      return;
    }
    const bundleHash = record.bundleHash;
    if (typeof bundleHash === 'string') {
      policyBundles.set(bundleHash, packId);
    }
    return;
  }
  if (isCorePolicyBundleDocument(data)) {
    const key = (data as Record<string, unknown>).key;
    if (typeof key === 'string') {
      policyBundles.set(key, packId);
    }
  }
}

function indexWorkKindsFromDocument(
  data: unknown,
  packId: string,
  workKinds: Map<string, string>,
): void {
  if (data === null || typeof data !== 'object') {
    return;
  }
  const workKindList = (data as Record<string, unknown>).workKinds;
  if (!Array.isArray(workKindList)) {
    return;
  }
  if (!isCoreWorkKindsDocument(data)) {
    return;
  }
  for (const entry of workKindList) {
    if (typeof entry === 'string') {
      workKinds.set(entry, packId);
    } else if (entry !== null && typeof entry === 'object') {
      const workKey = (entry as Record<string, unknown>).key;
      if (typeof workKey === 'string') {
        workKinds.set(workKey, packId);
      }
    }
  }
}

function buildIndexes(packs: readonly LoadedPack[]): PackIndexes {
  const flavours = new Map<string, string>();
  const workflows = new Map<string, string>();
  const policyBundles = new Map<string, string>();
  const workKinds = new Map<string, string>();

  for (const pack of packs) {
    const packId = pack.manifest.metadata.id;
    for (const file of pack.files) {
      const data = file.data;
      const kind = readKind(data);
      if (kind === 'TicketFlavour' && data !== null && typeof data === 'object') {
        const metadata = (data as Record<string, unknown>).metadata;
        if (metadata !== null && typeof metadata === 'object') {
          const key = (metadata as Record<string, unknown>).key;
          const version = (metadata as Record<string, unknown>).version;
          if (typeof key === 'string' && typeof version === 'string') {
            flavours.set(flavourIdentity(key, version), packId);
          }
        }
      }
      if (kind === 'Workflow' && data !== null && typeof data === 'object') {
        const metadata = (data as Record<string, unknown>).metadata;
        if (metadata !== null && typeof metadata === 'object') {
          const key = (metadata as Record<string, unknown>).key;
          if (typeof key === 'string') {
            workflows.set(key, packId);
          }
        }
      }
      indexPolicyBundle(data, packId, policyBundles);
      indexWorkKindsFromDocument(data, packId, workKinds);
    }
  }

  return { flavours, workflows, policyBundles, workKinds };
}

function collectReferenceIssues(
  pack: LoadedPack,
  filePath: string,
  data: unknown,
  indexes: PackIndexes,
): LintIssue[] {
  const issues: LintIssue[] = [];
  const packId = pack.manifest.metadata.id;
  const kind = readKind(data);
  if (kind === 'TicketFlavour' && data !== null && typeof data === 'object') {
    const metadata = (data as Record<string, unknown>).metadata;
    if (metadata !== null && typeof metadata === 'object') {
      const extendsTarget = (metadata as Record<string, unknown>).extends;
      if (typeof extendsTarget === 'string') {
        const defined = [...indexes.flavours.keys()].some((identity) =>
          identity.startsWith(`${extendsTarget}@`),
        );
        if (!defined) {
          pushIssue(issues, {
            rule: 'missing-reference',
            severity: 'error',
            packId,
            file: filePath,
            path: 'metadata/extends',
            message: `Unknown flavour ${extendsTarget}`,
          });
        }
      }
    }
    const spec = (data as Record<string, unknown>).spec;
    if (spec !== null && typeof spec === 'object') {
      const workflow = (spec as Record<string, unknown>).workflow;
      if (typeof workflow === 'string' && workflow.length > 0) {
        if (!indexes.workflows.has(workflow)) {
          pushIssue(issues, {
            rule: 'missing-reference',
            severity: 'error',
            packId,
            file: filePath,
            path: 'spec/workflow',
            message: `Unknown workflow ${workflow}`,
          });
        }
      }
      const bundles = (spec as Record<string, unknown>).policyBundles;
      if (Array.isArray(bundles)) {
        bundles.forEach((bundleId, index) => {
          if (typeof bundleId === 'string' && !indexes.policyBundles.has(bundleId)) {
            pushIssue(issues, {
              rule: 'missing-reference',
              severity: 'error',
              packId,
              file: filePath,
              path: `spec/policyBundles/${index}`,
              message: `Unknown policy bundle ${bundleId}`,
            });
          }
        });
      }
    }
  }
  if (isCoreWorkKindsDocument(data)) {
    const workKindList = (data as Record<string, unknown>).workKinds;
    if (Array.isArray(workKindList)) {
      workKindList.forEach((entry, index) => {
        if (entry !== null && typeof entry === 'object') {
          const workflow = (entry as Record<string, unknown>).workflow;
          if (typeof workflow === 'string' && !indexes.workflows.has(workflow)) {
            pushIssue(issues, {
              rule: 'missing-reference',
              severity: 'error',
              packId,
              file: filePath,
              path: `workKinds/${index}/workflow`,
              message: `Unknown workflow ${workflow}`,
            });
          }
        }
      });
    }
  }
  return issues;
}

function collectDuplicateIssues(packs: readonly LoadedPack[]): LintIssue[] {
  const flavourOwners = new Map<string, Array<{ packId: string; file: string }>>();
  const workKindOwners = new Map<string, Array<{ packId: string; file: string; path: string }>>();
  const issues: LintIssue[] = [];

  for (const pack of packs) {
    const packId = pack.manifest.metadata.id;
    for (const file of pack.files) {
      const data = file.data;
      const kind = readKind(data);
      if (kind === 'TicketFlavour' && data !== null && typeof data === 'object') {
        const metadata = (data as Record<string, unknown>).metadata;
        if (metadata !== null && typeof metadata === 'object') {
          const key = (metadata as Record<string, unknown>).key;
          const version = (metadata as Record<string, unknown>).version;
          if (typeof key === 'string' && typeof version === 'string') {
            const identity = flavourIdentity(key, version);
            const owners = flavourOwners.get(identity) ?? [];
            owners.push({ packId, file: file.path });
            flavourOwners.set(identity, owners);
          }
        }
      }
      if (data !== null && typeof data === 'object') {
        const workKindList = (data as Record<string, unknown>).workKinds;
        if (Array.isArray(workKindList)) {
          const coreWorkKindsDoc = isCoreWorkKindsDocument(data);
          workKindList.forEach((entry, index) => {
            if (typeof entry === 'string') {
              if (!coreWorkKindsDoc) {
                return;
              }
              const owners = workKindOwners.get(entry) ?? [];
              owners.push({ packId, file: file.path, path: `workKinds/${index}` });
              workKindOwners.set(entry, owners);
            } else if (entry !== null && typeof entry === 'object') {
              const workKey = (entry as Record<string, unknown>).key;
              const version = (entry as Record<string, unknown>).version;
              if (typeof workKey === 'string') {
                const identity = typeof version === 'string' ? `${workKey}@${version}` : workKey;
                const owners = workKindOwners.get(identity) ?? [];
                owners.push({ packId, file: file.path, path: `workKinds/${index}/key` });
                workKindOwners.set(identity, owners);
              }
            }
          });
        }
      }
      collectDuplicateListKeys(packId, file.path, data, issues);
    }
  }

  for (const [identity, owners] of flavourOwners) {
    if (owners.length > 1) {
      for (const owner of owners) {
        pushIssue(issues, {
          rule: 'duplicate-key',
          severity: 'error',
          packId: owner.packId,
          file: owner.file,
          path: 'metadata/key',
          message: `Duplicate flavour ${identity}`,
        });
      }
    }
  }
  for (const [key, owners] of workKindOwners) {
    if (owners.length > 1) {
      for (const owner of owners) {
        pushIssue(issues, {
          rule: 'duplicate-key',
          severity: 'error',
          packId: owner.packId,
          file: owner.file,
          path: owner.path,
          message: `Duplicate work kind ${key}`,
        });
      }
    }
  }
  return issues;
}

function collectDuplicateListKeys(
  packId: string,
  filePath: string,
  value: unknown,
  issues: LintIssue[],
  pathPrefix = '',
): void {
  if (Array.isArray(value)) {
    const keyed = value.every(
      (item) =>
        item !== null &&
        typeof item === 'object' &&
        typeof (item as Record<string, unknown>).key === 'string',
    );
    if (keyed && value.length > 0) {
      const seen = new Map<string, number>();
      value.forEach((item, index) => {
        const key = (item as Record<string, unknown>).key as string;
        const firstIndex = seen.get(key);
        if (firstIndex !== undefined) {
          pushIssue(issues, {
            rule: 'duplicate-key',
            severity: 'error',
            packId,
            file: filePath,
            path: pathPrefix.length > 0 ? `${pathPrefix}/${index}/key` : `${index}/key`,
            message: `Duplicate list key ${key}`,
          });
        } else {
          seen.set(key, index);
        }
      });
    }
    value.forEach((item, index) => {
      const nextPath = pathPrefix.length > 0 ? `${pathPrefix}/${index}` : `${index}`;
      collectDuplicateListKeys(packId, filePath, item, issues, nextPath);
    });
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      const nextPath = pathPrefix.length > 0 ? `${pathPrefix}/${key}` : key;
      collectDuplicateListKeys(packId, filePath, nested, issues, nextPath);
    }
  }
}

function collectManifestLockIssues(pack: LoadedPack): LintIssue[] {
  const layer = pack.manifest.spec.layer;
  const locked = pack.manifest.spec.locked;
  if (locked.length === 0) {
    return [];
  }
  if (LOCKING_LAYER_SET.has(layer)) {
    return [];
  }
  const packId = pack.manifest.metadata.id;
  return locked.map((path, index) => ({
    rule: 'locked-key-violation' as const,
    severity: 'error' as const,
    packId,
    file: 'pack.yaml',
    path: `spec/locked/${index}`,
    message: `Layer ${layer} cannot declare locked keys`,
  }));
}

function configNodeViolatesLockedPath(
  path: string,
  value: unknown,
  lockedPrefixes: readonly string[],
): boolean {
  const onLockedPath = isPathLocked(path, lockedPrefixes);
  const onLockedAncestor = hasLockedDescendant(path, lockedPrefixes);
  if (!onLockedPath && !onLockedAncestor) {
    return false;
  }
  if (value === null) {
    return true;
  }
  if (typeof value !== 'object') {
    return true;
  }
  if (Array.isArray(value)) {
    return true;
  }
  if (Object.keys(value).length === 0) {
    return true;
  }
  if (onLockedPath) {
    return true;
  }
  return false;
}

function collectLockedPathOverrides(packs: readonly LoadedPack[]): LintIssue[] {
  const lockInputs = packs.map((pack) => ({
    layer: pack.manifest.spec.layer,
    packId: pack.manifest.metadata.id,
    lockedKeys: pack.manifest.spec.locked,
  }));
  const collected = collectLockedKeys(lockInputs);
  const lockedPrefixes = [
    ...collected.prefixes,
    ...LOCKED_POLICY_KEYS.filter((key) => !collected.prefixes.includes(key)),
  ];
  const issues: LintIssue[] = [];
  for (const pack of packs) {
    if (layerRank(pack.manifest.spec.layer) <= layerRank('org')) {
      continue;
    }
    for (const file of pack.files) {
      walkConfigPaths(file.data, '', (path, value) => {
        if (configNodeViolatesLockedPath(path, value, lockedPrefixes)) {
          pushIssue(issues, {
            rule: 'locked-key-violation',
            severity: 'error',
            packId: pack.manifest.metadata.id,
            file: file.path,
            path,
            message: `Locked path ${path} cannot be set in layer ${pack.manifest.spec.layer}`,
          });
        }
      });
    }
  }
  return issues;
}

function walkConfigPaths(
  value: unknown,
  pathPrefix: string,
  visit: (path: string, value: unknown) => void,
): void {
  if (pathPrefix.length > 0) {
    visit(pathPrefix, value);
  }
  if (value === null || typeof value !== 'object') {
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      const next = pathPrefix.length > 0 ? `${pathPrefix}.${index}` : `${index}`;
      walkConfigPaths(item, next, visit);
    });
    return;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const next = pathPrefix.length > 0 ? `${pathPrefix}.${key}` : key;
    walkConfigPaths(nested, next, visit);
  }
}

function installedFromPacks(packs: readonly LoadedPack[]): readonly InstalledPack[] {
  return Object.freeze(
    packs.map((pack) => ({
      id: pack.manifest.metadata.id,
      version: pack.manifest.metadata.version,
    })),
  );
}

/** Options for `lintPacks`. */
export type LintOptions = {
  /** Version of the running Ambrosio core; `requires.ambrosio` is checked against it. */
  readonly coreVersion?: string;
};

function unknownCoreVersionIssue(packs: readonly LoadedPack[]): readonly LintIssue[] {
  const ids = packs.map((pack) => pack.manifest.metadata.id).sort(compareText);
  const packId = ids[0];
  if (packId === undefined) {
    return [];
  }
  return [
    {
      rule: 'incompatible-core',
      severity: 'error',
      packId,
      file: 'pack.yaml',
      path: 'spec/requires/ambrosio',
      message:
        'Running core version was not supplied, so spec.requires.ambrosio could not be checked',
    },
  ];
}

/**
 * Runs lint rules across loaded packs; issues are sorted for stable reporting.
 *
 * The running core version must come from the caller. A pack's own version is not the core
 * version, so when it is missing the report carries one error and skips the per-pack core check.
 */
export function lintPacks(packs: readonly LoadedPack[], options: LintOptions = {}): LintReport {
  const indexes = buildIndexes(packs);
  const issues: LintIssue[] = [];
  const coreVersion = options.coreVersion;
  const installed = installedFromPacks(packs);

  if (coreVersion === undefined) {
    issues.push(...unknownCoreVersionIssue(packs));
  }

  for (const pack of packs) {
    issues.push(...collectManifestLockIssues(pack));
    issues.push(...checkPackCompat(pack.manifest, coreVersion, installed));
    for (const file of pack.files) {
      issues.push(...collectUnknownKeyIssues(pack, file.path, file.data));
      issues.push(...collectReferenceIssues(pack, file.path, file.data, indexes));
    }
  }

  issues.push(...collectDuplicateIssues(packs));
  issues.push(...collectLockedPathOverrides(packs));

  const sorted = sortIssues(issues);
  const hasErrors = sorted.some((issue) => issue.severity === 'error');
  return Object.freeze({ issues: sorted, hasErrors });
}
