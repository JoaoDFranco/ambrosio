// SPDX-License-Identifier: Apache-2.0
// Run bundle: step context and tool policy per step, plus hooks config and run marker on the first step.

import { appError, canonicalJson, err, isErr, ok, type Result } from '@ambrosio/kernel';
import type { ContextManifestV2, ToolPolicy } from '@ambrosio/schemas';

import {
  buildCompiledArtifact,
  makeCompiledFile,
  renderSkillMarkdown,
  validateRelativePath,
  validateSkillDescription,
  validateSkillName,
  type CompiledArtifact,
  type CompiledFile,
} from './agent-skill';
import { compileHooksConfig, type HooksConfigCompileInput } from './hooks-config';

export type RunBundleSkill = {
  readonly name: string;
  readonly description: string;
  readonly body: string;
};

export type RunBundleCompileInput = {
  readonly stepId: string;
  readonly prompt: string;
  readonly manifest: ContextManifestV2;
  readonly toolPolicy: ToolPolicy;
  readonly skills: readonly RunBundleSkill[];
  readonly hooks: HooksConfigCompileInput;
  /** Emits the run-wide files (hooks config and run marker) only for the first step of a run. */
  readonly firstStep: boolean;
};

export type RunBundle = CompiledArtifact & {
  readonly excludePaths: readonly string[];
};

const RUN_MARKER_PATH = '.ambrosio/run-marker.json';

export const RUN_BUNDLE_EXCLUDE_PATHS = ['.ambrosio/', '.cursor/hooks.json'] as const;

function validateStepId(stepId: string): Result<void> {
  if (stepId.length === 0 || stepId.includes('/') || stepId.includes('\\')) {
    return err(appError('validation_failed', 'step id must be a single path segment'));
  }
  if (stepId.includes('..')) {
    return err(appError('validation_failed', 'step id must not contain parent segments'));
  }
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(stepId)) {
    return err(appError('validation_failed', 'step id must be a lowercase slug'));
  }
  return ok(undefined);
}

/**
 * Compiles the files of one orchestration step. Paths are relative to the run bundle root: the
 * writer maps `.ambrosio/context/<step>/` and `.ambrosio/steps/<step>/tool-policy.json` into the
 * run directory, and no tool policy exists outside a step directory.
 */
export function compileRunBundle(input: RunBundleCompileInput): Result<RunBundle> {
  const stepCheck = validateStepId(input.stepId);
  if (isErr(stepCheck)) {
    return stepCheck;
  }
  if (input.toolPolicy.stepId !== input.stepId) {
    return err(appError('validation_failed', 'tool policy step id must match run step id'));
  }

  const contextPrefix = `.ambrosio/context/${input.stepId}`;
  const files: CompiledFile[] = [];

  const promptPath = `${contextPrefix}/prompt.md`;
  const promptCheck = validateRelativePath(promptPath);
  if (isErr(promptCheck)) {
    return promptCheck;
  }
  files.push(makeCompiledFile(promptPath, input.prompt));

  const manifestPath = `${contextPrefix}/manifest.json`;
  files.push(makeCompiledFile(manifestPath, `${canonicalJson(input.manifest)}\n`));

  for (const skill of input.skills) {
    const nameCheck = validateSkillName(skill.name);
    if (isErr(nameCheck)) {
      return nameCheck;
    }
    const descriptionCheck = validateSkillDescription(skill.description);
    if (isErr(descriptionCheck)) {
      return descriptionCheck;
    }
    const skillPath = `${contextPrefix}/skills/${skill.name}/SKILL.md`;
    const pathCheck = validateRelativePath(skillPath);
    if (isErr(pathCheck)) {
      return pathCheck;
    }
    files.push(
      makeCompiledFile(skillPath, renderSkillMarkdown(skill.name, skill.description, skill.body)),
    );
  }

  const policyPath = `.ambrosio/steps/${input.stepId}/tool-policy.json`;
  files.push(makeCompiledFile(policyPath, `${canonicalJson(input.toolPolicy)}\n`));

  if (input.firstStep) {
    const hooks = compileHooksConfig(input.hooks);
    if (isErr(hooks)) {
      return hooks;
    }
    files.push(...hooks.value.files);
    files.push(makeCompiledFile(RUN_MARKER_PATH, `${canonicalJson({ version: 1 })}\n`));
  }

  const paths = files.map((file) => file.path);
  const seen = new Set<string>();
  for (const path of paths) {
    if (seen.has(path)) {
      return err(appError('validation_failed', 'duplicate compiled path'));
    }
    seen.add(path);
    const pathCheck = validateRelativePath(path);
    if (isErr(pathCheck)) {
      return pathCheck;
    }
  }

  const artifact = buildCompiledArtifact('run-bundle', files);
  return ok({ ...artifact, excludePaths: [...RUN_BUNDLE_EXCLUDE_PATHS] });
}
