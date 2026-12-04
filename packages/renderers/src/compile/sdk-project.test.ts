// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { isErr, isOk } from '@ambrosio/kernel';
import type { ToolPolicy } from '@ambrosio/schemas';

import { compileSdkProject } from './sdk-project';

const toolPolicy: ToolPolicy = {
  version: 1,
  runId: 'run-1',
  stepId: 'implement',
  shell: { allow: ['git status'], deny: [] },
  mcp: { allow: [{ server: 'github', tool: 'search_code' }] },
  network: false,
  writeRoots: ['.'],
  forbiddenFlags: [],
};

describe('compileSdkProject', () => {
  it('emits only allowlisted MCP servers under mcp-connections', () => {
    const result = compileSdkProject({
      instructions: 'Follow the ticket.',
      tools: [{ path: 'lint.mjs', content: 'export {};\n' }],
      skills: [
        {
          name: 'review-code',
          description: 'Reviews code.',
          body: 'Check carefully.',
        },
      ],
      toolPolicy,
      mcpConnections: [
        { server: 'github', transport: 'stdio' },
        { server: 'slack', transport: 'stdio' },
      ],
    });
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const mcpPaths = result.value.files
      .map((file) => file.path)
      .filter((path) => path.startsWith('mcp-connections/'));
    expect(mcpPaths).toEqual(['mcp-connections/github.json']);
  });

  it('emits instructions, tools and skills with a stable content hash', () => {
    const input = {
      instructions: 'Follow the ticket.',
      tools: [{ path: 'lint.mjs', content: 'export {};\n' }],
      skills: [
        {
          name: 'review-code',
          description: 'Reviews code.',
          body: 'Check carefully.',
        },
      ],
      toolPolicy,
      mcpConnections: [{ server: 'github', transport: 'stdio' }],
    } as const;
    const first = compileSdkProject(input);
    const second = compileSdkProject(input);
    expect(isOk(first)).toBe(true);
    expect(isOk(second)).toBe(true);
    if (!isOk(first) || !isOk(second)) {
      return;
    }
    expect(first.value.contentHash).toBe(second.value.contentHash);
    const paths = first.value.files.map((file) => file.path);
    expect(paths).toContain('instructions.md');
    expect(paths.some((path) => path.startsWith('tools/'))).toBe(true);
    expect(paths.some((path) => path.startsWith('skills/'))).toBe(true);
  });

  it('allows guidance that mentions tokens but rejects embedded credential values', () => {
    const guidance = compileSdkProject({
      instructions: 'Require an approval token before external writes.',
      tools: [],
      skills: [],
      toolPolicy,
      mcpConnections: [],
    });
    expect(isOk(guidance)).toBe(true);

    const credential = compileSdkProject({
      instructions: 'token ghp_1234567890123456789012345678901234',
      tools: [],
      skills: [],
      toolPolicy,
      mcpConnections: [],
    });
    expect(isErr(credential)).toBe(true);
    if (!isErr(credential)) {
      return;
    }
    expect(credential.error.code).toBe('validation_failed');
  });

  it('rejects an MCP connection whose transport carries a token', () => {
    const result = compileSdkProject({
      instructions: 'Follow the ticket.',
      tools: [],
      skills: [],
      toolPolicy,
      mcpConnections: [
        { server: 'github', transport: 'https://mcp.example.com/?token=abc123def456' },
      ],
    });
    expect(isErr(result)).toBe(true);
    if (!isErr(result)) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
  });

  it('rejects tool files and skills that embed credential values', () => {
    const tool = compileSdkProject({
      instructions: 'Follow the ticket.',
      tools: [{ path: 'config.json', content: '{"api_key": "abc123def456"}\n' }],
      skills: [],
      toolPolicy,
      mcpConnections: [],
    });
    expect(isErr(tool)).toBe(true);

    const skill = compileSdkProject({
      instructions: 'Follow the ticket.',
      tools: [],
      skills: [{ name: 'deploy', description: 'Deploys.', body: 'password: hunter22pass' }],
      toolPolicy,
      mcpConnections: [],
    });
    expect(isErr(skill)).toBe(true);
  });

  it('marks the tools directory when no tool files are supplied', () => {
    const result = compileSdkProject({
      instructions: 'Follow the ticket.',
      tools: [],
      skills: [],
      toolPolicy,
      mcpConnections: [],
    });
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    expect(result.value.files.map((file) => file.path)).toContain('tools/.ambrosio-layout');
  });
});
