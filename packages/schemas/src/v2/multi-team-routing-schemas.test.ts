// SPDX-License-Identifier: Apache-2.0
import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';

import {
  AdmissionVerdictSchema,
  BrainScopeSchema,
  FederatedBrainMountSchema,
  RoutedProjectBrainBindingSchema,
  RoutedProjectBrainEnvelopeSchema,
  TransferBookBundleSchema,
} from './multi-team-routing-schemas';

const hash = `sha256:${'b'.repeat(64)}`;
const emptyFilter = { repoFilter: [], pathGlobs: [], domainPrefixes: [], catalogFilter: [] };

describe('multi-team routing schemas', () => {
  it('accepts personal, team and company scopes and rejects malformed ones', () => {
    for (const scope of ['personal', 'team:alpha', 'company:acme-1']) {
      expect(Value.Check(BrainScopeSchema, scope)).toBe(true);
    }
    for (const scope of ['team:a', 'team:Alpha', 'org:alpha', 'team:', 'personal:me']) {
      expect(Value.Check(BrainScopeSchema, scope)).toBe(false);
    }
  });

  it('validates a mount and rejects extra properties', () => {
    const mount = {
      brainId: 'team:alpha',
      accessMode: 'read_write',
      classificationCeiling: 'internal',
      mountedAt: '2026-01-01T00:00:00Z',
    };
    expect(Value.Check(FederatedBrainMountSchema, mount)).toBe(true);
    expect(Value.Check(FederatedBrainMountSchema, { ...mount, extra: 1 })).toBe(false);
    expect(Value.Check(FederatedBrainMountSchema, { ...mount, accessMode: 'write' })).toBe(false);
  });

  it('validates a binding with a non-negative integer order', () => {
    const binding = {
      projectId: 'project-one',
      brainId: 'team:alpha',
      bindingRole: 'write_team',
      bindingOrder: 0,
      scopeFilter: { ...emptyFilter, repoFilter: ['acme/app'] },
    };
    expect(Value.Check(RoutedProjectBrainBindingSchema, binding)).toBe(true);
    expect(Value.Check(RoutedProjectBrainBindingSchema, { ...binding, bindingOrder: -1 })).toBe(
      false,
    );
    expect(Value.Check(RoutedProjectBrainBindingSchema, { ...binding, bindingRole: 'owner' })).toBe(
      false,
    );
  });

  it('validates an envelope and rejects a bad scope or missing hash', () => {
    const envelope = {
      projectId: 'project-one',
      projectSlug: 'project-one',
      teamRoutingMode: 'single_team',
      allowedReadScopes: ['personal', 'team:alpha'],
      readOnlyArchiveScopes: [],
      personalWriteEnabled: true,
      targetTeamBrains: [{ brainId: 'team:alpha', bindingRole: 'write_team', ...emptyFilter }],
      classificationCeiling: 'internal',
      sidecarAirgap: false,
      envelopeHash: hash,
    };
    expect(Value.Check(RoutedProjectBrainEnvelopeSchema, envelope)).toBe(true);
    expect(
      Value.Check(RoutedProjectBrainEnvelopeSchema, { ...envelope, allowedReadScopes: ['x'] }),
    ).toBe(false);
    expect(
      Value.Check(RoutedProjectBrainEnvelopeSchema, { ...envelope, envelopeHash: 'abc' }),
    ).toBe(false);
  });

  it('validates an admission verdict keyed by brain scope', () => {
    const verdict = {
      candidateSha256: hash,
      stage0Verdict: 'pass',
      contentCategory: 'service_invariant',
      scorePersonal: 0.9,
      scoresTeam: { 'team:alpha': 0.8 },
      admittedPersonal: true,
      admittedTeams: ['team:alpha'],
    };
    expect(Value.Check(AdmissionVerdictSchema, verdict)).toBe(true);
    expect(Value.Check(AdmissionVerdictSchema, { ...verdict, scorePersonal: 1.5 })).toBe(false);
    expect(Value.Check(AdmissionVerdictSchema, { ...verdict, scoresTeam: { bogus: 0.1 } })).toBe(
      false,
    );
  });

  it('validates a transfer bundle and rejects unknown modes', () => {
    const bundle = {
      transferId: '00000000-0000-4000-8000-000000000001',
      sourceBrainId: 'team:alpha',
      targetBrainId: 'personal',
      transferMode: 'team_to_personal_onboarding',
      topicQuery: 'billing onboarding',
      bookSlug: 'billing-onboarding',
      reviewedBookAstSha256: hash,
      chapters: ['architecture_positions'],
      citedUnitRevs: ['team:alpha:unit-a@r1'],
      selectedForInjection: [],
      generateOnboardingFsrsCards: true,
    };
    expect(Value.Check(TransferBookBundleSchema, bundle)).toBe(true);
    expect(Value.Check(TransferBookBundleSchema, { ...bundle, transferMode: 'copy' })).toBe(false);
  });
});
