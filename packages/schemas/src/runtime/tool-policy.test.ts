// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import {
  DEFAULT_TOOL_POLICY_NETWORK,
  FORBIDDEN_CLI_FLAGS,
  MANDATORY_DENIED_SHELL,
  ToolPolicy,
  matchesShellDenyPrefix,
  normalizeShellCommand,
  withMandatoryDenials,
} from './tool-policy';

const policy: ToolPolicy = {
  version: 1,
  runId: 'r1',
  stepId: 's1',
  shell: { allow: ['git status', 'rg'], deny: ['git commit'] },
  mcp: { allow: [{ server: 'github', tool: 'get_file' }] },
  network: DEFAULT_TOOL_POLICY_NETWORK,
  writeRoots: ['/wt'],
  forbiddenFlags: [],
};

describe('tool-policy', () => {
  it('validates ToolPolicy v1 document shape', () => {
    expect(Value.Check(ToolPolicy, policy)).toBe(true);
    expect(Value.Check(ToolPolicy, { ...policy, version: 2 })).toBe(false);
  });

  it('tokenized prefix matching normalises whitespace', () => {
    expect(normalizeShellCommand('  git   push origin ')).toEqual(['git', 'push', 'origin']);
    expect(matchesShellDenyPrefix('git push origin main', 'git push')).toBe(true);
    expect(matchesShellDenyPrefix('git status', 'git push')).toBe(false);
    expect(matchesShellDenyPrefix('rgx foo', 'rg')).toBe(false);
  });

  it('withMandatoryDenials preserves allows and merges denials and forbidden flags', () => {
    const merged = withMandatoryDenials(policy);
    expect(merged.shell.allow).toEqual(policy.shell.allow);
    expect(merged.shell.deny).toContain('git commit');
    for (const entry of MANDATORY_DENIED_SHELL) {
      expect(merged.shell.deny).toContain(entry);
    }
    for (const flag of FORBIDDEN_CLI_FLAGS) {
      expect(merged.forbiddenFlags).toContain(flag);
    }
  });

  it('rejects MCP grants containing wildcards', () => {
    expect(
      Value.Check(ToolPolicy, {
        ...policy,
        mcp: { allow: [{ server: 'all', tool: '*' }] },
      }),
    ).toBe(false);
  });

  it('accepts an optional list of write server names and rejects non-string entries', () => {
    expect(Value.Check(ToolPolicy, { ...policy, writeServers: ['wiki'] })).toBe(true);
    expect(Value.Check(ToolPolicy, { ...policy, writeServers: [] })).toBe(true);
    expect(Value.Check(ToolPolicy, { ...policy, writeServers: [1] })).toBe(false);
  });

  it('denies every extended write form by default', () => {
    for (const entry of [
      'git send-pack',
      'git config core.hooksPath',
      'gh pr ready',
      'curl --request POST',
      'curl --json',
      'wget --body-data',
      'ssh',
      'psql',
    ]) {
      expect(MANDATORY_DENIED_SHELL).toContain(entry);
    }
  });

  it('keeps the denied command list identical to the copy used by the core hooks', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../../../packs/core/hooks/lib/policy.mjs', import.meta.url)),
      'utf8',
    );
    const block = /export const MANDATORY_DENIED_SHELL = \[([\s\S]*?)\];/.exec(source);
    const entries = [...(block?.[1] ?? '').matchAll(/'([^']+)'/g)].map((match) => match[1]);
    expect(entries).toEqual([...MANDATORY_DENIED_SHELL]);
  });
});
