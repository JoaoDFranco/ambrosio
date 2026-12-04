// SPDX-License-Identifier: Apache-2.0
// Published message and runtime schemas keyed by ambrosio.<name>@<version>.

import { appError, err, invariant, ok, type AppError, type Result } from '@ambrosio/kernel';
import { Type, type TSchema } from '@sinclair/typebox';

import { AgentPackageManifest, AgentPackageSourceManifest } from './messages/agent-package';
import { BlueprintManifest } from './messages/blueprint-manifest';
import {
  ColleagueReview,
  ColleagueReviewBrief,
  PostedReviewPayload,
  ReviewCommentDraft,
} from './messages/colleague-review';
import { ContextManifest } from './messages/context-manifest';
import { DreamProposal, DreamRunReport } from './messages/dream-report';
import { EcosystemManifestEntry } from './messages/ecosystem-entry';
import { EventEnvelope } from './messages/event-envelope';
import { ExplainerDocument } from './messages/explainer';
import { IntakeDossier } from './messages/intake-dossier';
import { KnowledgeReference } from './messages/knowledge-reference';
import { KnowledgeUnit } from './messages/knowledge-unit';
import { ModelProfiles } from './messages/model-profiles';
import { OrchestrationPlan } from './messages/orchestration-plan';
import { PackManifest } from './messages/pack-manifest';
import { PolicyBundle, PolicyRule } from './messages/policy';
import { PrSnapshot } from './messages/pr-snapshot';
import { Proposal } from './messages/proposal';
import { ReviewFinding } from './messages/review-finding';
import { SlackOutboxMessage } from './messages/slack-outbox';
import { TicketFlavour } from './messages/ticket-flavour';
import { TicketSpec } from './messages/ticket-spec';
import { UnitFlavour } from './messages/unit-flavour';
import { OrgRoleCatalogueSchema, UnitFlavourV2Schema } from './v2/flavour-v2';
import { PackageFlavourOverlaySchema, PackageManifestV2Schema } from './v2/package-manifest-v2';
import { WorkflowDefinition } from './messages/workflow';
import { AgentEvent, AgentTurnRequest } from './runtime/agent-events';
import { HomeConfig } from './runtime/home-config';
import { OutputContract, RunEvent, RunStepSpec, StepResult } from './runtime/runner';
import { ToolPolicy } from './runtime/tool-policy';
import { validate } from './validate';

export const SCHEMA_ID_PATTERN = /^ambrosio\.[a-z0-9-]+(\/[a-z0-9-]+)?@[0-9]+$/;

type RegistryEntry = {
  readonly id: string;
  readonly schema: TSchema;
};

function withRegistryId(id: string, schema: TSchema): TSchema {
  return Object.assign({}, schema, { $id: id });
}

function buildRegistry(entries: readonly RegistryEntry[]): Readonly<Record<string, TSchema>> {
  const map: Record<string, TSchema> = {};
  for (const entry of entries) {
    invariant(SCHEMA_ID_PATTERN.test(entry.id), `invalid schema id: ${entry.id}`);
    invariant(map[entry.id] === undefined, `duplicate schema id: ${entry.id}`);
    const registered = withRegistryId(entry.id, entry.schema);
    invariant(registered.$id === entry.id, `schema $id mismatch: ${entry.id}`);
    map[entry.id] = registered;
  }
  return Object.freeze(map);
}

const REGISTRY_ENTRIES: readonly RegistryEntry[] = [
  { id: 'ambrosio.agent-event@1', schema: AgentEvent },
  { id: 'ambrosio.agent-package-manifest@1', schema: AgentPackageManifest },
  { id: 'ambrosio.agent-package-source-manifest@1', schema: AgentPackageSourceManifest },
  { id: 'ambrosio.agent-turn-request@1', schema: AgentTurnRequest },
  { id: 'ambrosio.blueprint-manifest@1', schema: BlueprintManifest },
  { id: 'ambrosio.colleague-review@1', schema: ColleagueReview },
  { id: 'ambrosio.colleague-review-brief@1', schema: ColleagueReviewBrief },
  { id: 'ambrosio.context-manifest@1', schema: ContextManifest },
  { id: 'ambrosio.dream-proposal@1', schema: DreamProposal },
  { id: 'ambrosio.dream-run-report@1', schema: DreamRunReport },
  { id: 'ambrosio.ecosystem-manifest-entry@1', schema: EcosystemManifestEntry },
  { id: 'ambrosio.event-envelope@1', schema: EventEnvelope },
  { id: 'ambrosio.explainer-document@1', schema: ExplainerDocument },
  { id: 'ambrosio.home-config@1', schema: HomeConfig },
  { id: 'ambrosio.intake-dossier@1', schema: IntakeDossier },
  { id: 'ambrosio.knowledge-reference@1', schema: KnowledgeReference },
  { id: 'ambrosio.knowledge-unit@1', schema: KnowledgeUnit },
  { id: 'ambrosio.model-profiles@1', schema: ModelProfiles },
  { id: 'ambrosio.orchestration-plan@1', schema: OrchestrationPlan },
  { id: 'ambrosio.output-contract@1', schema: OutputContract },
  { id: 'ambrosio.pack-manifest@1', schema: PackManifest },
  { id: 'ambrosio.package-flavour@1', schema: PackageFlavourOverlaySchema },
  { id: 'ambrosio.package-manifest@2', schema: PackageManifestV2Schema },
  { id: 'ambrosio.policy-bundle@1', schema: PolicyBundle },
  { id: 'ambrosio.policy-rule@1', schema: PolicyRule },
  { id: 'ambrosio.posted-review-payload@1', schema: PostedReviewPayload },
  { id: 'ambrosio.pr-snapshot@1', schema: PrSnapshot },
  { id: 'ambrosio.proposal@1', schema: Proposal },
  { id: 'ambrosio.review-comment-draft@1', schema: ReviewCommentDraft },
  { id: 'ambrosio.review-finding@1', schema: ReviewFinding },
  { id: 'ambrosio.review-findings@1', schema: Type.Array(ReviewFinding) },
  { id: 'ambrosio.org-role-catalogue@1', schema: OrgRoleCatalogueSchema },
  { id: 'ambrosio.run-event@1', schema: RunEvent },
  { id: 'ambrosio.run-step-spec@1', schema: RunStepSpec },
  { id: 'ambrosio.slack-outbox-message@1', schema: SlackOutboxMessage },
  { id: 'ambrosio.step-result@1', schema: StepResult },
  { id: 'ambrosio.ticket-flavour@1', schema: TicketFlavour },
  { id: 'ambrosio.ticket-spec@1', schema: TicketSpec },
  { id: 'ambrosio.tool-policy@1', schema: ToolPolicy },
  { id: 'ambrosio.unit-flavour@1', schema: UnitFlavour },
  { id: 'ambrosio.unit-flavour@2', schema: UnitFlavourV2Schema },
  { id: 'ambrosio.workflow-definition@1', schema: WorkflowDefinition },
] as const;

export const SCHEMA_REGISTRY: Readonly<Record<string, TSchema>> = buildRegistry(REGISTRY_ENTRIES);

export type SchemaId = (typeof REGISTRY_ENTRIES)[number]['id'];

const SORTED_SCHEMA_IDS: readonly string[] = Object.freeze(
  Object.keys(SCHEMA_REGISTRY).sort((left, right) => left.localeCompare(right)),
);

export function listSchemaIds(): readonly string[] {
  return SORTED_SCHEMA_IDS;
}

export function getSchema(id: string): Result<TSchema, AppError> {
  const schema = SCHEMA_REGISTRY[id];
  if (schema === undefined) {
    return err(appError('not_found', `Unknown schema id: ${id}`));
  }
  return ok(schema);
}

function schemaFamily(id: string): string | null {
  const match = id.match(/^ambrosio\.(.+)@[0-9]+$/);
  if (match === null || match[1] === undefined) {
    return null;
  }
  const body = match[1];
  const slashIndex = body.indexOf('/');
  return slashIndex === -1 ? body : body.slice(0, slashIndex);
}

function readDocumentSchemaField(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object') {
    return undefined;
  }
  const field = (value as Record<string, unknown>)['schema'];
  return typeof field === 'string' ? field : undefined;
}

const DOCUMENT_ID_PATTERN_PREFIX = /^\^ambrosio\\\.([a-z0-9-]+)/;

/** Family accepted by a `schema` property that pins a document type id, if it pins one. */
function documentIdFamily(property: unknown): string | null {
  if (property === null || typeof property !== 'object') {
    return null;
  }
  const record = property as Record<string, unknown>;
  const constant = record['const'];
  if (typeof constant === 'string') {
    return SCHEMA_ID_PATTERN.test(constant) ? schemaFamily(constant) : null;
  }
  const pattern = record['pattern'];
  if (typeof pattern !== 'string') {
    return null;
  }
  const match = pattern.match(DOCUMENT_ID_PATTERN_PREFIX);
  return match?.[1] ?? null;
}

/**
 * Families of document type ids the schema accepts in its `schema` property. Flavoured documents
 * carry ids such as `ambrosio.ticket/spike@1`, so the family comes from the schema itself rather
 * than from the registry id it is published under.
 */
function acceptedDocumentFamilies(schema: TSchema, families: Set<string>): Set<string> {
  const record = schema as Record<string, unknown>;
  const properties = record['properties'];
  if (properties !== null && typeof properties === 'object') {
    const family = documentIdFamily((properties as Record<string, unknown>)['schema']);
    if (family !== null) {
      families.add(family);
    }
  }
  const variants = record['anyOf'];
  if (Array.isArray(variants)) {
    for (const variant of variants) {
      acceptedDocumentFamilies(variant as TSchema, families);
    }
  }
  return families;
}

export function validateById(id: string, value: unknown): Result<unknown, AppError> {
  const schemaResult = getSchema(id);
  if (!schemaResult.ok) {
    return schemaResult;
  }
  const documentSchema = readDocumentSchemaField(value);
  if (documentSchema !== undefined) {
    const accepted = acceptedDocumentFamilies(schemaResult.value, new Set<string>());
    const documentFamily = schemaFamily(documentSchema);
    if (accepted.size > 0 && documentFamily !== null && !accepted.has(documentFamily)) {
      return err(
        appError('schema_mismatch', `Document schema ${documentSchema} does not match ${id}`, {
          expectedId: id,
          documentSchema,
        }),
      );
    }
  }
  return validate(schemaResult.value, value);
}
