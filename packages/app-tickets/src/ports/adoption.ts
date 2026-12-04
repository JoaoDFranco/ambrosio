// SPDX-License-Identifier: Apache-2.0
import type { UseCaseContext } from '@ambrosio/app-kit';
import type { AppError, Result } from '@ambrosio/kernel';
import type { ImportedSectionSource, IntakeDossier, TicketSpec } from '@ambrosio/schemas';
import type { ImportedSectionDraft } from '@ambrosio/domain-tickets';

export type ConfirmedIntakeDossier = {
  readonly dossier: IntakeDossier;
  readonly issueKey: string;
  readonly snapshotId: string;
  readonly flavourKey: string;
  readonly flavourVersion: string;
  readonly site: string;
  readonly project: string;
  readonly issueType: string;
  readonly title: string;
  readonly classification: TicketSpec['classification'];
  readonly references: TicketSpec['references'];
  readonly sections: Readonly<Record<string, ImportedSectionDraft>>;
};

/** Consumer-owned port bridged in server wiring to the work intake context. */
export interface IntakeDossierLookup {
  getConfirmed(
    ctx: UseCaseContext,
    intakeId: string,
  ): Promise<Result<ConfirmedIntakeDossier, AppError>>;
}

export type { ImportedSectionSource };
