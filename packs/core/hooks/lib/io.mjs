// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

import {
  CURRENT_STEP_FILE,
  HOOK_LOG_FILE,
  RUN_DIR_ENV,
  STEPS_DIR,
  TOOL_POLICY_FILE,
  parseToolPolicy,
  redact,
} from './policy.mjs';

const DEFAULT_TIMEOUT_MS = 5000;

export const RUN_DIR_UNAVAILABLE = 'run directory unavailable';

const STEP_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Resolves the run directory from the environment: an absolute, existing directory that holds a
 * `current-step` file naming a well-formed step id.
 *
 * @param {Record<string, string | undefined>} env
 * @param {{ existsSync?: typeof existsSync, readFileSync?: typeof readFileSync }} fs
 * @returns {{ ok: true, runDir: string, stepId: string } | { ok: false, reason: string }}
 */
export function resolveRunDir(env, fs = { existsSync, readFileSync }) {
  const runDir = env[RUN_DIR_ENV];
  if (typeof runDir !== 'string' || runDir.length === 0 || !isAbsolute(runDir)) {
    return { ok: false, reason: RUN_DIR_UNAVAILABLE };
  }
  const stepFile = join(runDir, CURRENT_STEP_FILE);
  if (!fs.existsSync(runDir) || !fs.existsSync(stepFile)) {
    return { ok: false, reason: RUN_DIR_UNAVAILABLE };
  }
  let stepId;
  try {
    stepId = fs.readFileSync(stepFile, 'utf8').trim();
  } catch {
    return { ok: false, reason: RUN_DIR_UNAVAILABLE };
  }
  if (!STEP_ID_RE.test(stepId)) {
    return { ok: false, reason: RUN_DIR_UNAVAILABLE };
  }
  return { ok: true, runDir, stepId };
}

/**
 * The worktree path the hook config passes as `--root`, used to resolve relative tool paths.
 *
 * @param {string[]} argv
 * @param {string} cwd
 */
export function resolveWorktree(argv, cwd) {
  const index = argv.indexOf('--root');
  const value = index === -1 ? undefined : argv[index + 1];
  return typeof value === 'string' && value.length > 0 ? value : cwd;
}

/**
 * @param {NodeJS.ReadableStream | string} stream
 * @param {number} timeoutMs
 */
export function readStdin(stream, timeoutMs = DEFAULT_TIMEOUT_MS) {
  if (typeof stream === 'string') {
    return Promise.resolve(stream);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('stdin_timeout'));
    }, timeoutMs);
    const chunks = [];
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('end', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    stream.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/**
 * @param {string} event
 * @param {string} text
 */
export function parsePayload(event, text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: 'invalid_shape' };
  }
  switch (event) {
    case 'beforeShellExecution': {
      // SPIKE(POC-11): confirm full beforeShellExecution payload fields
      if (typeof value.command !== 'string' || value.command.length === 0) {
        return { ok: false, reason: 'invalid_command' };
      }
      return { ok: true, payload: { command: value.command } };
    }
    case 'beforeMCPExecution': {
      // SPIKE(POC-11): confirm MCP server identity field names in headless runs
      // SPIKE(POC-53): MCP hook coverage in headless CLI runs
      const server = value.mcp_server_name ?? value.server;
      const tool = value.tool_name ?? value.tool;
      if (typeof server !== 'string' || server.length === 0) {
        return { ok: false, reason: 'invalid_server' };
      }
      if (typeof tool !== 'string' || tool.length === 0) {
        return { ok: false, reason: 'invalid_tool' };
      }
      const args =
        typeof value.tool_input === 'string'
          ? value.tool_input
          : JSON.stringify(value.tool_input ?? {});
      return { ok: true, payload: { server, tool, args } };
    }
    case 'beforeSubmitPrompt': {
      // SPIKE(POC-11): confirm beforeSubmitPrompt payload fields
      if (typeof value.prompt !== 'string') {
        return { ok: false, reason: 'invalid_prompt' };
      }
      return { ok: true, payload: { prompt: value.prompt } };
    }
    case 'afterFileEdit': {
      // SPIKE(POC-11): confirm afterFileEdit payload shape (single vs batch paths)
      const paths = [];
      if (typeof value.file_path === 'string') {
        paths.push(value.file_path);
      }
      if (Array.isArray(value.paths)) {
        for (const p of value.paths) {
          if (typeof p === 'string') {
            paths.push(p);
          }
        }
      }
      if (paths.length === 0) {
        return { ok: false, reason: 'invalid_paths' };
      }
      return { ok: true, payload: { paths } };
    }
    case 'sessionStart': {
      // SPIKE(POC-11): confirm sessionStart payload fields
      return { ok: true, payload: {} };
    }
    default:
      return { ok: false, reason: 'unknown_event' };
  }
}

/**
 * @param {string} event
 * @param {'allow' | 'deny' | 'continue' | 'block'} decision
 * @param {string} [message]
 */
export function respond(event, decision, message) {
  // SPIKE(POC-11): confirm Cursor hook stdout response schema per event
  switch (event) {
    case 'beforeShellExecution':
    case 'beforeMCPExecution':
      return JSON.stringify({
        permission: decision === 'allow' ? 'allow' : 'deny',
        ...(message ? { agent_message: message } : {}),
      });
    case 'beforeSubmitPrompt':
      return JSON.stringify({
        continue: decision === 'continue',
        ...(message ? { user_message: message } : {}),
      });
    case 'sessionStart':
      return JSON.stringify({ additional_context: message ?? '' });
    case 'afterFileEdit':
      return '{}';
    default:
      return JSON.stringify({ permission: 'deny' });
  }
}

/**
 * Loads the tool policy of the step that `current-step` names.
 *
 * @param {string} runDir
 * @param {{ readFileSync?: typeof readFileSync, existsSync?: typeof existsSync }} fs
 */
export function loadPolicy(runDir, fs = { readFileSync, existsSync }) {
  const run = resolveRunDir({ [RUN_DIR_ENV]: runDir }, fs);
  if (!run.ok) {
    return { ok: false, policy: null, policyHash: null, reason: 'policy_missing' };
  }
  const path = join(runDir, STEPS_DIR, run.stepId, TOOL_POLICY_FILE);
  if (!fs.existsSync(path)) {
    return { ok: false, policy: null, policyHash: null, reason: 'policy_missing' };
  }
  let raw;
  try {
    raw = fs.readFileSync(path);
  } catch {
    return { ok: false, policy: null, policyHash: null, reason: 'policy_unreadable' };
  }
  const policyHash = createHash('sha256').update(raw).digest('hex');
  const parsed = parseToolPolicy(raw.toString('utf8'));
  if (!parsed.ok) {
    return { ok: false, policy: null, policyHash, reason: parsed.reason };
  }
  return { ok: true, policy: parsed.policy, policyHash, reason: 'loaded' };
}

/**
 * @param {string} runDir
 * @param {Record<string, unknown>} entry
 * @param {() => string} now
 * @param {{ appendFileSync?: typeof appendFileSync, mkdirSync?: typeof mkdirSync }} fs
 */
export function appendHookLog(runDir, entry, now, fs = { appendFileSync, mkdirSync }) {
  try {
    const logPath = join(runDir, HOOK_LOG_FILE);
    fs.mkdirSync(dirname(logPath), { recursive: true });
    const subject = typeof entry.subject === 'string' ? redact(entry.subject) : entry.subject;
    const line = JSON.stringify({ ...entry, subject, at: now() });
    fs.appendFileSync(logPath, `${line}\n`, 'utf8');
    return { ok: true };
  } catch {
    return { ok: false, reason: 'log_append_failed' };
  }
}

export const HOOK_DENY_EXIT_CODE = 2;

/**
 * @param {unknown} error
 * @returns {'timeout' | 'exception'}
 */
export function failureReason(error) {
  const message = error instanceof Error ? error.message : '';
  return message === 'timeout' || message === 'stdin_timeout' ? 'timeout' : 'exception';
}

/**
 * @param {string} event
 */
export function failClosed(event) {
  if (event === 'beforeSubmitPrompt') {
    return {
      stdout: respond(event, 'block', 'Hook failed closed'),
      exitCode: HOOK_DENY_EXIT_CODE,
    };
  }
  if (event === 'sessionStart' || event === 'afterFileEdit') {
    return { stdout: respond(event, 'deny'), exitCode: 0 };
  }
  return {
    stdout: respond(event, 'deny', 'Hook failed closed'),
    exitCode: HOOK_DENY_EXIT_CODE,
  };
}

/**
 * Response for a hook that cannot find its run directory: every tool call is denied.
 *
 * @param {string} event
 */
export function denyRunDirUnavailable(event) {
  if (event === 'beforeSubmitPrompt') {
    return {
      stdout: respond(event, 'block', RUN_DIR_UNAVAILABLE),
      exitCode: HOOK_DENY_EXIT_CODE,
    };
  }
  if (event === 'sessionStart' || event === 'afterFileEdit') {
    return { stdout: respond(event, 'deny'), exitCode: 0 };
  }
  return {
    stdout: respond(event, 'deny', RUN_DIR_UNAVAILABLE),
    exitCode: HOOK_DENY_EXIT_CODE,
  };
}

/**
 * Fails closed and, when the run directory is known, appends a best-effort deny line.
 * A failed append does not change the decision, which is already deny.
 *
 * @param {string} event
 * @param {{ runDir: string | null, policyHash: string | null }} state
 * @param {string} reason
 * @param {() => string} now
 * @param {{ appendFileSync?: typeof appendFileSync, mkdirSync?: typeof mkdirSync }} fs
 */
export function failClosedWithLog(event, state, reason, now, fs) {
  if (state.runDir !== null) {
    appendHookLog(
      state.runDir,
      {
        hook: event,
        decision: 'deny',
        reason,
        subject: '[REDACTED]',
        policyHash: state.policyHash,
      },
      now,
      fs,
    );
  }
  return failClosed(event);
}

export { redact };
