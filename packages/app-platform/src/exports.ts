// SPDX-License-Identifier: Apache-2.0
// Gated export of artifacts to local files.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  exportManifestPayload,
  gateExport,
  type ExportConfidentialReceipt,
  type ExportGateResult,
  type ExportItem,
  type IncludedExportItem,
} from '@ambrosio/domain-platform';
import {
  appError,
  createEvent,
  type Page,
  type Result,
  clampLimit,
  err,
  ok,
} from '@ambrosio/kernel';
import { isToggleModeOn } from '@ambrosio/schemas';

import type {
  CreateExportRequest,
  ExportArtifact,
  ExportPageRequest,
  ExportPorts,
  ExportRecordRow,
} from './ports/exports';

export class ExportService {
  private readonly deps: AppDeps;
  private readonly ports: ExportPorts;

  constructor(deps: AppDeps, ports: ExportPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async createExport(
    ctx: UseCaseContext,
    request: CreateExportRequest,
  ): Promise<Result<{ readonly id: string }>> {
    const loaded = await this.ports.source.loadForExport(ctx, request);
    if (!loaded.ok) {
      return loaded;
    }

    const items = loaded.value.map((a) => toExportItem(a));
    const allowConfidential = isToggleModeOn(this.deps.toggles.mode('export.allowConfidential'));

    const screened = gateExport(items, {
      workspaceId: ctx.workspaceId,
      targetVisibility: request.targetVisibility,
      allowConfidential,
    });
    const pendingConfidential = new Set(
      screened.excluded.filter((e) => e.reason === 'confidential_not_approved').map((e) => e.id),
    );
    if (!allowConfidential) {
      const requested = request.itemFilter?.ids ?? [];
      if (requested.some((id) => pendingConfidential.has(id))) {
        return err(appError('toggle_off', 'confidential export is disabled'));
      }
    }

    const includableIds = new Set([...screened.included.map((i) => i.id), ...pendingConfidential]);
    const candidates = items.filter((i) => includableIds.has(i.id));
    const screenedOut = screened.excluded.filter((e) => !pendingConfidential.has(e.id));

    let confidentialReceipt: ExportConfidentialReceipt | undefined;
    if (screened.requiresApproval) {
      const manifest = exportManifestPayload(
        candidates.map((i) => i.id),
        request.targetVisibility,
      );
      const consumed = await this.deps.uow.run((tx) =>
        this.ports.approvals.consume(tx, {
          approvalId: request.approvalId,
          action: 'export.confidential',
          payload: manifest,
        }),
      );
      if (!consumed.ok) {
        return consumed;
      }
      confidentialReceipt = {
        action: 'export.confidential',
        approvalId: consumed.value.approvalId,
        payloadHash: consumed.value.payloadHash,
        consumedAt: consumed.value.consumedAt,
      };
    }

    const finalGate = gateExport(candidates, {
      workspaceId: ctx.workspaceId,
      targetVisibility: request.targetVisibility,
      allowConfidential,
      confidentialApproval: confidentialReceipt,
    });
    const gated: ExportGateResult = {
      included: finalGate.included,
      excluded: [...screenedOut, ...finalGate.excluded],
      redaction: finalGate.redaction,
      requiresApproval: false,
    };

    if (gated.included.length === 0) {
      return err(appError('forbidden', 'nothing passed the export gate'));
    }

    if (request.targetVisibility === 'public') {
      const identifierBlock = await scanPublicIdentifiers(
        this.ports.identifierScanner,
        gated.included,
      );
      if (!identifierBlock.ok) {
        return identifierBlock;
      }
    }

    const md = buildMarkdown(request, gated);
    const jsonlLines = buildJsonlLines(gated);
    const writePayload = { markdown: md, jsonlLines };
    const relative = `${ctx.workspaceId}/${this.deps.ids.next()}`;
    const written = await this.ports.writer.writeExport(ctx, relative, writePayload);
    if (!written.ok) {
      return written;
    }

    const exportId = this.deps.ids.next();
    const maxClassification = maxIncludedClassification(gated);
    const redactionReport = {
      redaction: gated.redaction,
      excluded: gated.excluded,
      excludedCount: gated.excluded.length,
    };

    await this.deps.uow.run(async (tx) => {
      await this.ports.exports.insert(tx, {
        id: exportId,
        workspaceId: ctx.workspaceId,
        kind: request.kind,
        format: 'md+jsonl',
        path: written.value.mdPath,
        contentHash: written.value.contentHash,
        maxClassification,
        redactionReport,
        approvalId: confidentialReceipt?.approvalId ?? null,
      });
      await this.deps.events.append(tx, [
        createEvent(
          {
            type: 'export.created',
            aggregate: 'export',
            aggregateId: exportId,
            actor: ctx.actor,
            payload: {
              exportId,
              redaction: gated.redaction,
              excludedCount: gated.excluded.length,
            },
          },
          this.deps.clock,
        ),
      ]);
    });

    return ok({ id: exportId });
  }

  async listExports(
    ctx: UseCaseContext,
    page: ExportPageRequest,
  ): Promise<Result<Page<ExportRecordRow>>> {
    const safeLimit = clampLimit(page.limit);
    return this.deps.uow.read((tx) =>
      this.ports.exports.list(tx, ctx.workspaceId, safeLimit, page.cursor ?? null),
    );
  }
}

function toExportItem(artifact: ExportArtifact): ExportItem {
  return {
    id: artifact.id,
    workspaceId: artifact.workspaceId,
    classification: artifact.classification,
    visibility: artifact.visibility,
    fields: artifact.fields,
  };
}

async function scanPublicIdentifiers(
  scanner: ExportPorts['identifierScanner'],
  included: readonly IncludedExportItem[],
): Promise<Result<void>> {
  const findings: { readonly path: string; readonly patternId: string }[] = [];
  for (const artifact of included) {
    for (const [fieldKey, text] of Object.entries(artifact.fields)) {
      const virtualPath = `${artifact.id}:${fieldKey}`;
      const scan = await scanner.scanExportText(text);
      if (!scan.ok) {
        return scan;
      }
      for (const f of scan.value) {
        findings.push({ path: virtualPath, patternId: f.patternId });
      }
    }
  }
  if (findings.length > 0) {
    return err(
      appError('forbidden', 'organization identifier patterns matched before export write', {
        findings,
      }),
    );
  }
  return ok(undefined);
}

function buildMarkdown(request: CreateExportRequest, gated: ExportGateResult): string {
  const lines = [
    `# Export ${request.kind}`,
    '',
    `Target visibility: ${request.targetVisibility}`,
    `Included: ${gated.included.length}`,
    `Excluded: ${gated.excluded.length}`,
  ];
  for (const row of gated.included) {
    lines.push('');
    lines.push(`## ${row.id}`);
    for (const [k, v] of Object.entries(row.fields)) {
      lines.push(`- **${k}**: ${v}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function buildJsonlLines(gated: ExportGateResult): readonly string[] {
  return gated.included.map((row) =>
    JSON.stringify({
      schema: 'ambrosio.export-line@1',
      document: {
        id: row.id,
        classification: row.classification,
        visibility: row.visibility,
        fields: row.fields,
      },
    }),
  );
}

function maxIncludedClassification(gated: ExportGateResult): ExportRecordRow['maxClassification'] {
  let highest: ExportRecordRow['maxClassification'] = 'public';
  for (const row of gated.included) {
    if (row.classification === 'confidential') {
      highest = 'confidential';
    } else if (row.classification === 'internal' && highest === 'public') {
      highest = 'internal';
    }
  }
  return highest;
}
