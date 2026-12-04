// SPDX-License-Identifier: Apache-2.0
// Imports harness artifacts into the neutral artifact IR and compiles native run mounts from it.

import { lstat, readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import type { HarnessAdapterPort, HarnessMountCompiler, RunBundleFile } from '@ambrosio/app-work';
import {
  PAYLOAD_HASH_PREFIX,
  appError,
  err,
  hashPayload,
  isErr,
  ok,
  sha256Hex,
  type Result,
} from '@ambrosio/kernel';
import {
  HarnessMountSchema,
  RelativePathSchema,
  type HarnessArtifactBundle,
  type HarnessArtifactIr,
  type HarnessKind,
  type HarnessMount,
} from '@ambrosio/schemas';
import {
  compareCompiledPaths,
  compileAgentSkill,
  makeCompiledFile,
  validateCredentialFree,
  validateRelativePath,
} from '@ambrosio/renderers';
import { Value } from '@sinclair/typebox/value';
import { parse as yamlParse, stringify as yamlStringify } from 'yaml';

import { isInside, resolveInside, safeSegment } from '../fs/safe-path.js';

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Default chosen: one mebibyte per imported artifact file. */
export const MAX_ARTIFACT_FILE_BYTES = 1_048_576 as const;

export const HARNESS_MOUNT_DIR = 'harness-mount' as const;

type ArtifactLayout = {
  readonly configDir: string;
  readonly rulesDir: string;
  readonly ruleExtension: string;
  readonly agentsDir: string;
  readonly rootFiles: readonly string[];
};

// SPIKE(POC-11): native rule, agent and instruction file locations of each CLI are unverified
const ARTIFACT_LAYOUTS: Readonly<Record<HarnessKind, ArtifactLayout>> = {
  cursor: {
    configDir: '.cursor',
    rulesDir: '.cursor/rules',
    ruleExtension: '.mdc',
    agentsDir: '.cursor/agents',
    rootFiles: [],
  },
  'claude-code': {
    configDir: '.claude',
    rulesDir: '.claude/rules',
    ruleExtension: '.md',
    agentsDir: '.claude/agents',
    rootFiles: ['CLAUDE.md'],
  },
  codex: {
    configDir: '.codex',
    rulesDir: '.codex/rules',
    ruleExtension: '.md',
    agentsDir: '.codex/agents',
    rootFiles: [],
  },
  gemini: {
    configDir: '.gemini',
    rulesDir: '.gemini/rules',
    ruleExtension: '.md',
    agentsDir: '.gemini/agents',
    rootFiles: ['GEMINI.md'],
  },
  opencode: {
    configDir: '.opencode',
    rulesDir: '.opencode/rules',
    ruleExtension: '.md',
    agentsDir: '.opencode/agent',
    rootFiles: [],
  },
};

export type SkippedArtifact = { readonly path: string; readonly reason: string };

export type ArtifactImportOptions = {
  readonly onSkipped?: (entry: SkippedArtifact) => void;
};

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/;

function parseDocument(
  content: string,
): Result<{ frontmatter: Record<string, string>; body: string }> {
  const match = FRONTMATTER.exec(content);
  if (match === null) {
    return ok({ frontmatter: {}, body: content });
  }
  let parsed: unknown;
  try {
    parsed = yamlParse(match[1] ?? '');
  } catch {
    return err(appError('schema_mismatch', 'Frontmatter is not valid YAML'));
  }
  const frontmatter: Record<string, string> = {};
  if (parsed !== null && parsed !== undefined) {
    if (typeof parsed !== 'object' || Array.isArray(parsed)) {
      return err(appError('schema_mismatch', 'Frontmatter is not a mapping'));
    }
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (value === null) {
        frontmatter[key] = '';
      } else if (typeof value === 'string') {
        frontmatter[key] = value;
      } else if (typeof value === 'number' || typeof value === 'boolean') {
        frontmatter[key] = String(value);
      } else if (
        Array.isArray(value) &&
        value.every((item) => typeof item === 'string' || typeof item === 'number')
      ) {
        frontmatter[key] = value.map(String).join(',');
      }
    }
  }
  return ok({ frontmatter, body: match[2] ?? '' });
}

function renderDocument(frontmatter: Readonly<Record<string, string>>, body: string): string {
  if (Object.keys(frontmatter).length === 0) {
    return body;
  }
  const yaml = yamlStringify(frontmatter, { sortMapEntries: true, lineWidth: 0 }).trimEnd();
  return `---\n${yaml}\n---\n${body}`;
}

function globsOf(frontmatter: Readonly<Record<string, string>>): string[] {
  return (frontmatter['globs'] ?? '')
    .split(',')
    .map((glob) => glob.trim())
    .filter((glob) => glob.length > 0);
}

function sha(content: string | Uint8Array): string {
  return `${PAYLOAD_HASH_PREFIX}${sha256Hex(content)}`;
}

function bundleOf(artifacts: readonly HarnessArtifactIr[]): HarnessArtifactBundle {
  const sorted = [...artifacts].sort((a, b) => compareCompiledPaths(a.sourcePath, b.sourcePath));
  return {
    artifacts: sorted,
    bundleSha256: hashPayload(
      sorted.map((artifact) => ({
        kind: artifact.kind,
        name: artifact.name,
        sourceHarness: artifact.sourceHarness,
        contentSha256: artifact.contentSha256,
      })),
    ),
  };
}

type FileRead =
  | { readonly state: 'ok'; readonly content: string }
  | { readonly state: 'skip'; readonly reason: string }
  | { readonly state: 'missing' };

async function readArtifactFile(root: string, relative: string): Promise<Result<FileRead>> {
  const resolved = await resolveInside(root, relative);
  if (!resolved.ok) {
    return resolved.error.code === 'forbidden' ? resolved : ok({ state: 'missing' });
  }
  try {
    const info = await stat(resolved.value);
    if (!info.isFile()) {
      return ok({ state: 'skip', reason: 'not a regular file' });
    }
    if (info.size > MAX_ARTIFACT_FILE_BYTES) {
      return ok({ state: 'skip', reason: 'file is too large' });
    }
    return ok({ state: 'ok', content: await readFile(resolved.value, 'utf8') });
  } catch (cause: unknown) {
    const code = (cause as NodeJS.ErrnoException).code;
    return ok(code === 'ENOENT' ? { state: 'missing' } : { state: 'skip', reason: 'unreadable' });
  }
}

function artifactFrom(
  kind: HarnessArtifactIr['kind'],
  name: string,
  harness: HarnessKind,
  sourcePath: string,
  content: string,
): Result<HarnessArtifactIr> {
  const document = parseDocument(content);
  if (!document.ok) {
    return document;
  }
  return ok({
    kind,
    name,
    sourceHarness: harness,
    sourcePath,
    frontmatter: document.value.frontmatter,
    body: document.value.body,
    appliesTo: globsOf(document.value.frontmatter),
    contentSha256: sha(content),
  });
}

/**
 * Imports the artifacts of one harness, plus `AGENTS.md`, as data. Files are parsed and never
 * executed; anything unrecognised is reported through `onSkipped`.
 */
export async function importHarnessArtifacts(
  input: { readonly from: HarnessKind; readonly path: string },
  options: ArtifactImportOptions = {},
): Promise<Result<HarnessArtifactBundle>> {
  const skip = (entry: SkippedArtifact): void => options.onSkipped?.(entry);
  if (!path.isAbsolute(input.path)) {
    return err(appError('validation_failed', 'The import path must be absolute'));
  }
  const rootInfo = await stat(input.path).catch(() => undefined);
  if (rootInfo === undefined || !rootInfo.isDirectory()) {
    return err(appError('not_found', 'The import path is not a directory'));
  }
  const layout = ARTIFACT_LAYOUTS[input.from];
  const artifacts: HarnessArtifactIr[] = [];

  for (const file of [...new Set([...layout.rootFiles, 'AGENTS.md'])]) {
    const read = await readArtifactFile(input.path, file);
    if (!read.ok) {
      return read;
    }
    if (read.value.state === 'skip') {
      skip({ path: file, reason: read.value.reason });
      continue;
    }
    if (read.value.state === 'missing') {
      continue;
    }
    const name = file.toLowerCase().replace('.', '-');
    const artifact = artifactFrom('rule', name, input.from, file, read.value.content);
    if (artifact.ok) {
      artifacts.push(artifact.value);
    } else {
      skip({ path: file, reason: artifact.error.message });
    }
  }

  const directories = [
    { dir: layout.rulesDir, extension: layout.ruleExtension, kind: 'rule' as const },
    { dir: layout.agentsDir, extension: '.md', kind: 'subagent' as const },
  ];
  for (const { dir, extension, kind } of directories) {
    const resolvedDir = await resolveInside(input.path, dir);
    if (!resolvedDir.ok) {
      if (resolvedDir.error.code === 'forbidden') {
        return resolvedDir;
      }
      continue;
    }
    const names = await readdir(resolvedDir.value).catch(() => [] as string[]);
    for (const entry of [...names].sort()) {
      const relative = `${dir}/${entry}`;
      if (!entry.endsWith(extension)) {
        skip({ path: relative, reason: 'unrecognised file type' });
        continue;
      }
      const name = entry.slice(0, -extension.length);
      if (!SLUG.test(name)) {
        skip({ path: relative, reason: 'name is not a lower-case slug' });
        continue;
      }
      const info = await lstat(path.join(resolvedDir.value, entry)).catch(() => undefined);
      if (info === undefined) {
        continue;
      }
      const read = await readArtifactFile(input.path, relative);
      if (!read.ok) {
        return read;
      }
      if (read.value.state === 'skip') {
        skip({ path: relative, reason: read.value.reason });
        continue;
      }
      if (read.value.state === 'missing') {
        continue;
      }
      const artifact = artifactFrom(kind, name, input.from, relative, read.value.content);
      if (artifact.ok) {
        artifacts.push(artifact.value);
      } else {
        skip({ path: relative, reason: artifact.error.message });
      }
    }
  }
  return ok(bundleOf(artifacts));
}

/** Pure native mount files of one harness: `harness-mount/<kind>/...`. */
export function compileHarnessMount(
  bundle: HarnessArtifactBundle,
  harness: HarnessKind,
): Result<readonly RunBundleFile[]> {
  const layout = ARTIFACT_LAYOUTS[harness];
  const prefix = `${HARNESS_MOUNT_DIR}/${harness}/`;
  const files: RunBundleFile[] = [];
  const add = (relative: string, content: string): Result<void> => {
    const full = `${prefix}${relative}`;
    const valid = validateRelativePath(full);
    if (isErr(valid)) {
      return valid;
    }
    if (files.some((file) => file.path === full)) {
      return err(appError('validation_failed', 'Two artifacts compile to the same path'));
    }
    files.push(makeCompiledFile(full, content));
    return ok(undefined);
  };

  for (const artifact of bundle.artifacts) {
    let added: Result<void> = ok(undefined);
    if (artifact.kind === 'rule') {
      const frontmatter =
        'globs' in artifact.frontmatter || artifact.appliesTo.length === 0
          ? artifact.frontmatter
          : { ...artifact.frontmatter, globs: artifact.appliesTo.join(',') };
      added = add(
        `${layout.rulesDir}/${artifact.name}${layout.ruleExtension}`,
        renderDocument(frontmatter, artifact.body),
      );
    } else if (artifact.kind === 'subagent') {
      added = add(
        `${layout.agentsDir}/${artifact.name}.md`,
        renderDocument(artifact.frontmatter, artifact.body),
      );
    } else if (artifact.kind === 'skill') {
      const skill = compileAgentSkill({
        name: artifact.name,
        description: artifact.frontmatter['description'] ?? '',
        body: artifact.body,
      });
      if (isErr(skill)) {
        return skill;
      }
      for (const file of skill.value.files) {
        added = add(file.path.replace(/^\.claude\//, `${layout.configDir}/`), file.content);
        if (isErr(added)) {
          return added;
        }
      }
    }
    if (isErr(added)) {
      return added;
    }
  }
  const sorted = [...files].sort((a, b) => compareCompiledPaths(a.path, b.path));
  const credentialFree = validateCredentialFree(sorted);
  if (isErr(credentialFree)) {
    return credentialFree;
  }
  return ok(sorted);
}

export class RendererHarnessMountCompiler implements HarnessMountCompiler {
  compile(input: {
    readonly bundle: HarnessArtifactBundle;
    readonly harnesses: readonly HarnessKind[];
  }): Result<readonly RunBundleFile[]> {
    const files: RunBundleFile[] = [];
    for (const harness of [...new Set(input.harnesses)]) {
      const compiled = compileHarnessMount(input.bundle, harness);
      if (!compiled.ok) {
        return compiled;
      }
      files.push(...compiled.value);
    }
    return ok(files);
  }
}

function toRunRelative(runDir: string, target: string): Result<string> {
  if (path.isAbsolute(target)) {
    if (!isInside(runDir, target)) {
      return err(
        appError('precondition_failed', 'A mounted path lies outside the run directory', {
          reason: 'mount_path_outside_run',
        }),
      );
    }
    return ok(path.relative(runDir, target).split(path.sep).join('/'));
  }
  return ok(target);
}

async function insideGitWorktree(start: string): Promise<boolean> {
  let current = start;
  for (;;) {
    if ((await lstat(path.join(current, '.git')).catch(() => undefined)) !== undefined) {
      return true;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
}

/** Import and mount verification for the harness port; mounting never writes. */
export class HarnessArtifactService implements Pick<
  HarnessAdapterPort,
  'importArtifacts' | 'mount'
> {
  readonly #options: ArtifactImportOptions;

  constructor(options: ArtifactImportOptions = {}) {
    this.#options = options;
  }

  importArtifacts(input: {
    readonly from: HarnessKind;
    readonly path: string;
  }): Promise<Result<HarnessArtifactBundle>> {
    return importHarnessArtifacts(input, this.#options);
  }

  async mount(input: Parameters<HarnessAdapterPort['mount']>[0]): Promise<Result<HarnessMount>> {
    if (!path.isAbsolute(input.runDir)) {
      return err(appError('validation_failed', 'The run directory must be absolute'));
    }
    const step = safeSegment(input.stepId);
    if (!step.ok) {
      return step;
    }
    const mountRelative = `${HARNESS_MOUNT_DIR}/${input.harness}`;
    const mountRoot = await resolveInside(input.runDir, mountRelative);
    if (!mountRoot.ok) {
      return mountRoot;
    }
    if (await insideGitWorktree(mountRoot.value)) {
      return err(
        appError('precondition_failed', 'The mount root lies inside a git worktree', {
          reason: 'mount_in_worktree',
        }),
      );
    }
    const compiled = compileHarnessMount(input.bundle, input.harness);
    if (!compiled.ok) {
      return compiled;
    }
    for (const file of compiled.value) {
      const resolved = await resolveInside(input.runDir, file.path);
      if (!resolved.ok) {
        return err(
          appError('invariant_violated', 'A mount file escapes the run directory', {
            path: file.path,
          }),
        );
      }
      let actual: Buffer;
      try {
        actual = await readFile(resolved.value);
      } catch {
        return err(
          appError('invariant_violated', 'A sealed mount file is missing', { path: file.path }),
        );
      }
      if (sha(actual) !== file.sha256) {
        return err(
          appError('invariant_violated', 'A sealed mount file was altered', { path: file.path }),
        );
      }
    }

    const readOnlyMounts: HarnessMount['readOnlyMounts'][number][] = [
      { label: 'tool_policy', relativePath: `steps/${step.value}/tool-policy.json` },
      { label: 'hooks', relativePath: 'hooks.json' },
    ];
    const contextPack = toRunRelative(input.runDir, input.contextPackPath);
    if (!contextPack.ok) {
      return contextPack;
    }
    readOnlyMounts.push({ label: 'context_pack', relativePath: contextPack.value });
    for (const shadow of input.readOnlyShadowPaths) {
      const relative = toRunRelative(input.runDir, shadow);
      if (!relative.ok) {
        return relative;
      }
      readOnlyMounts.push({ label: 'repo_shadow', relativePath: relative.value });
    }
    const mount: HarnessMount = {
      runId: input.runId,
      stepId: input.stepId,
      mountRelativeDir: mountRelative,
      readOnlyMounts,
    };
    if (
      !Value.Check(HarnessMountSchema, mount) ||
      !Value.Check(RelativePathSchema, mountRelative)
    ) {
      return err(
        appError('precondition_failed', 'The mount description is invalid', {
          reason: 'mount_invalid',
        }),
      );
    }
    return ok(mount);
  }
}
