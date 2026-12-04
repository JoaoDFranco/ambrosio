// SPDX-License-Identifier: Apache-2.0
import { PassThrough } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { err, ok } from '@ambrosio/kernel';

import { createAmbrosioClient, type AmbrosioClient } from './client.js';
import { MCP_INSTRUCTIONS, closeMcpServer, connectMcpServer, createMcpServer } from './server.js';
import { MCP_TOOL_NAMES } from './tools.js';

const SESSION_ID = '018f1234-5678-7890-abcd-ef1234567890';
const CITATION = { unitKey: 'brain/unit-one', rev: 2, brain: 'team' } as const;
const QUOTE_HASH = `sha256:${'b'.repeat(64)}`;

const RESULTS: Readonly<Record<string, unknown>> = {
  check_coverage: { coverage: 0.4, missingConcepts: ['a'], openQuestions: [], citations: [] },
  search: {
    items: [{ unitKey: 'brain/unit-one', rev: 2, score: 1, brain: 'team', tier: 'core' }],
    truncated: false,
    withheld: 0,
    citations: [CITATION],
  },
  get_unit: { block: 'text', tier: 'core', provenance: [], citations: [CITATION] },
  get_evidence: {
    spans: [{ sourceId: 's', locator: 'l', quote: 'verbatim', quoteHash: QUOTE_HASH }],
    budgetRemaining: 4,
    truncated: false,
    withheld: 0,
    citations: [CITATION],
  },
};

function fakeClient(calls: { tool: string; sessionId: string }[]): AmbrosioClient {
  return {
    invokeTool(input) {
      calls.push({ tool: input.tool, sessionId: input.sessionId });
      const result = RESULTS[input.tool];
      return Promise.resolve(
        result === undefined ? err({ code: 'not_found', message: 'unknown' }) : ok({ result }),
      );
    },
  };
}

async function connect(client: AmbrosioClient): Promise<{
  readonly mcpClient: Client;
  readonly close: () => Promise<void>;
}> {
  const server = createMcpServer({
    client,
    logger: () => undefined,
    workspaceSlug: 'acme',
    sessionId: SESSION_ID,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await connectMcpServer(server, serverTransport);
  const mcpClient = new Client({ name: 'test-client', version: '1.0.0' });
  await mcpClient.connect(clientTransport);
  return { mcpClient, close: () => closeMcpServer(server) };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('in-memory MCP transport', () => {
  it('returns the handshake instructions on initialize', async () => {
    const { mcpClient, close } = await connect(fakeClient([]));
    expect(mcpClient.getInstructions()).toBe(
      'Call check_coverage first, then search, then get_unit. Call get_evidence only to check a unit.',
    );
    expect(MCP_INSTRUCTIONS).toBe(mcpClient.getInstructions());
    await close();
  });

  it('lists exactly six read-only tools with strict input schemas', async () => {
    const { mcpClient, close } = await connect(fakeClient([]));
    const tools = await mcpClient.listTools();
    expect(tools.tools.map((tool) => tool.name).sort()).toEqual([...MCP_TOOL_NAMES].sort());
    for (const tool of tools.tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
      expect(tool.annotations?.openWorldHint).toBe(false);
      expect(tool.inputSchema['additionalProperties']).toBe(false);
    }
    const search = tools.tools.find((tool) => tool.name === 'search');
    const limit = search?.inputSchema.properties?.['limit'] as { maximum?: number } | undefined;
    expect(limit?.maximum).toBe(20);
    await close();
  });

  it('runs check_coverage, search, get_unit and get_evidence in sequence against the client', async () => {
    const calls: { tool: string; sessionId: string }[] = [];
    const { mcpClient, close } = await connect(fakeClient(calls));
    const sequence = [
      { name: 'check_coverage', arguments: { query: 'billing' } },
      { name: 'search', arguments: { query: 'billing' } },
      { name: 'get_unit', arguments: { key: 'brain/unit-one' } },
      { name: 'get_evidence', arguments: { unitKey: 'brain/unit-one' } },
    ];
    for (const step of sequence) {
      const result = await mcpClient.callTool(step);
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual(RESULTS[step.name]);
    }
    expect(calls).toEqual(sequence.map((step) => ({ tool: step.name, sessionId: SESSION_ID })));
    await close();
  });

  it('returns a code-only validation error for bad arguments without calling the client', async () => {
    const calls: { tool: string; sessionId: string }[] = [];
    const { mcpClient, close } = await connect(fakeClient(calls));
    for (const args of [
      { query: 'q', limit: 21 },
      { query: 'q', unexpected: true },
    ]) {
      const result = await mcpClient.callTool({ name: 'search', arguments: args });
      expect(result.isError).toBe(true);
      const content = result.content as { text: string }[];
      expect(JSON.parse(content[0]?.text ?? '')).toEqual({ code: 'validation_failed' });
    }
    expect(calls).toEqual([]);
    await close();
  });

  it('turns a toggle_off response into an error result without retrying', async () => {
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        Response.json(
          {
            type: 'about:blank',
            title: 'Toggle off',
            status: 403,
            code: 'toggle_off',
            detail: 'Disabled',
          },
          { status: 403, headers: { 'content-type': 'application/problem+json' } },
        ),
      ),
    );
    const client = createAmbrosioClient({
      baseUrl: 'http://127.0.0.1:3000',
      workspaceSlug: 'acme',
      token: 'session-token-value',
      fetch: fetchMock,
    });
    const { mcpClient, close } = await connect(client);
    const result = await mcpClient.callTool({ name: 'search', arguments: { query: 'x' } });
    expect(result.isError).toBe(true);
    const content = result.content as { text: string }[];
    expect(JSON.parse(content[0]?.text ?? '')).toEqual({ code: 'toggle_off' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await close();
  });
});

describe('stdio framing', () => {
  it('writes only JSON-RPC frames to stdout and nothing to the process stdout', async () => {
    const processStdout = vi.spyOn(process.stdout, 'write');
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let output = '';
    stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
    });
    const server = createMcpServer({
      client: fakeClient([]),
      logger: () => undefined,
      workspaceSlug: 'acme',
      sessionId: SESSION_ID,
    });
    await connectMcpServer(server, new StdioServerTransport(stdin, stdout));
    const send = (message: unknown): void => {
      stdin.write(`${JSON.stringify(message)}\n`);
    };
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      },
    });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'get_unit', arguments: { key: 'brain/unit-one' } },
    });
    await vi.waitFor(() => {
      expect(output.split('\n').filter((line) => line.length > 0)).toHaveLength(3);
    });
    const frames = output
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    for (const frame of frames) {
      expect(frame['jsonrpc']).toBe('2.0');
    }
    expect(output.endsWith('\n')).toBe(true);
    expect(processStdout).not.toHaveBeenCalled();
    await closeMcpServer(server);
  });
});
