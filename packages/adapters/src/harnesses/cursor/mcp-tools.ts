// SPDX-License-Identifier: Apache-2.0
// Discovers MCP server names and tool names for the Cursor CLI without approving anything.

import { readFile } from 'node:fs/promises';
import os from 'node:os';

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

import type { ProcessResult, ProcessSpec } from '../../system/process.js';

import { CURSOR_CLI_BINDINGS } from './cli-runner.js';

export const MCP_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** Default chosen: fifteen seconds for one tool listing. */
export const MCP_DISCOVERY_TIMEOUT_MS = 15_000 as const;

export type McpToolCapability = 'read' | 'unknown';

export type DiscoveredMcpTool = {
  readonly name: string;
  readonly capability: McpToolCapability;
};

export type McpToolDiscoveryOptions = {
  readonly runProcess: (spec: ProcessSpec) => Promise<Result<ProcessResult>>;
  readonly timeoutMs?: number;
};

const ConfigSchema = Type.Object({ mcpServers: Type.Record(Type.String(), Type.Unknown()) });

// SPIKE(POC-11): the tool listing output shape and its read-only marker are unverified
const ToolListingSchema = Type.Object({
  tools: Type.Array(
    Type.Object({
      name: Type.String(),
      readOnly: Type.Optional(Type.Boolean()),
    }),
  ),
});

export class CursorMcpToolDiscovery {
  readonly #options: McpToolDiscoveryOptions;

  constructor(options: McpToolDiscoveryOptions) {
    this.#options = options;
  }

  /** Reads server names from MCP configuration files; env, headers and args are never returned. */
  async readMcpServerNames(paths: readonly string[]): Promise<Result<readonly string[]>> {
    const names = new Set<string>();
    for (const file of paths) {
      let json: unknown;
      try {
        json = JSON.parse(await readFile(file, 'utf8')) as unknown;
      } catch (cause: unknown) {
        if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
          continue;
        }
        return err(appError('schema_mismatch', 'An MCP configuration file is not valid JSON'));
      }
      if (!Value.Check(ConfigSchema, json)) {
        return err(appError('schema_mismatch', 'An MCP configuration file has no server map'));
      }
      for (const name of Object.keys(json.mcpServers)) {
        if (MCP_NAME_PATTERN.test(name)) {
          names.add(name);
        }
      }
    }
    return ok([...names].sort());
  }

  /** Lists tool names; a tool is `read` only when the CLI marks it read-only explicitly. */
  async listMcpTools(server: string): Promise<Result<readonly DiscoveredMcpTool[]>> {
    if (!MCP_NAME_PATTERN.test(server)) {
      return err(appError('validation_failed', 'The MCP server name is invalid'));
    }
    const result = await this.#options.runProcess({
      command: CURSOR_CLI_BINDINGS.binary,
      args: ['mcp', 'list-tools', server, '--json'],
      cwd: os.tmpdir(),
      timeoutMs: this.#options.timeoutMs ?? MCP_DISCOVERY_TIMEOUT_MS,
    });
    if (!result.ok) {
      return result;
    }
    let json: unknown;
    try {
      json = JSON.parse(result.value.stdout) as unknown;
    } catch {
      return err(appError('schema_mismatch', 'The tool listing is not valid JSON'));
    }
    if (!Value.Check(ToolListingSchema, json)) {
      return err(appError('schema_mismatch', 'The tool listing has an unexpected shape'));
    }
    const tools: DiscoveredMcpTool[] = [];
    for (const tool of json.tools) {
      if (!MCP_NAME_PATTERN.test(tool.name)) {
        return err(appError('schema_mismatch', 'The tool listing holds an invalid tool name'));
      }
      tools.push({ name: tool.name, capability: tool.readOnly === true ? 'read' : 'unknown' });
    }
    return ok(tools);
  }
}
