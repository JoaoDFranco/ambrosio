// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import type { ToggleKey, ToggleMode } from '@ambrosio/schemas';
import { exportManifestPayload } from '@ambrosio/domain-platform';
import { describe, expect, it } from 'vitest';

import { ExportService } from './exports';
import type { ExportArtifact } from './ports/exports';
import {
  FakeExportRepository,
  FakeExportSource,
  FakeExportWriter,
  FakeIdentifierScanner,
  FakeImportReader,
  FakeImportSink,
  HashBoundApprovalGate,
} from './testing/ecosystem-fakes';

const ACTOR = 'test.actor';
const WORKSPACE = '22222222-2222-4222-8222-222222222222';
const OTHER_WORKSPACE = '99999999-9999-4999-8999-999999999999';
const REQUEST = '33333333-3333-4333-8333-333333333333';
const APPROVAL = '44444444-4444-4444-8444-444444444444';

const ctx: UseCaseContext = {
  actor: ACTOR,
  workspaceId: WORKSPACE,
  requestId: REQUEST,
};

function sequentialIds(): AppDeps['ids'] {
  let n = 0;
  return {
    next: () => {
      n += 1;
      return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    },
  };
}

function depsForToggles(overrides: Partial<Record<ToggleKey, ToggleMode>> = {}): AppDeps {
  const clock = { now: () => new Date('2026-01-01T12:00:00.000Z') };
  return {
    clock,
    ids: sequentialIds(),
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    toggles: new StaticToggles(overrides),
    settings: new StaticSettings(),
    logger: newRecordingLogger(),
  };
}

interface Harness {
  readonly deps: AppDeps;
  readonly events: RecordingEventSink;
  readonly source: FakeExportSource;
  readonly writer: FakeExportWriter;
  readonly exportsRepo: FakeExportRepository;
  readonly gate: HashBoundApprovalGate;
  readonly scanner: FakeIdentifierScanner;
  readonly service: ExportService;
}

function harness(
  artifacts: readonly ExportArtifact[],
  overrides: Partial<Record<ToggleKey, ToggleMode>> = {},
): Harness {
  const events = new RecordingEventSink();
  const deps: AppDeps = { ...depsForToggles(overrides), events };
  const source = new FakeExportSource();
  source.artifacts = artifacts;
  const writer = new FakeExportWriter();
  const exportsRepo = new FakeExportRepository();
  const gate = new HashBoundApprovalGate(deps.clock);
  const scanner = new FakeIdentifierScanner();
  const service = new ExportService(deps, {
    exports: exportsRepo,
    source,
    writer,
    importReader: new FakeImportReader(),
    importSink: new FakeImportSink(),
    approvals: gate,
    identifierScanner: scanner,
  });
  return { deps, events, source, writer, exportsRepo, gate, scanner, service };
}

function artifact(
  id: string,
  classification: ExportArtifact['classification'],
  fields: Readonly<Record<string, string>> = { body: `text of ${id}` },
  workspaceId: string = WORKSPACE,
  visibility: ExportArtifact['visibility'] = 'personal',
): ExportArtifact {
  return { id, workspaceId, classification, visibility, fields };
}

function writtenIds(writer: FakeExportWriter): readonly string[] {
  const lines = writer.lastPayload?.jsonlLines ?? [];
  return lines.map((line) => (JSON.parse(line) as { document: { id: string } }).document.id);
}

function storedReport(repo: FakeExportRepository): {
  readonly excluded: readonly { readonly id: string; readonly reason: string }[];
} {
  const row = [...repo.rows.values()][0];
  return row?.redactionReport as {
    readonly excluded: readonly { readonly id: string; readonly reason: string }[];
  };
}

describe('ExportService', () => {
  it('drops restricted items even when confidential export is allowed and returns counts only in events', async () => {
    const h = harness([artifact('a1', 'restricted', { body: 'x' })], {
      'export.allowConfidential': 'on',
    });
    const result = await h.service.createExport(ctx, {
      kind: 'tickets',
      targetVisibility: 'personal',
      approvalId: APPROVAL,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('forbidden');
    }
    expect(h.writer.lastPayload).toBeNull();
    expect(h.events.events.some((e) => e.type === 'export.created')).toBe(false);
  });

  it('writes only included items and lists restricted and other-workspace items by id and reason', async () => {
    const h = harness(
      [
        artifact('i1', 'internal', { body: 'keep me' }),
        artifact('r1', 'restricted', { body: 'restricted body' }),
        artifact('w1', 'internal', { body: 'foreign body' }, OTHER_WORKSPACE),
      ],
      { 'export.allowConfidential': 'on' },
    );
    const result = await h.service.createExport(ctx, {
      kind: 'tickets',
      targetVisibility: 'personal',
    });
    expect(result.ok).toBe(true);
    expect(writtenIds(h.writer)).toEqual(['i1']);
    const markdown = h.writer.lastPayload?.markdown ?? '';
    expect(markdown).toContain('keep me');
    expect(markdown).not.toContain('restricted body');
    expect(markdown).not.toContain('foreign body');
    const report = storedReport(h.exportsRepo);
    expect(report.excluded).toEqual(
      expect.arrayContaining([
        { id: 'r1', reason: 'restricted' },
        { id: 'w1', reason: 'other_workspace' },
      ]),
    );
    expect(report.excluded).toHaveLength(2);
    for (const entry of report.excluded) {
      expect(Object.keys(entry).sort()).toEqual(['id', 'reason']);
    }
  });

  it('excludes a secret-looking item as restricted so its text never reaches the written files', async () => {
    const h = harness([
      artifact('i1', 'internal', { body: 'plain note' }),
      artifact('i2', 'internal', { body: 'mail someone at leak.person@example.com' }),
    ]);
    const result = await h.service.createExport(ctx, {
      kind: 'tickets',
      targetVisibility: 'personal',
    });
    expect(result.ok).toBe(true);
    expect(writtenIds(h.writer)).toEqual(['i1']);
    const written = `${h.writer.lastPayload?.markdown ?? ''}${(h.writer.lastPayload?.jsonlLines ?? []).join('\n')}`;
    expect(written).not.toContain('leak.person@example.com');
    expect(storedReport(h.exportsRepo).excluded).toEqual([{ id: 'i2', reason: 'restricted' }]);
  });

  it('with export.allowConfidential off, excludes confidential items with a reason and still exports the rest', async () => {
    const h = harness([
      artifact('i1', 'internal'),
      artifact('c1', 'confidential', { body: 'secret plans' }),
    ]);
    const result = await h.service.createExport(ctx, {
      kind: 'tickets',
      targetVisibility: 'personal',
    });
    expect(result.ok).toBe(true);
    expect(writtenIds(h.writer)).toEqual(['i1']);
    expect(h.writer.lastPayload?.markdown ?? '').not.toContain('secret plans');
    expect(storedReport(h.exportsRepo).excluded).toEqual([
      { id: 'c1', reason: 'confidential_not_approved' },
    ]);
  });

  it('with export.allowConfidential off, returns toggle_off when a confidential item is explicitly requested', async () => {
    const h = harness([artifact('i1', 'internal'), artifact('c1', 'confidential')]);
    const result = await h.service.createExport(ctx, {
      kind: 'tickets',
      targetVisibility: 'personal',
      itemFilter: { ids: ['i1', 'c1'] },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('toggle_off');
    }
    expect(h.writer.lastPayload).toBeNull();
  });

  it('does not return toggle_off for a confidential item of another workspace and excludes it as other_workspace', async () => {
    const h = harness([
      artifact('i1', 'internal'),
      artifact('c9', 'confidential', { body: 'x' }, OTHER_WORKSPACE),
    ]);
    const result = await h.service.createExport(ctx, {
      kind: 'tickets',
      targetVisibility: 'personal',
      itemFilter: { ids: ['i1', 'c9'] },
    });
    expect(result.ok).toBe(true);
    expect(storedReport(h.exportsRepo).excluded).toEqual([{ id: 'c9', reason: 'other_workspace' }]);
  });

  it('binds the confidential approval to the ids that pass the workspace and visibility filters', async () => {
    const h = harness(
      [
        artifact('c1', 'confidential', { body: 'notes' }),
        artifact('i1', 'internal'),
        artifact('c2', 'confidential', { body: 'other notes' }, OTHER_WORKSPACE),
        artifact('t1', 'internal', { body: 'team only' }, WORKSPACE, 'team'),
      ],
      { 'export.allowConfidential': 'on' },
    );
    h.gate.register(
      APPROVAL,
      exportManifestPayload(['c1', 'i1'], 'personal'),
      'export.confidential',
    );
    const result = await h.service.createExport(ctx, {
      kind: 'tickets',
      targetVisibility: 'personal',
      approvalId: APPROVAL,
    });
    expect(result.ok).toBe(true);
    expect([...writtenIds(h.writer)].sort()).toEqual(['c1', 'i1']);
    expect(storedReport(h.exportsRepo).excluded).toEqual(
      expect.arrayContaining([
        { id: 'c2', reason: 'other_workspace' },
        { id: 't1', reason: 'visibility' },
      ]),
    );
    const row = [...h.exportsRepo.rows.values()][0];
    expect(row?.approvalId).toBe(APPROVAL);
    expect(row?.maxClassification).toBe('confidential');
    const exportEvent = h.events.events.find((e) => e.type === 'export.created');
    expect(exportEvent).toBeDefined();
    expect(JSON.stringify(exportEvent?.payload)).not.toMatch(/notes/);
  });

  it('confidential items with the toggle on and no approval id return approval_required and write nothing', async () => {
    const h = harness([artifact('c1', 'confidential')], { 'export.allowConfidential': 'on' });
    const result = await h.service.createExport(ctx, {
      kind: 'tickets',
      targetVisibility: 'personal',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('approval_required');
    }
    expect(h.writer.lastPayload).toBeNull();
  });

  it('returns approval_invalid when the approval was issued for a different manifest', async () => {
    const h = harness([artifact('c1', 'confidential'), artifact('i1', 'internal')], {
      'export.allowConfidential': 'on',
    });
    h.gate.register(APPROVAL, exportManifestPayload(['c1'], 'personal'), 'export.confidential');
    const result = await h.service.createExport(ctx, {
      kind: 'tickets',
      targetVisibility: 'personal',
      approvalId: APPROVAL,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('approval_invalid');
    }
    expect(h.writer.lastPayload).toBeNull();
    expect(h.exportsRepo.rows.size).toBe(0);
  });

  it('returns approval_used when a consumed confidential approval is replayed', async () => {
    const h = harness([artifact('c1', 'confidential')], { 'export.allowConfidential': 'on' });
    h.gate.register(APPROVAL, exportManifestPayload(['c1'], 'personal'), 'export.confidential');
    const first = await h.service.createExport(ctx, {
      kind: 'tickets',
      targetVisibility: 'personal',
      approvalId: APPROVAL,
    });
    expect(first.ok).toBe(true);
    const replay = await h.service.createExport(ctx, {
      kind: 'tickets',
      targetVisibility: 'personal',
      approvalId: APPROVAL,
    });
    expect(replay.ok).toBe(false);
    if (!replay.ok) {
      expect(replay.error.code).toBe('approval_used');
    }
    expect(h.exportsRepo.rows.size).toBe(1);
  });

  it('refuses public export when identifier scanner matches before any file write', async () => {
    const h = harness([artifact('p1', 'internal', { body: 'safe' }, WORKSPACE, 'public')]);
    h.scanner.findings = [{ path: 'p1:body', patternId: 'org-name' }];
    const r = await h.service.createExport(ctx, {
      kind: 'tickets',
      targetVisibility: 'public',
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('forbidden');
    }
    expect(h.writer.lastPaths).toBeNull();
  });

  it('writes a public export when the identifier scanner finds nothing and scans only included text', async () => {
    const h = harness([
      artifact('p1', 'internal', { body: 'public summary' }, WORKSPACE, 'public'),
      artifact('p2', 'restricted', { body: 'restricted body' }, WORKSPACE, 'public'),
      artifact('p3', 'internal', { body: 'foreign body' }, OTHER_WORKSPACE, 'public'),
    ]);
    const r = await h.service.createExport(ctx, {
      kind: 'tickets',
      targetVisibility: 'public',
    });
    expect(r.ok).toBe(true);
    expect(writtenIds(h.writer)).toEqual(['p1']);
    expect(h.scanner.scannedTexts).toEqual(['public summary']);
  });

  it('lists exports for the workspace one page at a time', async () => {
    const h = harness([artifact('i1', 'internal')]);
    const first = await h.service.createExport(ctx, {
      kind: 'tickets',
      targetVisibility: 'personal',
    });
    const second = await h.service.createExport(ctx, {
      kind: 'tickets',
      targetVisibility: 'personal',
    });
    expect(first.ok && second.ok).toBe(true);
    const page1 = await h.service.listExports(ctx, { limit: 1 });
    expect(page1.ok).toBe(true);
    if (!page1.ok) {
      return;
    }
    expect(page1.value.items).toHaveLength(1);
    expect(page1.value.nextCursor).not.toBeNull();
    const page2 = await h.service.listExports(ctx, {
      limit: 1,
      cursor: page1.value.nextCursor ?? undefined,
    });
    expect(page2.ok).toBe(true);
    if (!page2.ok) {
      return;
    }
    expect(page2.value.items).toHaveLength(1);
    expect(page2.value.items[0]?.id).not.toBe(page1.value.items[0]?.id);
    expect(page2.value.nextCursor).toBeNull();
  });
});
