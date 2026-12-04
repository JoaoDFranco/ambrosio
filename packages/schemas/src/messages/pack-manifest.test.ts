// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { PackManifest } from './pack-manifest';

const acmePack = {
  apiVersion: 'ambrosio/v1',
  kind: 'Pack',
  metadata: { id: 'acme', version: '0.1.0', visibility: 'private' },
  spec: {
    requires: { ambrosio: '>=1.0.0' },
    dependsOn: ['core@^1'],
    layer: 'org',
    locked: ['policies.externalWrites.requireApproval', 'policies.classification.blockRestricted'],
    contents: [
      'tickets',
      'repos',
      'flavours',
      'blueprints',
      'rubrics',
      'workflows',
      'knowledge',
      'models.yaml',
      'policies.yaml',
    ],
  },
};

describe('pack-manifest', () => {
  it('accepts the organisation pack example and rejects invalid locked keys', () => {
    expect(Value.Check(PackManifest, acmePack)).toBe(true);
    expect(
      Value.Check(PackManifest, {
        ...acmePack,
        spec: {
          ...acmePack.spec,
          locked: ['not-a-dotted-key'],
        },
      }),
    ).toBe(false);
  });
});
