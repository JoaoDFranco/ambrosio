// SPDX-License-Identifier: Apache-2.0
import type { Tx } from '@ambrosio/app-kit';
import type { AppError, Result } from '@ambrosio/kernel';
import type {
  FlavourListResponse,
  PageQuery,
  TicketDraftResponse,
  TicketDraftStatus,
  TicketFieldMap,
  TicketPreviewResponse,
  TicketSpec,
  TicketValidationResponse,
} from '@ambrosio/schemas';
import type { ResolvedFlavour } from '@ambrosio/domain-tickets';
import type { Classification, TicketFlavour } from '@ambrosio/schemas';

export type { TicketDraftStatus };

export type StoredTicketDraft = {
  readonly id: string;
  readonly workspaceId: string;
  readonly flavourKey: string;
  readonly flavourVersion: string;
  readonly parentDraftId: string | null;
  readonly status: TicketDraftStatus;
  readonly createdBy: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly spec: TicketSpec | null;
  readonly bodyMd: string | null;
  readonly providerBody: Record<string, unknown> | null;
  readonly validation: TicketValidationResponse | null;
  readonly intent: string | null;
  readonly links: readonly string[];
  readonly unitRefs: readonly string[];
  readonly codePointers: readonly string[];
  readonly classification: TicketSpec['classification'];
  readonly estimate: string | null;
  readonly agentSessionId: string | null;
  readonly parentEpicKey: string | null;
  /** Provider connection label kept on the draft row until provider settings are stored per workspace. */
  readonly ticketSite: string | null;
};

export type CreateTicketDraftRow = {
  readonly id: string;
  readonly workspaceId: string;
  readonly flavourKey: string;
  readonly flavourVersion: string;
  readonly parentDraftId: string | null;
  readonly createdBy: string;
  readonly intent: string | null;
  readonly links: readonly string[];
  readonly unitRefs: readonly string[];
  readonly codePointers: readonly string[];
  readonly classification: TicketSpec['classification'];
  readonly parentEpicKey: string | null;
  readonly agentSessionId: string;
  readonly ticketSite: string;
};

export type TicketDraftPatch = {
  readonly spec?: TicketSpec | null;
  readonly status?: TicketDraftStatus;
  readonly validation?: TicketValidationResponse | null;
  readonly bodyMd?: string | null;
  readonly providerBody?: Record<string, unknown> | null;
  readonly estimate?: string | null;
};

export type TicketDraftListPage = PageQuery & {
  readonly parentDraftId?: string | null;
};

export type TicketRenderOptions = {
  readonly includeTraceabilityFooter?: boolean;
  readonly reviewer?: string;
};

export type TicketRenderInput = {
  readonly spec: TicketSpec;
  readonly flavour: TicketFlavour;
  readonly options?: TicketRenderOptions;
};

export type TicketRenderOutput = {
  readonly markdown: string;
  readonly providerBody: unknown;
};

export interface TicketDraftRepository {
  create(tx: Tx, row: CreateTicketDraftRow): Promise<Result<StoredTicketDraft, AppError>>;
  get(tx: Tx, workspaceId: string, id: string): Promise<Result<StoredTicketDraft | null, AppError>>;
  list(
    tx: Tx,
    workspaceId: string,
    page: TicketDraftListPage,
  ): Promise<Result<readonly StoredTicketDraft[], AppError>>;
  update(
    tx: Tx,
    workspaceId: string,
    id: string,
    patch: TicketDraftPatch,
  ): Promise<Result<StoredTicketDraft, AppError>>;
  listChildren(
    tx: Tx,
    workspaceId: string,
    parentDraftId: string,
  ): Promise<Result<readonly StoredTicketDraft[], AppError>>;
  saveTicketLink(
    tx: Tx,
    workspaceId: string,
    draftId: string,
    issueKey: string,
    specVersion: number,
  ): Promise<Result<void, AppError>>;
  getTicketLink(
    tx: Tx,
    workspaceId: string,
    draftId: string,
  ): Promise<Result<{ readonly issueKey: string } | null, AppError>>;
}

export interface FlavourSource {
  listRegistry(): Promise<Result<readonly TicketFlavour[], AppError>>;
  resolve(key: string, version: string): Promise<Result<ResolvedFlavour, AppError>>;
  resolveLatest(key: string): Promise<Result<ResolvedFlavour, AppError>>;
  listFlavours(activeProfile: string): Promise<Result<FlavourListResponse, AppError>>;
}

/** Cached field map lookup; resolves to null when the provider has no map for the container and kind. */
export interface FieldMapLookup {
  get(container: string, kind: string): Promise<Result<TicketFieldMap | null, AppError>>;
}

export interface TicketRenderer {
  render(input: TicketRenderInput): Promise<Result<TicketRenderOutput, AppError>>;
}

export interface UnitClassificationLookup {
  classify(ref: string): Promise<Result<Classification, AppError>>;
}

export type TicketStudioPorts = {
  readonly drafts: TicketDraftRepository;
  readonly flavours: FlavourSource;
  readonly fieldMaps: FieldMapLookup;
  readonly renderer: TicketRenderer;
  readonly units: UnitClassificationLookup;
};

export type StudioPreview = Omit<TicketPreviewResponse, 'placementPlan' | 'iterationOptions' | 'citations'> &
  Partial<Pick<TicketPreviewResponse, 'placementPlan' | 'citations'>>;

export type StudioValidationReport = TicketValidationResponse;

export type TicketDraftView = TicketDraftResponse;
