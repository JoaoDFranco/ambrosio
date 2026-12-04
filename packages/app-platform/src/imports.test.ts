// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { canonicalJson, hashPayload } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { ImportService } from './imports';
import type { ImportRecord } from './ports/exports';
import { FakeImportReader, FakeImportSink } from './testing/ecosystem-fakes';

const ACTOR = 'test.actor';
const WORKSPACE = '22222222-2222-4222-8222-222222222222';
const REQUEST = '33333333-3333-4333-8333-333333333333';

const ctx: UseCaseContext = {
  actor: ACTOR,
  workspaceId: WORKSPACE,
  requestId: REQUEST,
};

function buildDeps(): AppDeps {
  return {
    clock: { now: () => new Date('2026-01-01T12:00:00.000Z') },
    ids: {
      next: () => '00000000-0000-4000-8000-000000000001',
    },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    toggles: new StaticToggles(),
    settings: new StaticSettings(),
    logger: newRecordingLogger(),
  };
}

describe('ImportService', () => {
  it('returns validation_failed for tampered manifest hash and does not call sink', async () => {
    const deps = buildDeps();
    const reader = new FakeImportReader();
    const record: ImportRecord = {
      schemaId: 'ambrosio.ticket-spec@1',
      payload: { x: 1 },
    };
    const key = canonicalJson(record);
    reader.data = {
      records: [record],
      manifestSha256: { [key]: 'sha256:bad' },
    };
    const sink = new FakeImportSink();
    const service = new ImportService(deps, { importReader: reader, importSink: sink });
    const r = await service.importArchive(ctx, { path: '/tmp/x.zip' });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('validation_failed');
    }
    expect(sink.accepted).toHaveLength(0);
  });

  it('passes the single archive request with its path and manifest digest to the reader', async () => {
    const deps = buildDeps();
    const reader = new FakeImportReader();
    const sink = new FakeImportSink();
    const service = new ImportService(deps, { importReader: reader, importSink: sink });
    const r = await service.importArchive(ctx, {
      path: '/tmp/archive.zip',
      expectedManifestSha256: 'sha256:manifest',
    });
    expect(r.ok).toBe(true);
    expect(reader.lastRequest).toEqual({
      path: '/tmp/archive.zip',
      expectedManifestSha256: 'sha256:manifest',
    });
  });

  it('returns validation_failed when a record has no manifest hash', async () => {
    const deps = buildDeps();
    const reader = new FakeImportReader();
    reader.data = {
      records: [{ schemaId: 'ambrosio.ticket-spec@1', payload: { x: 1 } }],
      manifestSha256: {},
    };
    const sink = new FakeImportSink();
    const service = new ImportService(deps, { importReader: reader, importSink: sink });
    const r = await service.importArchive(ctx, { path: '/tmp/missing.zip' });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('validation_failed');
    }
    expect(sink.accepted).toHaveLength(0);
  });

  it('returns validation_failed when a record does not match its schema', async () => {
    const deps = buildDeps();
    const reader = new FakeImportReader();
    const record: ImportRecord = { schemaId: 'ambrosio.ticket-spec@1', payload: { x: 1 } };
    reader.data = {
      records: [record],
      manifestSha256: { [canonicalJson(record)]: hashPayload(record) },
    };
    const sink = new FakeImportSink();
    const service = new ImportService(deps, { importReader: reader, importSink: sink });
    const r = await service.importArchive(ctx, { path: '/tmp/schema.zip' });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('validation_failed');
    }
    expect(sink.accepted).toHaveLength(0);
  });

  it('drops restricted records and imports valid tickets as drafts only', async () => {
    const deps = buildDeps();
    const reader = new FakeImportReader();
    const restricted: ImportRecord = {
      schemaId: 'ambrosio.ticket-spec@1',
      payload: {
        schema: 'ambrosio.ticket/spike@1',
        origin: 'imported',
        flavour: { key: 'spike', version: '1.0.0' },
        target: { provider: 'local_md', container: 'P', kind: 'Task' },
        title: 't',
        source: { issue: 'P-1', snapshot: 'snap' },
        sections: {
          goal: { value: 'g', sources: [{ kind: 'field', ref: 'd' }] },
        },
        references: [],
        classification: 'restricted',
      },
    };
    const okTicket: ImportRecord = {
      schemaId: 'ambrosio.ticket-spec@1',
      payload: {
        schema: 'ambrosio.ticket/spike@1',
        origin: 'imported',
        flavour: { key: 'spike', version: '1.0.0' },
        target: { provider: 'local_md', container: 'P', kind: 'Task' },
        title: 't2',
        source: { issue: 'P-2', snapshot: 'snap' },
        sections: {
          goal: { value: 'g2', sources: [{ kind: 'field', ref: 'd' }] },
        },
        references: [],
        classification: 'internal',
      },
    };
    const manifest: Record<string, string> = {};
    for (const rec of [restricted, okTicket]) {
      manifest[canonicalJson(rec)] = hashPayload(rec);
    }
    reader.data = { records: [restricted, okTicket], manifestSha256: manifest };
    const sink = new FakeImportSink();
    const service = new ImportService(deps, { importReader: reader, importSink: sink });
    const r = await service.importArchive(ctx, { path: '/tmp/y.zip' });
    expect(r.ok).toBe(true);
    if (!r.ok) {
      return;
    }
    expect(r.value.droppedRestricted).toBe(1);
    expect(sink.accepted).toHaveLength(1);
    expect(sink.accepted[0]?.kind).toBe('ticket');
  });
});
