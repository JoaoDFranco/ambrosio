// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { computePermissionGrant, type PermissionPolicy } from './permissions';

const permissivePolicy: PermissionPolicy = {
  shell: { allow: ['rg', 'git diff', 'npm test'], deny: [] },
  mcp: ['docs'],
  network: true,
  scripts: ['scripts/check.sh'],
};

const lockedPolicy: PermissionPolicy = {
  shell: { allow: ['rg'], deny: [] },
  mcp: [],
  network: false,
  scripts: [],
};

const allowlists: PermissionPolicy = {
  shell: { allow: ['rg', 'git diff'], deny: ['git push'] },
  mcp: ['docs'],
  network: false,
  scripts: [],
};

function words(command: string): readonly string[] {
  return command.trim().split(/\s+/);
}

function startsWithWords(prefix: readonly string[], command: readonly string[]): boolean {
  return prefix.length <= command.length && prefix.every((word, index) => word === command[index]);
}

function shellAllowedByPolicy(command: string, policy: PermissionPolicy): boolean {
  if (!/^[A-Za-z0-9_./:=,+@%\- ]+$/.test(command)) {
    return false;
  }
  const commandWords = words(command);
  const allowed = policy.shell.allow.some((entry) => startsWithWords(words(entry), commandWords));
  const denied = policy.shell.deny.some(
    (entry) =>
      startsWithWords(words(entry), commandWords) || startsWithWords(commandWords, words(entry)),
  );
  return allowed && !denied;
}

const broadGitPolicy: PermissionPolicy = {
  shell: { allow: ['git'], deny: ['git push'] },
  mcp: [],
  network: false,
  scripts: [],
};

describe('computePermissionGrant', () => {
  it('denies shell, MCP and network requests beyond locked policy and allowlists', () => {
    const grant = computePermissionGrant(
      {
        shell: ['npm test', 'rg'],
        mcp: ['docs'],
        network: true,
      },
      lockedPolicy,
      allowlists,
    );
    expect(grant.granted.shell).toEqual(['rg']);
    expect(grant.granted.mcp).toEqual([]);
    expect(grant.granted.network).toBe(false);
    expect(grant.denied.some((entry) => entry.value === 'npm test')).toBe(true);
    expect(grant.denied.some((entry) => entry.category === 'mcp')).toBe(true);
    expect(grant.denied.some((entry) => entry.category === 'network')).toBe(true);
  });

  it('applies deny before allow prefix matching and rejects unrecognised permission keys', () => {
    const grant = computePermissionGrant(
      { shell: ['git push origin main'], mystery: ['x'] } as never,
      permissivePolicy,
      { ...allowlists, shell: { allow: ['git push'], deny: ['git push'] } },
    );
    expect(grant.granted.shell).toEqual([]);
    expect(grant.denied.some((entry) => entry.reason === 'denied')).toBe(true);
    expect(grant.denied.some((entry) => entry.reason === 'unrecognised')).toBe(true);
  });

  it('denies compound shell commands with unrecognised control syntax', () => {
    const grant = computePermissionGrant(
      { shell: ['git diff && rm -rf ~'] },
      { shell: { allow: ['git diff'], deny: [] }, mcp: [], network: false, scripts: [] },
      { shell: { allow: ['git diff'], deny: [] }, mcp: [], network: false, scripts: [] },
    );
    expect(grant.granted.shell).toEqual([]);
    expect(grant.denied.some((entry) => entry.reason === 'unrecognised')).toBe(true);
  });

  it('applies a deny entry when the request differs only in spacing', () => {
    for (const command of ['git  push --force', 'git\tpush', '  git push  ', 'git \t push']) {
      const grant = computePermissionGrant({ shell: [command] }, broadGitPolicy, broadGitPolicy);
      expect(grant.granted.shell).toEqual([]);
      expect(grant.denied).toEqual([{ category: 'shell', value: command, reason: 'denied' }]);
    }
  });

  it('denies shell requests that use quoting, escapes or expansion as unrecognised', () => {
    for (const command of [
      'git "push"',
      "git 'push'",
      'git pu""sh',
      'git p\\ush',
      'git $CMD',
      'git ${CMD}',
      'git pus*',
      'git ~/x',
      'git\u00a0push',
    ]) {
      const grant = computePermissionGrant({ shell: [command] }, broadGitPolicy, broadGitPolicy);
      expect(grant.granted.shell).toEqual([]);
      expect(grant.denied).toEqual([{ category: 'shell', value: command, reason: 'unrecognised' }]);
    }
  });

  it('grants a plain argument extension in normalised form when no deny entry matches', () => {
    const grant = computePermissionGrant(
      { shell: ['git  status\t--short', 'git'] },
      broadGitPolicy,
      broadGitPolicy,
    );
    expect(grant.granted.shell).toEqual(['git status --short']);
    expect(grant.denied).toEqual([{ category: 'shell', value: 'git', reason: 'denied' }]);
    expect(grant.diff.shell.requested).toEqual(['git  status\t--short', 'git']);
  });

  it('keeps valid entries of a category and denies only the malformed ones', () => {
    const grant = computePermissionGrant(
      { shell: ['rg', '', 7] as never, network: true },
      permissivePolicy,
      { ...permissivePolicy, network: false },
    );
    expect(grant.granted.shell).toEqual(['rg']);
    expect(grant.diff.shell.requested).toEqual(['rg']);
    expect(grant.denied).toEqual([
      { category: 'shell', value: '', reason: 'unrecognised' },
      { category: 'shell', value: '7', reason: 'unrecognised' },
      { category: 'network', value: 'true', reason: 'allowlist' },
    ]);
  });

  it('denies malformed permission entries fail closed', () => {
    const grant = computePermissionGrant(
      { shell: 'rg' as never, network: 'yes' as never },
      permissivePolicy,
      permissivePolicy,
    );
    expect(grant.granted.shell).toEqual([]);
    expect(grant.granted.network).toBe(false);
    expect(grant.denied.some((entry) => entry.reason === 'unrecognised')).toBe(true);
  });

  it('never grants permissions outside locked policy and allowlists for varied requests', () => {
    const cases = [
      { shell: ['rg extra'] },
      { shell: ['rg'] },
      { shell: ['git  push', 'git\tdiff', 'rg "x"', 'git diff  --stat'] },
      { mcp: ['docs'] },
      { network: true },
      { scripts: ['scripts/check.sh'] },
    ] as const;
    for (const request of cases) {
      const grant = computePermissionGrant(request, lockedPolicy, allowlists);
      for (const command of grant.granted.shell) {
        expect(shellAllowedByPolicy(command, lockedPolicy)).toBe(true);
        expect(shellAllowedByPolicy(command, allowlists)).toBe(true);
      }
      for (const server of grant.granted.mcp) {
        expect(lockedPolicy.mcp.includes(server)).toBe(true);
        expect(allowlists.mcp.includes(server)).toBe(true);
      }
      for (const script of grant.granted.scripts) {
        expect(lockedPolicy.scripts.includes(script)).toBe(true);
        expect(allowlists.scripts.includes(script)).toBe(true);
      }
      if (grant.granted.network) {
        expect(lockedPolicy.network).toBe(true);
        expect(allowlists.network).toBe(true);
      }
    }
  });
});
