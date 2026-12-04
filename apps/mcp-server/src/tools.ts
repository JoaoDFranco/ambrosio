// SPDX-License-Identifier: Apache-2.0
/** Read-only Ambrosio MCP tool definitions, input schemas and invocation helpers. */

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import {
  MAX_RESULT_BYTES,
  MCP_TOOL_NAMES,
  MCP_TOOL_OUTPUT_SCHEMAS,
  validate,
  type McpToolName,
} from '@ambrosio/schemas';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

import type { AmbrosioClient, McpCallError } from './client.js';

export { MAX_RESULT_BYTES, MCP_TOOL_NAMES };
export type { McpToolName };

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
} as const;

const boundedString = (min: number, max: number): z.ZodString => z.string().min(min).max(max);

const checkCoverageShape = {
  query: boundedString(1, 500),
  projectSlug: boundedString(1, 200).optional(),
} as const;

const searchShape = {
  query: boundedString(1, 500),
  filters: z
    .object({
      flavour: boundedString(1, 200).optional(),
      scope: boundedString(1, 200).optional(),
      brain: boundedString(1, 200).optional(),
      asOf: boundedString(1, 64).optional(),
    })
    .strict()
    .optional(),
  limit: z.number().int().min(1).max(20).optional(),
} as const;

const getUnitShape = {
  key: boundedString(1, 500),
  rev: z.number().int().min(1).optional(),
} as const;

const getEvidenceShape = {
  unitKey: boundedString(1, 500),
} as const;

const getProjectHubShape = {
  projectSlug: boundedString(1, 200),
} as const;

const traceDecisionShape = {
  key: boundedString(1, 500),
  direction: z.enum(['upstream', 'downstream']),
} as const;

export type ToolDefinition = {
  readonly name: McpToolName;
  readonly description: string;
  readonly inputSchema: z.ZodObject<z.ZodRawShape>;
  readonly inputShape: z.ZodRawShape;
  readonly annotations: typeof readOnlyAnnotations;
};

function defineTool(name: McpToolName, description: string, shape: z.ZodRawShape): ToolDefinition {
  return {
    name,
    description,
    inputShape: shape,
    inputSchema: z.object(shape).strict(),
    annotations: readOnlyAnnotations,
  };
}

export const TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  defineTool(
    'check_coverage',
    'Report how well the brain covers a query: coverage score, missing concepts and open questions.',
    checkCoverageShape,
  ),
  defineTool(
    'search',
    'Search the brain for units matching a query, optionally filtered by flavour, scope, brain or date.',
    searchShape,
  ),
  defineTool('get_unit', 'Fetch one brain unit by key and optional revision.', getUnitShape),
  defineTool(
    'get_evidence',
    'Fetch verbatim evidence spans that back a unit. Limited to five calls per step.',
    getEvidenceShape,
  ),
  defineTool(
    'get_project_hub',
    'Load the summary, active items, mounted books and handoff of a project hub.',
    getProjectHubShape,
  ),
  defineTool(
    'trace_decision',
    'Trace the decision chain upstream or downstream of a unit with its blast radius and precedents.',
    traceDecisionShape,
  ),
];

const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9_-]+\b/g;
const HIGH_ENTROPY_TOKEN = /\b[A-Za-z0-9_]{32,}\b/g;

export function redactSecrets(text: string): string {
  return text.replace(BEARER_TOKEN, '[redacted]').replace(HIGH_ENTROPY_TOKEN, '[redacted]');
}

export function toolDefinitionFor(name: string): ToolDefinition | undefined {
  return TOOL_DEFINITIONS.find((tool) => tool.name === name);
}

function codeOnlyResult(code: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ code }) }],
  };
}

export function validationErrorResult(): CallToolResult {
  return codeOnlyResult('validation_failed');
}

export function mcpErrorResult(error: McpCallError): CallToolResult {
  return codeOnlyResult(error.code);
}

function summaryOf(name: McpToolName, output: Record<string, unknown>): string {
  const count = (field: string): number => {
    const value = output[field];
    return Array.isArray(value) ? value.length : 0;
  };
  switch (name) {
    case 'check_coverage':
      return `check_coverage: ${count('missingConcepts')} missing concepts, ${count('openQuestions')} open questions`;
    case 'search':
      return `search: ${count('items')} units`;
    case 'get_unit':
      return 'get_unit: unit returned';
    case 'get_evidence':
      return `get_evidence: ${count('spans')} spans`;
    case 'get_project_hub':
      return 'get_project_hub: hub returned';
    case 'trace_decision':
      return `trace_decision: ${count('chain')} chain entries`;
  }
}

/** Checks a server result against the tool's output schema and shapes the MCP tool result. */
export function encodeToolResult(name: McpToolName, payload: unknown): CallToolResult {
  const checked = validate(MCP_TOOL_OUTPUT_SCHEMAS[name], payload);
  if (!checked.ok) {
    return codeOnlyResult('schema_mismatch');
  }
  const output: Record<string, unknown> = { ...checked.value };
  if (Buffer.byteLength(JSON.stringify(output), 'utf8') > MAX_RESULT_BYTES) {
    return codeOnlyResult('unavailable');
  }
  return {
    structuredContent: output,
    content: [{ type: 'text', text: summaryOf(name, output) }],
  };
}

export async function invokeToolCall(
  client: AmbrosioClient,
  sessionId: string,
  name: McpToolName,
  rawArguments: unknown,
): Promise<CallToolResult> {
  const definition = toolDefinitionFor(name);
  if (definition === undefined) {
    return validationErrorResult();
  }
  const parsed = definition.inputSchema.safeParse(rawArguments ?? {});
  if (!parsed.success) {
    return validationErrorResult();
  }
  const response = await client.invokeTool({
    tool: name,
    arguments: parsed.data,
    sessionId,
  });
  if (!response.ok) {
    return mcpErrorResult(response.error);
  }
  return encodeToolResult(name, response.value.result);
}

export function assertToolCatalogue(): Result<void, ReturnType<typeof appError>> {
  if (TOOL_DEFINITIONS.length !== MCP_TOOL_NAMES.length) {
    return err(appError('invariant_violated', 'Tool catalogue length mismatch'));
  }
  for (const name of MCP_TOOL_NAMES) {
    if (!TOOL_DEFINITIONS.some((tool) => tool.name === name)) {
      return err(appError('invariant_violated', `Missing tool definition for ${name}`));
    }
  }
  return ok(undefined);
}
