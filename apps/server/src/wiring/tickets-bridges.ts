// SPDX-License-Identifier: Apache-2.0
// Bridge between projects and tickets: each project picks its own ticket provider, either the
// local file provider, the none provider, or the workspace's configured provider.

import type { UseCaseContext } from '@ambrosio/app-kit';
import type {
  ConfirmedIntakeDossier,
  IntakeDossierLookup,
  TicketProviderPort,
} from '@ambrosio/app-tickets';
import type { IntakeService } from '@ambrosio/app-work';
import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

import { callProvider } from './bridge-call.js';

export type ProjectTicketOverride = 'none' | 'local_md';

/** The ticket provider setting of one project, by project slug. */
export interface ProjectTicketSettings {
  ticketProviderOf(ctx: UseCaseContext, projectSlug: string): Promise<Result<string>>;
}

/** Builds the provider for a project-level override, or the workspace's own provider. */
export interface TicketProviderSource {
  forOverride(
    override: ProjectTicketOverride,
    projectSlug: string,
  ): Promise<Result<TicketProviderPort>>;
  forWorkspace(): Promise<Result<TicketProviderPort>>;
}

function overrideOf(setting: string): ProjectTicketOverride | null {
  switch (setting) {
    case 'none':
    case 'local_md':
      return setting;
    default:
      return null;
  }
}

/**
 * Resolves the ticket provider of a project: `none` and `local_md` are overrides that apply to
 * the project alone; every other setting follows the workspace provider.
 */
export class ProjectTicketProviders {
  private readonly settings: ProjectTicketSettings;
  private readonly source: TicketProviderSource;

  constructor(settings: ProjectTicketSettings, source: TicketProviderSource) {
    this.settings = settings;
    this.source = source;
  }

  async providerFor(ctx: UseCaseContext, projectSlug: string): Promise<Result<TicketProviderPort>> {
    const setting = await callProvider('the project ticket setting lookup', () =>
      this.settings.ticketProviderOf(ctx, projectSlug),
    );
    if (!setting.ok) {
      return setting;
    }
    const override = overrideOf(setting.value);
    if (override === null) {
      return callProvider('the workspace ticket provider', () => this.source.forWorkspace());
    }
    return callProvider('the project ticket provider', () =>
      this.source.forOverride(override, projectSlug),
    );
  }
}

/** What a confirmed intake adds to its dossier: the ticket, flavour and imported sections. */
export type IntakeTicketContext = Omit<ConfirmedIntakeDossier, 'dossier'>;

/** Reads the ticket side of an intake from the snapshot the intake was built on. */
export interface IntakeTicketContextSource {
  contextFor(
    ctx: UseCaseContext,
    input: { readonly intakeId: string; readonly snapshotId: string },
  ): Promise<Result<IntakeTicketContext>>;
}

/**
 * Serves the dossier of a confirmed intake to the ticket studio. The intake service owns the
 * dossier and its status; an intake that is not confirmed is refused, so a draft dossier never
 * seeds a ticket.
 */
export class IntakeDossierBridge implements IntakeDossierLookup {
  private readonly intake: Pick<IntakeService, 'get'>;
  private readonly tickets: IntakeTicketContextSource;

  constructor(intake: Pick<IntakeService, 'get'>, tickets: IntakeTicketContextSource) {
    this.intake = intake;
    this.tickets = tickets;
  }

  async getConfirmed(
    ctx: UseCaseContext,
    intakeId: string,
  ): Promise<Result<ConfirmedIntakeDossier, AppError>> {
    const view = await callProvider('the intake lookup', () => this.intake.get(ctx, intakeId));
    if (!view.ok) {
      return view;
    }
    const { run, dossier } = view.value;
    if (run.status !== 'confirmed' || dossier === null) {
      return err(
        appError('precondition_failed', 'the intake is not confirmed', {
          reason: 'intake_not_confirmed',
          intakeId,
        }),
      );
    }
    const context = await callProvider('the intake ticket context', () =>
      this.tickets.contextFor(ctx, { intakeId, snapshotId: run.snapshotId }),
    );
    if (!context.ok) {
      return context;
    }
    return ok({ ...context.value, dossier });
  }
}

export type TicketsBridgeDeps = {
  readonly settings: ProjectTicketSettings;
  readonly providers: TicketProviderSource;
  readonly intake: Pick<IntakeService, 'get'>;
  readonly intakeTickets: IntakeTicketContextSource;
};

export type TicketsBridges = {
  readonly projectProviders: ProjectTicketProviders;
  readonly intakeDossiers: IntakeDossierLookup;
};

export function createTicketsBridges(deps: TicketsBridgeDeps): TicketsBridges {
  return {
    projectProviders: new ProjectTicketProviders(deps.settings, deps.providers),
    intakeDossiers: new IntakeDossierBridge(deps.intake, deps.intakeTickets),
  };
}
