// SPDX-License-Identifier: Apache-2.0
// Work item import by key, URL, canonical query and parent children.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  appError,
  assertNever,
  createEvent,
  hashPayload,
  type AppError,
  type DomainEvent,
  type Result,
  err,
  ok,
} from '@ambrosio/kernel';
import {
  createWorkItem,
  parseTicketKey,
  resolveOrigin,
  type ImportMode,
  type WorkItem,
} from '@ambrosio/domain-work';

import type { CanonicalTicketQuery } from '@ambrosio/schemas';

import type { TicketReader, TicketSourceSnapshot } from './ports/ticket-reader';
import type {
  ReadinessCheck,
  SnapshotClassifier,
  StoredTicketSourceSnapshot,
  TicketSourceSnapshotRepository,
  TicketLinkLookup,
  WorkItemPorts,
  WorkItemRepository,
} from './ports/work-items';

export type ImportRequest =
  | { readonly mode: 'key'; readonly key: string }
  | { readonly mode: 'url'; readonly url: string }
  | { readonly mode: 'query'; readonly query: CanonicalTicketQuery }
  | { readonly mode: 'parent'; readonly parentKey: string };

function importedViaFor(request: ImportRequest): ImportMode {
  switch (request.mode) {
    case 'key':
    case 'url':
    case 'query':
    case 'parent':
      return request.mode;
    default:
      return assertNever(request);
  }
}

export type ImportFailure = {
  readonly key: string;
  readonly code: AppError['code'];
};

export type ImportOutcome = {
  readonly imported: readonly WorkItem[];
  readonly alreadyPresent: readonly WorkItem[];
  readonly failed: readonly ImportFailure[];
  /** True when a search matched more issues than one request imports; the rest were not read. */
  readonly truncated: boolean;
};

type KeySearch = {
  readonly keys: readonly string[];
  readonly truncated: boolean;
};

type ClassifiedSnapshot = {
  readonly providerFields: unknown;
  readonly comments: unknown;
  readonly changelog: unknown;
  readonly links: unknown;
  readonly externalLinks: unknown;
  readonly attachmentsMeta: unknown;
  readonly classification: StoredTicketSourceSnapshot['classification'];
  readonly skippedFields: readonly string[];
};

type FetchedIssue = {
  readonly title: string;
  readonly raw: TicketSourceSnapshot;
  readonly classified: ClassifiedSnapshot;
};

type KeyImport = { readonly kind: 'present' | 'created'; readonly item: WorkItem };

// Default batch size for a single import request.
export const MAX_IMPORT_ISSUES = 50;

type ImportPorts = Pick<
  WorkItemPorts,
  | 'workItems'
  | 'ticketSnapshots'
  | 'ticketLinks'
  | 'readiness'
  | 'classifier'
  | 'tickets'
>;

function keyFailure(key: string, error: AppError): ImportFailure {
  return { key, code: error.code };
}

async function collectKeys(
  limit: number,
  page: (cursor: string | null) => Promise<Result<{ readonly keys: readonly string[]; readonly nextCursor: string | null }, AppError>>,
): Promise<Result<KeySearch, AppError>> {
  const keys: string[] = [];
  let cursor: string | null = null;
  for (;;) {
    const result = await page(cursor);
    if (!result.ok) {
      return result;
    }
    for (const key of result.value.keys) {
      if (keys.length >= limit) {
        return ok({ keys, truncated: true });
      }
      keys.push(key);
    }
    if (result.value.nextCursor === null) {
      return ok({ keys, truncated: false });
    }
    cursor = result.value.nextCursor;
  }
}

function applyClassifier(
  classifier: SnapshotClassifier,
  snapshot: TicketSourceSnapshot,
): Result<ClassifiedSnapshot, AppError> {
  const classified = classifier.classify(snapshot);
  if (!classified.ok) {
    return classified;
  }
  return ok({
    providerFields: classified.value.providerFields,
    comments: classified.value.comments,
    changelog: classified.value.changelog,
    links: classified.value.links,
    externalLinks: classified.value.externalLinks,
    attachmentsMeta: classified.value.attachmentsMeta,
    classification: classified.value.classification,
    skippedFields: classified.value.skippedFields,
  });
}

function hashStoredSnapshotPayload(input: {
  readonly issueKey: string;
  readonly providerFields: unknown;
  readonly comments: unknown;
  readonly changelog: unknown;
  readonly links: unknown;
  readonly externalLinks: unknown;
  readonly attachmentsMeta: unknown;
}): string {
  return hashPayload({
    issueKey: input.issueKey,
    providerFields: input.providerFields,
    comments: input.comments,
    changelog: input.changelog,
    links: input.links,
    externalLinks: input.externalLinks,
    attachmentsMeta: input.attachmentsMeta,
  });
}

export class WorkItemImporter {
  private readonly clock: AppDeps['clock'];
  private readonly ids: AppDeps['ids'];
  private readonly uow: AppDeps['uow'];
  private readonly events: AppDeps['events'];
  private readonly workItems: WorkItemRepository;
  private readonly ticketSnapshots: TicketSourceSnapshotRepository;
  private readonly ticketLinks: TicketLinkLookup;
  private readonly readiness: ReadinessCheck;
  private readonly classifier: SnapshotClassifier;
  private readonly tickets: TicketReader;

  constructor(deps: AppDeps, ports: ImportPorts) {
    this.clock = deps.clock;
    this.ids = deps.ids;
    this.uow = deps.uow;
    this.events = deps.events;
    this.workItems = ports.workItems;
    this.ticketSnapshots = ports.ticketSnapshots;
    this.ticketLinks = ports.ticketLinks;
    this.readiness = ports.readiness;
    this.classifier = ports.classifier;
    this.tickets = ports.tickets;
  }

  async import(
    ctx: UseCaseContext,
    request: ImportRequest,
  ): Promise<Result<ImportOutcome, AppError>> {
    const search = await this.resolveKeys(request);
    if (!search.ok) {
      return search;
    }
    const importedVia = importedViaFor(request);
    const imported: WorkItem[] = [];
    const alreadyPresent: WorkItem[] = [];
    const failed: ImportFailure[] = [];

    for (const key of search.value.keys) {
      const outcome = await this.importKey(ctx, key, importedVia);
      if (!outcome.ok) {
        failed.push(keyFailure(key, outcome.error));
        continue;
      }
      if (outcome.value.kind === 'present') {
        alreadyPresent.push(outcome.value.item);
      } else {
        imported.push(outcome.value.item);
      }
    }

    return ok({ imported, alreadyPresent, failed, truncated: search.value.truncated });
  }

  private async resolveKeys(request: ImportRequest): Promise<Result<KeySearch, AppError>> {
    switch (request.mode) {
      case 'key':
      case 'url': {
        const raw = request.mode === 'key' ? request.key : request.url;
        const key = this.tickets.resolveReference(raw);
        if (!key.ok) {
          return key;
        }
        const checked = parseTicketKey(key.value);
        return checked.ok ? ok({ keys: [checked.value], truncated: false }) : checked;
      }
      case 'query':
        return collectKeys(MAX_IMPORT_ISSUES, (cursor) =>
          this.tickets.searchIssues(request.query, cursor),
        );
      case 'parent': {
        const parent = parseTicketKey(request.parentKey);
        if (!parent.ok) {
          return parent;
        }
        return collectKeys(MAX_IMPORT_ISSUES, (cursor) =>
          this.tickets.listChildren(parent.value, cursor),
        );
      }
      default:
        return err(appError('validation_failed', 'unknown import mode'));
    }
  }

  // Provider round trips run outside any transaction; the key is checked again inside the write
  // transaction so concurrent imports of the same key stay idempotent.
  private async importKey(
    ctx: UseCaseContext,
    key: string,
    importedVia: ImportMode,
  ): Promise<Result<KeyImport, AppError>> {
    const existing = await this.uow.read((tx) =>
      this.workItems.findByExternalKey(tx, ctx.workspaceId, key),
    );
    if (existing !== null) {
      return ok({ kind: 'present', item: existing });
    }

    const fetched = await this.fetchIssue(key);
    if (!fetched.ok) {
      return fetched;
    }
    const issue = fetched.value;
    return this.uow.run((tx) => this.persistImport(tx, ctx, key, importedVia, issue));
  }

  private async fetchIssue(key: string): Promise<Result<FetchedIssue, AppError>> {
    const issue = await this.tickets.getIssue(key);
    if (!issue.ok) {
      return issue;
    }
    const raw = await this.tickets.snapshotIssue(key);
    if (!raw.ok) {
      return raw;
    }
    const classified = applyClassifier(this.classifier, raw.value);
    if (!classified.ok) {
      return classified;
    }
    return ok({ title: issue.value.title, raw: raw.value, classified: classified.value });
  }

  private async persistImport(
    tx: Tx,
    ctx: UseCaseContext,
    key: string,
    importedVia: ImportMode,
    issue: FetchedIssue,
  ): Promise<Result<KeyImport, AppError>> {
    const existing = await this.workItems.findByExternalKey(tx, ctx.workspaceId, key);
    if (existing !== null) {
      return ok({ kind: 'present', item: existing });
    }

    const readiness = await this.readiness.evaluate(tx, {
      issueKey: key,
      providerFields: issue.classified.providerFields,
    });
    if (!readiness.ok) {
      return readiness;
    }

    const studioLink = await this.ticketLinks.hasTicketLink(tx, ctx.workspaceId, key);
    const origin = resolveOrigin({ hasTicket: true, ticketStudioLink: studioLink });
    if (origin === 'local') {
      return err(appError('validation_failed', 'ticket import requires a ticket origin'));
    }

    const existingItems = await this.workItems.list(tx, ctx.workspaceId, {});
    if (!existingItems.ok) {
      return existingItems;
    }

    const created = createWorkItem(
      {
        kind: 'ticket',
        provider: issue.raw.provider,
        id: this.ids.next(),
        workspaceId: ctx.workspaceId,
        origin,
        externalKey: key,
        importedVia,
        title: issue.title,
        readiness: readiness.value,
      },
      { existingItems: existingItems.value },
      this.clock,
      ctx.actor,
    );
    if (!created.ok) {
      return created;
    }
    if (created.value.event === null) {
      return ok({ kind: 'present', item: created.value.item });
    }
    const item = created.value.item;

    await this.workItems.save(tx, item);

    const snapshotBody = {
      issueKey: issue.raw.externalKey,
      providerFields: issue.classified.providerFields,
      comments: issue.classified.comments,
      changelog: issue.classified.changelog,
      links: issue.classified.links,
      externalLinks: issue.classified.externalLinks,
      attachmentsMeta: issue.classified.attachmentsMeta,
    };
    const stored: StoredTicketSourceSnapshot = {
      id: this.ids.next(),
      workItemId: item.id,
      provider: issue.raw.provider,
      issueKey: issue.raw.externalKey,
      fetchedAt: issue.raw.fetchedAt,
      payloadHash: hashStoredSnapshotPayload(snapshotBody),
      providerFields: snapshotBody.providerFields,
      comments: snapshotBody.comments,
      changelog: snapshotBody.changelog,
      links: snapshotBody.links,
      externalLinks: snapshotBody.externalLinks,
      attachmentsMeta: snapshotBody.attachmentsMeta,
      classification: issue.classified.classification,
      skippedFields: issue.classified.skippedFields,
    };
    await this.ticketSnapshots.insert(tx, stored);

    await this.events.append(tx, [this.importedEvent(item, ctx.actor)]);

    return ok({ kind: 'created', item });
  }

  // Every ticket import announces work.imported, whatever origin the item resolved to.
  private importedEvent(item: WorkItem, actor: string): DomainEvent<'work.imported', unknown> {
    return createEvent(
      {
        type: 'work.imported',
        aggregate: 'work_item',
        aggregateId: item.id,
        payload: { origin: item.origin },
        actor,
      },
      this.clock,
    );
  }
}
