// SPDX-License-Identifier: Apache-2.0
// In-memory fakes for agent package and catalogue ports.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  PAYLOAD_HASH_PREFIX,
  appError,
  hashPayload,
  type AppError,
  type Page,
  type Result,
  err,
  ok,
} from '@ambrosio/kernel';
import type { KnowledgeReference } from '@ambrosio/schemas';

import { computeAgentPackageContentHash } from '@ambrosio/domain-blueprints';
import type { EvalCase, EvalRunRecord } from '@ambrosio/domain-blueprints';
import type { ImportedTree, ImportSource } from '@ambrosio/domain-blueprints';
import type { PermissionPolicy } from '@ambrosio/domain-blueprints';

import type {
  ArchiveSignatureVerifier,
  ImportStaticFinding,
  AgentInstallRepository,
  AgentListItem,
  AgentListQuery,
  AgentPackageReader,
  AgentPackageWriter,
  AgentPorts,
  BagImportReference,
  BagImportSink,
  CataloguePublisher,
  CatalogueReader,
  CatalogueRepository,
  CatalogueRow,
  CatalogueSyncEntry,
  ExportArtifact,
  ExportMode,
  ImportAgentSource,
  PermissionPolicySource,
  PreparedImport,
  RedactionGate,
  StoredAgentInstallRow,
} from '../ports/agents.js';

const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/;

export class InMemoryAgentInstallRepository implements AgentInstallRepository {
  private readonly rows = new Map<string, StoredAgentInstallRow>();

  private keyOf(agentKey: string, version: string): string {
    return `${agentKey}@${version}`;
  }

  seed(row: StoredAgentInstallRow): void {
    this.rows.set(this.keyOf(row.agentKey, row.version), row);
  }

  all(): readonly StoredAgentInstallRow[] {
    return [...this.rows.values()];
  }

  async list(tx: Tx, query: AgentListQuery): Promise<Result<Page<AgentListItem>, AppError>> {
    void tx;
    const sorted = [...this.rows.values()].sort((left, right) =>
      left.agentKey.localeCompare(right.agentKey),
    );
    const items: AgentListItem[] = sorted.map((row) =>
      Object.freeze({
        key: row.agentKey,
        version: row.version,
        description: row.agentKey,
        trust: row.status,
      }),
    );
    const limit = query.limit ?? items.length;
    return await Promise.resolve(ok({ items: items.slice(0, limit), nextCursor: null }));
  }

  async get(
    tx: Tx,
    agentKey: string,
    version?: string,
  ): Promise<Result<StoredAgentInstallRow | null, AppError>> {
    void tx;
    if (version !== undefined) {
      return await Promise.resolve(ok(this.rows.get(this.keyOf(agentKey, version)) ?? null));
    }
    const versions = [...this.rows.values()].filter((row) => row.agentKey === agentKey);
    const pinned = versions.find((row) => row.pinned);
    if (pinned !== undefined) {
      return await Promise.resolve(ok(pinned));
    }
    const latest = versions.sort((left, right) =>
      right.installedAt.localeCompare(left.installedAt),
    )[0];
    return await Promise.resolve(ok(latest ?? null));
  }

  async listVersions(
    tx: Tx,
    agentKey: string,
  ): Promise<Result<readonly StoredAgentInstallRow[], AppError>> {
    void tx;
    return await Promise.resolve(
      ok(
        Object.freeze(
          [...this.rows.values()]
            .filter((row) => row.agentKey === agentKey)
            .sort((left, right) => left.version.localeCompare(right.version)),
        ),
      ),
    );
  }

  async insert(tx: Tx, row: StoredAgentInstallRow): Promise<Result<void, AppError>> {
    void tx;
    const key = this.keyOf(row.agentKey, row.version);
    if (this.rows.has(key)) {
      return await Promise.resolve(err(appError('conflict', 'agent version already installed')));
    }
    this.rows.set(key, row);
    return await Promise.resolve(ok(undefined));
  }

  async updateTrustState(
    tx: Tx,
    agentKey: string,
    version: string,
    patch: { readonly status?: StoredAgentInstallRow['status']; readonly scriptsTrusted?: boolean },
  ): Promise<Result<void, AppError>> {
    void tx;
    const current = this.rows.get(this.keyOf(agentKey, version));
    if (current === undefined) {
      return await Promise.resolve(err(appError('not_found', 'agent version not found')));
    }
    this.rows.set(this.keyOf(agentKey, version), {
      ...current,
      status: patch.status ?? current.status,
      scriptsTrusted: patch.scriptsTrusted ?? current.scriptsTrusted,
    });
    return await Promise.resolve(ok(undefined));
  }

  async setPinnedVersion(
    tx: Tx,
    agentKey: string,
    version: string,
  ): Promise<Result<void, AppError>> {
    void tx;
    const target = this.rows.get(this.keyOf(agentKey, version));
    if (target === undefined) {
      return await Promise.resolve(err(appError('not_found', 'agent version not found')));
    }
    for (const row of this.rows.values()) {
      if (row.agentKey !== agentKey) {
        continue;
      }
      this.rows.set(this.keyOf(row.agentKey, row.version), {
        ...row,
        pinned: row.version === version,
      });
    }
    return await Promise.resolve(ok(undefined));
  }
}

export class InMemoryCatalogueRepository implements CatalogueRepository {
  private readonly rows = new Map<string, CatalogueRow>();

  seed(row: CatalogueRow): void {
    this.rows.set(row.id, row);
  }

  async list(tx: Tx, query: AgentListQuery): Promise<Result<Page<CatalogueRow>, AppError>> {
    void tx;
    void query;
    const items = [...this.rows.values()];
    return await Promise.resolve(ok({ items, nextCursor: null }));
  }

  async get(tx: Tx, id: string): Promise<Result<CatalogueRow | null, AppError>> {
    void tx;
    return await Promise.resolve(ok(this.rows.get(id) ?? null));
  }

  async insert(tx: Tx, row: CatalogueRow): Promise<Result<void, AppError>> {
    void tx;
    this.rows.set(row.id, row);
    return await Promise.resolve(ok(undefined));
  }

  async updateSync(
    tx: Tx,
    id: string,
    patch: { readonly lastSyncedAt: string },
  ): Promise<Result<void, AppError>> {
    void tx;
    const row = this.rows.get(id);
    if (row === undefined) {
      return await Promise.resolve(err(appError('not_found', 'catalogue not found')));
    }
    this.rows.set(id, { ...row, lastSyncedAt: patch.lastSyncedAt, updatedAt: patch.lastSyncedAt });
    return await Promise.resolve(ok(undefined));
  }
}

type RegisteredPackage = {
  readonly files: readonly { readonly path: string; readonly content: string }[];
  readonly refs: readonly KnowledgeReference[];
  readonly promotion: {
    readonly emptyBagRun: EvalRunRecord;
    readonly starterBagRun: EvalRunRecord;
    readonly cases: readonly EvalCase[];
  };
};

export class InMemoryAgentPackageStore implements AgentPackageReader, AgentPackageWriter {
  private readonly imports = new Map<string, ImportedTree>();
  private readonly registered = new Map<string, RegisteredPackage>();
  lastExportTree: ImportedTree | null = null;

  registerImport(key: string, tree: ImportedTree): void {
    this.imports.set(key, tree);
  }

  registerInstalled(
    agentKey: string,
    files: readonly { readonly path: string; readonly content: string }[],
    overrides: Partial<RegisteredPackage> = {},
  ): void {
    this.registered.set(agentKey, {
      files,
      refs: overrides.refs ?? [],
      promotion: overrides.promotion ?? {
        emptyBagRun: passingRun(),
        starterBagRun: passingRun(),
        cases: [baseCase()],
      },
    });
  }

  async prepareImport(
    _ctx: UseCaseContext,
    source: ImportAgentSource,
  ): Promise<Result<PreparedImport, AppError>> {
    if (source.kind === 'git' && !GIT_SHA_PATTERN.test(source.commit)) {
      return await Promise.resolve(
        err(appError('validation_failed', 'git import requires a 40-character commit')),
      );
    }
    if (source.kind === 'archive') {
      const tree = this.imports.get(source.path);
      if (tree === undefined) {
        return await Promise.resolve(err(appError('not_found', 'archive not found')));
      }
      return await Promise.resolve(
        ok({
          tree,
          domainSource: { kind: 'local', contentHash: source.sha256 },
          format: 'ambrosio-package',
        }),
      );
    }
    const treeKey =
      source.kind === 'folder'
        ? source.path
        : source.kind === 'git'
          ? source.url
          : `${source.catalogueId}:${source.key}`;
    const tree = this.imports.get(treeKey);
    if (tree === undefined) {
      return await Promise.resolve(err(appError('not_found', 'import source not found')));
    }
    const domainSource: ImportSource =
      source.kind === 'git'
        ? { kind: 'git', url: source.url, commit: source.commit }
        : source.kind === 'catalogue'
          ? { kind: 'catalogue', commit: gitShaFromCatalogue(source.version) }
          : { kind: 'local', contentHash: pinnedHash(tree) };
    return await Promise.resolve(ok({ tree, domainSource, format: 'ambrosio-package' }));
  }

  async loadPackageFiles(
    _ctx: UseCaseContext,
    agentKey: string,
    version: string,
  ): Promise<Result<readonly { readonly path: string; readonly content: string }[], AppError>> {
    void _ctx;
    void version;
    const row = this.registered.get(agentKey);
    if (row === undefined) {
      return await Promise.resolve(err(appError('not_found', 'package files missing')));
    }
    return await Promise.resolve(ok(row.files));
  }

  async promotionEvals(
    _ctx: UseCaseContext,
    agentKey: string,
    version: string,
  ): Promise<Result<RegisteredPackage['promotion'], AppError>> {
    void _ctx;
    void version;
    const row = this.registered.get(agentKey);
    if (row === undefined) {
      return await Promise.resolve(err(appError('not_found', 'promotion evals missing')));
    }
    return await Promise.resolve(ok(row.promotion));
  }

  async listBagReferences(
    _ctx: UseCaseContext,
    agentKey: string,
    version: string,
  ): Promise<Result<readonly KnowledgeReference[], AppError>> {
    void _ctx;
    void version;
    const row = this.registered.get(agentKey);
    return await Promise.resolve(ok(row?.refs ?? []));
  }

  async scanPackage(tree: ImportedTree): Promise<Result<readonly ImportStaticFinding[], AppError>> {
    void tree;
    return await Promise.resolve(ok([]));
  }

  async writeExport(
    _ctx: UseCaseContext,
    _agentKey: string,
    mode: ExportMode,
    tree: ImportedTree,
  ): Promise<Result<ExportArtifact, AppError>> {
    void mode;
    const files = Object.entries(tree).map(([path, file]) => ({ path, content: file.content }));
    const manifest = files.find((file) => file.path === 'agent.yaml');
    if (manifest === undefined) {
      return await Promise.resolve(
        err(appError('validation_failed', 'export tree missing agent.yaml')),
      );
    }
    const hash = computeAgentPackageContentHash(JSON.parse(manifest.content), files);
    if (!hash.ok) {
      return hash;
    }
    this.lastExportTree = tree;
    return await Promise.resolve(
      ok({
        path: '/tmp/export',
        contentHash: hash.value,
        tree,
      }),
    );
  }

  async writeProposePr(
    _ctx: UseCaseContext,
    input: {
      readonly agentKey: string;
      readonly cardMarkdown: string;
      readonly packageTree: ImportedTree;
    },
  ): Promise<Result<{ readonly payloadHash: string; readonly catalogueUrl: string }, AppError>> {
    return await Promise.resolve(
      ok({
        payloadHash: hashPayload({
          markdown: input.cardMarkdown,
          key: input.agentKey,
          tree: input.packageTree,
        }),
        catalogueUrl: 'https://example.com/catalogue.git',
      }),
    );
  }
}

export class PermissiveRedactionGate implements RedactionGate {
  async scanSecrets(text: string): Promise<Result<void, AppError>> {
    void text;
    return await Promise.resolve(ok(undefined));
  }

  async allowExport(text: string, visibility: 'team' | 'public'): Promise<Result<void, AppError>> {
    void text;
    void visibility;
    return await Promise.resolve(ok(undefined));
  }

  async resolvePointers<T>(pointers: T): Promise<Result<T, AppError>> {
    return await Promise.resolve(ok(pointers));
  }
}

export class DenySecretsRedactionGate implements RedactionGate {
  async scanSecrets(text: string): Promise<Result<void, AppError>> {
    if (text.includes('SUPER_SECRET')) {
      return await Promise.resolve(err(appError('forbidden', 'secret pattern found in import')));
    }
    return await Promise.resolve(ok(undefined));
  }

  async allowExport(text: string, visibility: 'team' | 'public'): Promise<Result<void, AppError>> {
    void text;
    void visibility;
    return await Promise.resolve(ok(undefined));
  }

  async resolvePointers<T>(pointers: T): Promise<Result<T, AppError>> {
    return await Promise.resolve(ok(pointers));
  }
}

export class StaticPermissionPolicySource implements PermissionPolicySource {
  private readonly locked: PermissionPolicy;
  private readonly allow: PermissionPolicy;

  constructor(locked: PermissionPolicy, allow: PermissionPolicy) {
    this.locked = locked;
    this.allow = allow;
  }

  async lockedPolicy(ctx: UseCaseContext): Promise<Result<PermissionPolicy, AppError>> {
    void ctx;
    return await Promise.resolve(ok(this.locked));
  }

  async allowlists(ctx: UseCaseContext): Promise<Result<PermissionPolicy, AppError>> {
    void ctx;
    return await Promise.resolve(ok(this.allow));
  }
}

export class RecordingBagImportSink implements BagImportSink {
  readonly queued: BagImportReference[] = [];

  async enqueue(
    _tx: Tx,
    references: readonly BagImportReference[],
  ): Promise<Result<void, AppError>> {
    this.queued.push(...references);
    return await Promise.resolve(ok(undefined));
  }
}

export class ScriptedCatalogueReader implements CatalogueReader {
  readonly calls: Array<{ readonly url: string; readonly pinnedRef: string }> = [];
  private readonly entries: readonly CatalogueSyncEntry[];

  constructor(entries: readonly CatalogueSyncEntry[] = []) {
    this.entries = entries;
  }

  async readAtRef(
    _ctx: UseCaseContext,
    url: string,
    pinnedRef: string,
  ): Promise<Result<readonly CatalogueSyncEntry[], AppError>> {
    this.calls.push({ url, pinnedRef });
    return await Promise.resolve(ok(this.entries));
  }
}

export class RecordingCataloguePublisher implements CataloguePublisher {
  drafted = false;
  lastPayloadHash: string | null = null;

  async draftProposal(
    ctx: UseCaseContext,
    input: { readonly catalogueUrl: string; readonly payloadHash: string; readonly body: string },
  ): Promise<Result<{ readonly drafted: boolean }, AppError>> {
    void ctx;
    this.lastPayloadHash = input.payloadHash;
    this.drafted = true;
    return await Promise.resolve(ok({ drafted: true }));
  }
}

export class PermissiveArchiveSignatureVerifier implements ArchiveSignatureVerifier {
  async verifyArchiveSignature(
    _ctx: UseCaseContext,
    input: { readonly contentHash: string; readonly signature: string },
  ): Promise<Result<void, AppError>> {
    void _ctx;
    void input;
    return await Promise.resolve(ok(undefined));
  }
}

export class StrictArchiveSignatureVerifier implements ArchiveSignatureVerifier {
  readonly validSignatures: ReadonlySet<string>;

  constructor(validSignatures: ReadonlySet<string>) {
    this.validSignatures = validSignatures;
  }

  async verifyArchiveSignature(
    _ctx: UseCaseContext,
    input: { readonly contentHash: string; readonly signature: string },
  ): Promise<Result<void, AppError>> {
    void _ctx;
    void input.contentHash;
    if (this.validSignatures.has(input.signature)) {
      return await Promise.resolve(ok(undefined));
    }
    return await Promise.resolve(
      err(appError('validation_failed', 'archive signature is invalid')),
    );
  }
}

export class RestrictiveExportRedactionGate implements RedactionGate {
  async scanSecrets(text: string): Promise<Result<void, AppError>> {
    void text;
    return await Promise.resolve(ok(undefined));
  }

  async allowExport(text: string, visibility: 'team' | 'public'): Promise<Result<void, AppError>> {
    void visibility;
    if (text.includes('RESTRICTED_EXPORT')) {
      return await Promise.resolve(err(appError('forbidden', 'reference is not exportable')));
    }
    return await Promise.resolve(ok(undefined));
  }

  async resolvePointers<T>(pointers: T): Promise<Result<T, AppError>> {
    return await Promise.resolve(ok(pointers));
  }
}

export function restrictivePermissionPolicy(): PermissionPolicy {
  return {
    shell: { allow: ['rg'], deny: [] },
    mcp: [],
    network: false,
    scripts: [],
  };
}

export function passingRun(): EvalRunRecord {
  return Object.freeze({
    cases: Object.freeze([]),
    summary: Object.freeze({
      total: 1,
      passedCases: 1,
      failedCases: 0,
      score: 1,
    }),
  });
}

export function failingRun(): EvalRunRecord {
  return Object.freeze({
    cases: Object.freeze([]),
    summary: Object.freeze({
      total: 1,
      passedCases: 0,
      failedCases: 1,
      score: 0.5,
    }),
  });
}

export function baseCase(): EvalCase {
  return Object.freeze({
    id: 'case-1',
    blueprintKey: 'importable-reviewer',
    inputRef: 'input-1',
    expected: Object.freeze({ ok: true }),
    graders: Object.freeze([]),
    origin: 'seeded',
  });
}

function gitShaFromCatalogue(version: string): string {
  return version.padEnd(40, 'a').slice(0, 40);
}

function pinnedHash(tree: ImportedTree): string {
  const manifest = tree['agent.yaml'];
  if (manifest === undefined) {
    return `${PAYLOAD_HASH_PREFIX}${'0'.repeat(64)}`;
  }
  try {
    const parsed = JSON.parse(manifest.content) as {
      readonly metadata?: { readonly contentHash?: string };
    };
    return parsed.metadata?.contentHash ?? `${PAYLOAD_HASH_PREFIX}${'0'.repeat(64)}`;
  } catch {
    return `${PAYLOAD_HASH_PREFIX}${'0'.repeat(64)}`;
  }
}

export type AgentTestPorts = AgentPorts;
