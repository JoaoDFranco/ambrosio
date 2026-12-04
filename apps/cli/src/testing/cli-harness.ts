// SPDX-License-Identifier: Apache-2.0
/**
 * Test harness for CLI commands: a home directory with per-workspace session tokens, a routed fake
 * `fetch`, captured output, an in-memory keychain and an optional interactive stdin. Nothing here
 * touches the network, the OS keychain or a real clock.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { SecretValue, type SecretStore } from '@ambrosio/adapters/secrets';
import { ok, type Result } from '@ambrosio/kernel';

import type { CliContext, CommandModule, ExecFn, ExecRequest, ExecOutput } from '../context.js';
import { createCliContext } from '../context.js';
import { markExecStdinCapable } from '../exec.js';
import { runCli } from '../program.js';

export const HARNESS_NOW = new Date('2026-03-01T09:00:00.000Z');

export type MemorySecretStore = SecretStore & {
  readonly values: Map<string, string>;
};

export function createMemorySecretStore(): MemorySecretStore {
  const values = new Map<string, string>();
  return {
    values,
    get: (name): Promise<Result<SecretValue | null>> => {
      const value = values.get(name);
      return Promise.resolve(ok(value === undefined ? null : new SecretValue(value)));
    },
    has: (name): Promise<Result<boolean>> => Promise.resolve(ok(values.has(name))),
    set: (name, value): Promise<Result<void>> => {
      values.set(name, value);
      return Promise.resolve(ok(undefined));
    },
    delete: (name): Promise<Result<void>> => {
      values.delete(name);
      return Promise.resolve(ok(undefined));
    },
  };
}

export type FetchCall = {
  readonly method: string;
  readonly url: string;
  /** Path and query as sent, without the origin. */
  readonly target: string;
  readonly pathname: string;
  readonly search: URLSearchParams;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | undefined;
  readonly form: FormData | undefined;
};

export type RouteHandler = (call: FetchCall) => Response | Promise<Response> | undefined;

export function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

export function problemResponse(status: number, code: string, title: string): Response {
  return new Response(JSON.stringify({ type: 'about:blank', title, status, detail: title, code }), {
    status,
    headers: { 'content-type': 'application/problem+json' },
  });
}

export function callJson(call: FetchCall): unknown {
  return call.body === undefined ? undefined : (JSON.parse(call.body) as unknown);
}

export type HarnessOptions = {
  readonly home: string;
  /** Default workspace of the home config; every listed workspace gets a session token file. */
  readonly workspace?: string;
  readonly tokenSlugs?: readonly string[];
  readonly handler?: RouteHandler;
  /** Lines the interactive stdin answers with; omit for a non-interactive session. */
  readonly ttyAnswers?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly exec?: (req: ExecRequest) => ExecOutput | Promise<ExecOutput>;
  readonly stdinCapable?: boolean;
  readonly now?: () => Date;
  readonly configYaml?: string;
};

export type CliHarness = {
  readonly ctx: CliContext;
  readonly calls: FetchCall[];
  readonly execCalls: ExecRequest[];
  readonly secrets: Map<string, MemorySecretStore>;
  readonly tokens: Readonly<Record<string, string>>;
  stdout(): string;
  stderr(): string;
  run(argv: readonly string[], modules: readonly CommandModule[]): Promise<number>;
};

function headersToRecord(headers: RequestInit['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  if (headers === undefined) {
    return out;
  }
  new Headers(headers).forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function fetchHref(input: string | URL | Request): string {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof URL) {
    return input.href;
  }
  return input.url;
}

export async function createCliHarness(options: HarnessOptions): Promise<CliHarness> {
  const workspace = options.workspace ?? 'default';
  const slugs = options.tokenSlugs ?? [workspace];
  const tokens: Record<string, string> = {};
  await mkdir(options.home, { recursive: true, mode: 0o700 });
  for (const slug of slugs) {
    const dir = path.join(options.home, 'workspaces', slug);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const token = `token-${slug}`;
    tokens[slug] = token;
    await writeFile(path.join(dir, 'session-token'), `${token}\n`, { mode: 0o600 });
  }
  if (options.configYaml !== undefined) {
    await writeFile(path.join(options.home, 'config.yaml'), options.configYaml, { mode: 0o600 });
  } else if (workspace !== 'default') {
    await writeFile(
      path.join(options.home, 'config.yaml'),
      [
        'version: 1',
        'server:',
        '  host: 127.0.0.1',
        '  port: 3000',
        'database:',
        '  host: 127.0.0.1',
        '  port: 5432',
        '  name: ambrosio',
        '  user: ambrosio_owner',
        `workspace: ${workspace}`,
        'codeRoot: /repo',
        'packs:',
        '  paths: []',
        'runner:',
        '  kind: cursor-cli',
        'logging:',
        '  level: info',
        '',
      ].join('\n'),
      { mode: 0o600 },
    );
  }

  const calls: FetchCall[] = [];
  const execCalls: ExecRequest[] = [];
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const secrets = new Map<string, MemorySecretStore>();

  const fetchFn = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const href = fetchHref(input);
    const url = new URL(href);
    const body = init?.body;
    const call: FetchCall = {
      method: (init?.method ?? 'GET').toUpperCase(),
      url: href,
      target: `${url.pathname}${url.search}`,
      pathname: url.pathname,
      search: url.searchParams,
      headers: headersToRecord(init?.headers),
      body: typeof body === 'string' ? body : undefined,
      form: body instanceof FormData ? body : undefined,
    };
    calls.push(call);
    const handled = options.handler?.(call);
    if (handled === undefined) {
      throw new Error(`unrouted request: ${call.method} ${call.target}`);
    }
    return handled;
  }) as typeof fetch;

  const execBody: ExecFn = (req) => {
    execCalls.push(req);
    return Promise.resolve(options.exec?.(req) ?? { exitCode: 0, stdout: '', stderr: '' }).then(
      (output) => ok(output),
    );
  };

  let stdin: (PassThrough & { isTTY?: boolean }) | undefined;
  if (options.ttyAnswers !== undefined) {
    stdin = new PassThrough();
    stdin.isTTY = true;
    for (const line of options.ttyAnswers) {
      stdin.write(`${line}\n`);
    }
  }

  const ctx = createCliContext({
    env: { HOME: options.home, AMBROSIO_HOME: options.home, ...(options.env ?? {}) },
    osHomeDir: options.home,
    stdout: {
      write: (chunk: string) => {
        stdoutChunks.push(chunk);
        return true;
      },
    },
    stderr: {
      write: (chunk: string) => {
        stderrChunks.push(chunk);
        return true;
      },
    },
    isTty: false,
    fetch: fetchFn,
    exec: options.stdinCapable === true ? markExecStdinCapable(execBody) : execBody,
    now: { now: options.now ?? (() => HARNESS_NOW) },
    sleep: () => Promise.resolve(),
    ...(stdin === undefined ? {} : { stdin: stdin as unknown as NodeJS.ReadStream }),
    secretStoreFor: (slug) => {
      let store = secrets.get(slug);
      if (store === undefined) {
        store = createMemorySecretStore();
        secrets.set(slug, store);
      }
      return store;
    },
  });

  return {
    ctx,
    calls,
    execCalls,
    secrets,
    tokens,
    stdout: () => stdoutChunks.join(''),
    stderr: () => stderrChunks.join(''),
    run: (argv, modules) => runCli(argv, modules, ctx),
  };
}
