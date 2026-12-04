// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { AgentPackageManifest } from '@ambrosio/schemas';

import { installNewVersion, type AgentInstall, type AgentPackage } from './agent-package';
import { canRunAgent, isScriptsEnabled, trustVersion } from './trust';

const manifest: AgentPackageManifest = {
  apiVersion: 'ambrosio/v1',
  kind: 'AgentPackage',
  metadata: {
    key: 'reviewer',
    version: '1.0.0',
    description: 'Reviewer agent',
    license: 'Apache-2.0',
    source: { kind: 'git', url: 'https://example.com/r.git', commit: 'b'.repeat(40) },
    contentHash: `sha256:${'c'.repeat(64)}`,
  },
  spec: {
    blueprint: 'blueprint.yaml',
    card: {
      whenToUse: ['review'],
      notFor: [],
      inputs: [],
      outputs: [],
      typicalCost: { minutes: 1, cursorUsage: 'low' },
    },
    permissions: { shell: ['rg'], mcp: [], network: false, scripts: ['run.sh'] },
    knowledgeBag: { required: false, layers: ['public'], tokenBudget: 1500 },
    compat: { ambrosio: '>=1.1.0' },
  },
};

const pkg: AgentPackage = Object.freeze({ manifest });

function baseInstall(overrides: Partial<AgentInstall> = {}): AgentInstall {
  return Object.freeze({
    agentKey: 'reviewer',
    version: '1.0.0',
    status: 'trial',
    pinned: false,
    scriptsTrusted: false,
    versionHistory: Object.freeze([]),
    package: pkg,
    ...overrides,
  });
}

describe('isScriptsEnabled', () => {
  it('keeps scripts disabled after an update until the new version is trusted again', () => {
    const install = baseInstall({ status: 'trusted', scriptsTrusted: true });
    const nextPackage: AgentPackage = Object.freeze({
      manifest: {
        ...manifest,
        metadata: { ...manifest.metadata, version: '1.0.1' },
      },
    });
    const updated = installNewVersion(install, nextPackage, '2026-01-02T00:00:00Z');
    expect(updated.ok).toBe(true);
    if (!updated.ok) {
      return;
    }
    expect(isScriptsEnabled(updated.value, { 'agents.scripts': 'on' })).toBe(false);
  });

  it('keeps scripts disabled when the agents.scripts toggle is off even for a trusted version', () => {
    const install = baseInstall({ status: 'trusted', scriptsTrusted: true });
    expect(isScriptsEnabled(install, { 'agents.scripts': 'off' })).toBe(false);
    expect(isScriptsEnabled(install, { 'agents.scripts': 'on' })).toBe(true);
  });
});

describe('trustVersion', () => {
  it('promotes trial to trusted only with a passing eval summary and approval id', () => {
    const install = baseInstall({ status: 'trial' });
    const missingApproval = trustVersion(install, {
      version: '1.0.0',
      evalSummary: { passed: true },
      approval: null,
      decidedBy: 'me',
    });
    expect(missingApproval.ok).toBe(false);
    if (missingApproval.ok) {
      return;
    }
    expect(missingApproval.error.code).toBe('approval_required');

    const failedEval = trustVersion(install, {
      version: '1.0.0',
      evalSummary: { passed: false },
      approval: { id: 'approval-1', action: 'agent.trust' },
      decidedBy: 'me',
    });
    expect(failedEval.ok).toBe(false);

    const wrongVersion = trustVersion(install, {
      version: '0.9.0',
      evalSummary: { passed: true },
      approval: { id: 'approval-1', action: 'agent.trust' },
      decidedBy: 'me',
    });
    expect(wrongVersion.ok).toBe(false);

    const wrongAction = trustVersion(install, {
      version: '1.0.0',
      evalSummary: { passed: true },
      approval: { id: 'approval-1', action: 'agent.update' },
      decidedBy: 'me',
    });
    expect(wrongAction.ok).toBe(false);
    if (wrongAction.ok) {
      return;
    }
    expect(wrongAction.error.code).toBe('approval_required');

    const trusted = trustVersion(install, {
      version: '1.0.0',
      evalSummary: { passed: true },
      approval: { id: 'approval-1', action: 'agent.trust' },
      decidedBy: 'me',
    });
    expect(trusted.ok).toBe(true);
    if (!trusted.ok) {
      return;
    }
    expect(trusted.value.status).toBe('trusted');
  });
});

describe('canRunAgent', () => {
  it('allows trial agents only when named or in shadow mode and never allows disabled agents', () => {
    const trial = baseInstall({ status: 'trial' });
    expect(canRunAgent(trial, { namedByUser: false, shadow: false }).allowed).toBe(false);
    expect(canRunAgent(trial, { namedByUser: true, shadow: false }).allowed).toBe(true);
    expect(canRunAgent(trial, { namedByUser: false, shadow: true }).shadowOutputNotUsed).toBe(true);

    const disabled = baseInstall({ status: 'disabled' });
    expect(canRunAgent(disabled, { namedByUser: true, shadow: true }).allowed).toBe(false);
  });
});
