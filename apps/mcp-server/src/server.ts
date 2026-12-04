// SPDX-License-Identifier: Apache-2.0
/** MCP server wiring: tool registration and stderr logging. */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import type { AmbrosioClient } from './client.js';
import { TOOL_DEFINITIONS, invokeToolCall, redactSecrets } from './tools.js';

export type McpLogger = (message: string) => void;

export type CreateMcpServerOptions = {
  readonly client: AmbrosioClient;
  readonly logger: McpLogger;
  readonly workspaceSlug: string;
  readonly sessionId: string;
};

export const MCP_INSTRUCTIONS =
  'Call check_coverage first, then search, then get_unit. Call get_evidence only to check a unit.' as const;

// The SDK validates against the registered schema before the handler runs and answers with
// plain text, so tools register a permissive schema, the handler enforces the strict schema to
// return validation_failed JSON, and tools/list publishes the strict schema.
const PERMISSIVE_TOOL_ARGUMENTS = z.record(z.string(), z.unknown());

export function createMcpServer(options: CreateMcpServerOptions): McpServer {
  const server = new McpServer(
    {
      name: 'ambrosio-mcp',
      version: '1.0.0',
    },
    { instructions: MCP_INSTRUCTIONS },
  );

  for (const tool of TOOL_DEFINITIONS) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: PERMISSIVE_TOOL_ARGUMENTS,
        annotations: tool.annotations,
      },
      async (args) => {
        options.logger(redactSecrets(`tool=${tool.name} workspace=${options.workspaceSlug}`));
        return invokeToolCall(options.client, options.sessionId, tool.name, args);
      },
    );
  }

  server.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: TOOL_DEFINITIONS.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: toJsonSchemaCompat(tool.inputSchema, {
        strictUnions: true,
        pipeStrategy: 'input',
      }),
      annotations: tool.annotations,
    })),
  }));

  return server;
}

export async function connectMcpServer(server: McpServer, transport: Transport): Promise<void> {
  await server.connect(transport);
}

export async function closeMcpServer(server: McpServer): Promise<void> {
  await server.close();
}

export function defaultStderrLogger(): McpLogger {
  return (message: string): void => {
    process.stderr.write(`${message}\n`);
  };
}
