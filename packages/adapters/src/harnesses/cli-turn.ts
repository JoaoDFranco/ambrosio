// SPDX-License-Identifier: Apache-2.0
// Shared turn engine for coding CLIs: preconditions, environment checks, budgets and cancellation.

import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import type {
  HarnessAdapterPort,
  HarnessSpawnContext,
  HarnessTurnHandle,
} from '@ambrosio/app-work';
import {
  appError,
  err,
  ok,
  sha256Hex,
  PAYLOAD_HASH_PREFIX,
  type AppError,
  type Clock,
  type Result,
} from '@ambrosio/kernel';
import {
  FORBIDDEN_CLI_FLAGS,
  ToolPolicy,
  withMandatoryDenials,
  type HarnessKind,
  type HarnessProbeResult,
  type HarnessTurnOutcome,
  type HarnessTurnRequest,
  type RunEvent,
  type RunStepSpec,
} from '@ambrosio/schemas';
import { Value } from '@sinclair/typebox/value';

import { isInside, resolveInside } from '../fs/safe-path.js';
import { createSecretRedactorFor } from './redaction.js';
import { DENIED_ENV_KEYS } from '../system/env.js';
import {
  HARNESS_MAX_OUTPUT_BYTES,
  type StreamingProcess,
  type StreamingProcessSpec,
} from '../system/process.js';
import { isDeniedSecretEnvKey } from '../secrets/redact.js';

import {
  RunEventSequencer,
  mapLineToRunEvents,
  type CursorStreamLine,
} from './cursor/stream-json.js';

/** Time between SIGTERM and SIGKILL when a turn is stopped. */
export const CLI_KILL_GRACE_MS = 5_000 as const;

export const RUN_TOKEN_ENV_NAME = 'AMBROSIO_RUN_TOKEN' as const;

export type HookLayer = 'native' | 'shims_only';

export type SpawnStreamingFn = (spec: StreamingProcessSpec) => Promise<Result<StreamingProcess>>;

export type HarnessCliBinding = {
  readonly binary: string;
  readonly versionArgs: readonly string[];
  readonly authEnvName: string | null;
  readonly credentialKey: string | null;
  readonly hookLayer: HookLayer;
  /** Environment variable that points the CLI at its configuration directory, if it has one. */
  readonly mountEnvName: string | null;
  readonly notLoggedInPattern: RegExp;
  readonly quotaPattern: RegExp;
  runArgs(spec: RunStepSpec, spawn: HarnessSpawnContext): readonly string[];
  parseLine(line: string): Result<CursorStreamLine>;
};

export type HarnessAdapterDeps = {
  readonly kind: HarnessKind;
  readonly binding: HarnessCliBinding;
  readonly spawn: SpawnStreamingFn;
  readonly clock: Clock;
  readonly nextTurnId: () => string;
  probeKind(kind: HarnessKind): Promise<HarnessProbeResult>;
  readonly artifacts: Pick<HarnessAdapterPort, 'importArtifacts' | 'mount'>;
};

const SHA256_REF = /^sha256:[0-9a-f]{64}$/;

export function findForbiddenArgument(args: readonly string[]): string | undefined {
  return args.find((arg) =>
    FORBIDDEN_CLI_FLAGS.some((flag) => arg === flag || arg.startsWith(flag)),
  );
}

function isDeniedKey(key: string): boolean {
  const upper = key.toUpperCase();
  return DENIED_ENV_KEYS.some((denied) => denied === upper) || isDeniedSecretEnvKey(key);
}

/**
 * Defensive pre-spawn check: a credential-shaped variable must be listed as allowed, and the
 * allowed list holds nothing beyond the binding's variable and the run token.
 */
export function checkSpawnEnvironment(
  env: Readonly<Record<string, string>>,
  allowedSecretKeys: readonly string[],
  permitted: readonly string[],
): Result<void> {
  for (const key of allowedSecretKeys) {
    if (!permitted.includes(key)) {
      return err(
        appError('forbidden', 'The child environment allows a secret the harness does not need'),
      );
    }
  }
  for (const key of Object.keys(env)) {
    if (isDeniedKey(key) && !allowedSecretKeys.includes(key)) {
      return err(appError('forbidden', 'The child environment holds an unlisted secret variable'));
    }
  }
  return ok(undefined);
}

export function permittedSecretKeys(binding: HarnessCliBinding): readonly string[] {
  return binding.authEnvName === null
    ? [RUN_TOKEN_ENV_NAME]
    : [binding.authEnvName, RUN_TOKEN_ENV_NAME];
}

function precondition(message: string, reason: string): AppError {
  return appError('precondition_failed', message, { reason });
}

async function readJsonFile(file: string): Promise<unknown> {
  return JSON.parse(await readFile(file, 'utf8')) as unknown;
}

async function realUnder(runDir: string, file: string): Promise<Result<string>> {
  if (!path.isAbsolute(file)) {
    return err(precondition('A run file path must be absolute', 'run_file_not_absolute'));
  }
  if (!isInside(runDir, file)) {
    return err(precondition('A run file lies outside the run directory', 'run_file_outside_run'));
  }
  const resolved = await resolveInside(runDir, path.relative(runDir, file));
  if (!resolved.ok) {
    return err(precondition('A run file escapes the run directory', 'run_file_outside_run'));
  }
  return resolved;
}

async function realPathOrSelf(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch {
    return path.resolve(target);
  }
}

/** Fails closed when the policy, hooks or mount are missing, invalid or inside the worktree. */
export async function checkTurnPreconditions(
  request: HarnessTurnRequest,
  spec: RunStepSpec,
  spawn: HarnessSpawnContext,
): Promise<Result<void>> {
  if (!SHA256_REF.test(spec.blueprint.compiledHash)) {
    return err(precondition('The blueprint hash is not pinned', 'blueprint_hash_missing'));
  }
  if (!SHA256_REF.test(request.policyBundleHash)) {
    return err(precondition('The policy bundle hash is not pinned', 'policy_hash_missing'));
  }
  if (!path.isAbsolute(spawn.runDir) || !path.isAbsolute(spec.worktreePath)) {
    return err(precondition('Run and worktree paths must be absolute', 'path_not_absolute'));
  }
  const worktree = await realPathOrSelf(spec.worktreePath);
  const runDir = await realPathOrSelf(spawn.runDir);
  if (isInside(worktree, runDir)) {
    return err(precondition('The run directory lies inside the worktree', 'run_dir_in_worktree'));
  }

  const policyPath = await realUnder(spawn.runDir, spawn.toolPolicyPath);
  if (!policyPath.ok) {
    return policyPath;
  }
  const hooksPath = await realUnder(spawn.runDir, spawn.hooksPath);
  if (!hooksPath.ok) {
    return hooksPath;
  }
  const mountPath = await realUnder(spawn.runDir, spawn.mountRoot);
  if (!mountPath.ok) {
    return mountPath;
  }
  for (const resolved of [policyPath.value, hooksPath.value, mountPath.value]) {
    if (isInside(worktree, resolved)) {
      return err(precondition('A run file lies inside the worktree', 'run_file_in_worktree'));
    }
  }

  let policy: unknown;
  try {
    policy = await readJsonFile(policyPath.value);
  } catch {
    return err(precondition('The tool policy is missing or unreadable', 'tool_policy_missing'));
  }
  if (!Value.Check(ToolPolicy, policy)) {
    return err(precondition('The tool policy is invalid', 'tool_policy_invalid'));
  }
  const hardened = withMandatoryDenials(policy);
  if (hardened.runId !== request.runId || hardened.stepId !== request.stepId) {
    return err(precondition('The tool policy belongs to another step', 'tool_policy_mismatch'));
  }

  let hooks: unknown;
  try {
    hooks = await readJsonFile(hooksPath.value);
  } catch {
    return err(precondition('The hooks configuration is missing or unreadable', 'hooks_missing'));
  }
  if (hooks === null || typeof hooks !== 'object' || Array.isArray(hooks)) {
    return err(precondition('The hooks configuration is invalid', 'hooks_invalid'));
  }
  const mountStat = await stat(mountPath.value).catch(() => undefined);
  if (mountStat === undefined || !mountStat.isDirectory()) {
    return err(precondition('The harness mount directory is missing', 'mount_missing'));
  }
  return ok(undefined);
}

type StopReason =
  | { readonly kind: 'timeout' }
  | { readonly kind: 'budget_exceeded'; readonly message: string }
  | { readonly kind: 'cancelled'; readonly reason: string };

function exitCodeOf(code: number | null): number {
  return code ?? -1;
}

async function collectArtifacts(
  spec: RunStepSpec,
  spawn: HarnessSpawnContext,
): Promise<HarnessTurnOutcome['artifacts']> {
  const artifacts: { path: string; sha256: string }[] = [];
  for (const output of spec.outputs) {
    const resolved = await resolveInside(spawn.runDir, output.path);
    if (!resolved.ok) {
      continue;
    }
    try {
      const content = await readFile(resolved.value);
      artifacts.push({ path: output.path, sha256: `${PAYLOAD_HASH_PREFIX}${sha256Hex(content)}` });
    } catch {
      continue;
    }
  }
  return artifacts;
}

/** Validates, spawns and supervises one CLI turn. */
export async function startCliTurn(
  deps: HarnessAdapterDeps,
  request: HarnessTurnRequest,
  spec: RunStepSpec,
  spawn: HarnessSpawnContext,
): Promise<Result<HarnessTurnHandle>> {
  const { binding } = deps;
  if (request.harness !== deps.kind) {
    return err(appError('validation_failed', 'The request targets another harness'));
  }
  const args = binding.runArgs(spec, spawn);
  if (findForbiddenArgument(args) !== undefined) {
    return err(appError('forbidden', 'Process arguments include a forbidden flag'));
  }
  const envCheck = checkSpawnEnvironment(
    spawn.env,
    spawn.allowedSecretKeys,
    permittedSecretKeys(binding),
  );
  if (!envCheck.ok) {
    return envCheck;
  }
  if (binding.authEnvName === null || spawn.env[binding.authEnvName] === undefined) {
    return err(
      appError('precondition_failed', 'The harness is not signed in', {
        reason: 'harness_not_ready',
      }),
    );
  }
  const preconditions = await checkTurnPreconditions(request, spec, spawn);
  if (!preconditions.ok) {
    return preconditions;
  }

  const knownSecrets = spawn.allowedSecretKeys
    .map((key) => spawn.env[key])
    .filter((value): value is string => value !== undefined);
  const redaction = createSecretRedactorFor(knownSecrets);
  const childEnv: Record<string, string> = {
    ...spawn.env,
    ...(binding.mountEnvName === null ? {} : { [binding.mountEnvName]: spawn.mountRoot }),
  };
  const started = await deps.spawn({
    command: binding.binary,
    args,
    cwd: spec.worktreePath,
    env: childEnv,
    maxOutputBytes: HARNESS_MAX_OUTPUT_BYTES,
  });
  if (!started.ok) {
    if (started.error.code === 'unavailable') {
      return err(
        appError('unavailable', 'The harness binary was not found', { reason: 'binary_not_found' }),
      );
    }
    return started;
  }
  return ok(superviseTurn(deps, request, spec, spawn, started.value, redaction));
}

function superviseTurn(
  deps: HarnessAdapterDeps,
  request: HarnessTurnRequest,
  spec: RunStepSpec,
  spawn: HarnessSpawnContext,
  proc: StreamingProcess,
  redaction: ReturnType<typeof createSecretRedactorFor>,
): HarnessTurnHandle {
  const { binding } = deps;
  const sequencer = new RunEventSequencer(deps.clock);
  const events: RunEvent[] = [];
  const listeners = new Set<() => void>();
  let closed = false;
  let stop: StopReason | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let turns = 0;
  let completed: { readonly isError: boolean; readonly costUsd: number | null } | undefined;
  let lastError: string | undefined;

  const wakeListeners = (): void => {
    const waiting = [...listeners];
    listeners.clear();
    for (const wake of waiting) {
      wake();
    }
  };
  const emit = (batch: readonly RunEvent[]): void => {
    if (closed) {
      return;
    }
    events.push(...batch);
    wakeListeners();
  };
  const emitTerminal = (batch: readonly RunEvent[]): void => {
    emit(batch);
    closed = true;
    wakeListeners();
  };

  const terminate = (): void => {
    proc.kill('SIGTERM');
    if (killTimer === undefined) {
      killTimer = setTimeout(() => {
        proc.kill('SIGKILL');
      }, CLI_KILL_GRACE_MS);
    }
  };
  const stopWith = (reason: StopReason): void => {
    if (stop !== undefined) {
      return;
    }
    stop = reason;
    terminate();
  };

  const timeoutTimer = setTimeout(() => {
    stopWith({ kind: 'timeout' });
  }, spec.budgets.timeoutSec * 1000);

  emit(sequencer.start());

  const settle = async (): Promise<Result<HarnessTurnOutcome>> => {
    try {
      for await (const raw of proc.lines) {
        if (stop !== undefined) {
          continue;
        }
        const parsed = binding.parseLine(raw);
        if (!parsed.ok) {
          continue;
        }
        const line = parsed.value;
        if (line.kind === 'completed') {
          completed = { isError: line.isError, costUsd: line.costUsd };
          continue;
        }
        if (line.kind === 'error') {
          lastError = redaction.text(line.message);
          continue;
        }
        if (line.kind === 'delta') {
          turns += 1;
          if (spec.budgets.maxTurns !== undefined && turns > spec.budgets.maxTurns) {
            stopWith({ kind: 'budget_exceeded', message: 'The turn limit was exceeded' });
            continue;
          }
        }
        emit(mapLineToRunEvents(sequencer, line, redaction.run));
      }
      const exit = await proc.exit;
      clearTimeout(timeoutTimer);
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
      }
      const exitCode = exitCodeOf(exit.code);
      const failed = (code: AppError['code'], message: string): Result<HarnessTurnOutcome> => {
        emitTerminal([sequencer.stamp({ type: 'error', code, message })]);
        return ok({ status: 'failed', exitCode, artifacts: [], cageViolations: [] });
      };

      if (stop !== undefined) {
        switch (stop.kind) {
          case 'cancelled':
            emitTerminal([
              sequencer.stamp({
                type: 'error',
                code: 'cancelled',
                message: redaction.text(stop.reason),
              }),
            ]);
            return ok({ status: 'cancelled', exitCode, artifacts: [], cageViolations: [] });
          case 'timeout':
            return failed('timeout', 'The turn exceeded its time budget');
          case 'budget_exceeded':
            return failed('budget_exceeded', stop.message);
          default: {
            const unreachable: never = stop;
            return unreachable;
          }
        }
      }
      if (exit.outputLimitExceeded) {
        return failed('external_failed', 'The turn output exceeded the configured limit');
      }
      const stderr = proc.stderr();
      if (exit.code !== 0) {
        if (binding.notLoggedInPattern.test(stderr)) {
          emitTerminal([
            sequencer.stamp({
              type: 'error',
              code: 'unavailable',
              message: 'The harness is not signed in',
            }),
          ]);
          return err(
            appError('unavailable', 'The harness is not signed in', { reason: 'not_logged_in' }),
          );
        }
        if (binding.quotaPattern.test(stderr)) {
          emitTerminal([
            sequencer.stamp({
              type: 'error',
              code: 'unavailable',
              message: 'The harness quota is exhausted',
            }),
          ]);
          return err(
            appError('unavailable', 'The harness quota is exhausted', {
              reason: 'quota_exhausted',
            }),
          );
        }
        const excerpt = lastError ?? redaction.text(stderr).slice(0, 500);
        return failed(
          'external_failed',
          `The harness exited with status ${String(exitCode)}${excerpt === '' ? '' : `: ${excerpt}`}`,
        );
      }
      if (completed?.isError === true) {
        return failed('external_failed', lastError ?? 'The harness reported a failed turn');
      }
      if (completed === undefined) {
        return failed(
          'external_failed',
          'The harness exited without reporting completion',
        );
      }
      if (
        spec.budgets.maxCostUsd !== undefined &&
        completed.costUsd !== null &&
        completed.costUsd > spec.budgets.maxCostUsd
      ) {
        return failed('budget_exceeded', 'The cost limit was exceeded');
      }
      const terminal: RunEvent[] = [];
      terminal.push(sequencer.stamp({ type: 'usage', turns }));
      terminal.push(sequencer.stamp({ type: 'completed' }));
      emitTerminal(terminal);
      return ok({
        status: 'succeeded',
        exitCode,
        artifacts: await collectArtifacts(spec, spawn),
        cageViolations: [],
      });
    } catch {
      clearTimeout(timeoutTimer);
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
      }
      proc.kill('SIGKILL');
      emitTerminal([
        sequencer.stamp({
          type: 'error',
          code: 'external_failed',
          message: 'The turn supervisor failed',
        }),
      ]);
      return err(appError('external_failed', 'The turn supervisor failed'));
    }
  };

  const outcome = settle();

  async function* iterate(): AsyncGenerator<RunEvent, void, undefined> {
    let index = 0;
    for (;;) {
      while (index < events.length) {
        const next = events[index];
        index += 1;
        if (next !== undefined) {
          yield next;
        }
      }
      if (closed) {
        return;
      }
      await new Promise<void>((release) => {
        listeners.add(release);
      });
    }
  }

  return {
    turnId: deps.nextTurnId(),
    events: (): AsyncIterable<RunEvent> => ({ [Symbol.asyncIterator]: iterate }),
    result: (): Promise<Result<HarnessTurnOutcome>> => outcome,
    cancel: async (reason: string): Promise<Result<void>> => {
      if (!closed) {
        stopWith({ kind: 'cancelled', reason });
      }
      await outcome;
      return ok(undefined);
    },
  };
}
