// SPDX-License-Identifier: Apache-2.0
// Import archives through classification and schema validation.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import { escalateForScan, scan as patternScan } from '@ambrosio/domain-platform';
import { appError, canonicalJson, hashPayload, type Result, err, ok } from '@ambrosio/kernel';
import { validateById } from '@ambrosio/schemas';

import type { ImportArchiveRequest, ImportDraft, ImportPorts, ImportRecord } from './ports/exports';

export class ImportService {
  private readonly deps: AppDeps;
  private readonly ports: ImportPorts;

  constructor(deps: AppDeps, ports: ImportPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async importArchive(
    ctx: UseCaseContext,
    request: ImportArchiveRequest,
  ): Promise<Result<{ readonly drafts: number; readonly droppedRestricted: number }>> {
    const opened = await this.ports.importReader.openArchive(ctx, request);
    if (!opened.ok) {
      return opened;
    }
    const { records, manifestSha256 } = opened.value;
    const tamper = verifyManifest(records, manifestSha256);
    if (!tamper.ok) {
      return tamper;
    }

    const drafts: ImportDraft[] = [];
    let droppedRestricted = 0;

    for (const record of records) {
      const validated = validateById(record.schemaId, record.payload);
      if (!validated.ok) {
        return err(
          appError('validation_failed', 'record failed schema validation', {
            schemaId: record.schemaId,
          }),
        );
      }
      const dropped = scanRecordForRestricted(record.schemaId, validated.value);
      if (!dropped.ok) {
        droppedRestricted += 1;
        continue;
      }
      const mapped = mapToDraft(record.schemaId, validated.value);
      if (mapped !== null) {
        drafts.push(mapped);
      }
    }

    await this.deps.uow.run(async (tx) => {
      await this.ports.importSink.acceptDrafts(tx, drafts);
    });

    return ok({ drafts: drafts.length, droppedRestricted });
  }
}

function verifyManifest(
  records: readonly ImportRecord[],
  manifestSha256: Record<string, string>,
): Result<void> {
  for (const record of records) {
    const key = canonicalJson(record);
    const expected = manifestSha256[key];
    if (expected === undefined) {
      return err(appError('validation_failed', 'missing manifest hash for record'));
    }
    const actual = hashPayload(record);
    if (actual !== expected) {
      return err(appError('validation_failed', 'manifest hash mismatch'));
    }
  }
  return ok(undefined);
}

function scanRecordForRestricted(schemaId: string, payload: unknown): Result<void> {
  if (declaresRestricted(payload)) {
    return err(appError('forbidden', 'record declares restricted classification', { schemaId }));
  }
  const textChunks = extractText(payload);
  for (const chunk of textChunks) {
    const counts = patternScan(chunk, {});
    const escalated = escalateForScan('public', counts);
    if (escalated === 'restricted') {
      return err(appError('forbidden', 'restricted pattern in import', { schemaId }));
    }
  }
  return ok(undefined);
}

function declaresRestricted(value: unknown): boolean {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  if (Array.isArray(value)) {
    return value.some(declaresRestricted);
  }
  const record = value as Record<string, unknown>;
  if (record.classification === 'restricted') {
    return true;
  }
  return Object.values(record).some(declaresRestricted);
}

function extractText(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const entry of value) {
      extractText(entry, out);
    }
  } else if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) {
      extractText(v, out);
    }
  }
  return out;
}

function mapToDraft(schemaId: string, payload: unknown): ImportDraft | null {
  if (schemaId === 'ambrosio.ticket-spec@1') {
    return { kind: 'ticket', payload };
  }
  if (schemaId === 'ambrosio.proposal@1') {
    return { kind: 'proposal', payload };
  }
  return { kind: 'other', payload };
}
