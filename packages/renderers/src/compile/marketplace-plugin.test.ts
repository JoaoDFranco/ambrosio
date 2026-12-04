// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { isErr, isOk } from '@ambrosio/kernel';

import { compareCompiledPaths } from './agent-skill';
import { compileMarketplacePlugin, type MarketplacePluginCompileInput } from './marketplace-plugin';

const MANIFEST_PATH = '.cursor-plugin/marketplace.json';

function baseInput(): MarketplacePluginCompileInput {
  return {
    marketplaceName: 'acme-agents',
    marketplaceUrl: 'https://example.com/marketplace',
    skills: [
      {
        name: 'review-code',
        description: 'Reviews code.',
        body: 'Check the diff.',
      },
    ],
    agents: [
      {
        name: 'verifier',
        description: 'Verifies work.',
        instructions: 'Compare outputs.',
      },
    ],
  };
}

describe('compileMarketplacePlugin', () => {
  it('emits skill and agent paths sorted by path', () => {
    const result = compileMarketplacePlugin(baseInput());
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const paths = result.value.files.map((file) => file.path);
    expect(paths).toEqual([...paths].sort(compareCompiledPaths));
    expect(paths).toContain('skills/review-code/SKILL.md');
    expect(paths).toContain('agents/verifier.md');
  });

  it('takes the manifest name and url only from the input and adds no fixed organisation strings', () => {
    const first = compileMarketplacePlugin(baseInput());
    const second = compileMarketplacePlugin({
      ...baseInput(),
      marketplaceName: 'other-org-agents',
      marketplaceUrl: 'https://other.example.org/plugins',
    });
    expect(isOk(first)).toBe(true);
    expect(isOk(second)).toBe(true);
    if (!isOk(first) || !isOk(second)) {
      return;
    }

    for (const [artifact, name, url] of [
      [first.value, 'acme-agents', 'https://example.com/marketplace'],
      [second.value, 'other-org-agents', 'https://other.example.org/plugins'],
    ] as const) {
      const manifest = artifact.files.find((file) => file.path === MANIFEST_PATH);
      expect(manifest).toBeDefined();
      expect(JSON.parse(manifest?.content ?? '{}')).toEqual({ name, url });
    }

    const nonManifest = (files: readonly { path: string; content: string }[]): string[] =>
      files
        .filter((file) => file.path !== MANIFEST_PATH)
        .map((file) => `${file.path}\n${file.content}`);
    expect(nonManifest(second.value.files)).toEqual(nonManifest(first.value.files));
    for (const content of nonManifest(first.value.files)) {
      expect(content).not.toContain('acme');
      expect(content).not.toContain('example.com');
    }
  });

  it('rejects published content that embeds a credential value', () => {
    const skillSecret = compileMarketplacePlugin({
      ...baseInput(),
      skills: [{ name: 'deploy', description: 'Deploys.', body: 'DEPLOY_TOKEN=abc123def456' }],
    });
    expect(isErr(skillSecret)).toBe(true);

    const urlSecret = compileMarketplacePlugin({
      ...baseInput(),
      marketplaceUrl: 'https://user:pa55word@example.com/marketplace',
    });
    expect(isErr(urlSecret)).toBe(true);
    if (!isErr(urlSecret)) {
      return;
    }
    expect(urlSecret.error.code).toBe('validation_failed');
  });
});
