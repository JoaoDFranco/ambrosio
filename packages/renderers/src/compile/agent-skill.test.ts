// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { isErr, isOk } from '@ambrosio/kernel';

import {
  COMPILE_TARGET_KINDS,
  SKILL_DESCRIPTION_MAX_LENGTH,
  SKILL_NAME_MAX_LENGTH,
  compareCompiledPaths,
  compileAgentSkill,
  type AgentSkillCompileInput,
} from './agent-skill';

const baseInput = (): AgentSkillCompileInput => ({
  name: 'review-code',
  description: 'Reviews pull requests for correctness and safety.',
  body: '## Role\n\nReview code carefully.\n',
});

describe('compileAgentSkill', () => {
  it('returns the same content hash when compiled twice and changes hash when instructions change', () => {
    const first = compileAgentSkill(baseInput());
    const second = compileAgentSkill(baseInput());
    expect(isOk(first)).toBe(true);
    expect(isOk(second)).toBe(true);
    if (!isOk(first) || !isOk(second)) {
      return;
    }
    expect(first.value.contentHash).toBe(second.value.contentHash);
    const changed = compileAgentSkill({
      ...baseInput(),
      body: `${baseInput().body}x`,
    });
    expect(isOk(changed)).toBe(true);
    if (!isOk(changed)) {
      return;
    }
    expect(changed.value.contentHash).not.toBe(first.value.contentHash);
  });

  it('puts the folder name in frontmatter and rejects uppercase skill names', () => {
    const okResult = compileAgentSkill(baseInput());
    expect(isOk(okResult)).toBe(true);
    if (!isOk(okResult)) {
      return;
    }
    const skill = okResult.value.files.find((file) => file.path.endsWith('SKILL.md'));
    expect(skill?.content).toContain('name: review-code');
    const bad = compileAgentSkill({ ...baseInput(), name: 'Review-Code' });
    expect(isErr(bad)).toBe(true);
    if (!isErr(bad)) {
      return;
    }
    expect(bad.error.code).toBe('validation_failed');
  });

  it('rejects knowledge bag paths and omits untrusted scripts', () => {
    const bag = compileAgentSkill({
      ...baseInput(),
      resources: [{ path: 'bag/ref.md', content: 'secret bag' }],
    });
    expect(isErr(bag)).toBe(true);

    const scripts = compileAgentSkill({
      ...baseInput(),
      scripts: [{ path: 'run.sh', content: '#!/bin/sh\n' }],
      scriptsTrusted: false,
    });
    expect(isOk(scripts)).toBe(true);
    if (!isOk(scripts)) {
      return;
    }
    expect(scripts.value.files.some((file) => file.path.endsWith('run.sh'))).toBe(false);
    expect(scripts.value.omittedScripts).toEqual(['.claude/skills/review-code/run.sh']);
  });

  it('rejects trusted scripts placed under the knowledge bag', () => {
    const result = compileAgentSkill({
      ...baseInput(),
      scripts: [{ path: 'bag/x.mjs', content: 'export {};\n' }],
      scriptsTrusted: true,
    });
    expect(isErr(result)).toBe(true);
    if (!isErr(result)) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
  });

  const credentialSamples: readonly (readonly [string, string])[] = [
    ['a private key header', `-----BEGIN RSA ${'PRIVATE'} KEY-----`],
    ['a GitHub token', `ghp_${'a1'.repeat(18)}`],
    ['a Slack token', `xoxb-${'1234567890'}-abcdef`],
    ['an AWS access key id', `AKIA${'ABCDEFGH12345678'}`],
    ['an api_key assignment', 'api_key=abc'],
    ['a JSON api_key entry', '{"api_key": "abc123def456"}'],
    ['a YAML password entry', 'password: hunter22pass'],
    ['an env-style token line', 'GITHUB_TOKEN=abc123def456'],
    ['a client secret assignment', 'client_secret = s3cr3tvalue'],
    ['an authorization header', 'Authorization: Bearer abcdefghijklmnop1234'],
    ['credentials embedded in a URL', 'https://user:pa55word@example.com/repo.git'],
  ];

  for (const [label, sample] of credentialSamples) {
    it(`rejects a skill body that embeds ${label}`, () => {
      const result = compileAgentSkill({ ...baseInput(), body: `Use this:\n${sample}\n` });
      expect(isErr(result)).toBe(true);
      if (!isErr(result)) {
        return;
      }
      expect(result.error.code).toBe('validation_failed');
    });
  }

  it('rejects a trusted script that embeds a credential value', () => {
    const result = compileAgentSkill({
      ...baseInput(),
      scripts: [{ path: 'run.sh', content: 'export API_TOKEN=abc123def456\n' }],
      scriptsTrusted: true,
    });
    expect(isErr(result)).toBe(true);
  });

  it('allows guidance that names credentials without carrying values', () => {
    const result = compileAgentSkill({
      ...baseInput(),
      body: [
        'Never paste a password or secret into the chat.',
        'token: required before external writes',
        'Read the api key from the OS keychain.',
        'Send an Authorization: Bearer header built at runtime.',
        'max_tokens: 4096',
        'See https://example.com/docs for details.',
      ].join('\n'),
    });
    expect(isOk(result)).toBe(true);
  });

  it('re-exports compile target kinds aligned with the blueprint API', () => {
    expect(COMPILE_TARGET_KINDS).toEqual([
      'agent-skills',
      'cursor-subagent',
      'run-bundle',
      'cursor-sdk-project',
      'marketplace-plugin',
    ]);
  });

  it('sorts compiled paths by UTF-16 code units', () => {
    const result = compileAgentSkill({
      ...baseInput(),
      name: 'sort-test',
      resources: [
        { path: 'Z-upper', content: 'z' },
        { path: 'a-lower', content: 'a' },
        { path: 'M-mid', content: 'm' },
      ],
    });
    expect(isOk(result)).toBe(true);
    if (!isOk(result)) {
      return;
    }
    const resourcePaths = result.value.files
      .map((file) => file.path)
      .filter((path) => !path.endsWith('SKILL.md'));
    expect(resourcePaths).toEqual([
      '.claude/skills/sort-test/M-mid',
      '.claude/skills/sort-test/Z-upper',
      '.claude/skills/sort-test/a-lower',
    ]);
    expect(compareCompiledPaths('Z-upper', 'a-lower')).toBeLessThan(0);
  });

  it('rejects unsafe resource paths, duplicates and absolute paths', () => {
    const parent = compileAgentSkill({
      ...baseInput(),
      resources: [{ path: '../escape.md', content: 'x' }],
    });
    expect(isErr(parent)).toBe(true);

    const absolute = compileAgentSkill({
      ...baseInput(),
      resources: [{ path: '/abs.md', content: 'x' }],
    });
    expect(isErr(absolute)).toBe(true);

    const duplicate = compileAgentSkill({
      ...baseInput(),
      resources: [
        { path: 'ref.md', content: 'one' },
        { path: 'ref.md', content: 'two' },
      ],
    });
    expect(isErr(duplicate)).toBe(true);
  });

  it('emits trusted scripts and rejects overlong name or description', () => {
    const trusted = compileAgentSkill({
      ...baseInput(),
      scripts: [{ path: 'run.mjs', content: 'export {};\n' }],
      scriptsTrusted: true,
    });
    expect(isOk(trusted)).toBe(true);
    if (!isOk(trusted)) {
      return;
    }
    expect(trusted.value.files.some((file) => file.path.endsWith('run.mjs'))).toBe(true);

    const longName = compileAgentSkill({
      ...baseInput(),
      name: `${'a'.repeat(SKILL_NAME_MAX_LENGTH + 1)}`,
    });
    expect(isErr(longName)).toBe(true);

    const longDescription = compileAgentSkill({
      ...baseInput(),
      description: 'd'.repeat(SKILL_DESCRIPTION_MAX_LENGTH + 1),
    });
    expect(isErr(longDescription)).toBe(true);
  });
});
