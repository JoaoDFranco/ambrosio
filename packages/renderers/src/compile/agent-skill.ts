// SPDX-License-Identifier: Apache-2.0
// Agent Skills folder compilation and shared compiled-artifact helpers.

import {
  PAYLOAD_HASH_PREFIX,
  appError,
  hashPayload,
  sha256Hex,
  err,
  isErr,
  ok,
  type Result,
} from '@ambrosio/kernel';
import { COMPILE_TARGETS, type CompileTarget } from '@ambrosio/schemas';
import { stringify as yamlStringify } from 'yaml';

export type CompileTargetKind = CompileTarget;

export const COMPILE_TARGET_KINDS = COMPILE_TARGETS;

export type CompiledFile = {
  readonly path: string;
  readonly content: string;
  readonly sha256: string;
};

export type CompiledArtifact = {
  readonly target: CompileTargetKind;
  readonly files: readonly CompiledFile[];
  readonly contentHash: string;
};

/** Lowercase letters, digits and single hyphens between segments. */
export const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const SKILL_NAME_MAX_LENGTH = 64;

export const SKILL_DESCRIPTION_MAX_LENGTH = 1024;

export type AgentSkillResource = {
  readonly path: string;
  readonly content: string;
};

export type AgentSkillScript = {
  readonly path: string;
  readonly content: string;
};

export type AgentSkillCompileInput = {
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly resources?: readonly AgentSkillResource[];
  readonly scripts?: readonly AgentSkillScript[];
  readonly scriptsTrusted?: boolean;
};

export type AgentSkillCompileOutput = CompiledArtifact & {
  readonly omittedScripts: readonly string[];
};

function contentSha256(content: string): string {
  return `${PAYLOAD_HASH_PREFIX}${sha256Hex(content)}`;
}

function makeFile(path: string, content: string): CompiledFile {
  return { path, content, sha256: contentSha256(content) };
}

export function makeCompiledFile(path: string, content: string): CompiledFile {
  return makeFile(path, content);
}

/** Lexicographic path order by UTF-16 code units (stable across runtimes). */
export function compareCompiledPaths(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

export function validateRelativePath(path: string): Result<void> {
  if (path.includes('\0')) {
    return err(appError('validation_failed', 'path must not contain NUL'));
  }
  if (path.length === 0 || path.startsWith('/') || path.includes('\\')) {
    return err(appError('validation_failed', 'path must be relative POSIX'));
  }
  if (path.endsWith('/')) {
    return err(appError('validation_failed', 'path must not end with a slash'));
  }
  const segments = path.split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '..' || segment === '.')) {
    return err(appError('validation_failed', 'path must not contain parent or empty segments'));
  }
  return ok(undefined);
}

function validateUniquePaths(paths: readonly string[]): Result<void> {
  const seen = new Set<string>();
  for (const path of paths) {
    if (seen.has(path)) {
      return err(appError('validation_failed', 'duplicate compiled path'));
    }
    seen.add(path);
  }
  return ok(undefined);
}

function sortFiles(files: readonly CompiledFile[]): readonly CompiledFile[] {
  return [...files].sort((left, right) => compareCompiledPaths(left.path, right.path));
}

export function buildContentHash(files: readonly CompiledFile[]): string {
  const sorted = sortFiles(files);
  const payload = sorted.map((file) => ({ path: file.path, sha256: file.sha256 }));
  return hashPayload(payload);
}

export function buildCompiledArtifact(
  target: CompileTargetKind,
  files: readonly CompiledFile[],
): CompiledArtifact {
  const sorted = sortFiles(files);
  return {
    target,
    files: sorted,
    contentHash: buildContentHash(sorted),
  };
}

export function validateSkillName(name: string): Result<void> {
  if (name.length === 0 || name.length > SKILL_NAME_MAX_LENGTH) {
    return err(appError('validation_failed', 'skill name length out of range'));
  }
  if (!SKILL_NAME_PATTERN.test(name)) {
    return err(appError('validation_failed', 'skill name has invalid characters'));
  }
  return ok(undefined);
}

export function validateSkillDescription(description: string): Result<void> {
  if (description.length === 0) {
    return err(appError('validation_failed', 'skill description is required'));
  }
  if (description.length > SKILL_DESCRIPTION_MAX_LENGTH) {
    return err(appError('validation_failed', 'skill description is too long'));
  }
  return ok(undefined);
}

export function renderSkillMarkdown(name: string, description: string, body: string): string {
  const frontmatter = yamlStringify(
    { name, description },
    { sortMapEntries: true, lineWidth: 0 },
  ).trimEnd();
  return `---\n${frontmatter}\n---\n${body}`;
}

const PRIVATE_KEY_HEADER_RE = /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/;
const GITHUB_TOKEN_RE = /\bghp_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/;
const SLACK_TOKEN_RE = /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/;
const AWS_KEY_RE = /\bAKIA[0-9A-Z]{16}\b/;
const API_KEY_ASSIGN_RE = /\b\w*api_key\s*=\s*\S+/i;
// Values must mix letters and digits so guidance such as `token: required` stays allowed.
const SECRET_KEY_ASSIGN_RE =
  /[\w-]*(?:api[_-]?key|password|passwd|secret|token|authorization)["']?\s*[:=]\s*["']?(?=[^\s"',;]*[A-Za-z])(?=[^\s"',;]*\d)[^\s"',;]{8,}/i;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9\-._~+/]{16,}=*/i;
const URL_CREDENTIALS_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i;

const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  PRIVATE_KEY_HEADER_RE,
  GITHUB_TOKEN_RE,
  SLACK_TOKEN_RE,
  AWS_KEY_RE,
  API_KEY_ASSIGN_RE,
  SECRET_KEY_ASSIGN_RE,
  BEARER_RE,
  URL_CREDENTIALS_RE,
];

function containsCredentialValue(text: string): boolean {
  return CREDENTIAL_PATTERNS.some((pattern) => pattern.test(text));
}

/** Rejects compiled files whose path or content embeds a recognisable secret value. */
export function validateCredentialFree(files: readonly CompiledFile[]): Result<void> {
  for (const file of files) {
    if (containsCredentialValue(file.path) || containsCredentialValue(file.content)) {
      return err(
        appError(
          'validation_failed',
          `compiled file ${file.path} must not contain credential values`,
        ),
      );
    }
  }
  return ok(undefined);
}

function isBagPath(path: string): boolean {
  return path === 'bag' || path.startsWith('bag/');
}

/** Compiles one Agent Skills export under `.claude/skills/<name>/`. */
export function compileAgentSkill(input: AgentSkillCompileInput): Result<AgentSkillCompileOutput> {
  const nameCheck = validateSkillName(input.name);
  if (isErr(nameCheck)) {
    return nameCheck;
  }
  const descriptionCheck = validateSkillDescription(input.description);
  if (isErr(descriptionCheck)) {
    return descriptionCheck;
  }

  const files: CompiledFile[] = [];
  const skillRoot = `.claude/skills/${input.name}`;
  const skillPath = `${skillRoot}/SKILL.md`;
  files.push(makeFile(skillPath, renderSkillMarkdown(input.name, input.description, input.body)));

  const omittedScripts: string[] = [];
  const pathList: string[] = [skillPath];

  for (const resource of input.resources ?? []) {
    if (isBagPath(resource.path)) {
      return err(
        appError('validation_failed', 'skill export must not include knowledge bag paths'),
      );
    }
    const resourcePathCheck = validateRelativePath(resource.path);
    if (isErr(resourcePathCheck)) {
      return resourcePathCheck;
    }
    const rel = `${skillRoot}/${resource.path}`;
    const pathCheck = validateRelativePath(rel);
    if (isErr(pathCheck)) {
      return pathCheck;
    }
    pathList.push(rel);
    files.push(makeFile(rel, resource.content));
  }

  const trusted = input.scriptsTrusted === true;
  for (const script of input.scripts ?? []) {
    if (isBagPath(script.path)) {
      return err(
        appError('validation_failed', 'skill export must not include knowledge bag paths'),
      );
    }
    const scriptPathCheck = validateRelativePath(script.path);
    if (isErr(scriptPathCheck)) {
      return scriptPathCheck;
    }
    const rel = `${skillRoot}/${script.path}`;
    const pathCheck = validateRelativePath(rel);
    if (isErr(pathCheck)) {
      return pathCheck;
    }
    if (!trusted) {
      omittedScripts.push(rel);
      continue;
    }
    pathList.push(rel);
    files.push(makeFile(rel, script.content));
  }

  const unique = validateUniquePaths(pathList);
  if (isErr(unique)) {
    return unique;
  }
  const credentialCheck = validateCredentialFree(files);
  if (isErr(credentialCheck)) {
    return credentialCheck;
  }

  const artifact = buildCompiledArtifact('agent-skills', files);
  omittedScripts.sort(compareCompiledPaths);
  return ok({ ...artifact, omittedScripts });
}
