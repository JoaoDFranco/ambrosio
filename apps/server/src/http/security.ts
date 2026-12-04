// SPDX-License-Identifier: Apache-2.0
import { createHash, timingSafeEqual } from 'node:crypto';

import { Value } from '@sinclair/typebox/value';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { WorkspaceSupervisor } from '@ambrosio/app-platform';
import type { Clock, IdGenerator, Result } from '@ambrosio/kernel';
import { appError, err, ok, type AppError } from '@ambrosio/kernel';
import {
  BROWSER_EXCHANGE_TOKEN_TTL_SECONDS,
  CSRF_HEADER_NAME,
  CreateSessionRequest,
  ExchangeTokenSchema,
  RUN_READ_ROUTES,
  SessionResponse,
  WORKSPACE_SLUG_PATTERN,
  toFastifyPath,
  type RunReadRoute,
} from '@ambrosio/schemas';

import { sendProblem } from './problem.js';
import { requestState, type AuthKind, type RequestCredential } from './request-scope.js';

export const SESSION_COOKIE_PREFIX = 'ambrosio_session_' as const;
export const SESSION_TTL_HOURS = 12 as const;

const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const SLUG_REGEX = new RegExp(WORKSPACE_SLUG_PATTERN);

/** Cookie name that carries the session of one workspace. */
export function sessionCookieName(slug: string): string {
  return `${SESSION_COOKIE_PREFIX}${slug}`;
}

export type BearerIdentity = {
  readonly slug: string;
  readonly scope: 'owner' | 'run-read';
  readonly runId?: string;
};

export type ExchangeOutcome = {
  readonly slug: string;
  readonly sessionId: string;
  readonly expiresAt: Date;
};

export type RunReadTokenInput = {
  readonly slug: string;
  readonly runId: string;
  readonly ttlSeconds: number;
};

export type SessionManager = {
  issueExchangeToken(slug: string): string;
  mintExchangeToken(slug: string): { readonly token: string; readonly expiresAt: Date };
  exchange(token: string): Result<ExchangeOutcome>;
  verifyBearer(token: string): BearerIdentity | null;
  verifyCookie(slug: string, value: string): boolean;
  revoke(slug: string, sessionId: string): void;
  registerWorkspace(slug: string, bearerToken: string): void;
  hasWorkspace(slug: string): boolean;
  issueRunReadToken(input: RunReadTokenInput): string;
  revokeRunTokens(runId: string): void;
};

type ExchangeRecord = {
  readonly slug: string;
  readonly expiresAtMs: number;
};

type SessionRecord = {
  readonly expiresAtMs: number;
};

type RunTokenRecord = {
  readonly slug: string;
  readonly runId: string;
  readonly expiresAtMs: number;
};

export type CreateSessionManagerDeps = {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly randomBytes: (size: number) => Uint8Array;
  readonly workspaceTokens: Readonly<Record<string, string>>;
};

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function safeEqualString(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, 'utf8');
  const rightBuf = Buffer.from(right, 'utf8');
  if (leftBuf.length !== rightBuf.length) {
    return false;
  }
  return timingSafeEqual(leftBuf, rightBuf);
}

/** In-memory per-workspace credential store: bearer tokens, run tokens, exchange tokens and sessions. */
export function createSessionManager(deps: CreateSessionManagerDeps): SessionManager {
  const workspaceTokens = new Map<string, string>(Object.entries(deps.workspaceTokens));
  const exchanges = new Map<string, ExchangeRecord>();
  const sessions = new Map<string, SessionRecord>();
  const runTokens = new Map<string, RunTokenRecord>();

  const sessionTtlMs = SESSION_TTL_HOURS * 60 * 60 * 1000;
  const exchangeTtlMs = BROWSER_EXCHANGE_TOKEN_TTL_SECONDS * 1000;

  const sessionKey = (slug: string, sessionId: string): string => `${slug}\n${sessionId}`;
  const nowMs = (): number => deps.clock.now().getTime();

  const mintExchangeToken = (slug: string): { token: string; expiresAt: Date } => {
    const random = Buffer.from(deps.randomBytes(32)).toString('base64url');
    const token = `${slug}.${random}`;
    const expiresAtMs = nowMs() + exchangeTtlMs;
    exchanges.set(hashToken(token), { slug, expiresAtMs });
    return { token, expiresAt: new Date(expiresAtMs) };
  };

  return {
    issueExchangeToken(slug: string): string {
      return mintExchangeToken(slug).token;
    },

    mintExchangeToken,

    exchange(token: string): Result<ExchangeOutcome> {
      const hash = hashToken(token);
      const record = exchanges.get(hash);
      if (record === undefined) {
        return err(appError('forbidden', 'Invalid or already used exchange token'));
      }
      exchanges.delete(hash);
      if (nowMs() > record.expiresAtMs) {
        return err(appError('forbidden', 'Exchange token expired'));
      }
      const sessionId = deps.ids.next();
      const expiresAt = new Date(nowMs() + sessionTtlMs);
      sessions.set(sessionKey(record.slug, sessionId), { expiresAtMs: expiresAt.getTime() });
      return ok({ slug: record.slug, sessionId, expiresAt });
    },

    verifyBearer(token: string): BearerIdentity | null {
      let matched: string | null = null;
      for (const [slug, expected] of workspaceTokens) {
        if (safeEqualString(token, expected) && matched === null) {
          matched = slug;
        }
      }
      if (matched !== null) {
        return { slug: matched, scope: 'owner' };
      }
      const hash = hashToken(token);
      const run = runTokens.get(hash);
      if (run === undefined) {
        return null;
      }
      if (nowMs() > run.expiresAtMs) {
        runTokens.delete(hash);
        return null;
      }
      return { slug: run.slug, scope: 'run-read', runId: run.runId };
    },

    verifyCookie(slug: string, value: string): boolean {
      const key = sessionKey(slug, value);
      const record = sessions.get(key);
      if (record === undefined) {
        return false;
      }
      if (nowMs() > record.expiresAtMs) {
        sessions.delete(key);
        return false;
      }
      return true;
    },

    revoke(slug: string, sessionId: string): void {
      sessions.delete(sessionKey(slug, sessionId));
    },

    registerWorkspace(slug: string, bearerToken: string): void {
      workspaceTokens.set(slug, bearerToken);
    },

    hasWorkspace(slug: string): boolean {
      return workspaceTokens.has(slug);
    },

    issueRunReadToken(input: RunReadTokenInput): string {
      const token = Buffer.from(deps.randomBytes(32)).toString('base64url');
      runTokens.set(hashToken(token), {
        slug: input.slug,
        runId: input.runId,
        expiresAtMs: nowMs() + input.ttlSeconds * 1000,
      });
      return token;
    },

    revokeRunTokens(runId: string): void {
      for (const [hash, record] of runTokens) {
        if (record.runId === runId) {
          runTokens.delete(hash);
        }
      }
    },
  };
}

export type RegisterSecurityOptions = {
  readonly sessionManager: SessionManager;
  readonly supervisor: Pick<WorkspaceSupervisor, 'acquire' | 'release' | 'defaultSlug'>;
  readonly actor: string;
  /** Routes a run-read credential may call; defaults to the shared allow-list. */
  readonly runReadRoutes?: readonly RunReadRoute[];
};

type ApiTarget =
  | {
      readonly kind: 'workspace';
      readonly slug: string;
      readonly tablePath: string;
    }
  | { readonly kind: 'invalid-slug' }
  | { readonly kind: 'global' };

type Candidate = {
  readonly slug: string;
  readonly kind: AuthKind;
  readonly identity?: BearerIdentity;
};

function requestIdOf(request: FastifyRequest): string {
  return requestState(request).requestId;
}

function decodedRequestPath(request: FastifyRequest): string {
  const withoutQuery = request.url.split('?')[0] ?? request.url;
  try {
    return decodeURIComponent(withoutQuery);
  } catch {
    return withoutQuery;
  }
}

function isApiPath(path: string): boolean {
  return path === '/api' || path.startsWith('/api/');
}

function classifyApiPath(path: string): ApiTarget {
  if (path.startsWith('/api/v2/ws/') || path === '/api/v2/ws') {
    const rest = path.slice('/api/v2/ws/'.length);
    const slash = rest.indexOf('/');
    const slug = slash === -1 ? rest : rest.slice(0, slash);
    if (!SLUG_REGEX.test(slug)) {
      return { kind: 'invalid-slug' };
    }
    return { kind: 'workspace', slug, tablePath: slash === -1 ? '/' : rest.slice(slash) };
  }
  return { kind: 'global' };
}

function isPublicRoute(method: string, target: ApiTarget): boolean {
  if (target.kind !== 'workspace') {
    return false;
  }
  if (method === 'POST' && target.tablePath === '/session') {
    return true;
  }
  return method === 'GET' && target.tablePath === '/health';
}

function parseBearer(authorization: string | undefined): string | null {
  if (authorization === undefined) {
    return null;
  }
  const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization);
  return match?.[1] ?? null;
}

function pathMatcher(route: RunReadRoute): { method: string; pattern: RegExp } {
  const fastifyPath = toFastifyPath(route.path);
  const source = fastifyPath
    .split('/')
    .map((segment) =>
      segment.startsWith(':') ? '[^/]+' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    )
    .join('/');
  return { method: route.method, pattern: new RegExp(`^${source}$`) };
}

function sendAuthFailure(reply: FastifyReply, requestId: string): void {
  void reply.header('www-authenticate', 'Bearer');
  sendProblem(reply, appError('forbidden', 'Authentication required'), requestId, 401);
}

function csrfPresent(request: FastifyRequest): boolean {
  const csrfHeader = request.headers[CSRF_HEADER_NAME];
  const csrfValue = Array.isArray(csrfHeader) ? csrfHeader[0] : csrfHeader;
  return typeof csrfValue === 'string' && csrfValue.length > 0;
}

function verifiedCookies(
  request: FastifyRequest,
  sessionManager: SessionManager,
): readonly Candidate[] {
  const found: Candidate[] = [];
  for (const [name, value] of Object.entries(request.cookies)) {
    if (!name.startsWith(SESSION_COOKIE_PREFIX) || value === undefined) {
      continue;
    }
    const slug = name.slice(SESSION_COOKIE_PREFIX.length);
    if (SLUG_REGEX.test(slug) && sessionManager.verifyCookie(slug, value)) {
      found.push({ slug, kind: 'cookie' });
    }
  }
  return found;
}

/** Registers authentication, workspace resolution, run-token scoping and CSRF hooks for `/api/`. */
export function registerSecurity(app: FastifyInstance, options: RegisterSecurityOptions): void {
  const runReadMatchers = (options.runReadRoutes ?? RUN_READ_ROUTES).map(pathMatcher);
  const leased = new WeakSet<FastifyRequest>();

  const runReadAllowed = (method: string, tablePath: string): boolean =>
    runReadMatchers.some((entry) => entry.method === method && entry.pattern.test(tablePath));

  const releaseLease = (request: FastifyRequest): void => {
    const routeSlug = requestState(request).routeSlug;
    if (leased.delete(request) && routeSlug !== undefined) {
      options.supervisor.release(routeSlug);
    }
  };

  const fail = (reply: FastifyReply, request: FastifyRequest, error: AppError): FastifyReply => {
    sendProblem(reply, error, requestIdOf(request));
    return reply;
  };

  const bind = (
    request: FastifyRequest,
    slug: string,
    credential: RequestCredential,
    authKind: AuthKind,
  ): void => {
    const useCaseContext = {
      actor: options.actor,
      workspaceId: slug,
      requestId: requestIdOf(request),
    };
    const state = requestState(request);
    state.useCaseContext = useCaseContext;
    state.authKind = authKind;
    state.scope = { useCaseContext, workspaceSlug: slug, credential };
  };

  app.addHook('onRequest', async (request, reply) => {
    const path = decodedRequestPath(request);
    if (!isApiPath(path)) {
      return;
    }
    const target = classifyApiPath(path);
    if (target.kind === 'invalid-slug') {
      return fail(
        reply,
        request,
        appError('validation_failed', 'Workspace slug in the path is invalid'),
      );
    }

    if (target.kind === 'workspace') {
      const slug = target.slug;
      requestState(request).routeSlug = slug;
      if (isPublicRoute(request.method, target)) {
        requestState(request).useCaseContext = {
          actor: options.actor,
          workspaceId: slug,
          requestId: requestIdOf(request),
        };
        return;
      }
      return authenticateWorkspace(request, reply, slug, target.tablePath);
    }

    return authenticateGlobal(request, reply);
  });

  async function authenticateWorkspace(
    request: FastifyRequest,
    reply: FastifyReply,
    slug: string,
    tablePath: string,
  ): Promise<FastifyReply | undefined> {
    const bearer = parseBearer(request.headers.authorization);
    const identity = bearer === null ? null : options.sessionManager.verifyBearer(bearer);

    if (identity !== null) {
      if (identity.slug !== slug) {
        return fail(
          reply,
          request,
          appError('workspace_mismatch', 'Credential belongs to another workspace'),
        );
      }
      if (identity.scope === 'run-read') {
        if (!runReadAllowed(request.method, tablePath) || identity.runId === undefined) {
          return fail(
            reply,
            request,
            appError('forbidden', 'Run credential cannot call this route'),
          );
        }
        bind(request, slug, { scope: 'run-read', runId: identity.runId }, 'bearer');
      } else {
        bind(request, slug, { scope: 'owner' }, 'bearer');
      }
    } else {
      const cookies = verifiedCookies(request, options.sessionManager);
      if (cookies.some((candidate) => candidate.slug === slug)) {
        bind(request, slug, { scope: 'owner' }, 'cookie');
        if (MUTATION_METHODS.has(request.method) && !csrfPresent(request)) {
          return fail(reply, request, appError('forbidden', 'CSRF header required'));
        }
      } else if (cookies.length > 0) {
        return fail(
          reply,
          request,
          appError('workspace_mismatch', 'Session belongs to another workspace'),
        );
      } else {
        sendAuthFailure(reply, requestIdOf(request));
        return reply;
      }
    }

    const acquired = await options.supervisor.acquire(slug);
    if (!acquired.ok) {
      return fail(reply, request, acquired.error);
    }
    requestState(request).workspace = acquired.value;
    leased.add(request);
    return undefined;
  }

  async function authenticateGlobal(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply | undefined> {
    const bearer = parseBearer(request.headers.authorization);
    const identity = bearer === null ? null : options.sessionManager.verifyBearer(bearer);
    if (identity !== null && identity.scope === 'run-read') {
      return fail(reply, request, appError('forbidden', 'Run credential cannot call this route'));
    }

    const candidates: Candidate[] = [];
    if (identity !== null) {
      candidates.push({ slug: identity.slug, kind: 'bearer', identity });
    }
    candidates.push(...verifiedCookies(request, options.sessionManager));
    if (candidates.length === 0) {
      sendAuthFailure(reply, requestIdOf(request));
      return reply;
    }

    let chosen: Candidate | undefined = candidates[0];
    if (MUTATION_METHODS.has(request.method)) {
      const defaultSlug = await options.supervisor.defaultSlug();
      if (!defaultSlug.ok) {
        return fail(reply, request, defaultSlug.error);
      }
      chosen = candidates.find((candidate) => candidate.slug === defaultSlug.value);
      if (chosen === undefined) {
        return fail(
          reply,
          request,
          appError('forbidden', 'Only the default workspace session may change workspaces'),
        );
      }
      if (chosen.kind === 'cookie' && !csrfPresent(request)) {
        return fail(reply, request, appError('forbidden', 'CSRF header required'));
      }
    }
    if (chosen === undefined) {
      sendAuthFailure(reply, requestIdOf(request));
      return reply;
    }
    bind(request, chosen.slug, { scope: 'owner' }, chosen.kind);
    return undefined;
  }

  app.addHook('onResponse', (request, _reply, done) => {
    releaseLease(request);
    done();
  });

  app.addHook('onRequestAbort', (request, done) => {
    releaseLease(request);
    done();
  });
}

export type RegisterSessionRouteOptions = {
  readonly sessionManager: SessionManager;
};

function slugOfExchangeToken(token: string): string {
  const dot = token.indexOf('.');
  return dot === -1 ? '' : token.slice(0, dot);
}

/**
 * Registers `POST /session`, which trades a single-use exchange token for the workspace cookie.
 * The token must have been minted for the workspace named by the route.
 */
export function registerSessionRoute(
  scope: FastifyInstance,
  options: RegisterSessionRouteOptions,
): void {
  scope.route({
    method: 'POST',
    url: toFastifyPath('/session'),
    schema: { body: CreateSessionRequest, response: { 200: SessionResponse } },
    handler: (request, reply) => {
      const state = requestState(request);
      const slug = state.routeSlug;
      const requestId = requestIdOf(request);
      if (slug === undefined) {
        sendProblem(reply, appError('not_found', 'No workspace is available'), requestId);
        return reply;
      }
      const { token } = request.body as CreateSessionRequest;
      if (!Value.Check(ExchangeTokenSchema, token)) {
        sendProblem(reply, appError('forbidden', 'Invalid exchange token'), requestId, 401);
        return reply;
      }
      if (slugOfExchangeToken(token) !== slug) {
        sendProblem(
          reply,
          appError('workspace_mismatch', 'Exchange token belongs to another workspace'),
          requestId,
        );
        return reply;
      }
      const exchanged = options.sessionManager.exchange(token);
      if (!exchanged.ok) {
        sendProblem(reply, exchanged.error, requestId, 401);
        return reply;
      }
      void reply.setCookie(sessionCookieName(slug), exchanged.value.sessionId, {
        httpOnly: true,
        sameSite: 'strict',
        path: '/',
        maxAge: SESSION_TTL_HOURS * 60 * 60,
      });
      return reply.send({
        actor: state.useCaseContext?.actor ?? '',
        expiresAt: exchanged.value.expiresAt.toISOString(),
      });
    },
  });
}

export { CSRF_HEADER_NAME };
