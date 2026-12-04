// SPDX-License-Identifier: Apache-2.0
// Runs inside a guard shim: loads the sealed run files that sit next to it, asks the shared tool
// policy whether the call may proceed and either refuses with exit 126 or runs the real binary
// with a rebuilt environment. It has no dependencies and reads nothing from the inherited
// environment except LANG and TERM.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DENIED_EXIT_CODE = 126;
const FIXED_PATH = ['/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin'];
const STEP_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SUBJECT_LIMIT = 500;

const shimDir = dirname(fileURLToPath(import.meta.url));
const runDir = dirname(shimDir);

function isStringArray(value) {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function isStringRecord(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value).every((entry) => typeof entry === 'string')
  );
}

/** @returns {{ ok: true, config: object } | { ok: false, reason: string }} */
function loadShimConfig() {
  let value;
  try {
    value = JSON.parse(readFileSync(join(shimDir, 'shims.json'), 'utf8'));
  } catch {
    return { ok: false, reason: 'shim_config_unavailable' };
  }
  const binaries = value?.binaries;
  const valid =
    value !== null &&
    typeof value === 'object' &&
    binaries !== null &&
    typeof binaries === 'object' &&
    Object.values(binaries).every((entry) => entry === null || typeof entry === 'string') &&
    isStringArray(value.toolchainPath) &&
    typeof value.workspaceRoot === 'string' &&
    typeof value.worktree === 'string' &&
    value.runDir === runDir &&
    typeof value.expectedEmail === 'string' &&
    isStringArray(value.files) &&
    isStringArray(value.protectedGlobs) &&
    isStringRecord(value.cacheEnv);
  return valid ? { ok: true, config: value } : { ok: false, reason: 'shim_config_invalid' };
}

/** @returns {{ ok: true, raw: Buffer, stepId: string } | { ok: false, reason: string }} */
function loadStepPolicy() {
  let stepId;
  try {
    stepId = readFileSync(join(runDir, 'current-step'), 'utf8').trim();
  } catch {
    return { ok: false, reason: 'run_directory_unavailable' };
  }
  if (!STEP_ID_PATTERN.test(stepId)) {
    return { ok: false, reason: 'run_directory_unavailable' };
  }
  try {
    return {
      ok: true,
      raw: readFileSync(join(runDir, 'steps', stepId, 'tool-policy.json')),
      stepId,
    };
  } catch {
    return { ok: false, reason: 'policy_unavailable' };
  }
}

function childEnvironment(config) {
  const env = {
    PATH: [...FIXED_PATH, ...config.toolchainPath].join(':'),
    HOME: join(runDir, 'home'),
    TMPDIR: join(runDir, 'scratch'),
    GIT_CONFIG_GLOBAL: join(runDir, 'shims', 'gitconfig'),
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GH_CONFIG_DIR: join(runDir, 'home', 'gh-empty'),
    ...config.cacheEnv,
  };
  for (const name of ['LANG', 'TERM']) {
    const inherited = process.env[name];
    if (typeof inherited === 'string') {
      env[name] = inherited;
    }
  }
  return env;
}

function refuse(policyModule, name, args, reason, policyHash) {
  process.stderr.write(`ambrosio-shim: ${name} refused (${reason})\n`);
  try {
    const redact = policyModule?.redact ?? ((text) => text);
    const subject = redact([name, ...args].join(' ')).slice(0, SUBJECT_LIMIT);
    mkdirSync(join(runDir, 'logs'), { recursive: true });
    appendFileSync(
      join(runDir, 'logs', 'hook-log.jsonl'),
      `${JSON.stringify({
        at: new Date().toISOString(),
        hook: 'shim',
        decision: 'violation',
        reason,
        subject,
        policyHash,
      })}\n`,
    );
  } catch {
    // The refusal already happened; a log that cannot be written must not change the exit code.
  }
  return DENIED_EXIT_CODE;
}

function run(binary, args, env) {
  return new Promise((resolve) => {
    const child = spawn(binary, args, { env, stdio: 'inherit' });
    child.on('error', (error) => {
      process.stderr.write(`ambrosio-shim: could not start ${binary}: ${error.code ?? 'error'}\n`);
      resolve(error.code === 'ENOENT' ? 127 : DENIED_EXIT_CODE);
    });
    child.on('exit', (code, signal) => {
      resolve(code ?? (signal === null ? 1 : 128 + (signalNumber(signal) ?? 1)));
    });
  });
}

function signalNumber(signal) {
  const numbers = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGPIPE: 13, SIGTERM: 15 };
  return numbers[signal];
}

async function main() {
  const [name, ...args] = process.argv.slice(2);
  if (typeof name !== 'string' || name.length === 0) {
    return refuse(null, 'unknown', [], 'invalid_command', '');
  }
  let policyModule = null;
  try {
    policyModule = await import(pathToFileURL(join(shimDir, 'policy.mjs')).href);
  } catch {
    return refuse(null, name, args, 'policy_module_unavailable', '');
  }
  const loadedConfig = loadShimConfig();
  if (!loadedConfig.ok) {
    return refuse(policyModule, name, args, loadedConfig.reason, '');
  }
  const { config } = loadedConfig;
  const loadedPolicy = loadStepPolicy();
  if (!loadedPolicy.ok) {
    return refuse(policyModule, name, args, loadedPolicy.reason, '');
  }
  const policyHash = createHash('sha256').update(loadedPolicy.raw).digest('hex');
  const parsed = policyModule.parseToolPolicy(loadedPolicy.raw.toString('utf8'));
  if (!parsed.ok) {
    return refuse(policyModule, name, args, `policy_${parsed.reason}`, policyHash);
  }
  if (parsed.policy.stepId !== loadedPolicy.stepId) {
    return refuse(policyModule, name, args, 'policy_step_mismatch', policyHash);
  }
  const verdict = policyModule.decideArgv(parsed.policy, [name, ...args], {
    cwd: process.cwd(),
    home: join(runDir, 'home'),
    runDir,
    files: config.files,
    protectedGlobs: config.protectedGlobs,
  });
  if (verdict.decision !== 'allow') {
    return refuse(policyModule, name, args, verdict.reason, policyHash);
  }
  const binary = config.binaries[name];
  if (typeof binary !== 'string' || !isAbsolute(binary)) {
    return refuse(policyModule, name, args, 'binary_unavailable', policyHash);
  }
  return run(binary, args, childEnvironment(config));
}

process.exitCode = await main();
