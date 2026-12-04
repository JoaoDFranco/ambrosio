// SPDX-License-Identifier: Apache-2.0
import { hashPayload } from '@ambrosio/kernel';
import type { AgentPackageManifest, KnowledgeReference } from '@ambrosio/schemas';

import { buildAgentPackageManifest, buildKnowledgeReference } from '../builders';

const bagRefs = {
  public: 'bag/public.jsonl',
  team: 'bag/team.jsonl',
  personal: 'bag/personal.jsonl',
} as const;

export type AgentPackageTrustFixture = {
  readonly manifest: AgentPackageManifest;
  readonly trust: 'trusted' | 'trial';
  readonly scriptsEnabled: boolean;
};

function withBagLayers(manifest: AgentPackageManifest): AgentPackageManifest {
  return {
    ...manifest,
    spec: {
      ...manifest.spec,
      knowledgeBag: {
        ...manifest.spec.knowledgeBag,
        starter: bagRefs.public,
        layers: ['public', 'team', 'personal'],
      },
    },
  };
}

function packageFixture(
  manifest: AgentPackageManifest,
  trust: 'trusted' | 'trial',
  scriptsEnabled: boolean,
): AgentPackageTrustFixture {
  return { manifest, trust, scriptsEnabled };
}

const trustedManifest = withBagLayers(
  buildAgentPackageManifest({
    metadata: {
      ...buildAgentPackageManifest().metadata,
      key: 'reviewer-trusted',
    },
  }),
);

const trialManifest = withBagLayers(
  buildAgentPackageManifest({
    metadata: {
      ...buildAgentPackageManifest().metadata,
      key: 'reviewer-trial',
      description: 'Trial agent package for shadow runs.',
    },
  }),
);

export const trustedAgentPackage: AgentPackageTrustFixture = packageFixture(
  trustedManifest,
  'trusted',
  false,
);

export const trialAgentPackage: AgentPackageTrustFixture = packageFixture(
  trialManifest,
  'trial',
  false,
);

export const agentPackageWithScripts: AgentPackageTrustFixture = packageFixture(
  withBagLayers(
    buildAgentPackageManifest({
      metadata: {
        ...buildAgentPackageManifest().metadata,
        key: 'helper-with-scripts',
      },
      spec: {
        ...buildAgentPackageManifest().spec,
        permissions: {
          shell: ['rg'],
          mcp: [],
          network: false,
          scripts: ['scripts/preflight.sh'],
        },
      },
    }),
  ),
  'trusted',
  true,
);

export const agentPackageBeyondPolicy: AgentPackageTrustFixture = packageFixture(
  withBagLayers(
    buildAgentPackageManifest({
      metadata: {
        ...buildAgentPackageManifest().metadata,
        key: 'overreach-agent',
      },
      spec: {
        ...buildAgentPackageManifest().spec,
        permissions: {
          shell: ['rg', 'curl'],
          mcp: ['write-server'],
          network: true,
          scripts: [],
        },
      },
    }),
  ),
  'trusted',
  false,
);

const genuineManifest = withBagLayers(
  buildAgentPackageManifest({
    metadata: {
      ...buildAgentPackageManifest().metadata,
      key: 'tampered-agent',
    },
  }),
);

export const agentPackageTamperedHash: AgentPackageTrustFixture = packageFixture(
  {
    ...genuineManifest,
    metadata: {
      ...genuineManifest.metadata,
      contentHash: hashPayload({ tampered: true }),
    },
  },
  'trusted',
  false,
);

export const knowledgeReferencePublic: KnowledgeReference = buildKnowledgeReference({
  key: 'reviewer-example/ref/public-note@r1',
  layer: 'public',
  source: { kind: 'manual' },
  kind: 'note',
  body: 'Public-layer reference without merged code sources.',
});

export const knowledgeReferenceTeam: KnowledgeReference = buildKnowledgeReference({
  key: 'reviewer-example/ref/team-exemplar@r1',
  layer: 'team',
  source: { kind: 'review_comment', review: 'gh:acme/app#101' },
});

export const knowledgeReferencePersonal: KnowledgeReference = buildKnowledgeReference({
  key: 'reviewer-example/ref/personal-check@r1',
  layer: 'personal',
  source: { kind: 'my_note', note: 'personal-note-1' },
  kind: 'check',
});

export const agentFixtures = {
  bagRefs,
  trustedAgentPackage,
  trialAgentPackage,
  agentPackageWithScripts,
  agentPackageBeyondPolicy,
  agentPackageTamperedHash,
  knowledgeReferencePublic,
  knowledgeReferenceTeam,
  knowledgeReferencePersonal,
} as const;
