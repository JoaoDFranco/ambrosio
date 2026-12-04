// SPDX-License-Identifier: Apache-2.0
/** Loopback HTTP client for one workspace's mcp-calls route. */

import { err, ok, type ErrorCode, type Result } from '@ambrosio/kernel';
import {
  InvokeMcpToolResponse,
  ProblemDetailsSchema,
  validate,
  workspaceApiPath,
  type InvokeMcpToolResponse as InvokeMcpToolResponseType,
} from '@ambrosio/schemas';

export type McpCallError = {
  readonly code: ErrorCode;
  readonly message: string;
};

export type AmbrosioClient = {
  invokeTool(input: {
    readonly tool: string;
    readonly arguments: Readonly<Record<string, unknown>>;
    readonly sessionId: string;
  }): Promise<Result<InvokeMcpToolResponseType, McpCallError>>;
};

export type CreateAmbrosioClientOptions = {
  readonly baseUrl: string;
  readonly workspaceSlug: string;
  readonly token: string;
  readonly fetch?: typeof fetch;
};

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

/** Upper bound for loopback HTTP calls from the MCP server process. */
export const MCP_FETCH_TIMEOUT_MS = 30_000 as const;

function loopbackHostname(hostname: string): string {
  const lower = hostname.toLowerCase();
  if (lower.startsWith('[') && lower.endsWith(']')) {
    return lower.slice(1, -1);
  }
  return lower;
}

export function assertLoopbackBaseUrl(baseUrl: string): Result<string, McpCallError> {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return err({ code: 'forbidden', message: 'API base URL must be a valid URL' });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return err({ code: 'forbidden', message: 'API base URL must use HTTP or HTTPS' });
  }
  const host = loopbackHostname(parsed.hostname);
  if (!LOOPBACK_HOSTS.has(host)) {
    return err({ code: 'forbidden', message: 'API base URL must target loopback' });
  }
  const normalized = parsed.origin;
  return ok(normalized);
}

function mapProblemCode(code: string): ErrorCode {
  if (code === 'validation_failed') {
    return 'validation_failed';
  }
  if (code === 'not_found') {
    return 'not_found';
  }
  if (code === 'forbidden') {
    return 'forbidden';
  }
  if (code === 'toggle_off') {
    return 'toggle_off';
  }
  if (code === 'timeout') {
    return 'timeout';
  }
  if (code === 'unavailable') {
    return 'unavailable';
  }
  if (code === 'schema_mismatch') {
    return 'schema_mismatch';
  }
  return 'unavailable';
}

async function readProblem(response: Response): Promise<McpCallError> {
  const contentType = response.headers.get('content-type') ?? '';
  if (
    contentType.includes('application/problem+json') ||
    contentType.includes('application/json')
  ) {
    try {
      const body: unknown = await response.json();
      const checked = validate(ProblemDetailsSchema, body);
      if (checked.ok) {
        return {
          code: mapProblemCode(checked.value.code),
          message: checked.value.detail ?? checked.value.title,
        };
      }
    } catch {
      return { code: 'unavailable', message: 'Unexpected error response from API' };
    }
  }
  return { code: 'unavailable', message: `API request failed with status ${response.status}` };
}

function forbiddenClient(error: McpCallError): AmbrosioClient {
  return {
    invokeTool(): Promise<Result<InvokeMcpToolResponseType, McpCallError>> {
      return Promise.resolve(err(error));
    },
  };
}

export function isAbortError(cause: unknown): boolean {
  return cause instanceof Error && (cause.name === 'TimeoutError' || cause.name === 'AbortError');
}

export function createAmbrosioClient(options: CreateAmbrosioClientOptions): AmbrosioClient {
  const fetchFn = options.fetch ?? fetch;
  const base = assertLoopbackBaseUrl(options.baseUrl);
  if (!base.ok) {
    return forbiddenClient(base.error);
  }
  const origin = base.value;

  return {
    async invokeTool(input): Promise<Result<InvokeMcpToolResponseType, McpCallError>> {
      const url = `${origin}${workspaceApiPath(options.workspaceSlug, '/mcp-calls')}`;
      let response: Response;
      try {
        response = await fetchFn(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${options.token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            tool: input.tool,
            arguments: input.arguments,
            sessionId: input.sessionId,
          }),
          signal: AbortSignal.timeout(MCP_FETCH_TIMEOUT_MS),
        });
      } catch (cause) {
        if (isAbortError(cause)) {
          return err({ code: 'timeout', message: 'Ambrosio API request timed out' });
        }
        return err({ code: 'unavailable', message: 'Could not reach the Ambrosio API' });
      }

      if (!response.ok) {
        const problem = await readProblem(response);
        return err(problem);
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch {
        return err({ code: 'schema_mismatch', message: 'API response was not JSON' });
      }

      const parsed = validate(InvokeMcpToolResponse, body);
      if (!parsed.ok) {
        return err({
          code: 'schema_mismatch',
          message: parsed.error.message,
        });
      }
      return ok(parsed.value);
    },
  };
}

export function createAmbrosioClientResult(
  options: CreateAmbrosioClientOptions,
): Result<AmbrosioClient, McpCallError> {
  const base = assertLoopbackBaseUrl(options.baseUrl);
  if (!base.ok) {
    return base;
  }
  return ok(createAmbrosioClient(options));
}

export function unreachableClient(message: string): AmbrosioClient {
  return {
    invokeTool(): Promise<Result<InvokeMcpToolResponseType, McpCallError>> {
      return Promise.resolve(err({ code: 'unavailable', message }));
    },
  };
}
