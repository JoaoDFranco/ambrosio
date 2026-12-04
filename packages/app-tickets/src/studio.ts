// SPDX-License-Identifier: Apache-2.0
// Ticket Studio drafts: lifecycle, validation, preview and intake adoption.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  buildTicketSpec,
  checkWritingStandard,
  normaliseFlavourKey,
  validateTicket,
  type ImportedSectionDraft,
  type ResolvedFlavour,
  type StudioTicketDraftInput,
  type TicketDraftInput,
} from '@ambrosio/domain-tickets';
import {
  appError,
  createEvent,
  hashPayload,
  type AppError,
  type Result,
  err,
  ok,
} from '@ambrosio/kernel';
import {
  TICKET_DRAFT_STATUSES,
  TicketSpec,
  validate,
  type Classification,
  type CreateTicketDraftRequest,
  type FlavourListResponse,
  type TicketDraftResponse,
  type TicketDraftStatus,
  type TicketFlavour,
  type TicketValidationResponse,
} from '@ambrosio/schemas';

import { fieldMapRecord } from './field-map';
import type { IntakeDossierLookup } from './ports/adoption';
import type {
  FieldMapLookup,
  StoredTicketDraft,
  StudioPreview,
  TicketDraftListPage,
  TicketStudioPorts,
} from './ports/tickets';

export { TICKET_DRAFT_STATUSES };
export type { TicketDraftStatus };

export const IMMUTABLE_DRAFT_STATUSES: ReadonlySet<TicketDraftStatus> = new Set([
  'publishing',
  'published',
]);

const IMMUTABLE_STATUSES = IMMUTABLE_DRAFT_STATUSES;

const PREVIEW_TRACEABILITY_TOGGLE = 'github.posting.enabled' as const;

/** Default provider id for studio drafts until runtime reads the tickets.provider setting. */
const STUDIO_TICKET_PROVIDER = 'local_md' as const;

const CLASSIFICATION_RANK: Readonly<Record<Classification, number>> = {
  public: 0,
  internal: 1,
  confidential: 2,
  restricted: 3,
};

export type CreateDraftInput = CreateTicketDraftRequest;

export type AdoptFromIntakeInput = {
  readonly intakeId: string;
};

export class TicketStudioService {
  private readonly deps: AppDeps;
  private readonly ports: TicketStudioPorts;
  private readonly intake: IntakeDossierLookup;

  constructor(deps: AppDeps, ports: TicketStudioPorts, intake: IntakeDossierLookup) {
    this.deps = deps;
    this.ports = ports;
    this.intake = intake;
  }

  async listFlavours(
    _ctx: UseCaseContext,
    profile?: string,
  ): Promise<Result<FlavourListResponse, AppError>> {
    const activeProfile = profile ?? 'core';
    return this.ports.flavours.listFlavours(activeProfile);
  }

  async createDraft(
    ctx: UseCaseContext,
    input: CreateDraftInput,
  ): Promise<Result<TicketDraftResponse, AppError>> {
    const keyResult = normaliseFlavourKey(input.flavourKey);
    if (!keyResult.ok) {
      return keyResult;
    }
    const flavourKey = keyResult.value;
    const resolved = await this.ports.flavours.resolveLatest(flavourKey);
    if (!resolved.ok) {
      return resolved;
    }

    const classification = await this.classificationForRefs(input.unitRefs ?? []);
    if (!classification.ok) {
      return classification;
    }

    return this.deps.uow.run(async (tx) => {
      if (input.parentDraftId !== undefined) {
        const parentCheck = await this.assertParentDraft(tx, ctx, input.parentDraftId);
        if (!parentCheck.ok) {
          return parentCheck;
        }
      }
      const id = this.deps.ids.next();
      const sessionId = this.deps.ids.next();
      const row = await this.ports.drafts.create(tx, {
        id,
        workspaceId: ctx.workspaceId,
        flavourKey: resolved.value.key,
        flavourVersion: resolved.value.version,
        parentDraftId: input.parentDraftId ?? null,
        createdBy: ctx.actor,
        intent: input.intent ?? null,
        links: input.links ?? [],
        unitRefs: input.unitRefs ?? [],
        codePointers: input.codePointers ?? [],
        classification: classification.value,
        parentEpicKey: input.parentEpicKey ?? null,
        agentSessionId: sessionId,
        ticketSite: input.site,
      });
      if (!row.ok) {
        return row;
      }
      const specSeed = seedSpecFromCreate(row.value, resolved.value, input);
      if (!specSeed.ok) {
        return specSeed;
      }
      const saved = await this.ports.drafts.update(tx, ctx.workspaceId, id, {
        spec: specSeed.value,
      });
      if (!saved.ok) {
        return saved;
      }
      return this.toDraftResponse(tx, ctx, saved.value);
    });
  }

  async getDraft(ctx: UseCaseContext, id: string): Promise<Result<TicketDraftResponse, AppError>> {
    return this.deps.uow.read(async (tx) => {
      const row = await this.ports.drafts.get(tx, ctx.workspaceId, id);
      if (!row.ok) {
        return row;
      }
      if (row.value === null) {
        return err(appError('not_found', 'ticket draft not found'));
      }
      return this.toDraftResponse(tx, ctx, row.value);
    });
  }

  async listDrafts(
    ctx: UseCaseContext,
    page: TicketDraftListPage,
  ): Promise<Result<readonly TicketDraftResponse[], AppError>> {
    return this.deps.uow.read(async (tx) => {
      const rows = await this.ports.drafts.list(tx, ctx.workspaceId, page);
      if (!rows.ok) {
        return rows;
      }
      const mapped: TicketDraftResponse[] = [];
      for (const row of rows.value) {
        const view = await this.toDraftResponse(tx, ctx, row);
        if (!view.ok) {
          return view;
        }
        mapped.push(view.value);
      }
      return ok(Object.freeze(mapped));
    });
  }

  async updateDraft(
    ctx: UseCaseContext,
    id: string,
    patch: Partial<StudioTicketDraftInput> & { readonly estimate?: string | null },
  ): Promise<Result<TicketDraftResponse, AppError>> {
    return this.deps.uow.run(async (tx) => {
      const current = await this.ports.drafts.get(tx, ctx.workspaceId, id);
      if (!current.ok) {
        return current;
      }
      if (current.value === null) {
        return err(appError('not_found', 'ticket draft not found'));
      }
      if (IMMUTABLE_STATUSES.has(current.value.status)) {
        return err(appError('conflict', 'published drafts cannot be edited'));
      }
      const resolved = await this.ports.flavours.resolve(
        current.value.flavourKey,
        current.value.flavourVersion,
      );
      if (!resolved.ok) {
        return resolved;
      }
      if (current.value.spec === null) {
        return err(appError('precondition_failed', 'draft has no spec to edit'));
      }
      const estimateChanged = 'estimate' in patch && patch.estimate !== current.value.estimate;
      const contentPatch =
        patch.title !== undefined ||
        patch.sections !== undefined ||
        patch.target !== undefined ||
        patch.references !== undefined ||
        patch.classification !== undefined ||
        estimateChanged;
      const draftInput = mergeDraftInput(current.value, current.value.spec, patch, id);
      const built = buildTicketSpec(withOptionalSections(resolved.value), draftInput);
      if (!built.ok) {
        return built;
      }
      const invalidate = current.value.status === 'validated' && contentPatch;
      const updatePatch = {
        spec: built.value,
        status: invalidate ? ('draft' as const) : current.value.status,
        validation: invalidate ? null : current.value.validation,
        estimate: 'estimate' in patch ? (patch.estimate ?? null) : current.value.estimate,
      };
      const saved = await this.ports.drafts.update(tx, ctx.workspaceId, id, updatePatch);
      if (!saved.ok) {
        return saved;
      }
      return this.toDraftResponse(tx, ctx, saved.value);
    });
  }

  async validate(
    ctx: UseCaseContext,
    id: string,
  ): Promise<Result<TicketValidationResponse, AppError>> {
    return this.deps.uow.run(async (tx) => {
      const current = await this.ports.drafts.get(tx, ctx.workspaceId, id);
      if (!current.ok) {
        return current;
      }
      if (current.value === null) {
        return err(appError('not_found', 'ticket draft not found'));
      }
      if (current.value.spec === null) {
        return err(appError('precondition_failed', 'draft has no spec to validate'));
      }
      if (IMMUTABLE_STATUSES.has(current.value.status)) {
        return err(appError('conflict', 'published drafts cannot be validated'));
      }
      const resolved = await this.ports.flavours.resolve(
        current.value.flavourKey,
        current.value.flavourVersion,
      );
      if (!resolved.ok) {
        return resolved;
      }
      const report = await runDraftValidation(
        current.value.spec,
        resolved.value,
        current.value,
        this.ports.fieldMaps,
      );
      if (!report.ok) {
        return report;
      }
      const nextStatus: TicketDraftStatus =
        current.value.status === 'failed' || current.value.status === 'abandoned'
          ? current.value.status
          : report.value.ready
            ? 'validated'
            : 'draft';
      const saved = await this.ports.drafts.update(tx, ctx.workspaceId, id, {
        validation: report.value,
        status: nextStatus,
      });
      if (!saved.ok) {
        return saved;
      }
      await this.deps.events.append(tx, [
        createEvent(
          {
            type: 'ticket.validated',
            aggregate: 'ticket_draft',
            aggregateId: id,
            payload: { draftId: id, passed: report.value.ready },
            actor: ctx.actor,
          },
          this.deps.clock,
        ),
      ]);
      return ok(report.value);
    });
  }

  async preview(ctx: UseCaseContext, id: string): Promise<Result<StudioPreview, AppError>> {
    return this.deps.uow.read(async (tx) => {
      const current = await this.ports.drafts.get(tx, ctx.workspaceId, id);
      if (!current.ok) {
        return current;
      }
      if (current.value === null) {
        return err(appError('not_found', 'ticket draft not found'));
      }
      if (current.value.spec === null) {
        return err(appError('precondition_failed', 'draft has no spec to preview'));
      }
      const resolved = await this.ports.flavours.resolve(
        current.value.flavourKey,
        current.value.flavourVersion,
      );
      if (!resolved.ok) {
        return resolved;
      }
      const flavourDoc = flavourFromResolved(resolved.value);
      const traceability = previewTraceabilityOptions(
        this.deps,
        current.value.createdBy.length > 0 ? current.value.createdBy : ctx.actor,
      );
      const render = await this.ports.renderer.render({
        spec: current.value.spec,
        flavour: flavourDoc,
        options: traceability,
      });
      if (!render.ok) {
        return render;
      }
      const fieldMapResult = await this.ports.fieldMaps.get(
        current.value.spec.target.container,
        current.value.spec.target.kind,
      );
      if (!fieldMapResult.ok) {
        return fieldMapResult;
      }
      const fieldMap = fieldMapRecord(fieldMapResult.value);
      const parent = await this.resolveParent(tx, ctx, current.value);
      if (!parent.ok) {
        return parent;
      }
      const payload = buildPreviewPayload(current.value.spec, render.value.providerBody);
      return ok({
        markdown: render.value.markdown,
        providerBody: render.value.providerBody,
        fieldMap,
        parent: parent.value,
        payload,
        payloadHash: hashPayload(payload),
        placementPlan: [],
        citations: [],
      });
    });
  }

  async adoptFromIntake(
    ctx: UseCaseContext,
    input: AdoptFromIntakeInput,
  ): Promise<Result<TicketDraftResponse, AppError>> {
    const dossierResult = await this.intake.getConfirmed(ctx, input.intakeId);
    if (!dossierResult.ok) {
      return dossierResult;
    }
    const imported = dossierResult.value;
    if (imported.dossier.spec.status !== 'confirmed') {
      return err(appError('precondition_failed', 'intake dossier is not confirmed'));
    }
    const resolved = await this.ports.flavours.resolve(
      imported.flavourKey,
      imported.flavourVersion,
    );
    if (!resolved.ok) {
      return resolved;
    }
    return this.deps.uow.run(async (tx) => {
      const id = this.deps.ids.next();
      const sessionId = this.deps.ids.next();
      const row = await this.ports.drafts.create(tx, {
        id,
        workspaceId: ctx.workspaceId,
        flavourKey: imported.flavourKey,
        flavourVersion: imported.flavourVersion,
        parentDraftId: null,
        createdBy: ctx.actor,
        intent: null,
        links: [],
        unitRefs: [],
        codePointers: [],
        classification: imported.classification,
        parentEpicKey: null,
        agentSessionId: sessionId,
        ticketSite: imported.site,
      });
      if (!row.ok) {
        return row;
      }
      const built = buildTicketSpec(resolved.value, {
        origin: 'imported',
        source: { issue: imported.issueKey, snapshot: imported.snapshotId },
        target: {
          provider: STUDIO_TICKET_PROVIDER,
          container: imported.project,
          kind: imported.issueType,
        },
        title: imported.title,
        sections: imported.sections,
        references: [...imported.references],
        classification: imported.classification,
      });
      if (!built.ok) {
        return built;
      }
      const withSpec = await this.ports.drafts.update(tx, ctx.workspaceId, id, {
        spec: built.value,
      });
      if (!withSpec.ok) {
        return withSpec;
      }
      const link = await this.ports.drafts.saveTicketLink(
        tx,
        ctx.workspaceId,
        id,
        imported.issueKey,
        1,
      );
      if (!link.ok) {
        return link;
      }
      const report = await runDraftValidation(
        built.value,
        resolved.value,
        withSpec.value,
        this.ports.fieldMaps,
      );
      if (!report.ok) {
        return report;
      }
      const status: TicketDraftStatus = report.value.ready ? 'validated' : 'draft';
      const saved = await this.ports.drafts.update(tx, ctx.workspaceId, id, {
        validation: report.value,
        status,
      });
      if (!saved.ok) {
        return saved;
      }
      await this.deps.events.append(tx, [
        createEvent(
          {
            type: 'ticket.validated',
            aggregate: 'ticket_draft',
            aggregateId: id,
            payload: { draftId: id, passed: report.value.ready },
            actor: ctx.actor,
          },
          this.deps.clock,
        ),
      ]);
      return this.toDraftResponse(tx, ctx, saved.value);
    });
  }

  private async assertParentDraft(
    tx: Tx,
    ctx: UseCaseContext,
    parentDraftId: string,
  ): Promise<Result<void, AppError>> {
    const parent = await this.ports.drafts.get(tx, ctx.workspaceId, parentDraftId);
    if (!parent.ok) {
      return parent;
    }
    if (parent.value === null || parent.value.workspaceId !== ctx.workspaceId) {
      return err(appError('not_found', 'parent draft not found'));
    }
    return ok(undefined);
  }

  private async classificationForRefs(
    refs: readonly string[],
  ): Promise<Result<Classification, AppError>> {
    let combined: Classification = 'internal';
    for (const ref of refs) {
      const looked = await this.ports.units.classify(ref);
      if (!looked.ok) {
        return looked;
      }
      combined = maxClassification(combined, looked.value);
    }
    return ok(combined);
  }

  private async resolveParent(
    tx: Tx,
    ctx: UseCaseContext,
    draft: StoredTicketDraft,
  ): Promise<Result<StudioPreview['parent'], AppError>> {
    if (draft.parentEpicKey !== null) {
      return ok({ issueKey: draft.parentEpicKey });
    }
    if (draft.parentDraftId === null) {
      return ok(null);
    }
    const parent = await this.ports.drafts.get(tx, ctx.workspaceId, draft.parentDraftId);
    if (!parent.ok) {
      return parent;
    }
    if (parent.value === null) {
      return err(appError('not_found', 'parent draft not found'));
    }
    if (parent.value.workspaceId !== ctx.workspaceId) {
      return err(appError('not_found', 'parent draft not found'));
    }
    const link = await this.ports.drafts.getTicketLink(tx, ctx.workspaceId, draft.parentDraftId);
    if (!link.ok) {
      return link;
    }
    if (link.value !== null) {
      return ok({ draftId: draft.parentDraftId, issueKey: link.value.issueKey });
    }
    return ok({ draftId: draft.parentDraftId, issueKey: 'PENDING' });
  }

  private async toDraftResponse(
    tx: Tx,
    ctx: UseCaseContext,
    row: StoredTicketDraft,
  ): Promise<Result<TicketDraftResponse, AppError>> {
    if (row.spec === null) {
      return err(appError('precondition_failed', 'draft has no spec'));
    }
    const children = await this.ports.drafts.listChildren(tx, ctx.workspaceId, row.id);
    if (!children.ok) {
      return children;
    }
    return ok({
      id: row.id,
      status: row.status,
      flavourKey: row.flavourKey,
      flavourVersion: row.flavourVersion,
      site: row.ticketSite ?? row.spec.target.container,
      project: row.spec.target.container,
      parentDraftId: row.parentDraftId,
      childDraftIds: children.value.map((child) => child.id),
      spec: row.spec,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    });
  }
}

function seedSpecFromCreate(
  row: StoredTicketDraft,
  resolved: ResolvedFlavour,
  input: CreateDraftInput,
): Result<TicketSpec, AppError> {
  const intent = input.intent?.trim() ?? '';
  const prefix = resolved.spec.title.prefix?.trim() ?? '';
  const title =
    intent.length > 0 ? intent.slice(0, 120) : prefix.length > 0 ? prefix : resolved.key;
  const spec = {
    schema: ticketSchemaId(resolved.key),
    draftId: row.id,
    origin: 'studio' as const,
    flavour: { key: resolved.key, version: resolved.version },
    target: {
      provider: STUDIO_TICKET_PROVIDER,
      container: input.project,
      kind: resolved.spec.target.kind,
      ...(input.parentEpicKey !== undefined ? { parentKey: input.parentEpicKey } : {}),
    },
    title,
    sections: {},
    references: (input.unitRefs ?? []).map((ref) => ({ kind: 'ku' as const, ref })),
    classification: row.classification,
  };
  const schemaCheck = validate(TicketSpec, spec);
  if (!schemaCheck.ok) {
    return err(appError('schema_mismatch', schemaCheck.error.message));
  }
  return ok(spec);
}

function mergeDraftInput(
  row: StoredTicketDraft,
  base: TicketSpec,
  patch: Partial<StudioTicketDraftInput> & { readonly estimate?: string | null },
  draftId: string,
): TicketDraftInput {
  if (base.origin === 'imported') {
    const target = patch.target ?? base.target;
    const title = patch.title ?? base.title;
    const sections: Record<string, ImportedSectionDraft> = {};
    for (const [key, section] of Object.entries(base.sections)) {
      const patched = patch.sections?.[key];
      if (patched !== undefined) {
        sections[key] = {
          value: patched,
          sources: section.sources,
        };
      } else {
        sections[key] = {
          value: section.value,
          sources: section.sources,
        };
      }
    }
    if (patch.sections !== undefined) {
      for (const [key, value] of Object.entries(patch.sections)) {
        if (!(key in sections)) {
          sections[key] = {
            value,
            sources: [{ kind: 'answer', ref: 'studio-edit' }],
          };
        }
      }
    }
    return {
      origin: 'imported',
      source: base.source,
      target,
      title,
      sections,
      references: patch.references ?? base.references,
      classification: patch.classification ?? row.classification,
    };
  }
  return {
    origin: 'studio',
    draftId,
    target: patch.target ?? base.target,
    title: patch.title ?? base.title,
    sections: { ...base.sections, ...patch.sections },
    references: patch.references ?? base.references,
    classification: patch.classification ?? row.classification,
  };
}

/**
 * Drafts are edited one field at a time, so edits only check shape. Required-section
 * completeness belongs to the Definition-of-Ready report produced by `validate`.
 */
function withOptionalSections(resolved: ResolvedFlavour): ResolvedFlavour {
  return {
    ...resolved,
    spec: {
      ...resolved.spec,
      sections: resolved.spec.sections.map((section) =>
        'required' in section ? { ...section, required: false } : section,
      ),
    },
  };
}

function ticketSchemaId(flavourKey: string): string {
  if (flavourKey.startsWith('core/')) {
    return `ambrosio.ticket/${flavourKey.slice('core/'.length)}@1`;
  }
  const slug = flavourKey.replace('/', '-');
  return `ambrosio.ticket/${slug}@1`;
}

function maxClassification(a: Classification, b: Classification): Classification {
  return CLASSIFICATION_RANK[a] >= CLASSIFICATION_RANK[b] ? a : b;
}

function previewTraceabilityOptions(
  deps: AppDeps,
  reviewer: string,
): { readonly includeTraceabilityFooter: boolean; readonly reviewer?: string } {
  if (deps.toggles.isOn(PREVIEW_TRACEABILITY_TOGGLE)) {
    return { includeTraceabilityFooter: true, reviewer };
  }
  return { includeTraceabilityFooter: false };
}

function flavourFromResolved(resolved: ResolvedFlavour): TicketFlavour {
  return {
    apiVersion: 'ambrosio/v1',
    kind: 'TicketFlavour',
    metadata: {
      key: resolved.key,
      version: resolved.version,
      ...(resolved.description !== undefined ? { description: resolved.description } : {}),
    },
    spec: resolved.spec,
  };
}

async function runDraftValidation(
  spec: TicketSpec,
  resolved: ResolvedFlavour,
  draft: StoredTicketDraft,
  fieldMaps: FieldMapLookup,
): Promise<Result<TicketValidationResponse, AppError>> {
  const results: TicketValidationResponse['results'] = [];
  const schemaResult = validate(TicketSpec, spec);
  if (!schemaResult.ok) {
    results.push({
      rule: 'ticket-spec-schema',
      passed: false,
      message: schemaResult.error.message,
    });
  } else {
    results.push({
      rule: 'ticket-spec-schema',
      passed: true,
      message: 'ticket spec matches schema',
    });
  }

  const dor = validateTicket(spec, resolved, {
    estimate: draft.estimate ?? undefined,
    projectUsesEstimates: resolved.spec.target.requiredFields?.includes('estimate') ?? false,
  });
  for (const entry of dor.results) {
    results.push({
      rule: entry.rule,
      passed: entry.passed,
      message: entry.message,
      ...(entry.path.startsWith('sections.')
        ? { section: entry.path.slice('sections.'.length) }
        : {}),
    });
  }

  const writing = checkWritingStandard(spec, resolved);
  for (const issue of writing.results) {
    results.push({
      rule: 'writing-standard',
      passed: issue.severity !== 'error',
      message: issue.message,
      ...(issue.path.startsWith('sections.')
        ? { section: issue.path.slice('sections.'.length) }
        : {}),
    });
  }

  const fieldMap = await fieldMaps.get(spec.target.container, spec.target.kind);
  if (!fieldMap.ok) {
    return fieldMap;
  }
  if (fieldMap.value === null) {
    results.push({
      rule: 'ticket-field-map-unavailable',
      passed: false,
      message: 'ticket provider field map is not available for this container and issue kind',
    });
  } else {
    const required = resolved.spec.target.requiredFields ?? [];
    const available = new Set(fieldMap.value.fields.map((entry) => entry.id));
    for (const field of required) {
      const present = available.has(field);
      results.push({
        rule: `ticket-field-${field}`,
        passed: present,
        message: present
          ? `required ticket provider field ${field} is present in the cached field map`
          : `required ticket provider field ${field} is missing from the cached field map`,
      });
    }
  }

  const ready =
    schemaResult.ok &&
    dor.ready &&
    writing.passed &&
    !results.some((item) => item.rule === 'ticket-field-map-unavailable' || !item.passed);

  return ok({
    flavour: resolved.key,
    specHash: hashPayload(spec),
    results,
    ready,
  });
}

function buildPreviewPayload(spec: TicketSpec, providerBody: unknown): unknown {
  return {
    container: spec.target.container,
    kind: spec.target.kind,
    title: spec.title,
    body: providerBody,
  };
}
