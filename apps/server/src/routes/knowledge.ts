// SPDX-License-Identifier: Apache-2.0
import multipart from '@fastify/multipart';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import {
  GroundTruthShaSchema,
  IngestRequestFields,
  KNOWLEDGE_ROUTES,
  Sha256RefSchema,
} from '@ambrosio/schemas';

import { sendProblem } from '../http/problem.js';
import { requestState } from '../http/request-scope.js';
import {
  registerCallRoute,
  registerTableRoute,
  tableRoute,
  useCaseContextOf,
  type RouteCall,
  type RouteInput,
} from './route-kit.js';

// Default chosen: large enough for a scanned document or a slide deck, small enough that a
// single upload cannot exhaust memory on a laptop.
export const MAX_INGEST_FILE_BYTES = 26_214_400;

// Default chosen: covers a folder of related notes in one request while keeping the review
// queue of resulting proposals manageable for one person.
export const MAX_INGEST_FILES = 20;

/** Network-blocking policy sent with every self-contained HTML export. */
export const EXPORT_HTML_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:";

/** Marks a reply as a downloadable, self-contained HTML document. */
export function applyHtmlExportHeaders(reply: FastifyReply, filename: string): void {
  void reply
    .header('content-type', 'text/html; charset=utf-8')
    .header('content-disposition', `attachment; filename="${filename}"`)
    .header('content-security-policy', EXPORT_HTML_CSP)
    .header('x-content-type-options', 'nosniff');
}

const createSourceRoute = tableRoute(KNOWLEDGE_ROUTES, 'POST', '/sources');
const listUnitsRoute = tableRoute(KNOWLEDGE_ROUTES, 'GET', '/units');
const getUnitRoute = tableRoute(KNOWLEDGE_ROUTES, 'GET', '/units/{key}');
const unitHistoryRoute = tableRoute(KNOWLEDGE_ROUTES, 'GET', '/units/{key}/history');
const topicRoute = tableRoute(KNOWLEDGE_ROUTES, 'GET', '/topics/{key}');
const listProposalsRoute = tableRoute(KNOWLEDGE_ROUTES, 'GET', '/proposals');
const decideRoute = tableRoute(KNOWLEDGE_ROUTES, 'POST', '/proposals/{id}/decision');
const ingestRoute = tableRoute(KNOWLEDGE_ROUTES, 'POST', '/ingest');
const ingestProposalsRoute = tableRoute(KNOWLEDGE_ROUTES, 'GET', '/ingest/{id}/proposals');
const shelvesRoute = tableRoute(KNOWLEDGE_ROUTES, 'GET', '/book/shelves');
const bookPageRoute = tableRoute(KNOWLEDGE_ROUTES, 'GET', '/book/pages/{unitId}');
const outlineRoute = tableRoute(KNOWLEDGE_ROUTES, 'PUT', '/book/books/{key}/outline');
const createExplainerRoute = tableRoute(KNOWLEDGE_ROUTES, 'POST', '/explainers');
const getExplainerRoute = tableRoute(KNOWLEDGE_ROUTES, 'GET', '/explainers/{id}');
const exportExplainerRoute = tableRoute(KNOWLEDGE_ROUTES, 'GET', '/explainers/{id}/export.html');
const promoteExplainerRoute = tableRoute(KNOWLEDGE_ROUTES, 'POST', '/explainers/{id}/promote');
const claimsRoute = tableRoute(KNOWLEDGE_ROUTES, 'GET', '/claims');
const sweepsRoute = tableRoute(KNOWLEDGE_ROUTES, 'POST', '/sweeps');
const maintenanceRoute = tableRoute(KNOWLEDGE_ROUTES, 'GET', '/maintenance/reports');

const routeObjectOptions = { additionalProperties: false as const };

const DecideProposalAcceptBodySchema = Type.Object(
  {
    decision: Type.Literal('accept'),
    baseRev: Type.Integer({ minimum: 0 }),
    payloadHash: Sha256RefSchema,
    groundTruthSha: Type.Optional(GroundTruthShaSchema),
    note: Type.Optional(Type.String()),
  },
  routeObjectOptions,
);

const DecideProposalRejectBodySchema = Type.Object(
  {
    decision: Type.Literal('reject'),
    reason: Type.Optional(Type.String()),
  },
  routeObjectOptions,
);

const DecideProposalEditBodySchema = Type.Object(
  {
    decision: Type.Literal('edit'),
    statement: Type.String({ minLength: 1 }),
    body: Type.String({ minLength: 1 }),
    baseRev: Type.Integer({ minimum: 0 }),
    payloadHash: Sha256RefSchema,
    groundTruthSha: Type.Optional(GroundTruthShaSchema),
    note: Type.Optional(Type.String()),
  },
  routeObjectOptions,
);

const DecideProposalMergeBodySchema = Type.Object(
  {
    decision: Type.Literal('merge'),
    intoUnitKey: Type.String({ minLength: 1 }),
    baseRev: Type.Integer({ minimum: 0 }),
    payloadHash: Sha256RefSchema,
    groundTruthSha: Type.Optional(GroundTruthShaSchema),
    note: Type.Optional(Type.String()),
  },
  routeObjectOptions,
);

const DecideProposalDecisionBodySchema = Type.Union([
  DecideProposalAcceptBodySchema,
  DecideProposalRejectBodySchema,
  DecideProposalEditBodySchema,
  DecideProposalMergeBodySchema,
]);

/** Source registration. Restricted classifications are refused by the schema. */
export interface KnowledgeSourcesPort {
  create: RouteCall<typeof createSourceRoute>;
}

/**
 * Read-only unit and topic access. Every read is scoped to the context workspace, hard-filtered
 * by the classification ceiling and the published watermark, and carries the corroboration badge
 * and the withdrawn-support flag.
 */
export interface KnowledgeUnitsPort {
  list: RouteCall<typeof listUnitsRoute>;
  get: RouteCall<typeof getUnitRoute>;
  history: RouteCall<typeof unitHistoryRoute>;
  topic: RouteCall<typeof topicRoute>;
}

/** The human who made a proposal decision; machine actors never decide. */
export type ProposalDecider = {
  readonly actor: string;
  readonly kind: 'human';
};

/**
 * Proposal review. An accept binds the base revision, the payload hash and the ground-truth
 * revision the proposal was shown against; the service answers `base_revision_changed`,
 * `payload_hash_mismatch` or `ground_truth_changed` and the route returns each unchanged.
 */
export interface KnowledgeProposalsPort {
  list: RouteCall<typeof listProposalsRoute>;
  decide(
    ctx: UseCaseContext,
    input: RouteInput<typeof decideRoute>,
    decider: ProposalDecider,
  ): ReturnType<RouteCall<typeof decideRoute>>;
  listForIngest: RouteCall<typeof ingestProposalsRoute>;
}

/** One uploaded file. The name is data for display and provenance, never a filesystem path. */
export type IngestUpload = {
  readonly filename: string;
  readonly mimeType: string;
  readonly content: Uint8Array;
};

export type IngestUploadRequest = {
  readonly sourceId?: string;
  readonly note?: string;
  readonly files: readonly IngestUpload[];
};

/** Classifies and ingests uploads; restricted content yields no body and no proposals. */
export interface KnowledgeIngestPort {
  ingest(
    ctx: UseCaseContext,
    request: IngestUploadRequest,
  ): ReturnType<RouteCall<typeof ingestRoute>>;
}

/** Book rendering and outline edits; rendering stays inside the service. */
export interface KnowledgeBookPort {
  shelves: RouteCall<typeof shelvesRoute>;
  page: RouteCall<typeof bookPageRoute>;
  /** Records the acting human only. */
  putOutline: RouteCall<typeof outlineRoute>;
}

/**
 * Explainers. Free-form explainers need their own toggle, and promotion needs a recorded human
 * review before it creates an open proposal; it never edits canon.
 */
export interface KnowledgeExplainersPort {
  create: RouteCall<typeof createExplainerRoute>;
  get: RouteCall<typeof getExplainerRoute>;
  /** Returns the self-contained HTML document. */
  exportHtml(
    ctx: UseCaseContext,
    input: RouteInput<typeof exportExplainerRoute>,
  ): Promise<Result<string>>;
  promote: RouteCall<typeof promoteExplainerRoute>;
}

/** Claim verdicts, on-demand sweeps and maintenance reports. */
export interface KnowledgeMaintenancePort {
  claims: RouteCall<typeof claimsRoute>;
  startSweep: RouteCall<typeof sweepsRoute>;
  reports: RouteCall<typeof maintenanceRoute>;
}

export type KnowledgeRouteDeps = {
  readonly sources: KnowledgeSourcesPort;
  readonly units: KnowledgeUnitsPort;
  readonly proposals: KnowledgeProposalsPort;
  readonly ingest: KnowledgeIngestPort;
  readonly book: KnowledgeBookPort;
  readonly explainers: KnowledgeExplainersPort;
  readonly maintenance: KnowledgeMaintenancePort;
};

const LIMIT_ERROR_CODES: ReadonlySet<string> = new Set([
  'FST_REQ_FILE_TOO_LARGE',
  'FST_FILES_LIMIT',
  'FST_PARTS_LIMIT',
]);

function isLimitError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === 'string' && LIMIT_ERROR_CODES.has(code);
}

type ParsedUpload = {
  readonly fields: { sourceId?: string; note?: string };
  readonly files: IngestUpload[];
};

async function readUpload(request: FastifyRequest): Promise<Result<ParsedUpload>> {
  if (!request.isMultipart()) {
    return err(appError('validation_failed', 'Ingest requires a multipart/form-data body'));
  }
  const fields: Record<string, string> = {};
  const files: IngestUpload[] = [];
  let unexpectedField = false;
  for await (const part of request.parts()) {
    if (part.type === 'file') {
      if (part.fieldname !== 'file') {
        unexpectedField = true;
        part.file.resume();
        continue;
      }
      files.push({
        filename: part.filename,
        mimeType: part.mimetype,
        content: new Uint8Array(await part.toBuffer()),
      });
    } else if (typeof part.value === 'string') {
      fields[part.fieldname] = part.value;
    }
  }
  if (unexpectedField) {
    return err(appError('validation_failed', 'Uploaded files must use the "file" field'));
  }
  if (files.length === 0) {
    return err(appError('validation_failed', 'Ingest needs at least one file'));
  }
  if (!Value.Check(IngestRequestFields, fields)) {
    return err(appError('validation_failed', 'Ingest fields are invalid'));
  }
  return ok({ fields, files });
}

/** Registers the knowledge routes: sources, units, proposals, ingest, book, explainers, claims. */
export function registerKnowledgeRoutes(scope: FastifyInstance, deps: KnowledgeRouteDeps): void {
  const { sources, units, proposals, ingest, book, explainers, maintenance } = deps;

  registerCallRoute(scope, createSourceRoute, (ctx, input) => sources.create(ctx, input), {
    created: true,
  });
  registerCallRoute(scope, listUnitsRoute, (ctx, input) => units.list(ctx, input));
  registerCallRoute(scope, getUnitRoute, (ctx, input) => units.get(ctx, input));
  registerCallRoute(scope, unitHistoryRoute, (ctx, input) => units.history(ctx, input));
  registerCallRoute(scope, topicRoute, (ctx, input) => units.topic(ctx, input));
  registerCallRoute(scope, listProposalsRoute, (ctx, input) => proposals.list(ctx, input));

  registerTableRoute(
    scope,
    decideRoute,
    async (request) => {
      const ctx = useCaseContextOf(request);
      if (!ctx.ok) {
        return ctx;
      }
      if (ctx.value.actor !== 'human') {
        return err(appError('forbidden', 'Only a human decides a proposal'));
      }
      if (!Value.Check(DecideProposalDecisionBodySchema, request.body)) {
        return err(appError('validation_failed', 'The proposal decision body is invalid or incomplete'));
      }
      return proposals.decide(
        ctx.value,
        { params: request.params, query: request.query, body: request.body },
        { actor: ctx.value.actor, kind: 'human' },
      );
    },
    { bodySchema: DecideProposalDecisionBodySchema },
  );

  registerCallRoute(scope, ingestProposalsRoute, (ctx, input) =>
    proposals.listForIngest(ctx, input),
  );

  void scope.register(async (uploads) => {
    await uploads.register(multipart, {
      limits: { fileSize: MAX_INGEST_FILE_BYTES, files: MAX_INGEST_FILES, fields: 8 },
    });
    registerTableRoute(
      uploads,
      ingestRoute,
      async (request, reply) => {
        const ctx = useCaseContextOf(request);
        if (!ctx.ok) {
          return ctx;
        }
        let parsed: Result<ParsedUpload>;
        try {
          parsed = await readUpload(request);
        } catch (error) {
          if (isLimitError(error)) {
            sendProblem(
              reply,
              appError('validation_failed', 'The upload exceeds the ingest size or count limit'),
              requestState(request).requestId,
              413,
            );
            return ok(undefined);
          }
          return err(appError('validation_failed', 'The upload could not be read'));
        }
        if (!parsed.ok) {
          return parsed;
        }
        const result = await ingest.ingest(ctx.value, {
          ...parsed.value.fields,
          files: parsed.value.files,
        });
        if (result.ok) {
          void reply.code(201);
        }
        return result;
      },
      { bodySchema: Type.Unknown() },
    );
  });

  registerCallRoute(scope, shelvesRoute, (ctx, input) => book.shelves(ctx, input));
  registerCallRoute(scope, bookPageRoute, (ctx, input) => book.page(ctx, input));
  registerCallRoute(scope, outlineRoute, (ctx, input) => book.putOutline(ctx, input));

  registerCallRoute(scope, createExplainerRoute, (ctx, input) => explainers.create(ctx, input), {
    created: true,
  });
  registerCallRoute(scope, getExplainerRoute, (ctx, input) => explainers.get(ctx, input));
  registerTableRoute(scope, exportExplainerRoute, async (request, reply) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const html = await explainers.exportHtml(ctx.value, {
      params: request.params,
      query: request.query,
      body: request.body,
    });
    if (!html.ok) {
      return html;
    }
    applyHtmlExportHeaders(reply, `explainer-${request.params.id}.html`);
    return html;
  });
  registerCallRoute(scope, promoteExplainerRoute, (ctx, input) => explainers.promote(ctx, input), {
    created: true,
  });

  registerCallRoute(scope, claimsRoute, (ctx, input) => maintenance.claims(ctx, input));
  registerCallRoute(scope, sweepsRoute, (ctx, input) => maintenance.startSweep(ctx, input), {
    created: true,
  });
  registerCallRoute(scope, maintenanceRoute, (ctx, input) => maintenance.reports(ctx, input));
}
