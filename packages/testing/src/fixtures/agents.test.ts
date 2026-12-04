// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { AgentPackageManifest, KnowledgeReference, validate } from '@ambrosio/schemas';

import {
  agentFixtures,
  agentPackageBeyondPolicy,
  agentPackageTamperedHash,
  agentPackageWithScripts,
  knowledgeReferencePersonal,
  knowledgeReferencePublic,
  knowledgeReferenceTeam,
  trialAgentPackage,
  trustedAgentPackage,
} from './agents';

describe('agent package fixtures', () => {
  it('exports trusted, trial and scripted manifests that validate', () => {
    expect(validate(AgentPackageManifest, trustedAgentPackage.manifest).ok).toBe(true);
    expect(validate(AgentPackageManifest, trialAgentPackage.manifest).ok).toBe(true);
    expect(validate(AgentPackageManifest, agentPackageWithScripts.manifest).ok).toBe(true);
    expect(trustedAgentPackage.trust).toBe('trusted');
    expect(trialAgentPackage.trust).toBe('trial');
    expect(agentPackageWithScripts.scriptsEnabled).toBe(true);
    expect(trustedAgentPackage.manifest.spec.knowledgeBag.layers).toEqual(
      expect.arrayContaining(['public', 'team', 'personal']),
    );
  });

  it('includes over-permissioned and tampered packages for policy checks', () => {
    expect(agentPackageBeyondPolicy.manifest.spec.permissions.network).toBe(true);
    expect(agentPackageTamperedHash.manifest.metadata.contentHash).not.toBe(
      trustedAgentPackage.manifest.metadata.contentHash,
    );
    expect(validate(KnowledgeReference, knowledgeReferencePublic).ok).toBe(true);
    expect(validate(KnowledgeReference, knowledgeReferenceTeam).ok).toBe(true);
    expect(validate(KnowledgeReference, knowledgeReferencePersonal).ok).toBe(true);
    expect(knowledgeReferencePublic.layer).toBe('public');
    expect(agentFixtures.bagRefs.public).toContain('bag/');
  });
});
