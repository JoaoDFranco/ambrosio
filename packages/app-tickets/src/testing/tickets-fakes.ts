// SPDX-License-Identifier: Apache-2.0
import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  FlavourRegistry,
  resolveFlavour,
  sectionKey,
  type ResolvedFlavour,
} from '@ambrosio/domain-tickets';
import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type {
  AgentEvent,
  AgentTurnRequest,
  Classification,
  FlavourListResponse,
  TicketFieldMap,
  TicketFlavour,
  TicketSpec,
} from '@ambrosio/schemas';

import type { ConfirmedIntakeDossier, IntakeDossierLookup } from '../ports/adoption';
import type { AgentTurns } from '../ports/agent-turns';

import type {
  CreateTicketDraftRow,
  FieldMapLookup,
  FlavourSource,
  TicketDraftListPage,
  TicketDraftPatch,
  TicketDraftRepository,
  TicketRenderInput,
  TicketRenderOutput,
  TicketRenderer,
  StoredTicketDraft,
  UnitClassificationLookup,
} from '../ports/tickets';

export class InMemoryTicketDraftRepository implements TicketDraftRepository {
  private readonly rows = new Map<string, StoredTicketDraft>();
  private readonly links = new Map<string, string>();
  readonly writes: Array<{ id: string; patch: TicketDraftPatch }> = [];

  private rowKey(workspaceId: string, id: string): string {
    return `${workspaceId}:${id}`;
  }

  create(tx: Tx, row: CreateTicketDraftRow): Promise<Result<StoredTicketDraft, AppError>> {
    void tx;
    const now = new Date('2026-01-01T12:00:00.000Z');
    const stored: StoredTicketDraft = {
      id: row.id,
      workspaceId: row.workspaceId,
      flavourKey: row.flavourKey,
      flavourVersion: row.flavourVersion,
      parentDraftId: row.parentDraftId,
      status: 'draft',
      createdBy: row.createdBy,
      createdAt: now,
      updatedAt: now,
      spec: null,
      bodyMd: null,
      providerBody: null,
      validation: null,
      intent: row.intent,
      links: [...row.links],
      unitRefs: [...row.unitRefs],
      codePointers: [...row.codePointers],
      classification: row.classification,
      estimate: null,
      agentSessionId: row.agentSessionId,
      parentEpicKey: row.parentEpicKey,
      ticketSite: row.ticketSite,
    };
    this.rows.set(this.rowKey(row.workspaceId, row.id), stored);
    return Promise.resolve(ok(stored));
  }

  get(
    tx: Tx,
    workspaceId: string,
    id: string,
  ): Promise<Result<StoredTicketDraft | null, AppError>> {
    void tx;
    return Promise.resolve(ok(this.rows.get(this.rowKey(workspaceId, id)) ?? null));
  }

  list(
    tx: Tx,
    workspaceId: string,
    page: TicketDraftListPage,
  ): Promise<Result<readonly StoredTicketDraft[], AppError>> {
    void tx;
    const items = [...this.rows.values()].filter((row) => row.workspaceId === workspaceId);
    if (page.parentDraftId !== undefined) {
      return Promise.resolve(
        ok(Object.freeze(items.filter((row) => row.parentDraftId === page.parentDraftId))),
      );
    }
    return Promise.resolve(ok(Object.freeze(items)));
  }

  update(
    tx: Tx,
    workspaceId: string,
    id: string,
    patch: TicketDraftPatch,
  ): Promise<Result<StoredTicketDraft, AppError>> {
    void tx;
    const key = this.rowKey(workspaceId, id);
    const current = this.rows.get(key);
    if (current === undefined) {
      return Promise.resolve(err(appError('not_found', 'ticket draft not found')));
    }
    this.writes.push({ id, patch });
    const next: StoredTicketDraft = {
      ...current,
      ...patch,
      updatedAt: new Date('2026-01-02T12:00:00.000Z'),
    };
    this.rows.set(key, next);
    return Promise.resolve(ok(next));
  }

  listChildren(
    tx: Tx,
    workspaceId: string,
    parentDraftId: string,
  ): Promise<Result<readonly StoredTicketDraft[], AppError>> {
    return this.list(tx, workspaceId, { limit: 100, parentDraftId });
  }

  saveTicketLink(
    tx: Tx,
    workspaceId: string,
    draftId: string,
    issueKey: string,
    _specVersion: number,
  ): Promise<Result<void, AppError>> {
    void tx;
    void _specVersion;
    this.links.set(this.rowKey(workspaceId, draftId), issueKey);
    return Promise.resolve(ok(undefined));
  }

  getTicketLink(
    tx: Tx,
    workspaceId: string,
    draftId: string,
  ): Promise<Result<{ readonly issueKey: string } | null, AppError>> {
    void tx;
    const issueKey = this.links.get(this.rowKey(workspaceId, draftId));
    if (issueKey === undefined) {
      return Promise.resolve(ok(null));
    }
    return Promise.resolve(ok({ issueKey }));
  }

  seed(row: StoredTicketDraft): void {
    this.rows.set(this.rowKey(row.workspaceId, row.id), row);
  }
}

export class StaticFlavourSource implements FlavourSource {
  private readonly registry: FlavourRegistry;
  private readonly flavours: readonly TicketFlavour[];

  constructor(flavours: readonly TicketFlavour[]) {
    const built = FlavourRegistry.build(flavours);
    if (!built.ok) {
      throw new Error(built.error.message);
    }
    this.registry = built.value;
    this.flavours = flavours;
  }

  listRegistry(): Promise<Result<readonly TicketFlavour[], AppError>> {
    return Promise.resolve(ok(this.flavours));
  }

  resolve(key: string, version: string): Promise<Result<ResolvedFlavour, AppError>> {
    const flavour = this.registry.get(key, version);
    if (!flavour.ok) {
      return Promise.resolve(flavour);
    }
    return Promise.resolve(resolveFlavour(this.registry, key));
  }

  resolveLatest(key: string): Promise<Result<ResolvedFlavour, AppError>> {
    const latest = this.registry.latest(key);
    if (!latest.ok) {
      return Promise.resolve(latest);
    }
    return Promise.resolve(resolveFlavour(this.registry, key));
  }

  listFlavours(activeProfile: string): Promise<Result<FlavourListResponse, AppError>> {
    const grouped = this.registry.groupByProfile(activeProfile);
    const items: FlavourListResponse['items'] = [];
    for (const [profile, profileFlavours] of grouped.entries()) {
      items.push({
        profile,
        active: profile === activeProfile,
        flavours: profileFlavours.map((flavour) => ({
          key: flavour.metadata.key,
          version: flavour.metadata.version,
          title: flavour.metadata.description ?? flavour.metadata.key,
        })),
      });
    }
    return Promise.resolve(ok({ items }));
  }
}

export class StaticUnitClassificationLookup implements UnitClassificationLookup {
  private readonly map = new Map<string, Classification>();
  private readonly failures = new Map<string, AppError>();

  set(ref: string, classification: Classification): void {
    this.map.set(ref, classification);
  }

  failOn(ref: string, error: AppError): void {
    this.failures.set(ref, error);
  }

  classify(ref: string): Promise<Result<Classification, AppError>> {
    const failure = this.failures.get(ref);
    if (failure !== undefined) {
      return Promise.resolve(err(failure));
    }
    const value = this.map.get(ref) ?? 'internal';
    return Promise.resolve(ok(value));
  }
}

export class StaticFieldMapLookup implements FieldMapLookup {
  private readonly maps = new Map<string, TicketFieldMap>();

  set(entry: TicketFieldMap): void {
    this.maps.set(`${entry.container}:${entry.kind}`, entry);
  }

  get(container: string, kind: string): Promise<Result<TicketFieldMap | null, AppError>> {
    return Promise.resolve(ok(this.maps.get(`${container}:${kind}`) ?? null));
  }
}

export class FakeTicketRenderer implements TicketRenderer {
  readonly calls: TicketRenderInput[] = [];
  private readonly markdownByDraft = new Map<string, string>();
  private readonly providerBodyByDraft = new Map<string, unknown>();

  script(draftId: string, markdown: string, providerBody: unknown = { type: 'doc', version: 1 }): void {
    this.markdownByDraft.set(draftId, markdown);
    this.providerBodyByDraft.set(draftId, providerBody);
  }

  render(input: TicketRenderInput): Promise<Result<TicketRenderOutput, AppError>> {
    this.calls.push(input);
    const draftId = input.spec.origin === 'studio' ? input.spec.draftId : input.spec.source.issue;
    const markdown = this.markdownByDraft.get(draftId) ?? `# ${input.spec.title}\n\n(rendered)`;
    const providerBody = this.providerBodyByDraft.get(draftId) ?? { type: 'doc', version: 1, content: [] };
    return Promise.resolve(ok({ markdown, providerBody }));
  }
}

export class ScriptedAgentTurns implements AgentTurns {
  readonly requests: AgentTurnRequest[] = [];
  private readonly scripts = new Map<string, AgentEvent[]>();

  script(key: string, events: AgentEvent[]): void {
    this.scripts.set(key, events);
  }

  async *turn(req: AgentTurnRequest): AsyncIterable<AgentEvent> {
    await Promise.resolve();
    this.requests.push(req);
    const key = req.sessionId;
    const events = this.scripts.get(key) ?? this.scripts.get(req.prompt) ?? [];
    for (const event of events) {
      yield event;
    }
  }
}

export class FakeIntakeDossierLookup implements IntakeDossierLookup {
  private readonly confirmed = new Map<string, ConfirmedIntakeDossier>();

  set(intakeId: string, dossier: ConfirmedIntakeDossier): void {
    this.confirmed.set(intakeId, dossier);
  }

  getConfirmed(
    _ctx: UseCaseContext,
    intakeId: string,
  ): Promise<Result<ConfirmedIntakeDossier, AppError>> {
    const entry = this.confirmed.get(intakeId);
    if (entry === undefined) {
      return Promise.resolve(err(appError('not_found', 'confirmed intake dossier not found')));
    }
    return Promise.resolve(ok(entry));
  }
}

export function flavourDocFromResolved(resolved: ResolvedFlavour): TicketFlavour {
  return {
    apiVersion: 'ambrosio/v1',
    kind: 'TicketFlavour',
    metadata: {
      key: resolved.key,
      version: resolved.version,
      ...(resolved.description !== undefined ? { description: resolved.description } : {}),
      ...(resolved.extendsKey !== undefined ? { extends: resolved.extendsKey } : {}),
    },
    spec: resolved.spec,
  };
}

export function missingRequiredSectionKeys(
  spec: TicketSpec | null,
  resolved: ResolvedFlavour,
): readonly string[] {
  const missing: string[] = [];
  for (const section of resolved.spec.sections) {
    const key = sectionKey(section);
    if ('required' in section && section.required) {
      const value = spec?.sections[key];
      if (value === undefined || isEmptySectionValue(value)) {
        missing.push(key);
      }
    }
  }
  return missing;
}

function isEmptySectionValue(value: unknown): boolean {
  if (value === undefined || value === null) {
    return true;
  }
  if (typeof value === 'string') {
    return value.trim().length === 0;
  }
  if (Array.isArray(value)) {
    return value.length === 0;
  }
  if (typeof value === 'object' && value !== null && 'value' in value) {
    return isEmptySectionValue(value.value);
  }
  return false;
}
