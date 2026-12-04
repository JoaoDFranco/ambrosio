// SPDX-License-Identifier: Apache-2.0
// Brain mirror publisher: accepted revisions to canonical JSON on disk.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import type { KnowledgeUnit, KuRevision } from '@ambrosio/domain-knowledge';
import { appError, canonicalJson, err, ok, type AppError, type Result } from '@ambrosio/kernel';

import type {
  KnowledgePorts,
  MirrorCommit,
  StoredEvidence,
  StoredRevision,
} from './ports/knowledge';

/** Default chosen: accepted revisions are stored under this directory in the mirror. */
export const MIRROR_UNITS_DIR = 'units';

export function workspaceSlugFromKey(key: string): string {
  const slash = key.indexOf('/');
  if (slash === -1) {
    return key;
  }
  return key.slice(0, slash);
}

export type MirrorPublishMeta = {
  readonly watermark: number;
  readonly kind: 'publish' | 'revert';
};

export class MirrorPublisher {
  private readonly deps: AppDeps;
  private readonly ports: KnowledgePorts;

  constructor(deps: AppDeps, ports: KnowledgePorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async publish(
    ctx: UseCaseContext,
    revisionIds: readonly string[],
    meta: MirrorPublishMeta,
  ): Promise<Result<MirrorCommit | null, AppError>> {
    if (revisionIds.length === 0) {
      return ok(null);
    }
    const readResult = await this.deps.uow.read(async (tx) => {
      const entries: {
        readonly unit: KnowledgeUnit;
        readonly revision: StoredRevision;
        readonly evidence: readonly StoredEvidence[];
      }[] = [];
      for (const revisionId of revisionIds) {
        const revisionLoaded = await this.ports.units.getRevisionById(
          tx,
          ctx.workspaceId,
          revisionId,
        );
        if (!revisionLoaded.ok) {
          return revisionLoaded;
        }
        const revision = revisionLoaded.value;
        if (revision === null || revision.reviewStatus !== 'accepted') {
          continue;
        }
        const unitLoaded = await this.ports.units.getById(tx, ctx.workspaceId, revision.unitId);
        if (!unitLoaded.ok) {
          return unitLoaded;
        }
        const unit = unitLoaded.value;
        if (
          unit === null ||
          unit.classification === 'restricted' ||
          unit.currentRevisionId !== revision.id
        ) {
          continue;
        }
        const evidenceLoaded = await this.ports.units.listEvidenceForRevision(
          tx,
          ctx.workspaceId,
          revision.id,
        );
        if (!evidenceLoaded.ok) {
          return evidenceLoaded;
        }
        entries.push({
          unit,
          revision,
          evidence: evidenceLoaded.value.filter((row) => row.withdrawnAt === null),
        });
      }
      return ok(entries);
    });
    if (!readResult.ok) {
      return readResult;
    }
    const entries = readResult.value;
    if (entries.length === 0) {
      return ok(null);
    }
    const labels: string[] = [];
    let changed = false;
    for (const entry of entries) {
      const pathResult = mirrorPathForKey(entry.unit.key);
      if (!pathResult.ok) {
        return pathResult;
      }
      const path = pathResult.value;
      const document = buildMirrorDocument(entry.unit, entry.revision, entry.evidence);
      const content = `${canonicalJson(document)}\n`;
      const written = this.ports.mirror.writeFile(path, content);
      if (!written.ok) {
        return written;
      }
      if (written.value) {
        changed = true;
        labels.push(`${entry.unit.key}@r${entry.revision.rev}`);
      }
    }
    if (!changed && !this.ports.mirror.hasUncommittedChanges()) {
      return ok(null);
    }
    const commitMessage =
      labels.length > 0 ? labels.join(', ') : 'retry pending mirror publication';
    const committed = await this.ports.mirror.commit(commitMessage, {
      watermark: meta.watermark,
      unitKeys: [...new Set(entries.map((entry) => entry.unit.key))].sort(),
    });
    if (!committed.ok) {
      return err(appError('external_failed', committed.error.message));
    }
    return ok(committed.value);
  }
}

function mirrorPathForKey(key: string): Result<string, AppError> {
  const trimmed = key.trim();
  if (trimmed.length === 0) {
    return err(appError('validation_failed', 'unit key is empty'));
  }
  if (trimmed.includes('..') || trimmed.includes('\\')) {
    return err(appError('validation_failed', 'unit key is not safe for mirror paths'));
  }
  const segments = trimmed.split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
    return err(appError('validation_failed', 'unit key is not safe for mirror paths'));
  }
  return ok(`${MIRROR_UNITS_DIR}/${trimmed}.json`);
}

function buildMirrorDocument(
  unit: KnowledgeUnit,
  revision: KuRevision,
  evidence: readonly StoredEvidence[],
): Record<string, unknown> {
  const workspace = workspaceSlugFromKey(unit.key);
  const tracks: { human: unknown; machine: unknown } = { human: null, machine: null };
  if (revision.humanStatement !== null) {
    tracks.human = {
      statement: revision.humanStatement,
      actor: revision.actor,
      model: revision.model ?? '',
    };
  }
  if (revision.machineStatement !== null) {
    tracks.machine = {
      statement: revision.machineStatement,
      actor: revision.actor,
      model: revision.model ?? '',
    };
  }
  return {
    schema: revision.schemaId,
    key: unit.key,
    rev: revision.rev,
    workspace,
    flavour: unit.flavour,
    status: unit.status,
    dok: unit.dok,
    confidence: unit.confidence,
    humanConfirmed: unit.humanConfirmed,
    classification: unit.classification,
    halfLife: unit.halfLife,
    scope: unit.scope,
    statement: revision.statement,
    body: revision.body,
    tracks,
    evidence: evidence.map((row) => ({
      source: row.sourceId,
      locator: row.locator,
      quote: row.quote ?? undefined,
      stance: row.stance,
    })),
    validity: {
      observedAt: revision.createdAt.slice(0, 10),
      validFrom: unit.validFrom,
      validTo: unit.validTo,
      lastVerifiedAt: unit.lastVerifiedAt ?? revision.createdAt.slice(0, 10),
    },
    relations: [],
    provenance: {
      createdBy: revision.actor,
      acceptedBy: revision.reviewedBy ?? revision.actor,
      acceptedAt: revision.reviewedAt ?? revision.createdAt,
    },
  };
}
