// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { LayerInput } from './layers';
import { buildWorkKindRegistry, listOfferedFlavours, workflowForWorkKind } from './work-kinds';

const offeredKinds = ['implement', 'data-backfill'];
const offeredFlavours = ['team-a/task', 'core/spike'];

const coreWorkKindLayers: LayerInput[] = [
  {
    layer: 'core',
    packId: 'core',
    config: {
      workflows: [{ key: 'feature-task' }, { key: 'investigation' }],
      workKinds: [
        { key: 'implement', workflow: 'feature-task', description: 'Implementation work' },
        { key: 'investigate', workflow: 'investigation' },
      ],
    },
  },
];

describe('buildWorkKindRegistry', () => {
  it('lets a brain layer add a work kind mapped to an existing workflow', () => {
    const layers: LayerInput[] = [
      ...coreWorkKindLayers,
      {
        layer: 'brain',
        order: 0,
        packId: 'team-a',
        config: {
          workKinds: [{ key: 'data-backfill', workflow: 'investigation' }],
        },
      },
    ];
    const registry = buildWorkKindRegistry(layers);
    expect(registry.ok).toBe(true);
    if (!registry.ok) {
      return;
    }
    expect(registry.value['data-backfill']?.workflow).toBe('investigation');
    const workflow = workflowForWorkKind(registry.value, offeredKinds, 'data-backfill');
    expect(workflow.ok).toBe(true);
    if (workflow.ok) {
      expect(workflow.value).toBe('investigation');
    }
  });

  it('rejects a work kind that references an unknown workflow', () => {
    const layers: LayerInput[] = [
      ...coreWorkKindLayers,
      {
        layer: 'brain',
        order: 0,
        packId: 'team-a',
        config: {
          workKinds: [{ key: 'bad-kind', workflow: 'missing-workflow' }],
        },
      },
    ];
    const registry = buildWorkKindRegistry(layers);
    expect(registry.ok).toBe(false);
    if (!registry.ok) {
      expect(registry.error.code).toBe('validation_failed');
      expect(registry.error.details?.kind).toBe('bad-kind');
    }
  });

  it('merges layers by precedence when the caller passes them out of order', () => {
    const teamLayer: LayerInput = {
      layer: 'brain',
      order: 0,
      packId: 'team-a',
      config: {
        workKinds: [{ key: 'implement', workflow: 'investigation' }],
      },
    };
    const registry = buildWorkKindRegistry([teamLayer, ...coreWorkKindLayers]);
    expect(registry.ok).toBe(true);
    if (!registry.ok) {
      return;
    }
    expect(registry.value.implement?.workflow).toBe('investigation');
  });

  it('rejects a malformed work kind entry', () => {
    const layers: LayerInput[] = [
      ...coreWorkKindLayers,
      {
        layer: 'brain',
        order: 0,
        packId: 'team-a',
        config: {
          workKinds: [{ key: 'broken' }],
        },
      },
    ];
    const registry = buildWorkKindRegistry(layers);
    expect(registry.ok).toBe(false);
    if (!registry.ok) {
      expect(registry.error.code).toBe('validation_failed');
      expect(registry.error.details?.layer).toBe('brain');
      expect(registry.error.details?.index).toBe(0);
    }
  });
});

describe('workflowForWorkKind', () => {
  it('returns forbidden when the configuration does not offer the kind', () => {
    const registry = buildWorkKindRegistry(coreWorkKindLayers);
    expect(registry.ok).toBe(true);
    if (!registry.ok) {
      return;
    }
    const result = workflowForWorkKind(registry.value, offeredKinds, 'investigate');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('forbidden');
    }
  });

  it('uses the registered workflow of an offered kind', () => {
    const registry = buildWorkKindRegistry(coreWorkKindLayers);
    expect(registry.ok).toBe(true);
    if (!registry.ok) {
      return;
    }
    const result = workflowForWorkKind(registry.value, offeredKinds, 'implement');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toBe('feature-task');
    }
  });

  it('returns not_found for an unregistered kind', () => {
    const registry = buildWorkKindRegistry(coreWorkKindLayers);
    expect(registry.ok).toBe(true);
    if (!registry.ok) {
      return;
    }
    const result = workflowForWorkKind(registry.value, ['mystery'], 'mystery');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('not_found');
    }
  });
});

describe('listOfferedFlavours', () => {
  it('returns known flavours in offered order and lists unknown keys', () => {
    const result = listOfferedFlavours(offeredFlavours, [
      'core/spike',
      'team-a/task',
      'missing/flavour',
    ]);
    expect(result.known).toEqual(['team-a/task', 'core/spike']);
    expect(result.unknown).toEqual(['missing/flavour']);
  });
});
