// SPDX-License-Identifier: Apache-2.0
// Wires the ticket services to in-memory fakes for tests.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import type { ToggleKey, ToggleMode, TicketFlavour, TicketSpec } from '@ambrosio/schemas';

import type { TicketWriteContext } from '../ports/ticket-provider-port';
import { TicketDriftService } from '../drift';
import { TicketExternalWriteService } from '../external-writes';
import { TicketPublishService } from '../publish';
import {
  BoundApprovalGate,
  FakeTicketProvider,
  InMemoryTicketLinkRepository,
  InMemoryTicketOperationRepository,
  InMemoryTicketSpecVersionRepository,
  RecordingBoardDefaultSink,
} from './ticket-provider-fakes';
import {
  FakeTicketRenderer,
  InMemoryTicketDraftRepository,
  StaticFlavourSource,
} from './tickets-fakes';

export type TicketHarnessOptions = {
  readonly toggles?: Partial<Record<ToggleKey, ToggleMode>>;
  readonly boardRef?: { readonly id: string | number | null } | { readonly name: string };
};

const CTX: UseCaseContext = {
  actor: 'test.actor',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

const FIXED_NOW = new Date('2026-01-15T12:00:00.000Z');

export type TicketHarness = {
  readonly ctx: UseCaseContext;
  readonly deps: AppDeps;
  readonly events: RecordingEventSink;
  readonly provider: FakeTicketProvider;
  readonly drafts: InMemoryTicketDraftRepository;
  readonly operations: InMemoryTicketOperationRepository;
  readonly links: InMemoryTicketLinkRepository;
  readonly specVersions: InMemoryTicketSpecVersionRepository;
  readonly approvals: BoundApprovalGate;
  readonly boardDefaults: RecordingBoardDefaultSink;
  readonly publish: TicketPublishService;
  readonly drift: TicketDriftService;
  readonly externalWrites: TicketExternalWriteService;
  /** Seeds a validated draft ready to publish and returns its id. */
  seedDraft(id: string, overrides?: SeedDraftOverrides): string;
  /** Prepares, approves and publishes a seeded draft; returns the created issue key. */
  publishDraft(draftId: string): Promise<string>;
  /** A write context for driving the provider directly in tests. */
  writeContext(): TicketWriteContext;
};

export type SeedDraftOverrides = {
  readonly parentDraftId?: string;
  readonly status?: 'draft' | 'validated';
  readonly title?: string;
  readonly spec?: TicketSpec;
};

function taskFlavour(boardRef: TicketHarnessOptions['boardRef']): TicketFlavour {
  return {
    apiVersion: 'ambrosio/v1',
    kind: 'TicketFlavour',
    metadata: { key: 'core/task', version: '1.0.0', description: 'Task flavour' },
    spec: {
      target: {
        kind: 'Task',
        ...(boardRef === undefined ? { board: { id: 'b1' } } : { board: boardRef }),
        iteration: { allowBacklog: true },
      },
      title: { style: 'imperative', maxLength: 120 },
      sections: [{ key: 'goal', heading: 'Goal', required: false, format: 'paragraph' }],
      rules: [],
      writer: { blueprint: 'ticket-writer', exemplars: [] },
      workflow: 'feature-task',
    },
  };
}

/** Builds the three ticket services over one fake provider and journal. */
export function buildTicketHarness(options: TicketHarnessOptions = {}): TicketHarness {
  const events = new RecordingEventSink();
  let counter = 0;
  const deps: AppDeps = {
    clock: { now: () => FIXED_NOW },
    ids: {
      next: () => {
        counter += 1;
        return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
      },
    },
    uow: new InMemoryUnitOfWork(),
    events,
    settings: new StaticSettings(),
    toggles: new StaticToggles({ 'tickets.writes.enabled': 'on', ...options.toggles }),
    logger: newRecordingLogger(),
  };
  const provider = new FakeTicketProvider({ now: () => FIXED_NOW });
  provider.addBoard({ id: 'b1', name: 'Team board', kind: 'scrum', containers: ['DEMO'] });
  provider.setIterations('b1', [
    { id: 'it-1', name: 'Iteration 1', state: 'active' },
    { id: 'it-2', name: 'Iteration 2', state: 'future' },
  ]);
  provider.setFieldMap({
    provider: 'local_md',
    container: 'DEMO',
    kind: 'Task',
    fields: [
      { id: 'summary', name: 'Summary', required: true, schemaType: 'title' },
      { id: 'description', name: 'Description', required: true, schemaType: 'body' },
    ],
    fetchedAt: '2026-01-15T11:00:00.000Z',
  });
  const drafts = new InMemoryTicketDraftRepository();
  const flavours = new StaticFlavourSource([taskFlavour(options.boardRef)]);
  const renderer = new FakeTicketRenderer();
  const operations = new InMemoryTicketOperationRepository();
  const links = new InMemoryTicketLinkRepository();
  const specVersions = new InMemoryTicketSpecVersionRepository();
  const approvals = new BoundApprovalGate(() => FIXED_NOW);
  const boardDefaults = new RecordingBoardDefaultSink();

  const publish = new TicketPublishService(deps, {
    drafts,
    flavours,
    renderer,
    provider,
    boards: provider,
    fieldMaps: provider,
    operations,
    links,
    specVersions,
    approvals,
    boardDefaults,
  });
  const drift = new TicketDriftService(deps, { provider, links, specVersions, drafts });
  const externalWrites = new TicketExternalWriteService(deps, {
    provider,
    operations,
    approvals,
    drafts,
    flavours,
    renderer,
    specVersions,
  });

  const seedDraft = (id: string, overrides: SeedDraftOverrides = {}): string => {
    const spec: TicketSpec = overrides.spec ?? {
      schema: 'ambrosio.ticket/task@1',
      draftId: id,
      origin: 'studio',
      flavour: { key: 'core/task', version: '1.0.0' },
      target: { provider: 'local_md', container: 'DEMO', kind: 'Task' },
      title: overrides.title ?? `Add streaming ${id.slice(-2)}`,
      sections: {},
      references: [],
      classification: 'internal',
    };
    const status = overrides.status ?? 'validated';
    drafts.seed({
      id,
      workspaceId: CTX.workspaceId,
      flavourKey: 'core/task',
      flavourVersion: '1.0.0',
      parentDraftId: overrides.parentDraftId ?? null,
      status,
      createdBy: CTX.actor,
      createdAt: FIXED_NOW,
      updatedAt: FIXED_NOW,
      spec,
      bodyMd: null,
      providerBody: null,
      validation:
        status === 'validated'
          ? { flavour: 'core/task', specHash: 'sha256:' + '0'.repeat(64), results: [], ready: true }
          : null,
      intent: null,
      links: [],
      unitRefs: [],
      codePointers: [],
      classification: 'internal',
      estimate: null,
      agentSessionId: null,
      parentEpicKey: null,
      ticketSite: 'default',
    });
    return id;
  };

  const publishDraft = async (draftId: string): Promise<string> => {
    const placement = { kind: 'iteration', iterationId: 'it-1' } as const;
    const prepared = await publish.preparePublish(CTX, draftId, placement);
    if (!prepared.ok || prepared.value.kind !== 'ready') {
      throw new Error('publish preparation failed');
    }
    const approvalId = approvals.issue('ticket.issue.create', prepared.value.payload, 'local_md:DEMO');
    const result = await publish.publish(CTX, draftId, {
      approvalId,
      payloadHash: prepared.value.planPayloadHash,
      placement,
    });
    if (!result.ok || result.value.kind !== 'published') {
      throw new Error('publish failed');
    }
    const key = result.value.issueKeysByDraftId[draftId];
    if (key === undefined) {
      throw new Error('published key missing');
    }
    return key;
  };

  const writeContext = (): TicketWriteContext => ({
    receipt: { approvalId: 'direct', payloadHash: 'sha256:' + '0'.repeat(64), consumedAt: '2026-01-15T12:00:00.000Z' },
    idempotencyKey: 'direct',
    operationId: 'direct',
  });

  return {
    ctx: CTX,
    deps,
    events,
    provider,
    drafts,
    operations,
    links,
    specVersions,
    approvals,
    boardDefaults,
    publish,
    drift,
    externalWrites,
    seedDraft,
    publishDraft,
    writeContext,
  };
}
