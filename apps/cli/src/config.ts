// SPDX-License-Identifier: Apache-2.0
import { constants as fsConstants } from 'node:fs';
import type { Stats } from 'node:fs';
import { open, readFile, type FileHandle } from 'node:fs/promises';
import path from 'node:path';

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import {
  AMBROSIO_HOME_DEFAULT,
  DEFAULT_SERVER_PORT,
  HOME_CONFIG_DEFAULTS,
  HomeConfig as HomeConfigSchema,
  parseYamlInput,
  WORKSPACE_SLUG_PATTERN,
  WORKSPACES_DIR,
  type WorkspaceSlug,
} from '@ambrosio/schemas';
import yaml from 'yaml';

import { redactForCli } from './output.js';

/** Shape of a validated home directory config (matches the schema default object). */
export type HomeConfigData = typeof HOME_CONFIG_DEFAULTS;

/** Default chosen: same localhost port as the shared home config schema so the CLI finds the server without discovery. */
export const DEFAULT_SERVER_URL = `http://127.0.0.1:${DEFAULT_SERVER_PORT}` as const;

const CONFIG_FILE = 'config.yaml' as const;
const TOKEN_FILE = 'session-token' as const;
const WORKSPACE_SLUG_REGEX = new RegExp(WORKSPACE_SLUG_PATTERN);

/** Accepts a workspace slug: 2 to 31 characters of lower-case letters, digits and dashes. */
export function validateWorkspaceSlug(raw: string): Result<WorkspaceSlug, AppError> {
  if (!WORKSPACE_SLUG_REGEX.test(raw)) {
    return err(
      appError(
        'validation_failed',
        'Workspace slug must be 2 to 31 characters of lower-case letters, digits and dashes, and must not start with a dash.',
        { slug: raw },
      ),
    );
  }
  return ok(raw);
}

export type ResolveWorkspaceInput = {
  readonly flag?: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly homeConfig: HomeConfigData;
};

/**
 * Resolves the workspace a command talks to with precedence: the `--workspace` flag, the
 * `AMBROSIO_WORKSPACE` environment variable, then the workspace named in the home config. The
 * first non-empty candidate must be a valid slug; an invalid one is refused, never skipped.
 */
export function resolveWorkspace(input: ResolveWorkspaceInput): Result<WorkspaceSlug, AppError> {
  const envValue = input.env['AMBROSIO_WORKSPACE'];
  const candidates: readonly string[] = [
    input.flag?.trim() ?? '',
    typeof envValue === 'string' ? envValue.trim() : '',
    input.homeConfig.workspace,
  ];
  const chosen = candidates.find((candidate) => candidate.length > 0);
  return validateWorkspaceSlug(chosen ?? HOME_CONFIG_DEFAULTS.workspace);
}

/** Directory that holds one workspace's files under the Ambrosio home. */
export function workspaceHomePath(home: string, slug: WorkspaceSlug): string {
  return path.join(home, WORKSPACES_DIR, slug);
}

function expandHomeSegment(input: string, osHomeDir: string): string {
  if (input === '~') {
    return osHomeDir;
  }
  if (input.startsWith('~/')) {
    return path.join(osHomeDir, input.slice(2));
  }
  return input;
}

/**
 * Resolves the Ambrosio home directory from the environment and OS home path.
 */
export function resolveHome(env: NodeJS.ProcessEnv, osHomeDir: string): string {
  const override = env['AMBROSIO_HOME'];
  if (typeof override === 'string' && override.length > 0) {
    return expandHomeSegment(override.trim(), osHomeDir);
  }
  return expandHomeSegment(AMBROSIO_HOME_DEFAULT, osHomeDir);
}

/**
 * Reads and validates ~/.ambrosio/config.yaml; missing file yields schema defaults.
 */
export async function loadConfig(home: string): Promise<Result<HomeConfigData, AppError>> {
  const configPath = path.join(home, CONFIG_FILE);
  let raw: string;
  try {
    raw = await readFile(configPath, 'utf8');
  } catch (cause) {
    if (isENOENT(cause)) {
      return ok(structuredClone(HOME_CONFIG_DEFAULTS));
    }
    const message = redactForCli(
      cause instanceof Error ? cause.message : 'Failed to read config file',
    );
    return err(appError('validation_failed', message, { path: configPath }));
  }

  let parsed: unknown;
  try {
    parsed = yaml.parse(raw);
  } catch (cause) {
    const message = redactForCli(cause instanceof Error ? cause.message : 'Invalid YAML');
    return err(appError('validation_failed', message, { path: configPath }));
  }

  return parseYamlInput(HomeConfigSchema, parsed, configPath);
}

function isENOENT(cause: unknown): boolean {
  return (
    typeof cause === 'object' &&
    cause !== null &&
    'code' in cause &&
    (cause as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

function serverUrlFromConfig(config: HomeConfigData): string {
  return `http://${config.server.host}:${config.server.port}`;
}

export type ResolveServerUrlInput = {
  readonly flag?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly config: HomeConfigData;
};

/**
 * Resolves the API base URL with precedence: CLI flag, env, config-derived URL, then default.
 * Only plain HTTP to 127.0.0.1 or localhost is allowed so the bearer token never leaves the machine.
 */
export function resolveServerUrl(input: ResolveServerUrlInput): Result<string, AppError> {
  const envUrl = input.env['AMBROSIO_SERVER_URL'];
  const envTrimmed = typeof envUrl === 'string' ? envUrl.trim() : '';
  const candidates: readonly string[] = [
    input.flag ?? '',
    envTrimmed,
    serverUrlFromConfig(input.config),
    DEFAULT_SERVER_URL,
  ];

  const chosen = candidates.find((c) => c.length > 0);
  if (chosen === undefined || chosen.length === 0) {
    return ok(DEFAULT_SERVER_URL);
  }
  return normaliseLocalHttpUrl(chosen);
}

function explicitPortFromRawInput(raw: string): number | undefined {
  const withoutScheme = raw.replace(/^https?:\/\//i, '');
  const hostPort = withoutScheme.split('/')[0]?.split('?')[0]?.split('#')[0]?.trim() ?? '';
  const match = hostPort.match(/:(\d+)$/);
  if (match?.[1] === undefined) {
    return undefined;
  }
  const n = Number.parseInt(match[1], 10);
  return Number.isFinite(n) ? n : undefined;
}

function normaliseLocalHttpUrl(raw: string): Result<string, AppError> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return err(appError('validation_failed', 'Invalid server URL'));
  }

  if (url.protocol !== 'http:') {
    return err(appError('validation_failed', 'Server URL must use http'));
  }

  const hostname = url.hostname.toLowerCase();
  if (hostname !== '127.0.0.1' && hostname !== 'localhost') {
    return err(appError('forbidden', 'Server host must be loopback'));
  }

  if (url.username.length > 0 || url.password.length > 0) {
    return err(appError('validation_failed', 'Server URL must not include credentials'));
  }

  if (url.pathname !== '/' && url.pathname !== '') {
    return err(appError('validation_failed', 'Server URL must be origin only'));
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    return err(appError('validation_failed', 'Server URL must be origin only'));
  }

  const explicitPort = explicitPortFromRawInput(raw.trim());
  const port =
    explicitPort !== undefined
      ? String(explicitPort)
      : url.port.length > 0
        ? url.port
        : String(DEFAULT_SERVER_PORT);

  const hostWithPort = hostname.includes(':') ? `[${hostname}]:${port}` : `${hostname}:${port}`;
  return ok(`http://${hostWithPort}`);
}

function errnoCode(cause: unknown): string | undefined {
  if (typeof cause === 'object' && cause !== null && 'code' in cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function tokenReadFailure(cause: unknown): AppError {
  return appError(
    'unavailable',
    redactForCli(cause instanceof Error ? cause.message : 'Failed to read session token'),
  );
}

function checkTokenFileStats(st: Stats): AppError | undefined {
  if (!st.isFile()) {
    return appError('forbidden', 'Session token path is not a regular file');
  }
  const permissive = st.mode & 0o777 & (fsConstants.S_IRWXG | fsConstants.S_IRWXO);
  if (permissive !== 0) {
    return appError('forbidden', 'Session token file permissions are too open');
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (uid !== undefined && st.uid !== uid) {
    return appError('forbidden', 'Session token file is not owned by the current user');
  }
  return undefined;
}

/**
 * Reads one workspace's session token file, `<home>/workspaces/<slug>/session-token`; enforces
 * strict permissions and never echoes the secret. The file is opened once without following
 * symlinks, and the checks run on that open descriptor so the file cannot be swapped between the
 * check and the read.
 */
export async function readSessionToken(
  home: string,
  slug: WorkspaceSlug,
): Promise<Result<string, AppError>> {
  const checked = validateWorkspaceSlug(slug);
  if (!checked.ok) {
    return checked;
  }
  const tokenPath = path.join(workspaceHomePath(home, checked.value), TOKEN_FILE);
  let handle: FileHandle;
  try {
    handle = await open(tokenPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (cause) {
    const code = errnoCode(cause);
    if (code === 'ENOENT') {
      return err(
        appError('unavailable', 'Session token missing', {
          hint: 'is the server running? try `ambrosio up`',
        }),
      );
    }
    if (code === 'ELOOP') {
      return err(appError('forbidden', 'Session token path must not be a symbolic link'));
    }
    return err(tokenReadFailure(cause));
  }

  let raw: string;
  try {
    let st: Stats;
    try {
      st = await handle.stat();
    } catch (cause) {
      return err(tokenReadFailure(cause));
    }
    const rejected = checkTokenFileStats(st);
    if (rejected !== undefined) {
      return err(rejected);
    }
    try {
      raw = await handle.readFile('utf8');
    } catch (cause) {
      return err(tokenReadFailure(cause));
    }
  } finally {
    await handle.close();
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return err(
      appError('unavailable', 'Session token missing', {
        hint: 'is the server running? try `ambrosio up`',
      }),
    );
  }

  if (trimmed.includes('\n')) {
    return err(appError('validation_failed', 'Session token must be a single line'));
  }

  return ok(trimmed);
}
