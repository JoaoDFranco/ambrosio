// SPDX-License-Identifier: Apache-2.0
// Outbound ports for agent package import, export, catalogues and bag handoff.

import type { ApprovalGate, Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { AppError, Page, Result } from '@ambrosio/kernel';
import type { AgentPermissions, CatalogueKind, KnowledgeReference } from '@ambrosio/schemas';

import type {
  AgentInstall,
  AgentPackage,
  AgentPackageFile,
  AgentVersionDiff,
} from '@ambrosio/domain-blueprints';
import type { EvalCase, EvalRunRecord } from '@ambrosio/domain-blueprints';
import type { ImportedTree, ImportSource } from '@ambrosio/domain-blueprints';
import type {
  PermissionGrant,
  PermissionPolicy,
  PermissionRequest,
} from '@ambrosio/domain-blueprints';

export type ExportMode = 'skill' | 'skill+team' | 'skill+public';

export type ImportAgentSource =
  | { readonly kind: 'folder'; readonly path: string }
  | {
      readonly kind: 'archive';
      readonly path: string;
      readonly sha256: string;
      readonly signature?: string;
    }
  | { readonly kind: 'git'; readonly url: string; readonly commit: string }
  | {
      readonly kind: 'catalogue';
      readonly catalogueId: string;
      readonly key: string;
      readonly version: string;
    };

export type AgentListItem = {
  readonly key: string;
  readonly version: string;
  readonly description: string;
  readonly trust: string;
};

export type AgentListQuery = {
  readonly cursor?: string;
  readonly limit?: number;
};

export type StoredAgentInstallRow = {
  readonly id: string;
  readonly agentKey: string;
  readonly version: string;
  readonly source: 'local' | 'git' | 'catalogue';
  readonly sourceRef: string;
  readonly contentHash: string;
  readonly status: AgentInstall['status'];
  readonly scriptsTrusted: boolean;
  readonly permissionsGranted: AgentPermissions;
  readonly pinned: boolean;
  readonly installedAt: string;
};

export type AgentDetail = {
  readonly key: string;
  readonly version: string;
  readonly manifest: AgentPackage['manifest'];
  readonly trust: AgentInstall['status'];
  readonly pinned: boolean;
  readonly scriptsTrusted: boolean;
  readonly permissionsGranted: AgentPermissions;
  readonly contentHash: string;
};

export type ImportStaticFinding = {
  readonly kind:
    'hidden_directive' | 'remote_fetch' | 'agent_directed' | 'network_target' | 'script';
  readonly detail: string;
};

export type PreparedImport = {
  readonly tree: ImportedTree;
  readonly domainSource: ImportSource;
  readonly format: 'ambrosio-package' | 'draft';
};

export type ImportAgentResult = {
  readonly status: 'trial';
  readonly manifest: AgentPackage['manifest'];
  readonly permissionDiff: {
    readonly requested: readonly string[];
    readonly granted: readonly string[];
    readonly denied: readonly string[];
  };
  readonly scripts: readonly string[];
  readonly scriptsTrusted: false;
  readonly findings: readonly ImportStaticFinding[];
  readonly updateDiff?: AgentVersionDiff;
};

export type ExportArtifact = {
  readonly path: string;
  readonly contentHash: string;
  readonly tree: ImportedTree;
};

export type BagImportReference = {
  readonly reference: KnowledgeReference;
  readonly initialStatus: 'candidate' | 'active';
};

export type CatalogueRow = {
  readonly id: string;
  readonly name: string;
  readonly kind: CatalogueKind;
  readonly url: string;
  readonly pinnedRef: string | null;
  readonly lastSyncedAt: string | null;
  readonly updatedAt: string;
};

export type RegisterCatalogueInput = {
  readonly name: string;
  readonly kind: CatalogueKind;
  readonly url: string;
  /**
   * Immutable pin for the catalogue: a 40-character commit or a content hash. A branch or tag
   * name is rejected. When omitted the catalogue is stored unpinned and sync refuses to read it
   * until a pin is recorded.
   */
  readonly pinnedRef?: string;
};

export type CatalogueSyncEntry = {
  readonly agentKey: string;
  readonly version: string;
  readonly status: 'available';
};

export interface AgentInstallRepository {
  list(tx: Tx, query: AgentListQuery): Promise<Result<Page<AgentListItem>, AppError>>;
  /**
   * Returns the row for an exact version. Without a version it returns the pinned version when
   * one is pinned, otherwise the most recently installed version. Returns null when the agent is
   * not installed.
   */
  get(
    tx: Tx,
    agentKey: string,
    version?: string,
  ): Promise<Result<StoredAgentInstallRow | null, AppError>>;
  listVersions(
    tx: Tx,
    agentKey: string,
  ): Promise<Result<readonly StoredAgentInstallRow[], AppError>>;
  insert(tx: Tx, row: StoredAgentInstallRow): Promise<Result<void, AppError>>;
  updateTrustState(
    tx: Tx,
    agentKey: string,
    version: string,
    patch: {
      readonly status?: AgentInstall['status'];
      readonly scriptsTrusted?: boolean;
    },
  ): Promise<Result<void, AppError>>;
  setPinnedVersion(tx: Tx, agentKey: string, version: string): Promise<Result<void, AppError>>;
}

export interface CatalogueRepository {
  list(tx: Tx, query: AgentListQuery): Promise<Result<Page<CatalogueRow>, AppError>>;
  get(tx: Tx, id: string): Promise<Result<CatalogueRow | null, AppError>>;
  insert(tx: Tx, row: CatalogueRow): Promise<Result<void, AppError>>;
  updateSync(
    tx: Tx,
    id: string,
    patch: { readonly lastSyncedAt: string },
  ): Promise<Result<void, AppError>>;
}

export interface AgentPackageReader {
  prepareImport(
    ctx: UseCaseContext,
    source: ImportAgentSource,
  ): Promise<Result<PreparedImport, AppError>>;
  loadPackageFiles(
    ctx: UseCaseContext,
    agentKey: string,
    version: string,
  ): Promise<Result<readonly AgentPackageFile[], AppError>>;
  /**
   * Returns the promotion eval runs recorded for one agent package version. Results are keyed by
   * the agent key and package version, not by the key of the blueprint the package wraps.
   */
  promotionEvals(
    ctx: UseCaseContext,
    agentKey: string,
    agentVersion: string,
  ): Promise<
    Result<
      {
        readonly emptyBagRun: EvalRunRecord;
        readonly starterBagRun: EvalRunRecord;
        readonly cases: readonly EvalCase[];
      },
      AppError
    >
  >;
  listBagReferences(
    ctx: UseCaseContext,
    agentKey: string,
    version: string,
  ): Promise<Result<readonly KnowledgeReference[], AppError>>;
  scanPackage(tree: ImportedTree): Promise<Result<readonly ImportStaticFinding[], AppError>>;
}

export interface AgentPackageWriter {
  writeExport(
    ctx: UseCaseContext,
    agentKey: string,
    mode: ExportMode,
    tree: ImportedTree,
  ): Promise<Result<ExportArtifact, AppError>>;
  writeProposePr(
    ctx: UseCaseContext,
    input: {
      readonly agentKey: string;
      readonly cardMarkdown: string;
      readonly packageTree: ImportedTree;
    },
  ): Promise<Result<{ readonly payloadHash: string; readonly catalogueUrl: string }, AppError>>;
}

export interface RedactionGate {
  /**
   * Fails when the text contains a secret or cannot be scanned. The import service reports a
   * finding as `forbidden`; any other failure is returned unchanged and still blocks the import.
   */
  scanSecrets(text: string): Promise<Result<void, AppError>>;
  allowExport(text: string, visibility: 'team' | 'public'): Promise<Result<void, AppError>>;
  resolvePointers(
    pointers: KnowledgeReference['pointers'],
    visibility: 'team' | 'public',
  ): Promise<Result<KnowledgeReference['pointers'], AppError>>;
}

export type CatalogueProposePayload = {
  readonly agentKey: string;
  readonly payloadHash: string;
};

/**
 * Verifies the detached signature of an archive import against its content hash. Kept apart from
 * the package reader so signature trust roots can be configured and replaced independently.
 */
export interface ArchiveSignatureVerifier {
  verifyArchiveSignature(
    ctx: UseCaseContext,
    input: { readonly contentHash: string; readonly signature: string },
  ): Promise<Result<void, AppError>>;
}

export interface CataloguePublisher {
  draftProposal(
    ctx: UseCaseContext,
    input: {
      readonly catalogueUrl: string;
      readonly payloadHash: string;
      readonly body: string;
    },
  ): Promise<Result<{ readonly drafted: boolean }, AppError>>;
}

export interface CatalogueReader {
  readAtRef(
    ctx: UseCaseContext,
    url: string,
    pinnedRef: string,
  ): Promise<Result<readonly CatalogueSyncEntry[], AppError>>;
}

export interface BagImportSink {
  enqueue(tx: Tx, references: readonly BagImportReference[]): Promise<Result<void, AppError>>;
}

export interface PermissionPolicySource {
  lockedPolicy(ctx: UseCaseContext): Promise<Result<PermissionPolicy, AppError>>;
  allowlists(ctx: UseCaseContext): Promise<Result<PermissionPolicy, AppError>>;
}

/** Ports required by agent package and catalogue application services. */
export type AgentPorts = {
  readonly installs: AgentInstallRepository;
  readonly catalogues: CatalogueRepository;
  readonly packages: AgentPackageReader;
  readonly writer: AgentPackageWriter;
  readonly redaction: RedactionGate;
  readonly publisher: CataloguePublisher;
  readonly catalogueReader: CatalogueReader;
  readonly bagImport: BagImportSink;
  readonly approvals: ApprovalGate;
  readonly policy: PermissionPolicySource;
  /** Extra port beyond the package and catalogue ports: verifies signed archive imports. */
  readonly archiveVerifier: ArchiveSignatureVerifier;
};

export type { PermissionGrant, PermissionPolicy, PermissionRequest };
