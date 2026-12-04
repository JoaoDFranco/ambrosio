// SPDX-License-Identifier: Apache-2.0
/**
 * Pure logic behind the editor companion: loopback URL checks, the typed API client, the hover
 * payload cache, Markdown rendering and gutter pills. Nothing here imports the editor API.
 */

import { appError, err, hashPayload, ok } from '@ambrosio/kernel';
import type { AppError, Result } from '@ambrosio/kernel';
import {
  CSRF_HEADER_NAME,
  HoverCodeExplainerPayloadSchema,
  HoverFollowUpResponse as HoverFollowUpResponseSchema,
  LockHoverPreferenceResponse as LockHoverPreferenceResponseSchema,
  WorkspaceListResponse as WorkspaceListResponseSchema,
  validate,
} from '@ambrosio/schemas';
import type {
  HoverCodeExplainerPayload,
  HoverExplainRequest,
  HoverFollowUpRequest,
  HoverFollowUpResponse,
  LockHoverPreferenceRequest,
  LockHoverPreferenceResponse,
} from '@ambrosio/schemas';

export const HOVER_COMMANDS = [
  'ambrosio.toggleHoverTab',
  'ambrosio.askFollowUp',
  'ambrosio.lockPreference',
] as const;

export type HoverCommand = (typeof HOVER_COMMANDS)[number];

export type HoverTab = 'what' | 'why';

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', '[::1]']);

/** Accepts only `http://127.0.0.1:<port>` and `http://[::1]:<port>`; anything else is forbidden. */
export function parseLoopbackServerUrl(url: string): Result<URL, AppError> {
  const refusal = err(
    appError('forbidden', 'The server URL must be http://127.0.0.1:<port> or http://[::1]:<port>'),
  );
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return refusal;
  }
  const plainOrigin =
    parsed.protocol === 'http:' &&
    LOOPBACK_HOSTS.has(parsed.hostname) &&
    parsed.port !== '' &&
    parsed.username === '' &&
    parsed.password === '' &&
    parsed.pathname === '/' &&
    parsed.search === '' &&
    parsed.hash === '';
  return plainOrigin ? ok(parsed) : refusal;
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export type AmbrosioClientOptions = {
  readonly baseUrl: URL;
  readonly workspace: string;
  readonly getToken: () => Promise<string | undefined>;
  readonly fetchImpl: FetchLike;
};

export type AmbrosioClient = {
  readonly listWorkspaces: () => Promise<Result<readonly string[], AppError>>;
  readonly hoverExplain: (
    request: HoverExplainRequest,
  ) => Promise<Result<HoverCodeExplainerPayload, AppError>>;
  readonly followUp: (
    request: HoverFollowUpRequest,
  ) => Promise<Result<HoverFollowUpResponse, AppError>>;
  readonly lockPreference: (
    request: LockHoverPreferenceRequest,
  ) => Promise<Result<LockHoverPreferenceResponse, AppError>>;
};

function statusToError(status: number): AppError {
  if (status === 401 || status === 403) {
    return appError('forbidden', 'The server refused the token. Run Ambrosio: Connect again.');
  }
  if (status === 404) {
    return appError('not_found', 'The server has no explanation for this code.');
  }
  if (status === 409) {
    return appError('stale', 'The file changed since the explanation was built.');
  }
  return appError('unavailable', `The server answered with status ${status}.`);
}

/** Creates a client for the code-hover routes of one workspace. Tokens and bodies are never logged. */
export function createAmbrosioClient(options: AmbrosioClientOptions): AmbrosioClient {
  const prefix = `${options.baseUrl.origin}/api/v2/ws/${encodeURIComponent(options.workspace)}`;

  async function send<T>(
    method: 'GET' | 'POST',
    url: string,
    body: unknown,
    parse: (json: unknown) => Result<T, AppError>,
  ): Promise<Result<T, AppError>> {
    const token = await options.getToken();
    if (token === undefined || token === '') {
      return err(appError('forbidden', 'Not connected. Run Ambrosio: Connect first.'));
    }
    let response: Response;
    try {
      response = await options.fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          ...(method === 'POST'
            ? { 'Content-Type': 'application/json', [CSRF_HEADER_NAME]: 'vscode' }
            : {}),
        },
        ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      return err(appError('unavailable', 'The Ambrosio server could not be reached.'));
    }
    if (!response.ok) {
      return err(statusToError(response.status));
    }
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      return err(appError('schema_mismatch', 'The server sent a response that is not JSON.'));
    }
    return parse(json);
  }

  function post<T>(
    path: string,
    body: unknown,
    parse: (json: unknown) => Result<T, AppError>,
  ): Promise<Result<T, AppError>> {
    return send('POST', `${prefix}${path}`, body, parse);
  }

  return {
    listWorkspaces: async () => {
      const listed = await send(
        'GET',
        `${options.baseUrl.origin}/api/v2/workspaces`,
        undefined,
        (json) => validate(WorkspaceListResponseSchema, json),
      );
      return listed.ok ? ok(listed.value.items.map((item) => item.slug)) : listed;
    },
    hoverExplain: (request) =>
      post('/code/hover-explain', request, (json) =>
        validate(HoverCodeExplainerPayloadSchema, json),
      ),
    followUp: (request) =>
      post('/code/hover-explain/follow-up', request, (json) =>
        validate(HoverFollowUpResponseSchema, json),
      ),
    lockPreference: (request) =>
      post('/code/hover-explain/lock-preference', request, (json) =>
        validate(LockHoverPreferenceResponseSchema, json),
      ),
  };
}

export type FileRevision = {
  readonly repoSlug: string;
  readonly filePath: string;
  readonly blobSha: string;
};

export type HoverTarget = FileRevision & {
  readonly line: number;
  readonly character: number;
  readonly startByte: number;
  readonly endByte: number;
};

function revisionKey(revision: FileRevision): string {
  return JSON.stringify([revision.repoSlug, revision.filePath, revision.blobSha]);
}

function rangeContains(
  range: HoverCodeExplainerPayload['astNodeRange'],
  line: number,
  character: number,
): boolean {
  const afterStart =
    line > range.startLine || (line === range.startLine && character >= range.startCol);
  const beforeEnd = line < range.endLine || (line === range.endLine && character <= range.endCol);
  return afterStart && beforeEnd;
}

/**
 * Holds hover payloads per `(repoSlug, filePath, blobSha)` so a file revision is read once, and
 * remembers not-found answers per revision and byte range so repeat hovers do not ask again.
 * Transient failures are never remembered.
 */
export class HoverCache {
  private readonly entries = new Map<string, HoverCodeExplainerPayload[]>();
  private readonly misses = new Map<string, AppError>();
  private readonly inFlight = new Map<
    string,
    Promise<Result<HoverCodeExplainerPayload, AppError>>
  >();

  private readonly client: Pick<AmbrosioClient, 'hoverExplain'>;

  constructor(client: Pick<AmbrosioClient, 'hoverExplain'>) {
    this.client = client;
  }

  /** Returns the cached payload covering the position, or reads it once from the server. */
  async explain(target: HoverTarget): Promise<Result<HoverCodeExplainerPayload, AppError>> {
    const key = revisionKey(target);
    const cached = this.entries
      .get(key)
      ?.find((payload) => rangeContains(payload.astNodeRange, target.line, target.character));
    if (cached !== undefined) {
      return ok(cached);
    }
    const pendingKey = `${key}:${target.startByte}-${target.endByte}`;
    const knownMiss = this.misses.get(pendingKey);
    if (knownMiss !== undefined) {
      return err(knownMiss);
    }
    const pending = this.inFlight.get(pendingKey);
    if (pending !== undefined) {
      return pending;
    }
    const request = this.client
      .hoverExplain({
        repoSlug: target.repoSlug,
        filePath: target.filePath,
        blobSha: target.blobSha,
        astNodeRange: { startByte: target.startByte, endByte: target.endByte },
      })
      .then((result) => {
        if (result.ok) {
          this.entries.set(key, [...(this.entries.get(key) ?? []), result.value]);
        } else if (result.error.code === 'not_found') {
          this.misses.set(pendingKey, result.error);
        }
        return result;
      })
      .finally(() => {
        this.inFlight.delete(pendingKey);
      });
    this.inFlight.set(pendingKey, request);
    return request;
  }

  /** Forgets every payload of a file, for example after it is saved with new content. */
  forgetFile(repoSlug: string, filePath: string): void {
    for (const key of [...this.entries.keys()]) {
      const parsed: unknown = JSON.parse(key);
      if (Array.isArray(parsed) && parsed[0] === repoSlug && parsed[1] === filePath) {
        this.entries.delete(key);
      }
    }
    for (const key of [...this.misses.keys()]) {
      const parsed: unknown = JSON.parse(key.slice(0, key.lastIndexOf(']') + 1));
      if (Array.isArray(parsed) && parsed[0] === repoSlug && parsed[1] === filePath) {
        this.misses.delete(key);
      }
    }
  }
}

/** Identifies one explained code range; follow-ups and locks refer to it. */
export function cardIdFor(payload: HoverCodeExplainerPayload, target: HoverTarget): string {
  return `${payload.repoSlug}:${payload.filePath}@${payload.blobSha}:${target.startByte}-${target.endByte}`;
}

/** Hash that binds a preference lock to the exact payload the user saw. */
export function payloadHashFor(payload: HoverCodeExplainerPayload): string {
  return hashPayload(payload);
}

const MARKDOWN_SPECIALS = /[\\`*_{}[\]()#+\-.!|<>~]/g;

function escapeMarkdown(text: string): string {
  return text.replace(MARKDOWN_SPECIALS, (character) => `\\${character}`);
}

function commandLink(label: string, command: HoverCommand, args: readonly unknown[]): string {
  return `[${label}](command:${command}?${encodeURIComponent(JSON.stringify(args))})`;
}

function whatBody(payload: HoverCodeExplainerPayload): string[] {
  const lines = [
    payload.what.summarySte100.length > 0 ? escapeMarkdown(payload.what.summarySte100) : '',
  ];
  if (payload.what.signature.length > 0) {
    lines.push('', `\`${payload.what.signature.replace(/`/g, "'")}\``);
  }
  if (payload.what.inferredType !== undefined && payload.what.inferredType.length > 0) {
    lines.push('', `Type: \`${payload.what.inferredType.replace(/`/g, "'")}\``);
  }
  for (const doc of payload.what.docRefs) {
    lines.push(
      '',
      `- ${escapeMarkdown(doc.ref)}${doc.note === undefined ? '' : `: ${escapeMarkdown(doc.note)}`}`,
    );
  }
  return lines;
}

function whyBody(payload: HoverCodeExplainerPayload): string[] {
  const lines: string[] = [];
  const { why } = payload;
  if (why.ticketOrSpecRef !== undefined) {
    lines.push(`Governed by ${escapeMarkdown(why.ticketOrSpecRef)}`);
  }
  if (why.specClause !== undefined) {
    lines.push('', escapeMarkdown(why.specClause));
  }
  if (why.governingUnits.length > 0) {
    lines.push('', `Units: ${why.governingUnits.map(escapeMarkdown).join(', ')}`);
  }
  if (why.callers.length > 0) {
    lines.push('', `Callers: ${why.callers.map(escapeMarkdown).join(', ')}`);
  }
  if (why.callees.length > 0) {
    lines.push('', `Callees: ${why.callees.map(escapeMarkdown).join(', ')}`);
  }
  if (why.blastRadiusSummary.length > 0) {
    lines.push('', escapeMarkdown(why.blastRadiusSummary));
  }
  return lines.length === 0 ? ['No recorded reason for this code.'] : lines;
}

/**
 * Renders the active tab of the precomputed payload. The only links are the three hover commands,
 * so the editor can trust exactly those commands and nothing else.
 */
export function renderHoverMarkdown(
  payload: HoverCodeExplainerPayload,
  tab: HoverTab,
  target: HoverTarget,
): string {
  const cardId = cardIdFor(payload, target);
  const heading = `**${escapeMarkdown(payload.symbol)}** · ${tab === 'what' ? 'WHAT' : 'WHY'}`;
  const body = tab === 'what' ? whatBody(payload) : whyBody(payload);
  const links = [
    commandLink(tab === 'what' ? 'Show WHY' : 'Show WHAT', 'ambrosio.toggleHoverTab', [tab]),
  ];
  links.push(commandLink('Ask a follow-up', 'ambrosio.askFollowUp', [{ cardId }]));
  if (payload.actions.canLockAsPreference) {
    links.push(
      commandLink('Lock as my preference', 'ambrosio.lockPreference', [
        { cardId, payloadHash: payloadHashFor(payload) },
      ]),
    );
  }
  return [heading, '', ...body, '', links.join(' · ')].join('\n');
}

export type ChangedHunk = {
  readonly startLine: number;
  readonly endLine: number;
};

export type GutterPill = {
  readonly startLine: number;
  readonly endLine: number;
  readonly label: string;
};

/** One decoration range per changed hunk, labelled with the number of lines it touches. */
export function computeGutterPills(hunks: readonly ChangedHunk[]): readonly GutterPill[] {
  return hunks.map((hunk) => {
    const count = Math.max(1, hunk.endLine - hunk.startLine + 1);
    return {
      startLine: hunk.startLine,
      endLine: Math.max(hunk.startLine, hunk.endLine),
      label: count === 1 ? '1 line changed' : `${count} lines changed`,
    };
  });
}

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

/** Reads the new-file line ranges (zero-based) out of a unified diff; pure deletions are skipped. */
export function parseUnifiedDiffHunks(diff: string): readonly ChangedHunk[] {
  const hunks: ChangedHunk[] = [];
  for (const line of diff.split('\n')) {
    const match = HUNK_HEADER.exec(line);
    if (match === null) {
      continue;
    }
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    if (count > 0) {
      hunks.push({ startLine: start - 1, endLine: start - 1 + count - 1 });
    }
  }
  return hunks;
}

/** Editor facts the pure logic needs; the extension entry implements this over the editor API. */
export type EditorHost = {
  readonly locate: (documentKey: string, offset: number) => Promise<HoverTarget | undefined>;
  readonly changedHunks: (documentKey: string) => Promise<readonly ChangedHunk[]>;
};

export type HoverService = {
  readonly hover: (
    documentKey: string,
    offset: number,
    tab: HoverTab,
  ) => Promise<string | undefined>;
  readonly gutter: (documentKey: string) => Promise<readonly GutterPill[]>;
};

/** Combines the cache and the renderer; hovering reads only the explain route, once per revision. */
export function createHoverService(host: EditorHost, cache: HoverCache): HoverService {
  return {
    hover: async (documentKey, offset, tab) => {
      const target = await host.locate(documentKey, offset);
      if (target === undefined) {
        return undefined;
      }
      const result = await cache.explain(target);
      return result.ok ? renderHoverMarkdown(result.value, tab, target) : undefined;
    },
    gutter: async (documentKey) => computeGutterPills(await host.changedHunks(documentKey)),
  };
}
