// SPDX-License-Identifier: Apache-2.0
// Test support for the GitHub Issues, Linear and Trello adapters: recorded fixtures, a route-based
// fake of an HTTPS API, a fake of the GitHub CLI surface and an in-memory keychain. Nothing here
// touches the network or spawns a process.

import { readFileSync } from 'node:fs';

import type { Logger } from '@ambrosio/app-kit';
import type { TicketWriteContext } from '@ambrosio/app-tickets';
import { appError, err, hashPayload, ok, type Clock, type Result } from '@ambrosio/kernel';

import { GhCli } from '../../github/gh';
import { createFakeProcess, exitReply, stdoutReply } from '../../github/testing/fake-process';
import { SecretValue, type SecretStore } from '../../secrets/keychain';

export const FIXED_NOW = new Date('2026-01-15T12:00:00.000Z');

export const FAKE_LINEAR_KEY = 'lin_api_FAKE0KEY0FOR0TESTS0ONLY0000000000000000';
export const FAKE_TRELLO_KEY = '0123456789abcdef0123456789abcdef';
export const FAKE_TRELLO_TOKEN = 'ATTA0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
export const FAKE_GITHUB_TOKEN = 'githubFakeTestToken000000000000000000000000';

export const FAKE_SECRET_VALUES: readonly string[] = [
  FAKE_LINEAR_KEY,
  FAKE_TRELLO_KEY,
  FAKE_TRELLO_TOKEN,
  FAKE_GITHUB_TOKEN,
];

export function fixture(provider: string, name: string): unknown {
  const url = new URL(`../__fixtures__/${provider}/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as unknown;
}

export function fixedClock(): Clock {
  return { now: () => new Date(FIXED_NOW.getTime()) };
}

export function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

export class CapturingLogger implements Logger {
  readonly lines: string[] = [];
  private record(level: string, message: string, fields?: Record<string, unknown>): void {
    this.lines.push(`${level} ${message} ${JSON.stringify(fields ?? {})}`);
  }
  debug(message: string, fields?: Record<string, unknown>): void {
    this.record('debug', message, fields);
  }
  info(message: string, fields?: Record<string, unknown>): void {
    this.record('info', message, fields);
  }
  warn(message: string, fields?: Record<string, unknown>): void {
    this.record('warn', message, fields);
  }
  error(message: string, fields?: Record<string, unknown>): void {
    this.record('error', message, fields);
  }
  child(): Logger {
    return this;
  }
}

export function memorySecrets(entries: Readonly<Record<string, string>>): SecretStore {
  const store = new Map(Object.entries(entries));
  return {
    get: (name) => {
      const value = store.get(name);
      return Promise.resolve(ok(value === undefined ? null : new SecretValue(value)));
    },
    has: (name) => Promise.resolve(ok(store.has(name))),
    set: () => Promise.resolve(ok(undefined)),
    delete: () => Promise.resolve(ok(undefined)),
  };
}

export type RecordedCall = {
  readonly method: string;
  readonly url: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
};

type Route = {
  readonly method: string;
  readonly path: string | RegExp;
  readonly respond: (call: RecordedCall) => Response | Error;
};

function matches(pattern: string | RegExp, path: string): boolean {
  return typeof pattern === 'string' ? pattern === path : pattern.test(path);
}

/** Route-based fake of an HTTPS API; the most recently registered matching route answers. */
export class FakeHttp {
  readonly calls: RecordedCall[] = [];
  private readonly routes: Route[] = [];

  on(
    method: string,
    path: string | RegExp,
    respond: (call: RecordedCall) => Response | Error,
  ): void {
    this.routes.unshift({ method, path, respond });
  }

  json(method: string, path: string | RegExp, body: unknown, status = 200): void {
    this.on(method, path, () => jsonResponse(status, body));
  }

  callsTo(method: string, path: string | RegExp): readonly RecordedCall[] {
    return this.calls.filter((call) => call.method === method && matches(path, call.path));
  }

  /** Calls that can change remote state: anything but a GET or a GraphQL query. */
  get writes(): readonly RecordedCall[] {
    return this.calls.filter((call) => {
      if (call.method === 'GET') {
        return false;
      }
      const body = call.body as { query?: unknown } | undefined;
      return !(typeof body?.query === 'string' && body.query.trimStart().startsWith('query'));
    });
  }

  readonly fetchFn = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    const method = init?.method ?? 'GET';
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
      headers[name.toLowerCase()] = value;
    }
    const call: RecordedCall = {
      method,
      url: url.href,
      path: url.pathname,
      query: url.searchParams,
      headers,
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
    };
    this.calls.push(call);
    const route = this.routes.find((r) => r.method === method && matches(r.path, url.pathname));
    if (route === undefined) {
      return Promise.resolve(jsonResponse(404, { message: 'no route' }));
    }
    const answer = route.respond(call);
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  }) as typeof fetch;
}

export type GhCall = {
  readonly method: string;
  readonly endpoint: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly body: unknown;
};

type GhRoute = {
  readonly method: string;
  readonly endpoint: string;
  readonly respond: (call: GhCall) => Result<string>;
};

/** Fake of the `gh api` surface: scripted per method and endpoint, or per GraphQL operation name. */
export class FakeGh {
  readonly calls: GhCall[] = [];
  private readonly routes: GhRoute[] = [];
  readonly cli: GhCli;

  constructor(options: { readonly token?: string } = {}) {
    const fake = createFakeProcess((spec) => {
      const args = spec.args;
      const flag = (name: string): string | undefined => {
        const index = args.indexOf(name);
        return index === -1 ? undefined : args[index + 1];
      };
      const endpoint = args.filter((arg, index) => {
        if (index === 0 || arg.startsWith('-')) {
          return false;
        }
        const previous = args[index - 1] ?? '';
        return !['--method', '--input', '-f', '-F'].includes(previous);
      })[0] ?? '';
      const fields: Record<string, string> = {};
      args.forEach((arg, index) => {
        if ((arg === '-f' || arg === '-F') && args[index + 1] !== undefined) {
          const pair = args[index + 1] ?? '';
          const at = pair.indexOf('=');
          fields[pair.slice(0, at)] = pair.slice(at + 1);
        }
      });
      const query = fields['query'];
      const operation = query === undefined ? null : /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? null;
      const method = endpoint === 'graphql' ? 'GRAPHQL' : (flag('--method') ?? 'GET');
      const key = endpoint === 'graphql' ? (operation ?? '') : endpoint;
      const call: GhCall = {
        method,
        endpoint: key,
        fields,
        body: typeof spec.stdin === 'string' ? (JSON.parse(spec.stdin) as unknown) : undefined,
      };
      this.calls.push(call);
      const route = this.routes.find((r) => r.method === method && r.endpoint === key);
      if (route === undefined) {
        return exitReply(1, 'gh: Not Found (HTTP 404)');
      }
      const answer = route.respond(call);
      return answer.ok ? stdoutReply(answer.value) : err(answer.error);
    });
    this.cli = new GhCli({
      cwd: '/tmp',
      run: fake.run,
      ...(options.token === undefined
        ? {}
        : { tokenSource: () => Promise.resolve(ok<string | null>(options.token ?? null)) }),
    });
  }

  on(method: string, endpoint: string, respond: (call: GhCall) => Result<string>): void {
    this.routes.unshift({ method, endpoint, respond });
  }

  json(method: string, endpoint: string, body: unknown): void {
    this.on(method, endpoint, () => ok(JSON.stringify(body)));
  }

  fail(method: string, endpoint: string, exitStderr: string): void {
    this.on(method, endpoint, () => {
      const reply = exitReply(1, exitStderr);
      return reply.ok ? ok('') : err(reply.error);
    });
  }

  lose(method: string, endpoint: string): void {
    this.on(method, endpoint, () => err(appError('timeout', 'Process exceeded the configured timeout')));
  }

  callsTo(method: string, endpoint: string): readonly GhCall[] {
    return this.calls.filter((call) => call.method === method && call.endpoint === endpoint);
  }

  get writes(): readonly GhCall[] {
    return this.calls.filter(
      (call) =>
        call.method === 'POST' ||
        call.method === 'PATCH' ||
        call.endpoint === 'UPDATE_PROJECT_ITEM_STATUS',
    );
  }
}

export function writeFor(payload: unknown, idempotencyKey = 'idem-1'): TicketWriteContext {
  return {
    receipt: {
      approvalId: 'approval-1',
      payloadHash: hashPayload(payload),
      consumedAt: '2026-01-15T12:00:00.000Z',
    },
    idempotencyKey,
    operationId: 'op-1',
  };
}
