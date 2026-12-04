// SPDX-License-Identifier: Apache-2.0
// Drift between the spec a ticket was published from and the live provider issue.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  detectDrift,
  issueProjectionFromTicket,
  newSpecVersion,
  type DriftReport,
  type DriftStatus,
  type SpecVersion,
} from '@ambrosio/domain-tickets';
import { appError, createEvent, err, ok, toIso, type Result } from '@ambrosio/kernel';

import type {
  TicketLink,
  TicketLinkRepository,
  TicketProviderPort,
  TicketSpecVersionRepository,
} from './ports/ticket-provider-port';
import type { TicketDraftRepository } from './ports/tickets';

export type TicketDriftPorts = {
  readonly provider: TicketProviderPort;
  readonly links: TicketLinkRepository;
  readonly specVersions: TicketSpecVersionRepository;
  readonly drafts: TicketDraftRepository;
};

export type DriftCheckResult = {
  readonly status: DriftStatus;
  readonly report: DriftReport;
  readonly link: TicketLink;
};

export class TicketDriftService {
  private readonly deps: AppDeps;
  private readonly ports: TicketDriftPorts;

  constructor(deps: AppDeps, ports: TicketDriftPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  /**
   * Reads the live issue and compares it with the stored projection. Reading is allowed while
   * ticket writes are off. A `ticket.drifted` event is emitted only on the in-sync to drifted edge.
   */
  async check(
    ctx: UseCaseContext,
    provider: string,
    externalKey: string,
  ): Promise<Result<DriftCheckResult>> {
    const stored = await this.deps.uow.read(async (tx) =>
      this.ports.links.getByKey(tx, provider, externalKey),
    );
    if (!stored.ok) {
      return stored;
    }
    if (stored.value === null) {
      return err(appError('not_found', 'ticket link not found', { provider, externalKey }));
    }
    const link = stored.value;
    const live = await this.ports.provider.getIssue(externalKey);
    if (!live.ok) {
      return live;
    }
    if (live.value === null) {
      return err(appError('not_found', 'the linked issue no longer exists', { externalKey }));
    }
    const report = detectDrift(link.projection, issueProjectionFromTicket(live.value));
    const next: TicketLink = {
      ...link,
      driftStatus: report.status,
      lastSyncedAt: toIso(this.deps.clock.now()),
    };
    const saved = await this.deps.uow.run(async (tx) => {
      const written = await this.ports.links.save(tx, next);
      if (!written.ok) {
        return written;
      }
      if (link.driftStatus === 'in_sync' && report.status === 'drifted') {
        await this.deps.events.append(tx, [
          createEvent(
            {
              type: 'ticket.drifted',
              aggregate: 'ticket_draft',
              aggregateId: link.draftId,
              payload: {
                workspaceId: ctx.workspaceId,
                draftId: link.draftId,
                provider,
                externalKey,
                fields: report.fields
                  .filter((entry) => entry.status === 'drifted')
                  .map((entry) => entry.field),
              },
              actor: ctx.actor,
            },
            this.deps.clock,
          ),
        ]);
      }
      return ok(undefined);
    });
    if (!saved.ok) {
      return saved;
    }
    return ok({ status: report.status, report, link: next });
  }

  /**
   * Adopts the live title as a new spec version. The version stays unconfirmed, so the ticket is
   * not usable for a run until a person confirms it.
   */
  async acceptDrift(
    ctx: UseCaseContext,
    provider: string,
    externalKey: string,
  ): Promise<Result<SpecVersion>> {
    const loaded = await this.deps.uow.read(async (tx) => {
      const link = await this.ports.links.getByKey(tx, provider, externalKey);
      if (!link.ok) {
        return link;
      }
      if (link.value === null) {
        return err(appError('not_found', 'ticket link not found', { provider, externalKey }));
      }
      const latest = await this.ports.specVersions.latest(tx, link.value.draftId);
      if (!latest.ok) {
        return latest;
      }
      const draft = await this.ports.drafts.get(tx, ctx.workspaceId, link.value.draftId);
      if (!draft.ok) {
        return draft;
      }
      const baseSpec = latest.value?.spec ?? draft.value?.spec ?? null;
      if (baseSpec === null) {
        return err(appError('not_found', 'no spec exists for the linked draft'));
      }
      return ok({ link: link.value, latest: latest.value, baseSpec });
    });
    if (!loaded.ok) {
      return loaded;
    }
    const live = await this.ports.provider.getIssue(externalKey);
    if (!live.ok) {
      return live;
    }
    if (live.value === null) {
      return err(appError('not_found', 'the linked issue no longer exists', { externalKey }));
    }
    const { link, latest, baseSpec } = loaded.value;
    const liveIssue = live.value;
    const previous = latest ?? newSpecVersion(undefined, baseSpec);
    const version = newSpecVersion(previous, { ...baseSpec, title: liveIssue.title });
    const saved = await this.deps.uow.run(async (tx) => {
      const appended = await this.ports.specVersions.append(tx, link.draftId, version);
      if (!appended.ok) {
        return appended;
      }
      return this.ports.links.save(tx, {
        ...link,
        specVersion: version.version,
        driftStatus: 'in_sync',
        lastSyncedAt: toIso(this.deps.clock.now()),
        projection: issueProjectionFromTicket(liveIssue),
      });
    });
    if (!saved.ok) {
      return saved;
    }
    return ok(version);
  }
}
