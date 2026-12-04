// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  createSourceSnapshot,
  findExistingSnapshot,
  type CreateSourceSnapshotInput,
  type SourceSnapshot,
} from './ingest';

const fixedClock = { now: (): Date => new Date('2026-04-01T10:00:00.000Z') };

function baseInput(overrides: Partial<CreateSourceSnapshotInput> = {}): CreateSourceSnapshotInput {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    workspaceId: 'ws-acme',
    kind: 'note',
    content: '# Title\n\nBody text.',
    origin: 'human',
    classification: 'internal',
    capturedBy: 'jane.doe',
    ...overrides,
  };
}

describe('createSourceSnapshot', () => {
  it('stores a sha256 content hash with injected capture time and origin', () => {
    const result = createSourceSnapshot(baseInput(), fixedClock);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(result.value.capturedAt).toBe('2026-04-01T10:00:00.000Z');
    expect(result.value.origin).toBe('human');
  });

  it('rejects restricted classification with forbidden and no snapshot', () => {
    const result = createSourceSnapshot(baseInput({ classification: 'restricted' }), fixedClock);
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('forbidden');
  });

  it('reuses an existing snapshot when identical content is ingested in the same workspace', () => {
    const first = createSourceSnapshot(baseInput(), fixedClock);
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }
    const second = createSourceSnapshot(
      baseInput({ id: '00000000-0000-4000-8000-000000000002' }),
      fixedClock,
    );
    expect(second.ok).toBe(true);
    if (!second.ok) {
      return;
    }
    const existing = findExistingSnapshot([first.value], 'ws-acme', baseInput().content);
    expect(existing?.id).toBe(first.value.id);
    expect(second.value.contentHash).toBe(first.value.contentHash);
  });
});

describe('findExistingSnapshot', () => {
  it('returns null when no snapshot matches the workspace and hash', () => {
    const snapshot: SourceSnapshot = {
      id: 's1',
      workspaceId: 'ws-a',
      kind: 'note',
      uri: null,
      title: null,
      contentHash: 'sha256:' + 'a'.repeat(64),
      origin: 'human',
      classification: 'internal',
      capturedAt: '2026-04-01T10:00:00.000Z',
      capturedBy: 'user',
    };
    expect(findExistingSnapshot([snapshot], 'ws-b', 'other')).toBeNull();
  });

  it('does not reuse identical content from another workspace or different content in the same one', () => {
    const created = createSourceSnapshot(baseInput(), fixedClock);
    expect(created.ok).toBe(true);
    if (!created.ok) {
      return;
    }
    expect(findExistingSnapshot([created.value], 'ws-other', baseInput().content)).toBeNull();
    expect(findExistingSnapshot([created.value], 'ws-acme', '# Other\n\nText.')).toBeNull();
    expect(findExistingSnapshot([created.value], 'ws-acme', baseInput().content)?.id).toBe(
      created.value.id,
    );
  });
});
