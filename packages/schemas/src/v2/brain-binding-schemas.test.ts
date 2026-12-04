// SPDX-License-Identifier: Apache-2.0
import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';

import {
  BrainKeySchema,
  ProjectBrainBindingSchema,
  ProjectBrainRoutingEnvelopeSchema,
} from './brain-binding-schemas';

describe('brain binding schemas', () => {
  it('accepts personal, team and company brain keys and rejects other shapes', () => {
    for (const key of ['personal', 'team:alpha', 'company:acme-1']) {
      expect(Value.Check(BrainKeySchema, key)).toBe(true);
    }
    for (const key of ['team:', 'team:Alpha', 'org:alpha', 'personal:me', 'team:-x']) {
      expect(Value.Check(BrainKeySchema, key)).toBe(false);
    }
  });

  it('validates a project binding with a non-negative integer order', () => {
    const binding = {
      projectId: 'project-one',
      brainKey: 'team:alpha',
      access: 'read_only',
      order: 0,
      scopeFilter: { repos: ['acme/app'], sharedFanout: false },
    };
    expect(Value.Check(ProjectBrainBindingSchema, binding)).toBe(true);
    expect(Value.Check(ProjectBrainBindingSchema, { ...binding, order: -1 })).toBe(false);
    expect(Value.Check(ProjectBrainBindingSchema, { ...binding, order: 1.5 })).toBe(false);
    expect(Value.Check(ProjectBrainBindingSchema, { ...binding, access: 'write' })).toBe(false);
  });

  it('validates a routing envelope with a sha256 bindings hash', () => {
    const envelope = {
      projectId: 'project-one',
      mode: 'multi_team',
      allowedReadScopes: ['personal', 'team:alpha'],
      targetTeamBrains: ['team:alpha'],
      personalWriteEnabled: true,
      classificationCeiling: 'internal',
      sidecarAirgap: false,
      bindingsHash: `sha256:${'a'.repeat(64)}`,
    };
    expect(Value.Check(ProjectBrainRoutingEnvelopeSchema, envelope)).toBe(true);
    expect(
      Value.Check(ProjectBrainRoutingEnvelopeSchema, {
        ...envelope,
        classificationCeiling: 'top-secret',
      }),
    ).toBe(false);
    expect(
      Value.Check(ProjectBrainRoutingEnvelopeSchema, {
        projectId: envelope.projectId,
        mode: envelope.mode,
        allowedReadScopes: envelope.allowedReadScopes,
        targetTeamBrains: envelope.targetTeamBrains,
        personalWriteEnabled: envelope.personalWriteEnabled,
        bindingsHash: envelope.bindingsHash,
      }),
    ).toBe(false);
    expect(Value.Check(ProjectBrainRoutingEnvelopeSchema, { ...envelope, bindingsHash: 'x' })).toBe(
      false,
    );
    expect(Value.Check(ProjectBrainRoutingEnvelopeSchema, { ...envelope, mode: 'solo' })).toBe(
      false,
    );
  });
});
