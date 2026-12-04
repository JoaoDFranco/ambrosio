// SPDX-License-Identifier: Apache-2.0
// Foreign agent format detection and mapping to draft trial packages.

import {
  appError,
  assertNever,
  canonicalJson,
  err,
  hashPayload,
  ok,
  isPayloadHash,
  type AppError,
  type Result,
} from '@ambrosio/kernel';
import type {
  AgentPackageManifest,
  AgentPackageSourceManifest,
  BlueprintManifest,
  AgentPackageSource,
  AgentPermissions,
  PackageManifestV2,
} from '@ambrosio/schemas';
import {
  BlueprintManifest as BlueprintManifestSchema,
  PackageManifestV2Schema,
  parseYamlInput,
  validate,
} from '@ambrosio/schemas';

import type { AgentInstall, AgentPackage } from './agent-package';
import {
  computeAgentPackageContentHash,
  validateAgentPackage,
  type AgentPackageFile,
} from './agent-package';
import { upgradeLegacyManifests, validatePackageV2 } from './package-protocol-v2';

export const IMPORT_FORMATS = [
  'ambrosio-package',
  'ambrosio-package-v2',
  'agent-skills-folder',
  'subagent-file',
  'marketplace-plugin',
] as const;
export type ImportFormat = (typeof IMPORT_FORMATS)[number];

export type ImportedFile = {
  readonly content: string;
  readonly frontmatter?: Readonly<Record<string, unknown>>;
};

export type ImportedTree = Readonly<Record<string, ImportedFile>>;

export type ImportSource =
  | { readonly kind: 'git'; readonly url: string; readonly commit: string }
  | {
      readonly kind: 'local' | 'catalogue';
      readonly url?: string;
      readonly commit?: string;
      readonly contentHash?: string;
    };

export type MappedImport = {
  readonly package: AgentPackage;
  /** Every file the package content hash covers, including any generated blueprint. */
  readonly files: readonly AgentPackageFile[];
  readonly install: AgentInstall;
  readonly format: ImportFormat;
  readonly upgraded?: PackageManifestV2;
  readonly manifestV2?: PackageManifestV2;
};

function v2ManifestContentHash(manifest: PackageManifestV2): string {
  const { contentHash: _contentHash, ...body } = manifest;
  void _contentHash;
  return hashPayload(canonicalJson(body));
}

type DraftPackage = {
  readonly package: AgentPackage;
  readonly files: readonly AgentPackageFile[];
};

const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/;
const BLUEPRINT_PATH = 'blueprint.yaml';
const AGENT_MANIFEST_PATH = 'agent.yaml';
const V2_MANIFEST_PATH = 'ambrosio-package.yaml';
const RESERVED_DRAFT_PATHS: readonly string[] = [BLUEPRINT_PATH, AGENT_MANIFEST_PATH];

function treePaths(tree: ImportedTree): readonly string[] {
  return Object.keys(tree);
}

function normalisedFolderName(path: string): string | null {
  const segments = path.split('/').filter((segment) => segment.length > 0);
  if (segments.length !== 1) {
    return null;
  }
  return segments[0] ?? null;
}

function readFrontmatterString(file: ImportedFile | undefined, key: string): string | null {
  const value = file?.frontmatter?.[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function detectAmbrosioPackageV2(tree: ImportedTree): boolean {
  return tree[V2_MANIFEST_PATH] !== undefined;
}

function topLevelSkillPaths(tree: ImportedTree): readonly string[] {
  return treePaths(tree).filter(
    (path) =>
      path.endsWith('/SKILL.md') &&
      normalisedFolderName(path.slice(0, -'/SKILL.md'.length)) !== null,
  );
}

function detectAgentSkillsFolder(tree: ImportedTree): boolean {
  const skillPaths = topLevelSkillPaths(tree);
  const onlyPath = skillPaths[0];
  if (skillPaths.length !== 1 || onlyPath === undefined) {
    return false;
  }
  const folderName = normalisedFolderName(onlyPath.slice(0, -'/SKILL.md'.length));
  const skill = tree[onlyPath];
  const name = readFrontmatterString(skill, 'name');
  return (
    name !== null && name === folderName && readFrontmatterString(skill, 'description') !== null
  );
}

function detectSubagentFile(tree: ImportedTree): boolean {
  const markdownPaths = treePaths(tree).filter(
    (path) =>
      path.endsWith('.md') &&
      path !== 'SKILL.md' &&
      !path.endsWith('/SKILL.md') &&
      !path.includes('/'),
  );
  if (markdownPaths.length !== 1) {
    return false;
  }
  const onlyPath = markdownPaths[0];
  if (onlyPath === undefined) {
    return false;
  }
  return readFrontmatterString(tree[onlyPath], 'name') !== null;
}

function detectMarketplacePlugin(tree: ImportedTree): boolean {
  for (const path of treePaths(tree)) {
    const skillMatch = /^skills\/([^/]+)\/SKILL\.md$/.exec(path);
    if (skillMatch === null) {
      continue;
    }
    const name = skillMatch[1];
    if (name === undefined) {
      continue;
    }
    if (tree[`agents/${name}.md`] !== undefined) {
      return true;
    }
  }
  return false;
}

/** Recognises supported import trees; ambiguous or unknown layouts fail closed. */
export function detectImportFormat(tree: ImportedTree): Result<ImportFormat, AppError> {
  const hasV2 = detectAmbrosioPackageV2(tree);
  const hasLegacy = tree[AGENT_MANIFEST_PATH] !== undefined || tree[BLUEPRINT_PATH] !== undefined;
  if (hasV2 && hasLegacy) {
    return err(
      appError('validation_failed', 'Import tree has both v2 and legacy manifests', {
        reason: 'ambiguous_manifest',
      }),
    );
  }
  const matches: ImportFormat[] = [];
  if (hasV2) {
    matches.push('ambrosio-package-v2');
  }
  if (tree[AGENT_MANIFEST_PATH] !== undefined && !hasV2) {
    matches.push('ambrosio-package');
  }
  if (detectAgentSkillsFolder(tree)) {
    matches.push('agent-skills-folder');
  }
  if (detectSubagentFile(tree)) {
    matches.push('subagent-file');
  }
  if (detectMarketplacePlugin(tree)) {
    matches.push('marketplace-plugin');
  }
  if (matches.length === 1) {
    const format = matches[0];
    if (format === undefined) {
      return err(appError('unsupported', 'Import format could not be determined'));
    }
    return ok(format);
  }
  return err(appError('unsupported', 'Import tree is ambiguous or not recognised'));
}

function assertImportFormat(format: ImportFormat): void {
  switch (format) {
    case 'ambrosio-package':
    case 'ambrosio-package-v2':
    case 'agent-skills-folder':
    case 'subagent-file':
    case 'marketplace-plugin':
      return;
    default:
      assertNever(format);
  }
}

function isPinnedSource(source: ImportSource): boolean {
  if (source.kind === 'git') {
    return GIT_SHA_PATTERN.test(source.commit);
  }
  if (source.kind === 'local') {
    return source.contentHash !== undefined && isPayloadHash(source.contentHash);
  }
  return (
    source.kind === 'catalogue' &&
    source.commit !== undefined &&
    GIT_SHA_PATTERN.test(source.commit)
  );
}

function importSourceToPackageSource(source: ImportSource): AgentPackageSource {
  switch (source.kind) {
    case 'git':
      return Object.freeze({ kind: 'git', url: source.url, commit: source.commit });
    case 'local':
      return Object.freeze({
        kind: 'local',
        ...(source.url !== undefined ? { url: source.url } : {}),
        ...(source.commit !== undefined ? { commit: source.commit } : {}),
      });
    case 'catalogue':
      return Object.freeze({
        kind: 'catalogue',
        ...(source.url !== undefined ? { url: source.url } : {}),
        ...(source.commit !== undefined ? { commit: source.commit } : {}),
      });
    default:
      return assertNever(source);
  }
}

function filesFromTree(tree: ImportedTree): readonly AgentPackageFile[] {
  return Object.freeze(
    Object.entries(tree).map(([path, file]) => Object.freeze({ path, content: file.content })),
  );
}

function licenseFromTree(tree: ImportedTree): string {
  const licenseFile = tree['LICENSE'] ?? tree['LICENSE.txt'] ?? tree['LICENSE.md'];
  if (licenseFile === undefined) {
    return '';
  }
  const firstLine = licenseFile.content.split('\n')[0]?.trim() ?? '';
  return firstLine.length > 0 ? firstLine : licenseFile.content.trim();
}

function permissionsFromFrontmatter(
  frontmatter: Readonly<Record<string, unknown>> | undefined,
): AgentPermissions {
  const shell: string[] = [];
  const tools = frontmatter?.['tools'] ?? frontmatter?.['allowed-tools'];
  if (Array.isArray(tools)) {
    for (const entry of tools) {
      if (typeof entry === 'string' && entry.length > 0) {
        shell.push(entry);
      }
    }
  } else if (typeof tools === 'string' && tools.length > 0) {
    for (const part of tools.split(/[\s,]+/)) {
      const trimmed = part.trim();
      if (trimmed.length > 0) {
        shell.push(trimmed);
      }
    }
  }
  return Object.freeze({ shell, mcp: [], network: false, scripts: [] });
}

function buildImportBlueprint(
  key: string,
  description: string,
  instructionsPath: string,
  skillPaths: readonly string[],
): BlueprintManifest {
  return {
    apiVersion: 'ambrosio/v1',
    kind: 'Blueprint',
    metadata: {
      key,
      version: '0.1.0',
      role: 'agent',
      description,
    },
    spec: {
      lane: 'interactive',
      modelClass: 'fast-coder',
      thinking: 'medium',
      runtime: ['cursor-sdk-local'],
      instructions: instructionsPath,
      skills: [...skillPaths],
      rubrics: [],
      context: {
        knowledgeFlavours: [],
        scope: 'none',
        maxTokens: 8000,
      },
      tools: {
        shell: { allow: [], deny: [] },
        mcp: [],
        network: false,
      },
      inputs: { schema: 'schemas/empty.json' },
      outputs: [{ path: 'response.md', schema: 'schemas/empty.json' }],
      budgets: { maxTurns: 20, timeoutSec: 600 },
      evals: '',
    },
  } satisfies BlueprintManifest;
}

function buildDraftManifest(
  key: string,
  description: string,
  source: ImportSource,
  permissions: AgentPermissions,
  tree: ImportedTree,
  contentHash: string,
): AgentPackageManifest {
  return {
    apiVersion: 'ambrosio/v1',
    kind: 'AgentPackage',
    metadata: {
      key,
      version: '0.1.0',
      description,
      license: licenseFromTree(tree),
      source: importSourceToPackageSource(source),
      contentHash,
    },
    spec: {
      blueprint: BLUEPRINT_PATH,
      card: {
        whenToUse: [],
        notFor: [],
        inputs: [],
        outputs: [],
        typicalCost: { minutes: 0, cursorUsage: 'low' },
      },
      permissions,
      knowledgeBag: {
        required: false,
        layers: ['public'],
        tokenBudget: 1500,
      },
      compat: { ambrosio: '>=1.1.0' },
    },
  } satisfies AgentPackageManifest;
}

function buildValidatedDraftPackage(
  tree: ImportedTree,
  source: ImportSource,
  key: string,
  description: string,
  instructionsPath: string,
  skillPaths: readonly string[],
  permissions: AgentPermissions,
): Result<DraftPackage, AppError> {
  const reserved = RESERVED_DRAFT_PATHS.filter((path) => tree[path] !== undefined);
  if (reserved.length > 0) {
    return err(
      appError('validation_failed', 'Imported tree must not contain a reserved package path', {
        reason: 'reserved_path',
        paths: reserved,
      }),
    );
  }
  const blueprint = buildImportBlueprint(key, description, instructionsPath, skillPaths);
  const blueprintContent = JSON.stringify(blueprint);
  const files: readonly AgentPackageFile[] = Object.freeze([
    ...filesFromTree(tree),
    Object.freeze({ path: BLUEPRINT_PATH, content: blueprintContent }),
  ]);

  const provisional = buildDraftManifest(
    key,
    description,
    source,
    permissions,
    tree,
    `sha256:${'0'.repeat(64)}`,
  );
  const recomputed = computeAgentPackageContentHash(provisional, files);
  if (!recomputed.ok) {
    return recomputed;
  }
  const manifest = buildDraftManifest(
    key,
    description,
    source,
    permissions,
    tree,
    recomputed.value,
  );
  const validated = validateAgentPackage(manifest, files);
  if (!validated.ok) {
    return validated;
  }
  return ok(Object.freeze({ package: validated.value, files }));
}

function draftFromAgentSkillsFolder(
  tree: ImportedTree,
  source: ImportSource,
): Result<DraftPackage, AppError> {
  const skillPaths = topLevelSkillPaths(tree);
  const path = skillPaths[0];
  if (skillPaths.length !== 1 || path === undefined) {
    return err(
      appError('validation_failed', 'Agent skill folder import requires exactly one skill folder'),
    );
  }
  const folderName = normalisedFolderName(path.slice(0, -'/SKILL.md'.length));
  if (folderName === null) {
    return err(appError('validation_failed', 'Agent skill folder layout is invalid'));
  }
  const skill = tree[path];
  const name = readFrontmatterString(skill, 'name');
  if (name !== folderName) {
    return err(
      appError('validation_failed', 'Agent skill folder name must match SKILL frontmatter name', {
        folder: folderName,
        frontmatter: name,
      }),
    );
  }
  const description = readFrontmatterString(skill, 'description') ?? 'Imported skill folder';
  return buildValidatedDraftPackage(
    tree,
    source,
    folderName,
    description,
    path,
    [folderName],
    permissionsFromFrontmatter(skill?.frontmatter),
  );
}

function draftFromSubagentFile(
  tree: ImportedTree,
  source: ImportSource,
): Result<DraftPackage, AppError> {
  const markdownPaths = treePaths(tree).filter(
    (path) =>
      path.endsWith('.md') &&
      path !== 'SKILL.md' &&
      !path.endsWith('/SKILL.md') &&
      !path.includes('/'),
  );
  const onlyPath = markdownPaths[0];
  if (onlyPath === undefined) {
    return err(appError('validation_failed', 'Subagent import requires a single markdown file'));
  }
  const file = tree[onlyPath];
  const name = readFrontmatterString(file, 'name');
  if (name === null) {
    return err(appError('validation_failed', 'Subagent file requires a frontmatter name'));
  }
  const description = readFrontmatterString(file, 'description') ?? 'Imported subagent';
  return buildValidatedDraftPackage(
    tree,
    source,
    name,
    description,
    onlyPath,
    [],
    permissionsFromFrontmatter(file?.frontmatter),
  );
}

function draftFromMarketplacePlugin(
  tree: ImportedTree,
  source: ImportSource,
): Result<DraftPackage, AppError> {
  for (const path of treePaths(tree)) {
    const skillMatch = /^skills\/([^/]+)\/SKILL\.md$/.exec(path);
    if (skillMatch === null) {
      continue;
    }
    const name = skillMatch[1];
    if (name === undefined || tree[`agents/${name}.md`] === undefined) {
      continue;
    }
    const skill = tree[path];
    const description =
      readFrontmatterString(skill, 'description') ?? 'Imported marketplace plugin agent';
    return buildValidatedDraftPackage(
      tree,
      source,
      name,
      description,
      `agents/${name}.md`,
      [`skills/${name}`],
      permissionsFromFrontmatter(skill?.frontmatter),
    );
  }
  return err(appError('validation_failed', 'Marketplace plugin layout is invalid'));
}

function trialInstall(agentKey: string, version: string, pkg: AgentPackage): AgentInstall {
  return Object.freeze({
    agentKey,
    version,
    status: 'trial',
    pinned: false,
    scriptsTrusted: false,
    versionHistory: Object.freeze([]),
    package: pkg,
  });
}

/** Maps a recognised import tree to a draft trial package with a pinned source. */
export function mapImportToPackage(
  tree: ImportedTree,
  source: ImportSource,
): Result<MappedImport, AppError> {
  if (!isPinnedSource(source)) {
    return err(
      appError('validation_failed', 'Import source must be pinned to a commit or content hash', {
        reason: 'unpinned_source',
      }),
    );
  }

  const detected = detectImportFormat(tree);
  if (!detected.ok) {
    return detected;
  }
  assertImportFormat(detected.value);

  if (detected.value === 'ambrosio-package-v2') {
    const manifestFile = tree[V2_MANIFEST_PATH];
    if (manifestFile === undefined) {
      return err(appError('validation_failed', 'V2 import is missing ambrosio-package.yaml'));
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(manifestFile.content);
    } catch {
      return err(
        appError('validation_failed', 'ambrosio-package.yaml must be JSON for domain import'),
      );
    }
    const parsed = parseYamlInput(PackageManifestV2Schema, decoded, V2_MANIFEST_PATH);
    if (!parsed.ok) {
      return parsed;
    }
    const validated = validatePackageV2(parsed.value);
    if (!validated.ok) {
      return validated;
    }
    if (validated.value.contentHash === undefined) {
      return err(
        appError('validation_failed', 'V2 import requires a pinned contentHash on the manifest', {
          reason: 'missing_content_hash',
        }),
      );
    }
    const expectedHash = v2ManifestContentHash(validated.value);
    if (validated.value.contentHash !== expectedHash) {
      return err(
        appError('validation_failed', 'V2 manifest contentHash does not match the manifest body', {
          reason: 'content_hash_mismatch',
        }),
      );
    }
    const files = filesFromTree(tree);
    const syntheticManifest: AgentPackageManifest = {
      apiVersion: 'ambrosio/v1',
      kind: 'AgentPackage',
      metadata: {
        key: validated.value.key,
        version: validated.value.version,
        description: validated.value.description,
        license: validated.value.license,
        source: importSourceToPackageSource(source),
        contentHash: expectedHash,
      },
      spec: {
        blueprint: BLUEPRINT_PATH,
        card: {
          whenToUse: [],
          notFor: [],
          inputs: [],
          outputs: [],
          typicalCost: { minutes: 0, cursorUsage: 'low' },
        },
        permissions: { shell: [], mcp: [], network: false, scripts: [] },
        knowledgeBag: { required: false, layers: ['public'], tokenBudget: 1000 },
        compat: { ambrosio: '>=1.1.0' },
      },
    };
    const blueprintPayload: BlueprintManifest = {
      apiVersion: 'ambrosio/v1',
      kind: 'Blueprint',
      metadata: {
        key: validated.value.key,
        version: validated.value.version,
        role: String(validated.value.category),
        description: validated.value.description,
      },
      spec: validated.value.spec,
    };
    const filesWithBlueprint: readonly AgentPackageFile[] = Object.freeze([
      ...files,
      Object.freeze({
        path: BLUEPRINT_PATH,
        content: JSON.stringify(blueprintPayload),
      }),
    ]);
    const validatedPackage = validateAgentPackage(syntheticManifest, filesWithBlueprint);
    if (!validatedPackage.ok) {
      return validatedPackage;
    }
    const install = trialInstall(
      validated.value.key,
      validated.value.version,
      validatedPackage.value,
    );
    return ok(
      Object.freeze({
        format: detected.value,
        package: validatedPackage.value,
        files: filesWithBlueprint,
        install: Object.freeze({ ...install, status: 'trial' as const }),
        manifestV2: validated.value,
      }),
    );
  }

  if (detected.value === 'ambrosio-package') {
    const agentFile = tree['agent.yaml'];
    if (agentFile === undefined) {
      return err(appError('validation_failed', 'Ambrosio import is missing agent.yaml'));
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(agentFile.content);
    } catch {
      return err(
        appError('validation_failed', 'Ambrosio agent.yaml must be JSON for domain import'),
      );
    }
    const files = filesFromTree(tree);
    const validated = validateAgentPackage(parsed, files);
    if (!validated.ok) {
      return validated;
    }
    let blueprint: BlueprintManifest | undefined;
    const blueprintFile = tree[BLUEPRINT_PATH];
    if (blueprintFile !== undefined) {
      let blueprintDecoded: unknown;
      try {
        blueprintDecoded = JSON.parse(blueprintFile.content);
      } catch {
        return err(
          appError('validation_failed', 'blueprint.yaml must be JSON for domain import'),
        );
      }
      const blueprintValid = validate(BlueprintManifestSchema, blueprintDecoded);
      if (!blueprintValid.ok) {
        return blueprintValid;
      }
      blueprint = blueprintValid.value;
    }
    const upgraded = upgradeLegacyManifests({
      blueprint,
      agent: validated.value.manifest as AgentPackageManifest | AgentPackageSourceManifest,
    });
    if (blueprint !== undefined && !upgraded.ok) {
      return upgraded;
    }
    const install = trialInstall(
      validated.value.manifest.metadata.key,
      validated.value.manifest.metadata.version,
      validated.value,
    );
    return ok(
      Object.freeze({
        format: detected.value,
        package: validated.value,
        files,
        install: Object.freeze({ ...install, status: 'trial' as const }),
        ...(upgraded.ok ? { upgraded: upgraded.value.manifest } : {}),
      }),
    );
  }

  let draftPackage: Result<DraftPackage, AppError>;
  switch (detected.value) {
    case 'agent-skills-folder':
      draftPackage = draftFromAgentSkillsFolder(tree, source);
      break;
    case 'subagent-file':
      draftPackage = draftFromSubagentFile(tree, source);
      break;
    case 'marketplace-plugin':
      draftPackage = draftFromMarketplacePlugin(tree, source);
      break;
    default:
      return assertNever(detected.value);
  }
  if (!draftPackage.ok) {
    return draftPackage;
  }

  return ok(
    Object.freeze({
      format: detected.value,
      package: draftPackage.value.package,
      files: draftPackage.value.files,
      install: trialInstall(
        draftPackage.value.package.manifest.metadata.key,
        draftPackage.value.package.manifest.metadata.version,
        draftPackage.value.package,
      ),
    }),
  );
}
