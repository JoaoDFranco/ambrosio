// SPDX-License-Identifier: Apache-2.0
// Agent package import, export, trust, pin and catalogue proposals.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  clampLimit,
  createEvent,
  appError,
  type AppError,
  type Page,
  type Result,
  err,
  ok,
} from '@ambrosio/kernel';
import {
  BlueprintManifest,
  isToggleModeOn,
  parseJson,
  type KnowledgeReference,
} from '@ambrosio/schemas';

import type { AgentInstall } from '@ambrosio/domain-blueprints';
import {
  computeAgentPackageContentHash,
  diffVersions,
  validateAgentPackage,
  type AgentPackage,
} from '@ambrosio/domain-blueprints';
import { evaluatePromotion } from '@ambrosio/domain-blueprints';
import {
  mapImportToPackage,
  type ImportedTree,
  type ImportSource,
} from '@ambrosio/domain-blueprints';
import {
  computePermissionGrant,
  permissionRequestFromManifest,
} from '@ambrosio/domain-blueprints';
import {
  buildRosterCard,
  renderRosterCard,
  type RosterCardStats,
} from '@ambrosio/domain-blueprints';
import { trustVersion } from '@ambrosio/domain-blueprints';

import type {
  AgentDetail,
  AgentListItem,
  AgentListQuery,
  AgentPorts,
  ExportMode,
  ImportAgentResult,
  ImportAgentSource,
} from './ports/agents.js';

export type { ExportMode, AgentPorts } from './ports/agents.js';

const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/;

const DEFAULT_ROSTER_STATS: RosterCardStats = Object.freeze({
  lane: 'interactive',
  modelClass: 'reviewer',
  evalScore: 1,
  trackRecord: Object.freeze({ planned: 0, kept: 0, removedByMe: 0 }),
  bagSummary: Object.freeze({ size: 0, freshness: 'unknown', mainScopes: Object.freeze([]) }),
});

function permissionDiffForUi(
  grant: ReturnType<typeof computePermissionGrant>,
): ImportAgentResult['permissionDiff'] {
  const deniedStrings = grant.denied.map((entry) => `${entry.category}:${entry.value}`);
  const requested = [
    ...grant.diff.shell.requested,
    ...grant.diff.mcp.requested.map((value) => `mcp:${value}`),
    ...(grant.diff.network.requested.includes('true') ? (['network'] as const) : []),
    ...grant.diff.scripts.requested.map((value) => `script:${value}`),
  ];
  const granted = [
    ...grant.diff.shell.granted,
    ...grant.diff.mcp.granted.map((value) => `mcp:${value}`),
    ...(grant.diff.network.granted.includes('true') ? (['network'] as const) : []),
    ...grant.diff.scripts.granted.map((value) => `script:${value}`),
  ];
  return Object.freeze({ requested, granted, denied: deniedStrings });
}

function toImportedTree(
  files: readonly { readonly path: string; readonly content: string }[],
): ImportedTree {
  const tree: Record<string, { readonly content: string }> = {};
  for (const file of files) {
    tree[file.path] = { content: file.content };
  }
  return tree;
}

function domainInstallFromRow(
  row: {
    readonly agentKey: string;
    readonly version: string;
    readonly status: AgentInstall['status'];
    readonly scriptsTrusted: boolean;
    readonly pinned: boolean;
  },
  pkg: AgentPackage,
): AgentInstall {
  return Object.freeze({
    agentKey: row.agentKey,
    version: row.version,
    status: row.status,
    pinned: row.pinned,
    scriptsTrusted: row.scriptsTrusted,
    versionHistory: Object.freeze([]),
    package: pkg,
  });
}

/** Resolves the immutable pin recorded for an import: a commit or a content hash. */
function sourceRefFromImport(domainSource: ImportSource): Result<string, AppError> {
  const pin =
    domainSource.kind === 'git'
      ? domainSource.commit
      : domainSource.kind === 'catalogue'
        ? (domainSource.commit ?? domainSource.contentHash)
        : domainSource.contentHash;
  if (pin === undefined || pin.length === 0) {
    return err(appError('validation_failed', 'import source did not resolve to a commit or hash'));
  }
  return ok(pin);
}

function secretFindingError(error: AppError): AppError {
  if (error.code === 'forbidden' || error.code === 'validation_failed') {
    return appError('forbidden', 'import content contains a secret');
  }
  return error;
}

function dbSourceKind(source: ImportAgentSource): 'local' | 'git' | 'catalogue' {
  if (source.kind === 'git') {
    return 'git';
  }
  if (source.kind === 'catalogue') {
    return 'catalogue';
  }
  return 'local';
}

function referencesForExport(references: readonly KnowledgeReference[], mode: ExportMode) {
  if (mode === 'skill') {
    return [];
  }
  const layer = mode === 'skill+team' ? 'team' : 'public';
  return references.filter((reference) => {
    if (reference.layer === 'personal' || reference.layer !== layer) {
      return false;
    }
    if (mode === 'skill+public' && reference.source.kind === 'merged_code') {
      return false;
    }
    return true;
  });
}

function blueprintManifestFromFiles(
  files: readonly { readonly path: string; readonly content: string }[],
  blueprintPath: string,
): Result<BlueprintManifest, AppError> {
  const blueprint = files.find((file) => file.path === blueprintPath);
  if (blueprint === undefined) {
    return err(appError('validation_failed', 'blueprint path missing from package files'));
  }
  return parseJson(BlueprintManifest, blueprint.content);
}

function storedAgentPackageFromFiles(
  files: readonly { readonly path: string; readonly content: string }[],
): Result<AgentPackage, AppError> {
  const agentYaml = files.find((file) => file.path === 'agent.yaml');
  if (agentYaml === undefined) {
    return err(appError('validation_failed', 'stored agent is missing agent.yaml'));
  }
  let manifestRaw: unknown;
  try {
    manifestRaw = JSON.parse(agentYaml.content);
  } catch {
    return err(appError('validation_failed', 'stored agent manifest is not JSON'));
  }
  return validateAgentPackage(manifestRaw, files);
}

function bagJsonlPath(mode: ExportMode): string | null {
  if (mode === 'skill+team') {
    return 'bag/team.jsonl';
  }
  if (mode === 'skill+public') {
    return 'bag/public.jsonl';
  }
  return null;
}

function exportReferenceLine(reference: KnowledgeReference): string {
  return JSON.stringify(reference);
}

class RollbackSignal extends Error {
  readonly failure: AppError;

  constructor(failure: AppError) {
    super(failure.message);
    this.failure = failure;
  }
}

/**
 * Runs a write transaction that returns a Result. A failed Result rolls the whole transaction
 * back, so a consumed approval, a state change and its event are committed together or not at all.
 */
async function runAtomic<T>(
  uow: AppDeps['uow'],
  fn: (tx: Tx) => Promise<Result<T, AppError>>,
): Promise<Result<T, AppError>> {
  try {
    return await uow.run(async (tx) => {
      const outcome = await fn(tx);
      if (!outcome.ok) {
        throw new RollbackSignal(outcome.error);
      }
      return outcome;
    });
  } catch (error) {
    if (error instanceof RollbackSignal) {
      return err(error.failure);
    }
    throw error;
  }
}

export class AgentPackageService {
  private readonly deps: AppDeps;
  private readonly ports: AgentPorts;

  constructor(deps: AppDeps, ports: AgentPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async list(
    ctx: UseCaseContext,
    page: AgentListQuery,
  ): Promise<Result<Page<AgentListItem>, AppError>> {
    void ctx;
    const limit = clampLimit(page.limit);
    return this.deps.uow.read((tx) => this.ports.installs.list(tx, { ...page, limit }));
  }

  async get(
    ctx: UseCaseContext,
    key: string,
    version?: string,
  ): Promise<Result<AgentDetail, AppError>> {
    return this.deps.uow.read((tx) => this.loadDetail(tx, ctx, key, version));
  }

  async importAgent(
    ctx: UseCaseContext,
    source: ImportAgentSource,
  ): Promise<Result<ImportAgentResult, AppError>> {
    if (this.deps.toggles.mode('agents.import') === 'off') {
      return err(appError('toggle_off', 'agent import is disabled'));
    }

    if (source.kind === 'git' && !GIT_SHA_PATTERN.test(source.commit)) {
      return err(appError('validation_failed', 'git import requires a 40-character commit'));
    }

    const prepared = await this.ports.packages.prepareImport(ctx, source);
    if (!prepared.ok) {
      return prepared;
    }

    const mapped = mapImportToPackage(prepared.value.tree, prepared.value.domainSource);
    if (!mapped.ok) {
      return mapped;
    }

    if (source.kind === 'archive') {
      const computed = computeAgentPackageContentHash(
        mapped.value.package.manifest,
        mapped.value.files,
      );
      if (!computed.ok) {
        return computed;
      }
      if (
        computed.value !== source.sha256 ||
        computed.value !== mapped.value.package.manifest.metadata.contentHash
      ) {
        return err(appError('validation_failed', 'archive sha256 does not match package content'));
      }
      if (source.signature !== undefined) {
        const verified = await this.ports.archiveVerifier.verifyArchiveSignature(ctx, {
          contentHash: computed.value,
          signature: source.signature,
        });
        if (!verified.ok) {
          return verified;
        }
      }
    }

    const files = mapped.value.files;
    const bodyText = files.map((file) => file.content).join('\n');
    const staticFindings = await this.ports.packages.scanPackage(prepared.value.tree);
    if (!staticFindings.ok) {
      return staticFindings;
    }
    const secret = await this.ports.redaction.scanSecrets(bodyText);
    if (!secret.ok) {
      return err(secretFindingError(secret.error));
    }

    const locked = await this.ports.policy.lockedPolicy(ctx);
    if (!locked.ok) {
      return locked;
    }
    const allowlists = await this.ports.policy.allowlists(ctx);
    if (!allowlists.ok) {
      return allowlists;
    }

    const permissions = mapped.value.package.manifest.spec.permissions;
    const grant = computePermissionGrant(
      permissionRequestFromManifest({
        shell: [...permissions.shell],
        mcp: [...permissions.mcp],
        network: permissions.network,
        scripts: [...permissions.scripts],
      }),
      locked.value,
      allowlists.value,
    );

    const key = mapped.value.package.manifest.metadata.key;
    const version = mapped.value.package.manifest.metadata.version;

    const sourceRef = sourceRefFromImport(prepared.value.domainSource);
    if (!sourceRef.ok) {
      return sourceRef;
    }

    return runAtomic(this.deps.uow, async (tx) => {
      const prior = await this.ports.installs.get(tx, key);
      if (!prior.ok) {
        return prior;
      }
      let updateDiff: ImportAgentResult['updateDiff'];
      if (prior.value !== null && prior.value.version !== version) {
        const priorFiles = await this.ports.packages.loadPackageFiles(
          ctx,
          key,
          prior.value.version,
        );
        if (!priorFiles.ok) {
          return priorFiles;
        }
        const priorValidated = storedAgentPackageFromFiles(priorFiles.value);
        if (!priorValidated.ok) {
          return priorValidated;
        }
        const priorBlueprint = blueprintManifestFromFiles(
          priorFiles.value,
          priorValidated.value.manifest.spec.blueprint,
        );
        const nextBlueprint = blueprintManifestFromFiles(
          files,
          mapped.value.package.manifest.spec.blueprint,
        );
        if (!priorBlueprint.ok) {
          return priorBlueprint;
        }
        if (!nextBlueprint.ok) {
          return nextBlueprint;
        }
        updateDiff = diffVersions(
          priorValidated.value,
          mapped.value.package,
          priorBlueprint.value,
          nextBlueprint.value,
          priorFiles.value,
          files,
        );
      }

      const contentHash = mapped.value.package.manifest.metadata.contentHash;
      const inserted = await this.ports.installs.insert(tx, {
        id: this.deps.ids.next(),
        agentKey: key,
        version,
        source: dbSourceKind(source),
        sourceRef: sourceRef.value,
        contentHash,
        status: 'trial',
        scriptsTrusted: false,
        permissionsGranted: grant.granted,
        pinned: false,
        installedAt: this.deps.clock.now().toISOString(),
      });
      if (!inserted.ok) {
        return inserted;
      }

      const bagRefs = await this.ports.packages.listBagReferences(ctx, key, version);
      if (!bagRefs.ok) {
        return bagRefs;
      }
      const fromReviewedTeamCatalogue = await this.isReviewedTeamCatalogue(tx, source);
      if (!fromReviewedTeamCatalogue.ok) {
        return fromReviewedTeamCatalogue;
      }
      const bagImported = await this.ports.bagImport.enqueue(
        tx,
        bagRefs.value.map((reference) =>
          Object.freeze({
            reference,
            initialStatus:
              fromReviewedTeamCatalogue.value &&
              reference.layer === 'team' &&
              reference.status === 'active'
                ? ('active' as const)
                : ('candidate' as const),
          }),
        ),
      );
      if (!bagImported.ok) {
        return bagImported;
      }

      await this.deps.events.append(tx, [
        createEvent(
          {
            type: 'agent.installed',
            aggregate: 'agent_install',
            aggregateId: `${key}@${version}`,
            payload: { agentKey: key, version },
            actor: ctx.actor,
          },
          this.deps.clock,
        ),
      ]);

      return ok(
        Object.freeze({
          status: 'trial' as const,
          manifest: mapped.value.package.manifest,
          permissionDiff: permissionDiffForUi(grant),
          scripts: [...permissions.scripts],
          scriptsTrusted: false as const,
          findings: staticFindings.value,
          updateDiff,
        }),
      );
    });
  }

  async exportAgent(
    ctx: UseCaseContext,
    key: string,
    mode: ExportMode,
  ): Promise<Result<{ readonly path: string; readonly contentHash: string }, AppError>> {
    const install = await this.deps.uow.read((tx) => this.ports.installs.get(tx, key));
    if (!install.ok) {
      return install;
    }
    if (install.value === null) {
      return err(appError('not_found', 'agent is not installed'));
    }

    const files = await this.ports.packages.loadPackageFiles(ctx, key, install.value.version);
    if (!files.ok) {
      return files;
    }
    const refs = await this.ports.packages.listBagReferences(ctx, key, install.value.version);
    if (!refs.ok) {
      return refs;
    }
    // Bag content in the export comes only from the gated references below, never from files
    // that happen to be stored with the package.
    const exportFiles: { readonly path: string; readonly content: string }[] = files.value.filter(
      (file) => !file.path.startsWith('bag/'),
    );
    if (mode !== 'skill') {
      const visibility = mode === 'skill+public' ? 'public' : 'team';
      const included: KnowledgeReference[] = [];
      for (const reference of referencesForExport(refs.value, mode)) {
        const allowed = await this.ports.redaction.allowExport(reference.body, visibility);
        if (!allowed.ok) {
          continue;
        }
        const pointers = await this.ports.redaction.resolvePointers(reference.pointers, visibility);
        if (!pointers.ok) {
          continue;
        }
        included.push(
          Object.freeze({
            ...reference,
            pointers: pointers.value,
          }),
        );
      }
      const bagPath = bagJsonlPath(mode);
      if (bagPath !== null && included.length > 0) {
        exportFiles.push({
          path: bagPath,
          content: `${included.map(exportReferenceLine).join('\n')}\n`,
        });
      }
    }
    const tree = toImportedTree(exportFiles);
    const written = await this.ports.writer.writeExport(ctx, key, mode, tree);
    if (!written.ok) {
      return written;
    }
    return ok({ path: written.value.path, contentHash: written.value.contentHash });
  }

  async trust(
    ctx: UseCaseContext,
    key: string,
    version: string,
    approvalId: string | undefined,
  ): Promise<Result<AgentDetail, AppError>> {
    return runAtomic(this.deps.uow, async (tx) => {
      const row = await this.ports.installs.get(tx, key, version);
      if (!row.ok) {
        return row;
      }
      if (row.value === null) {
        return err(appError('not_found', 'agent version not found'));
      }

      const detail = await this.loadDetail(tx, ctx, key, version);
      if (!detail.ok) {
        return detail;
      }

      const agentKey = detail.value.manifest.metadata.key;
      const evals = await this.ports.packages.promotionEvals(ctx, agentKey, version);
      if (!evals.ok) {
        return evals;
      }
      if (
        !evaluatePromotion(evals.value.emptyBagRun, evals.value.starterBagRun, evals.value.cases)
          .passed
      ) {
        return err(
          appError('precondition_failed', 'agent evaluations did not meet promotion threshold'),
        );
      }

      const install = domainInstallFromRow(
        row.value,
        Object.freeze({ manifest: detail.value.manifest }),
      );
      // Deterministic preconditions (trial status, matching version) are checked before the
      // approval is consumed so a version that can never be trusted does not spend an approval.
      const eligible = trustVersion(install, {
        version,
        evalSummary: { passed: true },
        approval: { id: 'pending', action: 'agent.trust' },
        decidedBy: ctx.actor,
      });
      if (!eligible.ok) {
        return eligible;
      }

      const consumed = await this.ports.approvals.consume(tx, {
        approvalId,
        action: 'agent.trust',
        payload: {
          agentKey: key,
          version,
          contentHash: row.value.contentHash,
          permissionsGranted: row.value.permissionsGranted,
        },
      });
      if (!consumed.ok) {
        return consumed;
      }

      const trusted = trustVersion(install, {
        version,
        evalSummary: { passed: true },
        approval: { id: consumed.value.approvalId, action: 'agent.trust' },
        decidedBy: ctx.actor,
      });
      if (!trusted.ok) {
        return trusted;
      }

      const scriptsTrusted =
        isToggleModeOn(this.deps.toggles.mode('agents.scripts')) &&
        row.value.permissionsGranted.scripts.length > 0;

      const updated = await this.ports.installs.updateTrustState(tx, key, version, {
        status: 'trusted',
        scriptsTrusted,
      });
      if (!updated.ok) {
        return updated;
      }

      await this.deps.events.append(tx, [
        createEvent(
          {
            type: 'agent.trusted',
            aggregate: 'agent_install',
            aggregateId: `${key}@${version}`,
            payload: { agentKey: key, version },
            actor: ctx.actor,
          },
          this.deps.clock,
        ),
      ]);

      return this.loadDetail(tx, ctx, key, version);
    });
  }

  async pin(
    ctx: UseCaseContext,
    key: string,
    version: string,
  ): Promise<Result<AgentDetail, AppError>> {
    return this.deps.uow.run(async (tx) => {
      const row = await this.ports.installs.get(tx, key, version);
      if (!row.ok) {
        return row;
      }
      if (row.value === null) {
        return err(appError('not_found', 'agent version not found'));
      }
      const pinned = await this.ports.installs.setPinnedVersion(tx, key, version);
      if (!pinned.ok) {
        return pinned;
      }
      return this.loadDetail(tx, ctx, key, version);
    });
  }

  async propose(
    ctx: UseCaseContext,
    key: string,
    approvalId: string | undefined,
  ): Promise<
    Result<
      {
        readonly id: string;
        readonly agentKey: string;
        readonly status: string;
        readonly createdAt: string;
      },
      AppError
    >
  > {
    if (!this.deps.toggles.isOn('agents.catalogue.team')) {
      return err(appError('toggle_off', 'team catalogue proposals are disabled'));
    }

    const install = await this.deps.uow.read((tx) => this.ports.installs.get(tx, key));
    if (!install.ok) {
      return install;
    }
    if (install.value === null) {
      return err(appError('not_found', 'agent is not installed'));
    }

    const detail = await this.get(ctx, key, install.value.version);
    if (!detail.ok) {
      return detail;
    }

    const agentKey = detail.value.manifest.metadata.key;
    const evals = await this.ports.packages.promotionEvals(ctx, agentKey, detail.value.version);
    if (!evals.ok) {
      return evals;
    }
    if (
      !evaluatePromotion(evals.value.emptyBagRun, evals.value.starterBagRun, evals.value.cases)
        .passed
    ) {
      return err(
        appError('precondition_failed', 'agent evaluations did not meet promotion threshold'),
      );
    }

    const packageFiles = await this.ports.packages.loadPackageFiles(ctx, key, detail.value.version);
    if (!packageFiles.ok) {
      return packageFiles;
    }
    const blueprint = blueprintManifestFromFiles(
      packageFiles.value,
      detail.value.manifest.spec.blueprint,
    );
    if (!blueprint.ok) {
      return blueprint;
    }

    const pkg = Object.freeze({ manifest: detail.value.manifest });
    const stats: RosterCardStats = Object.freeze({
      lane: blueprint.value.spec.lane,
      modelClass: blueprint.value.spec.modelClass,
      evalScore: evals.value.starterBagRun.summary.score,
      trackRecord: DEFAULT_ROSTER_STATS.trackRecord,
      bagSummary: DEFAULT_ROSTER_STATS.bagSummary,
    });
    const card = buildRosterCard(
      pkg,
      domainInstallFromRow(
        {
          agentKey: key,
          version: detail.value.version,
          status: detail.value.trust,
          scriptsTrusted: detail.value.scriptsTrusted,
          pinned: detail.value.pinned,
        },
        pkg,
      ),
      stats,
    );
    const cardMarkdown = renderRosterCard(card);
    const packageTree = toImportedTree(packageFiles.value);

    const proposal = await this.ports.writer.writeProposePr(ctx, {
      agentKey: key,
      cardMarkdown,
      packageTree,
    });
    if (!proposal.ok) {
      return proposal;
    }

    const consumed = await this.deps.uow.run((tx) =>
      this.ports.approvals.consume(tx, {
        approvalId,
        action: 'catalogue.propose',
        payload: {
          agentKey: key,
          payloadHash: proposal.value.payloadHash,
        },
        binding: { destination: proposal.value.catalogueUrl },
      }),
    );
    if (!consumed.ok) {
      return consumed;
    }

    const drafted = await this.ports.publisher.draftProposal(ctx, {
      catalogueUrl: proposal.value.catalogueUrl,
      payloadHash: proposal.value.payloadHash,
      body: cardMarkdown,
    });
    if (!drafted.ok) {
      return drafted;
    }

    return ok(
      Object.freeze({
        id: this.deps.ids.next(),
        agentKey: key,
        status: 'drafted',
        createdAt: this.deps.clock.now().toISOString(),
      }),
    );
  }

  /**
   * Only a version that arrived from a catalogue registered as the team catalogue may bring
   * references that are already active; package content never decides that for itself.
   */
  private async isReviewedTeamCatalogue(
    tx: Tx,
    source: ImportAgentSource,
  ): Promise<Result<boolean, AppError>> {
    if (source.kind !== 'catalogue') {
      return ok(false);
    }
    const catalogue = await this.ports.catalogues.get(tx, source.catalogueId);
    if (!catalogue.ok) {
      return catalogue;
    }
    return ok(catalogue.value !== null && catalogue.value.kind === 'team');
  }

  private async loadDetail(
    tx: Tx,
    ctx: UseCaseContext,
    key: string,
    version?: string,
  ): Promise<Result<AgentDetail, AppError>> {
    const row = await this.ports.installs.get(tx, key, version);
    if (!row.ok) {
      return row;
    }
    if (row.value === null) {
      return err(appError('not_found', 'agent not found'));
    }

    const files = await this.ports.packages.loadPackageFiles(ctx, key, row.value.version);
    if (!files.ok) {
      return files;
    }
    const validated = storedAgentPackageFromFiles(files.value);
    if (!validated.ok) {
      return validated;
    }
    if (validated.value.manifest.metadata.contentHash !== row.value.contentHash) {
      return err(appError('validation_failed', 'stored agent content hash mismatch'));
    }

    return ok(
      Object.freeze({
        key,
        version: row.value.version,
        manifest: validated.value.manifest,
        trust: row.value.status,
        pinned: row.value.pinned,
        scriptsTrusted: row.value.scriptsTrusted,
        permissionsGranted: row.value.permissionsGranted,
        contentHash: row.value.contentHash,
      }),
    );
  }
}
