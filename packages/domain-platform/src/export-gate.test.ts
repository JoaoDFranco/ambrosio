// SPDX-License-Identifier: Apache-2.0
import { hashPayload } from '@ambrosio/kernel';
import type { Classification } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import {
  exportManifestPayload,
  gateExport,
  type ExportGateContext,
  type ExportItem,
} from './export-gate';

const WORKSPACE = 'ws_main';

function item(overrides: Partial<ExportItem> & Pick<ExportItem, 'id'>): ExportItem {
  return {
    workspaceId: WORKSPACE,
    classification: 'internal',
    visibility: 'team',
    fields: { body: 'hello' },
    ...overrides,
  };
}

function context(overrides: Partial<ExportGateContext> = {}): ExportGateContext {
  return {
    workspaceId: WORKSPACE,
    targetVisibility: 'team',
    allowConfidential: false,
    ...overrides,
  };
}

describe('restricted export blocking', () => {
  it('excludes restricted items even with allowConfidential and an approval', () => {
    const items = [item({ id: 'r1', classification: 'restricted', fields: { body: 'secret' } })];
    const manifest = exportManifestPayload(
      items.map((entry) => entry.id),
      'team',
    );
    const receipt = {
      action: 'export.confidential' as const,
      approvalId: 'appr-1',
      payloadHash: hashPayload(manifest),
      consumedAt: '2026-01-01T12:00:00.000Z',
    };
    const result = gateExport(items, {
      ...context({ targetVisibility: 'team', allowConfidential: true }),
      confidentialApproval: receipt,
    });
    expect(result.included).toHaveLength(0);
    expect(result.excluded).toEqual([{ id: 'r1', reason: 'restricted' }]);
  });
});

describe('confidential approval', () => {
  it('requires both export.allowConfidential and a matching approval receipt, else confidential_not_approved', () => {
    const items = [item({ id: 'c1', classification: 'confidential', fields: { body: 'quiet' } })];
    const manifest = exportManifestPayload(['c1'], 'team');
    const matching = {
      action: 'export.confidential' as const,
      approvalId: 'appr-2',
      payloadHash: hashPayload(manifest),
      consumedAt: '2026-01-01T12:00:00.000Z',
    };
    const withoutToggle = gateExport(items, context({ allowConfidential: false }));
    expect(withoutToggle.excluded[0]?.reason).toBe('confidential_not_approved');

    const withoutReceipt = gateExport(
      items,
      context({ allowConfidential: true, confidentialApproval: undefined }),
    );
    expect(withoutReceipt.requiresApproval).toBe(true);
    expect(withoutReceipt.excluded[0]?.reason).toBe('confidential_not_approved');

    const wrongHash = gateExport(items, {
      ...context({ allowConfidential: true }),
      confidentialApproval: {
        ...matching,
        payloadHash: hashPayload({ itemIds: ['other'], targetVisibility: 'team' }),
      },
    });
    expect(wrongHash.excluded[0]?.reason).toBe('confidential_not_approved');

    const ok = gateExport(items, {
      ...context({ allowConfidential: true }),
      confidentialApproval: matching,
    });
    expect(ok.included).toHaveLength(1);
    expect(ok.included[0]?.fields.body).toBe('quiet');
  });
});

describe('workspace and visibility', () => {
  it('excludes other-workspace and personal-visibility items from a team export and excluded items expose only ids and reasons', () => {
    const items = [
      item({ id: 'w1', workspaceId: 'ws_other', fields: { body: 'foreign' } }),
      item({ id: 'v1', visibility: 'personal', fields: { body: 'mine only' } }),
      item({ id: 'ok1', fields: { body: 'shared' } }),
    ];
    const result = gateExport(items, context({ targetVisibility: 'team' }));
    expect(result.excluded).toEqual([
      { id: 'w1', reason: 'other_workspace' },
      { id: 'v1', reason: 'visibility' },
    ]);
    expect(result.included).toHaveLength(1);
    for (const excluded of result.excluded) {
      expect(Object.keys(excluded)).toEqual(['id', 'reason']);
    }
  });

  it('personal target visibility is for local export only and does not widen team items', () => {
    const items = [
      item({ id: 'p1', visibility: 'personal', fields: { body: 'notes' } }),
      item({ id: 't1', visibility: 'team', fields: { body: 'shared' } }),
    ];
    const result = gateExport(items, context({ targetVisibility: 'personal' }));
    expect(result.included.map((entry) => entry.id)).toEqual(['p1']);
    expect(result.excluded).toEqual([{ id: 't1', reason: 'visibility' }]);
  });
});

describe('scan escalation and unclassified', () => {
  it('excludes items whose fields contain secrets with reason restricted after redaction counts', () => {
    const token = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz';
    const items = [item({ id: 's1', fields: { body: `token ${token}` } })];
    const result = gateExport(items, context());
    expect(result.excluded).toEqual([{ id: 's1', reason: 'restricted' }]);
    expect(result.redaction.secrets).toBeGreaterThan(0);
    expect(result.included).toHaveLength(0);
  });

  it('reports unclassified when classification is missing and restricted for an explicit restricted value', () => {
    const missing = gateExport([item({ id: 'u1', classification: undefined })], context());
    expect(missing.excluded).toEqual([{ id: 'u1', reason: 'unclassified' }]);

    const explicit = gateExport([item({ id: 'r2', classification: 'restricted' })], context());
    expect(explicit.excluded).toEqual([{ id: 'r2', reason: 'restricted' }]);
  });

  it('excludes unknown classification and visibility values fail-closed', () => {
    const bogusClassification = gateExport(
      [
        item({
          id: 'b1',
          classification: 'bogus' as unknown as Classification,
        }),
      ],
      context(),
    );
    expect(bogusClassification.excluded).toEqual([{ id: 'b1', reason: 'restricted' }]);

    const bogusVisibility = gateExport(
      [
        item({
          id: 'b2',
          visibility: 'bogus' as unknown as ExportItem['visibility'],
        }),
      ],
      context(),
    );
    expect(bogusVisibility.excluded).toEqual([{ id: 'b2', reason: 'unclassified' }]);
  });
});
