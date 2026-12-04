// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { FORBIDDEN_CLI_FLAGS } from '@ambrosio/schemas';

import {
  assertLaunchArgsSafe,
  deriveToolPolicy,
  GATED_COMMANDS,
  INTAKE_SHELL_ALLOWLIST,
  type ToolPolicyInput,
} from './tool-policy';

const openPolicy = {
  shell: {
    allow: ['rg', 'git diff', 'git push', 'gh pr create', 'pnpm test'],
    deny: [] as string[],
  },
  mcp: [{ server: 'glean', tool: 'search' }],
  network: true,
};

function baseInput(overrides: Partial<ToolPolicyInput> = {}): ToolPolicyInput {
  return {
    runId: 'run-1',
    stepId: 'intake',
    phase: 'intake',
    hasApprovedPlan: false,
    worktreePath: null,
    blueprint: null,
    lockedPolicy: openPolicy,
    userAllowlists: openPolicy,
    intakeTools: [
      {
        server: 'glean',
        tool: 'search',
        capability: 'read',
        status: 'approved',
        profileKey: 'demo-team',
      },
      {
        server: 'glean',
        tool: 'write_doc',
        capability: 'write',
        status: 'approved',
        profileKey: 'demo-team',
      },
    ],
    activeProfileKey: 'demo-team',
    passedGateKinds: [],
    ...overrides,
  };
}

describe('deriveToolPolicy intake', () => {
  it('allows only approved read intake tools and denies a write tool on an allowed server', () => {
    const policy = deriveToolPolicy(baseInput());
    expect(policy.mcp.allow).toEqual([{ server: 'glean', tool: 'search' }]);
    expect(policy.writeRoots).toEqual([]);
    expect(policy.shell.allow).toEqual([...INTAKE_SHELL_ALLOWLIST]);
    expect(policy.network).toBe(false);
  });

  it('fails closed when the intake allowlist is missing', () => {
    const policy = deriveToolPolicy(baseInput({ intakeTools: null }));
    expect(policy.mcp.allow).toEqual([]);
    expect(policy.writeRoots).toEqual([]);
  });

  it('forbids git diff --output and omits pnpm from the intake shell allowlist', () => {
    const policy = deriveToolPolicy(baseInput());
    expect(policy.shell.allow).not.toEqual(expect.arrayContaining(['pnpm test']));
    expect(policy.forbiddenFlags).toContain('--output');
  });
});

describe('launch flags', () => {
  it('always forbids --approve-mcps and assertLaunchArgsSafe rejects it', () => {
    const policy = deriveToolPolicy(baseInput());
    for (const flag of FORBIDDEN_CLI_FLAGS) {
      expect(policy.forbiddenFlags).toContain(flag);
    }
    expect(assertLaunchArgsSafe(['agent', '--approve-mcps'])).toMatchObject({ ok: false });
    expect(assertLaunchArgsSafe(['agent', '--approve-mcps=1'])).toMatchObject({ ok: false });
    expect(assertLaunchArgsSafe(['agent', '--mode', 'ask'])).toMatchObject({ ok: true });
  });
});

describe('GATED_COMMANDS', () => {
  it('lists the gate-unlockable shell commands used by derivation', () => {
    expect(GATED_COMMANDS).toEqual(
      expect.arrayContaining([
        { command: 'git push', gateKind: 'pr_open' },
        { command: 'gh pr create', gateKind: 'pr_open' },
        { command: 'gh api', gateKind: 'external_write' },
      ]),
    );
    expect(GATED_COMMANDS.map((entry) => entry.command)).not.toContain('gh pr merge');
  });
});

describe('deriveToolPolicy run', () => {
  it('denies git push and PR creation until the gate passes', () => {
    const blueprint = {
      shell: { allow: ['git push', 'gh pr create', 'rg'], deny: [] as string[] },
      mcp: [{ server: 'glean', tool: 'search' }],
      network: false,
    };
    const withoutGate = deriveToolPolicy(
      baseInput({
        phase: 'run',
        hasApprovedPlan: true,
        worktreePath: '/work/repo-run-1',
        blueprint,
        passedGateKinds: [],
      }),
    );
    expect(withoutGate.shell.deny).toEqual(expect.arrayContaining(['git push', 'gh pr create']));
    expect(withoutGate.writeRoots).toEqual(['/work/repo-run-1']);

    const withGate = deriveToolPolicy(
      baseInput({
        phase: 'run',
        hasApprovedPlan: true,
        worktreePath: '/work/repo-run-1',
        blueprint,
        passedGateKinds: ['pr_open'],
      }),
    );
    expect(withGate.shell.deny).not.toContain('git push');
    expect(withGate.shell.allow).toContain('git push');
  });

  it('keeps gh pr merge and gh pr review denied after all gates pass', () => {
    const blueprint = {
      shell: {
        allow: ['git push', 'gh pr create', 'gh pr merge', 'gh pr review'],
        deny: [] as string[],
      },
      mcp: [{ server: 'glean', tool: 'search' }],
      network: true,
    };
    const policy = deriveToolPolicy(
      baseInput({
        phase: 'run',
        hasApprovedPlan: true,
        worktreePath: '/work/repo-run-1',
        blueprint,
        passedGateKinds: ['pr_open', 'external_write'],
      }),
    );
    expect(policy.shell.deny).toEqual(expect.arrayContaining(['gh pr merge', 'gh pr review']));
  });

  it('returns an empty policy for an unrecognised phase at runtime', () => {
    const policy = deriveToolPolicy(baseInput({ phase: 'unknown' as ToolPolicyInput['phase'] }));
    expect(policy.shell.allow).toEqual([]);
    expect(policy.mcp.allow).toEqual([]);
    expect(policy.writeRoots).toEqual([]);
  });

  it('drops blueprint requests beyond locked policy without escalating', () => {
    const locked = {
      shell: { allow: ['rg'], deny: [] as string[] },
      mcp: [{ server: 'glean', tool: 'search' }],
      network: false,
    };
    const blueprint = {
      shell: { allow: ['rg', 'git push'], deny: [] as string[] },
      mcp: [
        { server: 'glean', tool: 'search' },
        { server: 'other', tool: 'run' },
      ],
      network: true,
    };
    const policy = deriveToolPolicy(
      baseInput({
        phase: 'run',
        hasApprovedPlan: true,
        worktreePath: '/wt',
        blueprint,
        lockedPolicy: locked,
        userAllowlists: locked,
        passedGateKinds: ['pr_open', 'external_write'],
      }),
    );
    expect(policy.shell.allow).toEqual(['rg']);
    expect(policy.mcp.allow).toEqual([{ server: 'glean', tool: 'search' }]);
    expect(policy.network).toBe(false);
  });
});
