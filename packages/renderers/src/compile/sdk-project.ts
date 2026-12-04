// SPDX-License-Identifier: Apache-2.0
// Cursor Agent SDK project layout compilation.

import { appError, canonicalJson, err, isErr, ok, type Result } from '@ambrosio/kernel';
import type { ToolPolicy } from '@ambrosio/schemas';

import {
  SKILL_NAME_PATTERN,
  buildCompiledArtifact,
  makeCompiledFile,
  renderSkillMarkdown,
  validateRelativePath,
  validateSkillDescription,
  validateCredentialFree,
  validateSkillName,
  type CompiledArtifact,
  type CompiledFile,
} from './agent-skill';

export type SdkProjectTool = {
  readonly path: string;
  readonly content: string;
};

export type SdkProjectSkill = {
  readonly name: string;
  readonly description: string;
  readonly body: string;
};

export type SdkMcpConnection = {
  readonly server: string;
  readonly transport: string;
};

export type SdkProjectCompileInput = {
  readonly instructions: string;
  readonly tools: readonly SdkProjectTool[];
  readonly skills: readonly SdkProjectSkill[];
  readonly toolPolicy: ToolPolicy;
  readonly mcpConnections: readonly SdkMcpConnection[];
};

const SDK_TOOLS_DIR_MARKER = 'tools/.ambrosio-layout';

function allowedMcpServers(policy: ToolPolicy): Set<string> {
  return new Set(policy.mcp.allow.map((grant) => grant.server));
}

function validateMcpServerName(server: string): Result<void> {
  if (!SKILL_NAME_PATTERN.test(server)) {
    return err(appError('validation_failed', 'mcp server name must be a lowercase slug'));
  }
  return ok(undefined);
}

/** Compiles a Cursor Agent SDK project tree for one agent package export. */
export function compileSdkProject(input: SdkProjectCompileInput): Result<CompiledArtifact> {
  // SPIKE(POC-11): Cursor Agent SDK project layout unverified
  const allowed = allowedMcpServers(input.toolPolicy);
  const files: CompiledFile[] = [];

  files.push(makeCompiledFile('instructions.md', input.instructions));

  if (input.tools.length === 0) {
    files.push(makeCompiledFile(SDK_TOOLS_DIR_MARKER, '\n'));
  }

  for (const tool of input.tools) {
    const path = `tools/${tool.path}`;
    const pathCheck = validateRelativePath(path);
    if (isErr(pathCheck)) {
      return pathCheck;
    }
    files.push(makeCompiledFile(path, tool.content));
  }

  for (const skill of input.skills) {
    const nameCheck = validateSkillName(skill.name);
    if (isErr(nameCheck)) {
      return nameCheck;
    }
    const descriptionCheck = validateSkillDescription(skill.description);
    if (isErr(descriptionCheck)) {
      return descriptionCheck;
    }
    const path = `skills/${skill.name}/SKILL.md`;
    const pathCheck = validateRelativePath(path);
    if (isErr(pathCheck)) {
      return pathCheck;
    }
    files.push(
      makeCompiledFile(path, renderSkillMarkdown(skill.name, skill.description, skill.body)),
    );
  }

  for (const connection of input.mcpConnections) {
    if (!allowed.has(connection.server)) {
      continue;
    }
    const serverCheck = validateMcpServerName(connection.server);
    if (isErr(serverCheck)) {
      return serverCheck;
    }
    const path = `mcp-connections/${connection.server}.json`;
    const pathCheck = validateRelativePath(path);
    if (isErr(pathCheck)) {
      return pathCheck;
    }
    const payload = { server: connection.server, transport: connection.transport };
    const json = `${canonicalJson(payload)}\n`;
    files.push(makeCompiledFile(path, json));
  }

  const paths = files.map((file) => file.path);
  const seen = new Set<string>();
  for (const path of paths) {
    if (seen.has(path)) {
      return err(appError('validation_failed', 'duplicate compiled path'));
    }
    seen.add(path);
  }
  const credentialCheck = validateCredentialFree(files);
  if (isErr(credentialCheck)) {
    return credentialCheck;
  }

  return ok(buildCompiledArtifact('cursor-sdk-project', files));
}
