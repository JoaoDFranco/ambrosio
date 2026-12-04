// SPDX-License-Identifier: Apache-2.0
// Test support: a route-based fake of the Jira HTTP surface plus fixture loading. Used by the
// Jira adapter tests only; nothing here touches the network.

import { readFileSync } from 'node:fs';

import type { Logger } from '@ambrosio/app-kit';
import { ok, type Clock } from '@ambrosio/kernel';

import { SecretValue, type SecretStore } from '../../../secrets/keychain';

import { JiraHttpClient } from '../http';

export const TEST_SITE = 'https://example.atlassian.invalid';

export function fixture(name: string): unknown {
  const url = new URL(`../__fixtures__/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as unknown;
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

export type RecordedCall = {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly body: unknown;
};

type Route = {
  readonly method: string;
  readonly path: string | RegExp;
  readonly respond: (call: RecordedCall) => Response | Error;
};

export class FakeJira {
  readonly calls: RecordedCall[] = [];
  private readonly routes: Route[] = [];

  /** Registers a route; the most recently registered matching route answers. */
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

  get writes(): readonly RecordedCall[] {
    return this.calls.filter((call) => call.method !== 'GET');
  }

  readonly fetchFn = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    const method = init?.method ?? 'GET';
    const call: RecordedCall = {
      method,
      path: url.pathname,
      query: url.searchParams,
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
    };
    this.calls.push(call);
    const route = this.routes.find((r) => r.method === method && matches(r.path, url.pathname));
    if (route === undefined) {
      return Promise.resolve(jsonResponse(404, { errorMessages: ['no route'] }));
    }
    const answer = route.respond(call);
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  }) as typeof fetch;
}

function matches(pattern: string | RegExp, path: string): boolean {
  return typeof pattern === 'string' ? pattern === path : pattern.test(path);
}

export type JiraKit = {
  readonly jira: FakeJira;
  readonly http: JiraHttpClient;
  readonly clock: Clock;
  readonly sleeps: number[];
};

export function buildJiraKit(options: { now?: Date } = {}): JiraKit {
  const jira = new FakeJira();
  const sleeps: number[] = [];
  const store = new Map<string, string>([
    ['jira.email', 'person@example.invalid'],
    ['jira.token', 'token-value-123'],
  ]);
  const secrets: SecretStore = {
    get: (name) => {
      const value = store.get(name);
      return Promise.resolve(ok(value === undefined ? null : new SecretValue(value)));
    },
    has: (name) => Promise.resolve(ok(store.has(name))),
    set: () => Promise.resolve(ok(undefined)),
    delete: () => Promise.resolve(ok(undefined)),
  };
  const logger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => logger,
  };
  const now = options.now ?? new Date('2026-01-15T12:00:00.000Z');
  const clock: Clock = { now: () => new Date(now.getTime()) };
  const created = JiraHttpClient.create({
    siteUrl: TEST_SITE,
    workspaceSlug: 'demo',
    secrets,
    fetchFn: jira.fetchFn,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    clock,
    logger,
  });
  if (!created.ok) {
    throw new Error(created.error.message);
  }
  return { jira, http: created.value, clock, sleeps };
}
