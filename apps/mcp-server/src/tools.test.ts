// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';

import { ok } from '@ambrosio/kernel';
import { MCP_TOOL_INPUT_SCHEMAS, MCP_TOOL_OUTPUT_SCHEMAS, validate } from '@ambrosio/schemas';

import { assertLoopbackBaseUrl, createAmbrosioClient, unreachableClient } from './client.js';
import {
  MAX_RESULT_BYTES,
  MCP_TOOL_NAMES,
  TOOL_DEFINITIONS,
  encodeToolResult,
  invokeToolCall,
  mcpErrorResult,
  redactSecrets,
  validationErrorResult,
} from './tools.js';

function bodyText(init: RequestInit | undefined): string {
  return typeof init?.body === 'string' ? init.body : '';
}

const SESSION_ID = '018f1234-5678-7890-abcd-ef1234567890';
const QUOTE_HASH = `sha256:${'a'.repeat(64)}`;
const CITATION = { unitKey: 'brain/unit-one', rev: 3, brain: 'team' } as const;

const ACCEPTED_INPUTS: Readonly<Record<(typeof MCP_TOOL_NAMES)[number], readonly unknown[]>> = {
  check_coverage: [{ query: 'billing' }, { query: 'billing', projectSlug: 'alpha' }],
  search: [
    { query: 'billing' },
    {
      query: 'billing',
      limit: 20,
      filters: { flavour: 'f', scope: 's', brain: 'b', asOf: '2026' },
    },
  ],
  get_unit: [{ key: 'brain/unit-one' }, { key: 'brain/unit-one', rev: 2 }],
  get_evidence: [{ unitKey: 'brain/unit-one' }],
  get_project_hub: [{ projectSlug: 'alpha' }],
  trace_decision: [
    { key: 'brain/unit-one', direction: 'upstream' },
    { key: 'brain/unit-one', direction: 'downstream' },
  ],
};

const REJECTED_INPUTS: Readonly<Record<(typeof MCP_TOOL_NAMES)[number], readonly unknown[]>> = {
  check_coverage: [{}, { query: '' }, { query: 'x'.repeat(501) }, { query: 'q', extra: 1 }],
  search: [
    { query: 'q', limit: 21 },
    { query: 'q', limit: 0 },
    { query: 'q', filters: { other: 'x' } },
    { query: 'q', extra: true },
  ],
  get_unit: [{ key: 'k', rev: 0 }, { key: '' }, { key: 'k', extra: 1 }],
  get_evidence: [{}, { unitKey: 'k', extra: 1 }],
  get_project_hub: [{}, { projectSlug: '' }],
  trace_decision: [{ key: 'k', direction: 'sideways' }, { key: 'k' }],
};

const OUTPUTS = {
  check_coverage: {
    coverage: 0.5,
    missingConcepts: ['refunds'],
    openQuestions: [],
    citations: [CITATION],
  },
  search: {
    items: [{ unitKey: 'brain/unit-one', rev: 3, score: 0.9, brain: 'team', tier: 'core' }],
    truncated: false,
    withheld: 0,
    citations: [CITATION],
  },
  get_unit: { block: 'text', tier: 'core', provenance: ['source-1'], citations: [CITATION] },
  get_evidence: {
    spans: [{ sourceId: 'source-1', locator: 'p1', quote: 'verbatim', quoteHash: QUOTE_HASH }],
    budgetRemaining: 4,
    truncated: false,
    withheld: 1,
    citations: [CITATION],
  },
  get_project_hub: {
    summary: 's',
    activeItems: ['a'],
    mountedBooks: ['b'],
    handoff: 'h',
    citations: [CITATION],
  },
  trace_decision: {
    chain: [{ unitKey: 'brain/unit-one', rev: 1, summary: 'decided' }],
    blastRadius: ['brain/unit-two'],
    precedents: [],
    citations: [CITATION],
  },
} as const;

describe('MCP tool catalogue', () => {
  it('defines exactly six read-only lookup tools with no write entries', () => {
    expect([...MCP_TOOL_NAMES]).toEqual([
      'check_coverage',
      'search',
      'get_unit',
      'get_evidence',
      'get_project_hub',
      'trace_decision',
    ]);
    expect(TOOL_DEFINITIONS.map((tool) => tool.name)).toEqual([...MCP_TOOL_NAMES]);
    for (const tool of TOOL_DEFINITIONS) {
      expect(tool.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      });
    }
  });

  it('accepts and rejects the same input samples as the shared TypeBox schemas', () => {
    for (const tool of TOOL_DEFINITIONS) {
      const typebox = MCP_TOOL_INPUT_SCHEMAS[tool.name];
      for (const sample of ACCEPTED_INPUTS[tool.name]) {
        expect(tool.inputSchema.safeParse(sample).success, JSON.stringify(sample)).toBe(true);
        expect(validate(typebox, sample).ok, JSON.stringify(sample)).toBe(true);
      }
      for (const sample of REJECTED_INPUTS[tool.name]) {
        expect(tool.inputSchema.safeParse(sample).success, JSON.stringify(sample)).toBe(false);
        expect(validate(typebox, sample).ok, JSON.stringify(sample)).toBe(false);
      }
    }
  });
});

describe('invokeToolCall', () => {
  it('returns a code-only validation error without calling the API for malformed arguments', async () => {
    const invokeTool = vi.fn();
    const result = await invokeToolCall({ invokeTool }, SESSION_ID, 'search', { query: '' });
    expect(result.isError).toBe(true);
    expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual({
      code: 'validation_failed',
    });
    expect(invokeTool).not.toHaveBeenCalled();
  });

  it('sends the tool, arguments and session id only', async () => {
    const invokeTool = vi.fn(() => Promise.resolve(ok({ result: OUTPUTS.get_unit })));
    await invokeToolCall({ invokeTool }, SESSION_ID, 'get_unit', { key: 'brain/unit-one' });
    expect(invokeTool).toHaveBeenCalledWith({
      tool: 'get_unit',
      arguments: { key: 'brain/unit-one' },
      sessionId: SESSION_ID,
    });
  });

  it('keeps citations in structuredContent and out of the text content', async () => {
    for (const name of MCP_TOOL_NAMES) {
      const client = { invokeTool: () => Promise.resolve(ok({ result: OUTPUTS[name] })) };
      const sample = ACCEPTED_INPUTS[name][0];
      const result = await invokeToolCall(client, SESSION_ID, name, sample);
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent?.['citations']).toEqual([CITATION]);
      expect(result.content).toHaveLength(1);
      const text = (result.content[0] as { text: string }).text;
      expect(text).not.toContain('brain/unit-one');
      expect(text).not.toContain('citations');
    }
  });

  it('returns schema_mismatch when the server result does not match the output schema', async () => {
    const client = {
      invokeTool: () => Promise.resolve(ok({ result: { ...OUTPUTS.search, items: 'nope' } })),
    };
    const result = await invokeToolCall(client, SESSION_ID, 'search', { query: 'q' });
    expect(result.isError).toBe(true);
    expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual({
      code: 'schema_mismatch',
    });
  });

  it('does not call the API when the client is marked unreachable', async () => {
    const result = await invokeToolCall(unreachableClient('offline'), SESSION_ID, 'search', {
      query: 'x',
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual({
      code: 'unavailable',
    });
  });
});

describe('encodeToolResult', () => {
  it('has output schemas that accept the sample outputs', () => {
    for (const name of MCP_TOOL_NAMES) {
      expect(validate(MCP_TOOL_OUTPUT_SCHEMAS[name], OUTPUTS[name]).ok).toBe(true);
    }
  });

  it('refuses a payload larger than MAX_RESULT_BYTES instead of returning it', () => {
    const result = encodeToolResult('get_unit', {
      ...OUTPUTS.get_unit,
      block: 'x'.repeat(MAX_RESULT_BYTES + 1),
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
  });
});

describe('createAmbrosioClient', () => {
  const baseOptions = {
    baseUrl: 'http://127.0.0.1:3000',
    workspaceSlug: 'acme',
    token: 'session-token-value',
  } as const;
  const call = { tool: 'search', arguments: { query: 'x' }, sessionId: SESSION_ID } as const;

  it('rejects a non-loopback base URL with forbidden', () => {
    const result = assertLoopbackBaseUrl('http://example.com:3000');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('forbidden');
    }
  });

  it('accepts an IPv6 loopback base URL with bracketed host', () => {
    const result = assertLoopbackBaseUrl('http://[::1]:3000');
    expect(result).toEqual(ok('http://[::1]:3000'));
  });

  it('returns forbidden from invokeTool when the base URL is not loopback', async () => {
    const client = createAmbrosioClient({ ...baseOptions, baseUrl: 'http://example.com:3000' });
    const result = await client.invokeTool(call);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('forbidden');
    }
  });

  it('posts to the workspace mcp-calls route with the session id and no run or step ids', async () => {
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(Response.json({ result: {} })));
    const client = createAmbrosioClient({ ...baseOptions, fetch: fetchMock });
    await client.invokeTool(call);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('http://127.0.0.1:3000/api/v2/ws/acme/mcp-calls');
    expect(JSON.parse(bodyText(init))).toEqual({
      tool: 'search',
      arguments: { query: 'x' },
      sessionId: SESSION_ID,
    });
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer session-token-value');
    expect(headers.get('x-ambrosio-csrf')).toBeNull();
  });

  it('maps API timeouts to the timeout error code', async () => {
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.reject(new DOMException('timed out', 'TimeoutError')),
    );
    const client = createAmbrosioClient({ ...baseOptions, fetch: fetchMock });
    const result = await client.invokeTool(call);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('timeout');
    }
  });

  it('maps toggle_off API failures to errors without retrying', async () => {
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        Response.json(
          {
            type: 'about:blank',
            title: 'Toggle off',
            status: 403,
            code: 'toggle_off',
            detail: 'MCP server disabled',
          },
          { status: 403, headers: { 'content-type': 'application/problem+json' } },
        ),
      ),
    );
    const client = createAmbrosioClient({ ...baseOptions, fetch: fetchMock });
    const result = await client.invokeTool(call);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('toggle_off');
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('error results and redaction', () => {
  it('carries only the problem code in error results', () => {
    const error = mcpErrorResult({
      code: 'rate_limited',
      message: 'Rejected Bearer abcdefghijklmnopqrstuvwxyz0123456789ABCD',
    });
    expect(error.isError).toBe(true);
    expect(JSON.parse((error.content[0] as { text: string }).text)).toEqual({
      code: 'rate_limited',
    });
    expect(JSON.parse((validationErrorResult().content[0] as { text: string }).text)).toEqual({
      code: 'validation_failed',
    });
  });

  it('redacts bearer-like tokens in log lines while keeping UUIDs', () => {
    const line = redactSecrets(
      `workspace=acme Bearer abcdefghijklmnopqrstuvwxyz0123456789ABCD session=${SESSION_ID}`,
    );
    expect(line).toContain('[redacted]');
    expect(line).toContain(SESSION_ID);
  });
});
