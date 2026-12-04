// SPDX-License-Identifier: Apache-2.0
// Local model registration and confidential accepted-proposal export.

import type { AppDeps, ApprovalGate, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  checkLocalLicense,
  exportManifestPayload,
  gateExport,
  type ExportItem,
  type ExportVisibility,
} from '@ambrosio/domain-platform';
import { appError, type Result, err, ok } from '@ambrosio/kernel';
import {
  Sha256RefSchema,
  isToggleModeOn,
  type Classification,
  type HardwareTier,
  type ModelFamilyRef,
  type Sha256Ref,
} from '@ambrosio/schemas';
import { Value } from '@sinclair/typebox/value';

export type TrainingDataProvenance = {
  readonly source: string;
  readonly exportedAt?: string;
  readonly classification: Classification;
};

type RegisterModelCommon = {
  readonly baseModel: string;
  readonly licence: string;
  readonly adapter?: string;
  readonly family: ModelFamilyRef;
  readonly hardwareTier: HardwareTier;
  readonly assignedTier: 'L1' | 'L2';
  readonly trainingDataProvenance: TrainingDataProvenance;
};

export type RegisterModelInput =
  | (RegisterModelCommon & {
      readonly kind: 'ollama';
      readonly tag: string;
      readonly weightsSha256?: Sha256Ref;
    })
  | (RegisterModelCommon & {
      readonly kind: 'gguf';
      readonly path: string;
      readonly weightsSha256: Sha256Ref;
    })
  | (RegisterModelCommon & {
      readonly kind: 'mlx';
      readonly path: string;
      readonly weightsSha256: Sha256Ref;
    });

export type ModelRegistration = {
  readonly id: string;
  readonly kind: RegisterModelInput['kind'];
  /** Ollama tag, or the path relative to the models directory for `gguf` and `mlx`. */
  readonly locator: string;
  readonly weightsSha256: Sha256Ref | null;
  readonly family: ModelFamilyRef;
  readonly hardwareTier: HardwareTier;
  readonly assignedTier: 'L1' | 'L2';
  readonly licenseApproved: boolean;
  readonly baseModel: string;
  readonly licence: string;
  readonly adapter: string | null;
  readonly trainingDataProvenance: TrainingDataProvenance;
  readonly classification: 'confidential';
};

export type AcceptedProposalExportItem = ExportItem;

export type ExportAcceptedProposalsRequest = {
  readonly proposalIds: readonly string[];
  readonly targetVisibility: ExportVisibility;
  readonly destinationPath: string;
  readonly approvalId: string;
};

export interface ModelRegistrationRepository {
  create(tx: Tx, registration: ModelRegistration): Promise<Result<ModelRegistration>>;
  list(): Promise<Result<readonly ModelRegistration[]>>;
}

export interface AcceptedProposalSource {
  loadByIds(
    ctx: UseCaseContext,
    ids: readonly string[],
  ): Promise<Result<readonly AcceptedProposalExportItem[]>>;
}

export interface ConfidentialExportWriter {
  write(path: string, jsonl: string): Promise<Result<void>>;
}

interface ModelRegistrationPorts {
  readonly registrations: ModelRegistrationRepository;
  readonly proposals: AcceptedProposalSource;
  readonly exports: ConfidentialExportWriter;
  readonly approvals: ApprovalGate;
}

function validateProvenance(provenance: TrainingDataProvenance): Result<TrainingDataProvenance> {
  if (provenance.source.trim().length === 0) {
    return err(appError('validation_failed', 'Training data provenance requires a source.'));
  }
  if (provenance.classification !== 'confidential') {
    return err(
      appError(
        'validation_failed',
        'Training data derived from workspace content must stay confidential.',
      ),
    );
  }
  return ok(provenance);
}

function validateLicence(licence: string): Result<string> {
  if (licence.trim().length === 0) {
    return err(appError('validation_failed', 'A licence is required for every registered model.'));
  }
  return ok(licence.trim());
}

const URL_SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const WINDOWS_ABSOLUTE_PATTERN = /^[A-Za-z]:[\\/]/;

function validateLocator(input: RegisterModelInput): Result<string> {
  const raw = input.kind === 'ollama' ? input.tag : input.path;
  const locator = raw.trim();
  if (locator.length === 0) {
    return err(appError('validation_failed', 'A model locator is required.'));
  }
  if (input.kind === 'ollama') {
    return ok(locator);
  }
  const relative =
    !locator.startsWith('/') &&
    !locator.startsWith('\\') &&
    !WINDOWS_ABSOLUTE_PATTERN.test(locator) &&
    !URL_SCHEME_PATTERN.test(locator) &&
    !locator.split(/[\\/]/).includes('..');
  if (!relative) {
    return err(
      appError(
        'validation_failed',
        'Model weights must be a relative path under the models directory, not an absolute path or URL.',
      ),
    );
  }
  return ok(locator);
}

function validateWeightsDigest(input: RegisterModelInput): Result<Sha256Ref | null> {
  if (input.weightsSha256 === undefined) {
    return ok(null);
  }
  if (!Value.Check(Sha256RefSchema, input.weightsSha256)) {
    return err(appError('validation_failed', 'weightsSha256 must be a sha256: digest.'));
  }
  return ok(input.weightsSha256);
}

export class ModelRegistrationService {
  private readonly uow: AppDeps['uow'];
  private readonly toggles: AppDeps['toggles'];
  private readonly ids: AppDeps['ids'];
  private readonly registrations: ModelRegistrationRepository;
  private readonly proposals: AcceptedProposalSource;
  private readonly exports: ConfidentialExportWriter;
  private readonly approvals: ApprovalGate;

  constructor(deps: AppDeps, ports: ModelRegistrationPorts) {
    this.uow = deps.uow;
    this.toggles = deps.toggles;
    this.ids = deps.ids;
    this.registrations = ports.registrations;
    this.proposals = ports.proposals;
    this.exports = ports.exports;
    this.approvals = ports.approvals;
  }

  async register(
    ctx: UseCaseContext,
    input: RegisterModelInput,
  ): Promise<Result<ModelRegistration>> {
    void ctx;
    if (!this.toggles.isOn('models.local')) {
      return err(appError('toggle_off', 'Local models are disabled.'));
    }
    const licence = validateLicence(input.licence);
    if (!licence.ok) {
      return licence;
    }
    const approved = checkLocalLicense(licence.value);
    if (!approved.ok) {
      return approved;
    }
    const locator = validateLocator(input);
    if (!locator.ok) {
      return locator;
    }
    const weightsSha256 = validateWeightsDigest(input);
    if (!weightsSha256.ok) {
      return weightsSha256;
    }
    const provenance = validateProvenance(input.trainingDataProvenance);
    if (!provenance.ok) {
      return provenance;
    }
    if (input.baseModel.trim().length === 0) {
      return err(appError('validation_failed', 'Base model is required.'));
    }

    const registration: ModelRegistration = {
      id: this.ids.next(),
      kind: input.kind,
      locator: locator.value,
      weightsSha256: weightsSha256.value,
      family: input.family,
      hardwareTier: input.hardwareTier,
      assignedTier: input.assignedTier,
      licenseApproved: true,
      baseModel: input.baseModel.trim(),
      licence: licence.value,
      adapter: input.adapter?.trim() ?? null,
      trainingDataProvenance: provenance.value,
      classification: 'confidential',
    };

    return this.uow.run((tx) => this.registrations.create(tx, registration));
  }

  async exportAcceptedProposals(
    ctx: UseCaseContext,
    request: ExportAcceptedProposalsRequest,
  ): Promise<
    Result<{ readonly path: string; readonly lineCount: number; readonly excludedCount: number }>
  > {
    if (request.targetVisibility === 'public') {
      return err(
        appError('forbidden', 'Accepted proposal datasets cannot target public destinations.'),
      );
    }
    if (!isToggleModeOn(this.toggles.mode('export.allowConfidential'))) {
      return err(appError('toggle_off', 'Confidential export is disabled.'));
    }

    const itemsResult = await this.proposals.loadByIds(ctx, request.proposalIds);
    if (!itemsResult.ok) {
      return itemsResult;
    }

    const preGated = gateExport(itemsResult.value, {
      workspaceId: ctx.workspaceId,
      targetVisibility: request.targetVisibility,
      allowConfidential: true,
    });

    if (preGated.included.length === 0 && !preGated.requiresApproval) {
      return err(
        appError('forbidden', 'No accepted proposals passed export classification checks.'),
      );
    }

    const manifest = exportManifestPayload(request.proposalIds, request.targetVisibility);

    const consumed = await this.uow.run((tx) =>
      this.approvals.consume(tx, {
        approvalId: request.approvalId,
        action: 'export.confidential',
        payload: manifest,
      }),
    );
    if (!consumed.ok) {
      return consumed;
    }

    const gated = gateExport(itemsResult.value, {
      workspaceId: ctx.workspaceId,
      targetVisibility: request.targetVisibility,
      allowConfidential: true,
      confidentialApproval: {
        action: 'export.confidential',
        approvalId: consumed.value.approvalId,
        payloadHash: consumed.value.payloadHash,
        consumedAt: consumed.value.consumedAt,
      },
    });

    if (gated.included.length === 0) {
      return err(
        appError('forbidden', 'No accepted proposals passed export classification checks.'),
      );
    }

    const lines = gated.included.map((entry) =>
      JSON.stringify({
        id: entry.id,
        classification: 'confidential',
        fields: entry.fields,
      }),
    );
    const jsonl = `${lines.join('\n')}\n`;
    const written = await this.exports.write(request.destinationPath, jsonl);
    if (!written.ok) {
      return written;
    }

    return ok({
      path: request.destinationPath,
      lineCount: lines.length,
      excludedCount: gated.excluded.length,
    });
  }
}
