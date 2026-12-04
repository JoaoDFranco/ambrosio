// SPDX-License-Identifier: Apache-2.0
// Cursor subagent definition compilation.

import { isErr, ok, type Result } from '@ambrosio/kernel';
import { stringify as yamlStringify } from 'yaml';

import {
  buildCompiledArtifact,
  makeCompiledFile,
  validateCredentialFree,
  validateRelativePath,
  validateSkillDescription,
  validateSkillName,
  type CompiledArtifact,
} from './agent-skill';

export type CursorSubagentCompileInput = {
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
};

function renderSubagentMarkdown(name: string, description: string, instructions: string): string {
  const frontmatter = yamlStringify(
    { name, description },
    { sortMapEntries: true, lineWidth: 0 },
  ).trimEnd();
  return `---\n${frontmatter}\n---\n${instructions}`;
}

/** Compiles one Cursor subagent markdown file under `.cursor/agents/`. */
export function compileCursorSubagent(input: CursorSubagentCompileInput): Result<CompiledArtifact> {
  const nameCheck = validateSkillName(input.name);
  if (isErr(nameCheck)) {
    return nameCheck;
  }
  const descriptionCheck = validateSkillDescription(input.description);
  if (isErr(descriptionCheck)) {
    return descriptionCheck;
  }
  // SPIKE(POC-56): confirm Cursor subagent file location and frontmatter fields against current Cursor docs
  const path = `.cursor/agents/${input.name}.md`;
  const pathCheck = validateRelativePath(path);
  if (isErr(pathCheck)) {
    return pathCheck;
  }
  const content = renderSubagentMarkdown(input.name, input.description, input.instructions);
  const files = [makeCompiledFile(path, content)];
  const credentialCheck = validateCredentialFree(files);
  if (isErr(credentialCheck)) {
    return credentialCheck;
  }
  return ok(buildCompiledArtifact('cursor-subagent', files));
}
