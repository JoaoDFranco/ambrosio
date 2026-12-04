// SPDX-License-Identifier: Apache-2.0
// Cursor hooks.json compilation aligned with the core hooks template placeholders.

import { appError, canonicalJson, err, isErr, ok, type Result } from '@ambrosio/kernel';

import { buildCompiledArtifact, makeCompiledFile, type CompiledArtifact } from './agent-skill';

export const HOOK_EVENTS = [
  'beforeShellExecution',
  'beforeMCPExecution',
  'afterFileEdit',
  'beforeSubmitPrompt',
  'sessionStart',
] as const;

export type HookEvent = (typeof HOOK_EVENTS)[number];

export type HookScriptPaths = {
  readonly beforeShellExecution: string;
  readonly beforeMCPExecution: string;
  readonly afterFileEdit: string;
  readonly beforeSubmitPrompt: string;
  readonly sessionStart: string;
};

export type HooksConfigCompileInput = {
  readonly hooksDir: string;
  readonly worktree: string;
  readonly scripts: HookScriptPaths;
};

const BEFORE_HOOK_EVENTS: readonly HookEvent[] = [
  'beforeShellExecution',
  'beforeMCPExecution',
  'beforeSubmitPrompt',
];

const UNSAFE_SHELL_PATH = /[\s'"`$\\;&|<>()[\]!#*?~]/;

function isHookTemplatePlaceholder(value: string): boolean {
  return /^\{\{[a-zA-Z.]+\}\}$/.test(value);
}

function validateHookPathValue(label: string, value: string): Result<void> {
  if (value.length === 0) {
    return err(appError('validation_failed', `${label} is required`));
  }
  if (value.includes('\0')) {
    return err(appError('validation_failed', `${label} must not contain NUL`));
  }
  if (!isHookTemplatePlaceholder(value) && UNSAFE_SHELL_PATH.test(value)) {
    return err(appError('validation_failed', `${label} must not contain shell metacharacters`));
  }
  return ok(undefined);
}

function validateHookScriptName(script: string): Result<void> {
  if (!/^[\w.-]+\.mjs$/.test(script)) {
    return err(appError('validation_failed', 'hook script must be a single .mjs file name'));
  }
  if (script.includes('/') || script.includes('\\')) {
    return err(appError('validation_failed', 'hook script must be a single path segment'));
  }
  return ok(undefined);
}

function hookCommand(hooksDir: string, script: string, worktree: string): string {
  return `node ${hooksDir}/${script} --root ${worktree}`;
}

function hookEntry(
  event: HookEvent,
  hooksDir: string,
  worktree: string,
  script: string,
): { readonly command: string; readonly failClosed?: true; readonly timeout?: number } {
  const command = hookCommand(hooksDir, script, worktree);
  if (BEFORE_HOOK_EVENTS.includes(event)) {
    return { command, failClosed: true, timeout: 5000 };
  }
  return { command };
}

function buildHooksDocument(input: HooksConfigCompileInput): Result<Record<string, unknown>> {
  const hooksDirCheck = validateHookPathValue('hooksDir', input.hooksDir);
  if (isErr(hooksDirCheck)) {
    return hooksDirCheck;
  }
  const worktreeCheck = validateHookPathValue('worktree', input.worktree);
  if (isErr(worktreeCheck)) {
    return worktreeCheck;
  }
  for (const event of HOOK_EVENTS) {
    const script = input.scripts[event];
    if (typeof script !== 'string' || script.length === 0) {
      return err(appError('validation_failed', 'missing hook script path'));
    }
    const scriptCheck = validateHookScriptName(script);
    if (isErr(scriptCheck)) {
      return scriptCheck;
    }
  }
  // SPIKE(POC-11): confirm sessionStart payload fields injected into the agent context
  const hooks: Record<string, unknown> = {};
  for (const event of HOOK_EVENTS) {
    hooks[event] = [hookEntry(event, input.hooksDir, input.worktree, input.scripts[event])];
  }
  return ok({ version: 1, hooks });
}

/** Compiles `.cursor/hooks.json` for a run worktree. */
export function compileHooksConfig(input: HooksConfigCompileInput): Result<CompiledArtifact> {
  const document = buildHooksDocument(input);
  if (isErr(document)) {
    return document;
  }
  const json = `${canonicalJson(document.value)}\n`;
  return ok(buildCompiledArtifact('run-bundle', [makeCompiledFile('.cursor/hooks.json', json)]));
}
