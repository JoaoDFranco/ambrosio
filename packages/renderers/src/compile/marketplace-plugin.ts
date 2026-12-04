// SPDX-License-Identifier: Apache-2.0
// Marketplace plugin layout: skills, agents and plugin manifest.

import { appError, canonicalJson, err, isErr, ok, type Result } from '@ambrosio/kernel';
import { stringify as yamlStringify } from 'yaml';

import {
  buildCompiledArtifact,
  makeCompiledFile,
  renderSkillMarkdown,
  validateCredentialFree,
  validateRelativePath,
  validateSkillDescription,
  validateSkillName,
  type CompiledArtifact,
  type CompiledFile,
} from './agent-skill';

export type MarketplaceAgent = {
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
};

export type MarketplaceSkill = {
  readonly name: string;
  readonly description: string;
  readonly body: string;
};

export type MarketplacePluginCompileInput = {
  readonly marketplaceName: string;
  readonly marketplaceUrl: string;
  readonly skills: readonly MarketplaceSkill[];
  readonly agents: readonly MarketplaceAgent[];
};

function renderAgentMarkdown(name: string, description: string, instructions: string): string {
  const frontmatter = yamlStringify(
    { name, description },
    { sortMapEntries: true, lineWidth: 0 },
  ).trimEnd();
  return `---\n${frontmatter}\n---\n${instructions}`;
}

/** Compiles a marketplace plugin export tree for publication. */
export function compileMarketplacePlugin(
  input: MarketplacePluginCompileInput,
): Result<CompiledArtifact> {
  if (input.marketplaceName.length === 0 || input.marketplaceUrl.length === 0) {
    return err(appError('validation_failed', 'marketplace name and url are required'));
  }

  const files: CompiledFile[] = [];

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

  for (const agent of input.agents) {
    const nameCheck = validateSkillName(agent.name);
    if (isErr(nameCheck)) {
      return nameCheck;
    }
    const descriptionCheck = validateSkillDescription(agent.description);
    if (isErr(descriptionCheck)) {
      return descriptionCheck;
    }
    const path = `agents/${agent.name}.md`;
    const pathCheck = validateRelativePath(path);
    if (isErr(pathCheck)) {
      return pathCheck;
    }
    files.push(
      makeCompiledFile(
        path,
        renderAgentMarkdown(agent.name, agent.description, agent.instructions),
      ),
    );
  }

  // SPIKE(POC-60): confirm plugin manifest path and fields pass node scripts/validate.mjs
  const manifestPath = '.cursor-plugin/marketplace.json';
  const manifest = {
    name: input.marketplaceName,
    url: input.marketplaceUrl,
  };
  files.push(makeCompiledFile(manifestPath, `${canonicalJson(manifest)}\n`));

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

  return ok(buildCompiledArtifact('marketplace-plugin', files));
}
