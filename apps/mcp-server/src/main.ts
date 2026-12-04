// SPDX-License-Identifier: Apache-2.0
/** Stdio entry point: toggle gate, session token, and MCP transport lifecycle. */

import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { err, ok, type Result } from '@ambrosio/kernel';
import {
  DEFAULT_SERVER_PORT,
  HOME_FILE_MODE,
  TogglesResponse,
  isToggleModeOn,
  validate,
  workspaceApiPath,
} from '@ambrosio/schemas';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import {
  assertLoopbackBaseUrl,
  createAmbrosioClient,
  isAbortError,
  MCP_FETCH_TIMEOUT_MS,
} from './client.js';
import {
  closeMcpServer,
  connectMcpServer,
  createMcpServer,
  defaultStderrLogger,
  type McpLogger,
} from './server.js';

export type StartupDeps = {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly newSessionId: () => string;
  readonly homedir: string;
  readonly fetch: typeof fetch;
  readonly logger: McpLogger;
  readonly writeStderr: (line: string) => void;
  readonly stdin: Readable;
  readonly createTransport: () => StdioServerTransport;
};

const DEFAULT_HOME = '.ambrosio';

export const RUN_TOKEN_ENV = 'AMBROSIO_RUN_TOKEN' as const;
export const USAGE_EXIT_CODE = 2 as const;

const WORKSPACE_SLUG = /^[a-z0-9][a-z0-9-]{1,30}$/;

export type CliOptions = {
  readonly workspaceSlug: string;
  readonly apiPort: number | null;
};

function flagValue(argv: readonly string[], flag: string): Result<string | null, string> {
  const inline = argv.filter((arg) => arg.startsWith(`${flag}=`));
  const separate = argv.flatMap((arg, index) => (arg === flag ? [index] : []));
  if (inline.length + separate.length > 1) {
    return err(`${flag} may be given only once`);
  }
  if (inline.length === 1) {
    return ok((inline[0] as string).slice(flag.length + 1));
  }
  const at = separate[0];
  if (at === undefined) {
    return ok(null);
  }
  const value = argv[at + 1];
  if (value === undefined || value.startsWith('--')) {
    return err(`${flag} requires a value`);
  }
  return ok(value);
}

export function parseCliArguments(argv: readonly string[]): Result<CliOptions, string> {
  const slug = flagValue(argv, '--workspace');
  if (!slug.ok) {
    return err(slug.error);
  }
  if (slug.value === null) {
    return err('Usage: ambrosio-mcp --workspace <slug> [--api-port <n>]');
  }
  if (!WORKSPACE_SLUG.test(slug.value)) {
    return err('--workspace must match ^[a-z0-9][a-z0-9-]{1,30}$');
  }
  const port = flagValue(argv, '--api-port');
  if (!port.ok) {
    return err(port.error);
  }
  if (port.value === null) {
    return ok({ workspaceSlug: slug.value, apiPort: null });
  }
  const parsed = /^[0-9]{1,5}$/.test(port.value) ? Number(port.value) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
    return err('--api-port must be an integer between 1 and 65535');
  }
  return ok({ workspaceSlug: slug.value, apiPort: parsed });
}

export function resolveAmbrosioHome(
  env: Readonly<Record<string, string | undefined>>,
  homedir: string,
): Result<string, string> {
  const raw = env['AMBROSIO_HOME'];
  if (raw !== undefined && raw.trim() !== '') {
    const trimmed = raw.trim();
    if (!path.isAbsolute(trimmed)) {
      return err('AMBROSIO_HOME must be an absolute path when set');
    }
    return ok(trimmed);
  }
  return ok(path.join(homedir, DEFAULT_HOME));
}

export function defaultApiBaseUrl(
  env: Readonly<Record<string, string | undefined>>,
  apiPort: number | null = null,
): Result<string, string> {
  if (apiPort !== null) {
    return ok(`http://127.0.0.1:${apiPort}`);
  }
  const override = env['AMBROSIO_API_BASE_URL']?.trim();
  if (override !== undefined && override.length > 0) {
    const loopback = assertLoopbackBaseUrl(override);
    if (!loopback.ok) {
      return err(loopback.error.message);
    }
    return ok(loopback.value);
  }
  return ok(`http://127.0.0.1:${DEFAULT_SERVER_PORT}`);
}

export async function readSessionToken(
  home: string,
  workspaceSlug: string,
): Promise<Result<string, string>> {
  const tokenPath = path.join(home, 'workspaces', workspaceSlug, 'session-token');
  try {
    const stat = await fs.lstat(tokenPath);
    if (stat.isSymbolicLink()) {
      return err('Session token file must not be a symbolic link');
    }
    if (!stat.isFile()) {
      return err('Session token file must be a regular file');
    }
    if ((stat.mode & 0o777) !== HOME_FILE_MODE) {
      return err('Session token file must have mode 0600');
    }
    const token = (await fs.readFile(tokenPath, 'utf8')).trim();
    if (token.length === 0) {
      return err('Session token file is empty');
    }
    return ok(token);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return err('Session token file is missing');
    }
    return err('Could not read session token');
  }
}

export async function fetchMcpServerToggle(
  fetchFn: typeof fetch,
  baseUrl: string,
  workspaceSlug: string,
  token: string,
): Promise<Result<boolean, string>> {
  const loopback = assertLoopbackBaseUrl(baseUrl);
  if (!loopback.ok) {
    return err(loopback.error.message);
  }
  let response: Response;
  try {
    response = await fetchFn(`${loopback.value}${workspaceApiPath(workspaceSlug, '/toggles')}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(MCP_FETCH_TIMEOUT_MS),
    });
  } catch (cause) {
    if (isAbortError(cause)) {
      return err('Ambrosio API request timed out');
    }
    return err('Could not reach the Ambrosio API');
  }
  if (!response.ok) {
    return err('Could not load capability toggles');
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return err('Toggle response was not JSON');
  }
  const parsed = validate(TogglesResponse, body);
  if (!parsed.ok) {
    return err('Toggle response failed schema validation');
  }
  const entry = parsed.value.items.find((item) => item.key === 'mcp.server');
  if (entry === undefined) {
    return err('mcp.server toggle is not configured');
  }
  return ok(isToggleModeOn(entry.mode));
}

export type StartupSession = {
  readonly baseUrl: string;
  readonly workspaceSlug: string;
  readonly token: string;
};

export type StartupFailure = {
  readonly message: string;
  readonly exitCode: number;
};

export async function runStartupGate(
  deps: StartupDeps,
): Promise<Result<StartupSession, StartupFailure>> {
  const fail = (message: string, exitCode = 1): Result<StartupSession, StartupFailure> =>
    err({ message, exitCode });
  const cli = parseCliArguments(deps.argv);
  if (!cli.ok) {
    return fail(cli.error, USAGE_EXIT_CODE);
  }
  const baseUrl = defaultApiBaseUrl(deps.env, cli.value.apiPort);
  if (!baseUrl.ok) {
    return fail(baseUrl.error);
  }
  let token: string;
  const runToken = deps.env[RUN_TOKEN_ENV]?.trim();
  if (runToken !== undefined && runToken.length > 0) {
    token = runToken;
  } else {
    const home = resolveAmbrosioHome(deps.env, deps.homedir);
    if (!home.ok) {
      return fail(home.error);
    }
    const stored = await readSessionToken(home.value, cli.value.workspaceSlug);
    if (!stored.ok) {
      return fail(stored.error);
    }
    token = stored.value;
  }
  const toggle = await fetchMcpServerToggle(
    deps.fetch,
    baseUrl.value,
    cli.value.workspaceSlug,
    token,
  );
  if (!toggle.ok) {
    return fail(toggle.error);
  }
  if (!toggle.value) {
    return fail('mcp.server capability toggle is off');
  }
  return ok({ baseUrl: baseUrl.value, workspaceSlug: cli.value.workspaceSlug, token });
}

export type RunningMcpServer = {
  readonly shutdown: () => Promise<void>;
};

export async function startMcpStdioServer(
  deps: StartupDeps,
): Promise<Result<RunningMcpServer, number>> {
  const session = await runStartupGate(deps);
  if (!session.ok) {
    deps.writeStderr(session.error.message);
    return err(session.error.exitCode);
  }
  const client = createAmbrosioClient({
    baseUrl: session.value.baseUrl,
    workspaceSlug: session.value.workspaceSlug,
    token: session.value.token,
    fetch: deps.fetch,
  });
  const server = createMcpServer({
    client,
    logger: deps.logger,
    workspaceSlug: session.value.workspaceSlug,
    sessionId: deps.newSessionId(),
  });
  const transport = deps.createTransport();

  // The SDK closes the transport from server.close() and reports every transport closure
  // through server.server.onclose, so shutdown must run once and must never close the
  // transport directly.
  let closing: Promise<void> | undefined;
  const shutdown = (): Promise<void> => {
    if (closing !== undefined) {
      return closing;
    }
    process.off('SIGTERM', onShutdownEvent);
    deps.stdin.off('end', onShutdownEvent);
    deps.stdin.off('close', onShutdownEvent);
    closing = closeMcpServer(server).catch((cause: unknown) => {
      const message = cause instanceof Error ? cause.message : 'unknown error';
      deps.writeStderr(`MCP server did not close cleanly: ${message}`);
    });
    return closing;
  };
  const onShutdownEvent = (): void => {
    void shutdown();
  };
  server.server.onclose = onShutdownEvent;
  process.once('SIGTERM', onShutdownEvent);
  deps.stdin.once('end', onShutdownEvent);
  deps.stdin.once('close', onShutdownEvent);
  await connectMcpServer(server, transport);
  return ok({ shutdown });
}

export function buildDefaultDeps(overrides: Partial<StartupDeps> = {}): StartupDeps {
  return {
    argv: process.argv.slice(2),
    env: process.env,
    newSessionId: randomUUID,
    homedir: os.homedir(),
    fetch,
    logger: defaultStderrLogger(),
    writeStderr: (line: string): void => {
      process.stderr.write(`${line}\n`);
    },
    stdin: process.stdin,
    createTransport: (): StdioServerTransport => new StdioServerTransport(),
    ...overrides,
  };
}

export function isMainModule(metaUrl: string, argvPath: string | undefined): boolean {
  if (argvPath === undefined) {
    return false;
  }
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(argvPath);
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const started = await startMcpStdioServer(buildDefaultDeps());
  if (!started.ok) {
    process.exitCode = started.error;
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  main().catch((cause: unknown) => {
    const message = cause instanceof Error ? cause.message : 'MCP server failed to start';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
