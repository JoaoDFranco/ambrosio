// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { hashPayload } from '@ambrosio/kernel';
import { outboxPayloadHash } from '@ambrosio/domain-platform';
import { describe, expect, it } from 'vitest';

import { ApprovalService } from './approvals';
import { OutboxService, slackDestinationBinding, type OutboxDraftInput } from './outbox';
import type { ContentScanner, SlackAllowlistSnapshot } from './ports/outbox';
import { InMemoryApprovalRepository } from './testing/approvals-fakes';
import {
  FakeSlackPoster,
  InMemoryOutboxRepository,
  fixedSharedStatus,
} from './testing/outbox-fakes';

const WORKSPACE = '22222222-2222-4222-8222-222222222222';
const REQUEST = '33333333-3333-4333-8333-333333333333';
const ctx: UseCaseContext = { actor: 'jane.doe', workspaceId: WORKSPACE, requestId: REQUEST };

const ALLOWLIST = [
  { type: 'channel' as const, to: 'C-internal' },
  { type: 'dm' as const, to: 'self' },
];

function buildDeps(toggles: StaticToggles, settings?: StaticSettings): AppDeps {
  return {
    clock: { now: () => new Date('2026-01-01T12:00:00.000Z') },
    ids: sequentialIds(),
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    settings: settings ?? new StaticSettings(),
    toggles,
    logger: newRecordingLogger(),
  };
}

function sequentialIds(): AppDeps['ids'] {
  let counter = 0;
  return {
    next: () => {
      counter += 1;
      return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
    },
  };
}

function allowlistSnapshot(): SlackAllowlistSnapshot {
  return {
    allowlist: ALLOWLIST,
    sharedStatus: fixedSharedStatus('internal'),
  };
}

class ConfigurableScanner implements ContentScanner {
  private readonly counts: { secrets: number; pii: number; customerIds: number };

  constructor(
    counts: { secrets: number; pii: number; customerIds: number } = {
      secrets: 0,
      pii: 0,
      customerIds: 0,
    },
  ) {
    this.counts = counts;
  }

  scan() {
    return Promise.resolve({ scan: this.counts, peopleAssessment: 0 });
  }
}

function draftInput(overrides: Partial<OutboxDraftInput> = {}): OutboxDraftInput {
  return {
    destination: overrides.destination ?? { type: 'channel', to: 'C-internal' },
    text: overrides.text ?? 'hello team',
    blocks: overrides.blocks ?? null,
    source: overrides.source ?? { kind: 'run', id: 'run_1' },
  };
}

function buildService(deps: AppDeps, scanner: ContentScanner, poster = new FakeSlackPoster()) {
  const outbox = new InMemoryOutboxRepository();
  const approvalsRepo = new InMemoryApprovalRepository();
  const approvalService = new ApprovalService(deps, { approvals: approvalsRepo });
  const service = new OutboxService(
    deps,
    {
      outbox,
      scanner,
      allowlist: { load: () => Promise.resolve(allowlistSnapshot()) },
      poster,
      links: {
        build: (destination) => `slack://open?dest=${slackDestinationBinding(destination)}`,
      },
      approvals: approvalService,
    },
    { approvalIssuer: approvalService },
  );
  return { service, approvalService, poster, deps, outbox };
}

async function issueSlackApproval(
  approvalService: ApprovalService,
  deps: AppDeps,
  message: {
    destination: OutboxDraftInput['destination'];
    text: string;
    blocks: readonly unknown[] | null;
  },
  destinationBinding: string,
): Promise<string> {
  const issued = await approvalService.issue(ctx, {
    action: 'slack.post',
    payload: {
      destination: message.destination,
      text: message.text,
      blocks: message.blocks,
    },
    binding: { destination: destinationBinding },
  });
  expect(issued.ok).toBe(true);
  if (!issued.ok) {
    return '';
  }
  return issued.value.id;
}

describe('OutboxService approval binding', () => {
  it('rejects approval issued for one destination when the message targets another', async () => {
    const deps = buildDeps(new StaticToggles());
    const { service, approvalService } = buildService(deps, new ConfigurableScanner());
    const drafted = await service.draft(ctx, draftInput());
    expect(drafted.ok).toBe(true);
    if (!drafted.ok) {
      return;
    }
    const wrongBinding = slackDestinationBinding({ type: 'dm', to: 'self' });
    const approvalId = await issueSlackApproval(approvalService, deps, draftInput(), wrongBinding);
    const approved = await service.approve(ctx, drafted.value.id, approvalId);
    expect(approved.ok).toBe(false);
    if (approved.ok) {
      return;
    }
    expect(approved.error.code).toBe('approval_invalid');
  });

  it('returns a draft after editing text once approval was obtained', async () => {
    const deps = buildDeps(new StaticToggles());
    const { service, approvalService } = buildService(deps, new ConfigurableScanner());
    const drafted = await service.draft(ctx, draftInput());
    expect(drafted.ok).toBe(true);
    if (!drafted.ok) {
      return;
    }
    const binding = slackDestinationBinding(drafted.value.destination);
    const approvalId = await issueSlackApproval(approvalService, deps, draftInput(), binding);
    const approved = await service.approve(ctx, drafted.value.id, approvalId);
    expect(approved.ok).toBe(true);
    if (!approved.ok) {
      return;
    }
    const edited = await service.edit(ctx, drafted.value.id, { text: 'updated copy' });
    expect(edited.ok).toBe(true);
    if (!edited.ok) {
      return;
    }
    expect(edited.value.status).toBe('draft');
    const rerequested = await service.requestApproval(ctx, drafted.value.id);
    expect(rerequested.ok).toBe(true);
    if (!rerequested.ok) {
      return;
    }
    expect(rerequested.value.status).toBe('awaiting_approval');
    const newApprovalId = await issueSlackApproval(
      approvalService,
      deps,
      { ...draftInput(), text: 'updated copy' },
      binding,
    );
    const reapproved = await service.approve(ctx, drafted.value.id, newApprovalId);
    expect(reapproved.ok).toBe(true);
    const replay = await service.approve(ctx, drafted.value.id, approvalId);
    expect(replay.ok).toBe(false);
    if (replay.ok) {
      return;
    }
    expect(replay.error.code).toBe('conflict');
  });

  it('consumes every approval once before approved, including qualifying self-DM', async () => {
    const deps = buildDeps(new StaticToggles({ 'slack.selfDmException': 'on' }));
    const {
      service,
      approvalService,
      deps: appDeps,
    } = buildService(deps, new ConfigurableScanner());
    const digest = await service.draft(
      ctx,
      draftInput({
        destination: { type: 'dm', to: 'self' },
        source: { kind: 'digest', id: 'dg_1' },
      }),
    );
    expect(digest.ok).toBe(true);
    if (!digest.ok) {
      return;
    }
    const autoApproved = await service.approve(ctx, digest.value.id, undefined);
    expect(autoApproved.ok).toBe(true);
    const channelDraft = await service.draft(ctx, draftInput());
    expect(channelDraft.ok).toBe(true);
    if (!channelDraft.ok) {
      return;
    }
    const binding = slackDestinationBinding(channelDraft.value.destination);
    const approvalId = await issueSlackApproval(approvalService, deps, draftInput(), binding);
    const approved = await service.approve(ctx, channelDraft.value.id, approvalId);
    expect(approved.ok).toBe(true);
    const consumed = await appDeps.uow.run((tx: Tx) =>
      approvalService.consume(tx, {
        approvalId,
        action: 'slack.post',
        payload: {
          destination: channelDraft.value.destination,
          text: channelDraft.value.text,
          blocks: channelDraft.value.blocks,
        },
        binding: { destination: binding },
      }),
    );
    expect(consumed.ok).toBe(false);
    if (consumed.ok) {
      return;
    }
    expect(consumed.error.code).toBe('approval_used');
    const sent = await service.send(ctx, channelDraft.value.id);
    expect(sent.ok).toBe(true);
  });
});

describe('OutboxService scanning and allowlist', () => {
  it('keeps draft and returns forbidden when scan finds personal data', async () => {
    const deps = buildDeps(new StaticToggles());
    const { service } = buildService(
      deps,
      new ConfigurableScanner({ secrets: 0, pii: 1, customerIds: 0 }),
    );
    const drafted = await service.draft(ctx, draftInput());
    expect(drafted.ok).toBe(false);
    if (drafted.ok) {
      return;
    }
    expect(drafted.error.code).toBe('forbidden');
    const listed = await service.list(ctx, { status: 'draft' });
    expect(listed.ok).toBe(true);
    if (!listed.ok) {
      return;
    }
    expect(listed.value[0]?.scan?.pii).toBe(1);
  });

  it('rejects a destination that is not allowlisted', async () => {
    const deps = buildDeps(new StaticToggles());
    const { service } = buildService(deps, new ConfigurableScanner());
    const drafted = await service.draft(
      ctx,
      draftInput({ destination: { type: 'channel', to: 'C-external' } }),
    );
    expect(drafted.ok).toBe(false);
    if (drafted.ok) {
      return;
    }
    expect(drafted.error.code).toBe('forbidden');
  });
});

describe('OutboxService delivery paths and limits', () => {
  it('uses copy and deep link without calling the poster when slack.post is off', async () => {
    const deps = buildDeps(new StaticToggles({ 'slack.post': 'off' }));
    const poster = new FakeSlackPoster();
    const { service, approvalService } = buildService(deps, new ConfigurableScanner(), poster);
    const drafted = await service.draft(ctx, draftInput());
    expect(drafted.ok).toBe(true);
    if (!drafted.ok) {
      return;
    }
    const binding = slackDestinationBinding(drafted.value.destination);
    const approvalId = await issueSlackApproval(approvalService, deps, draftInput(), binding);
    await service.approve(ctx, drafted.value.id, approvalId);
    const sent = await service.send(ctx, drafted.value.id);
    expect(sent.ok).toBe(true);
    if (!sent.ok) {
      return;
    }
    expect(sent.value.kind).toBe('copy_and_deep_link');
    expect(poster.calls).toHaveLength(0);
  });

  it('returns rate_limited on the eleventh send of the day', async () => {
    const deps = buildDeps(new StaticToggles({ 'slack.post': 'off' }), new StaticSettings());
    const repo = new InMemoryOutboxRepository();
    const poster = new FakeSlackPoster();
    const approvalsRepo = new InMemoryApprovalRepository();
    const approvalService = new ApprovalService(deps, { approvals: approvalsRepo });
    const service = new OutboxService(
      deps,
      {
        outbox: repo,
        scanner: new ConfigurableScanner(),
        allowlist: { load: () => Promise.resolve(allowlistSnapshot()) },
        poster,
        links: { build: (destination) => `slack://${slackDestinationBinding(destination)}` },
        approvals: approvalService,
      },
      { approvalIssuer: approvalService },
    );
    for (let index = 0; index < 10; index += 1) {
      const drafted = await service.draft(ctx, draftInput({ text: `msg-${index}` }));
      expect(drafted.ok).toBe(true);
      if (!drafted.ok) {
        return;
      }
      const binding = slackDestinationBinding(drafted.value.destination);
      const approvalId = await issueSlackApproval(
        approvalService,
        deps,
        draftInput({ text: `msg-${index}` }),
        binding,
      );
      await service.approve(ctx, drafted.value.id, approvalId);
      const sent = await service.send(ctx, drafted.value.id);
      expect(sent.ok).toBe(true);
    }
    const extra = await service.draft(ctx, draftInput({ text: 'one-too-many' }));
    expect(extra.ok).toBe(true);
    if (!extra.ok) {
      return;
    }
    const binding = slackDestinationBinding(extra.value.destination);
    const approvalId = await issueSlackApproval(
      approvalService,
      deps,
      draftInput({ text: 'one-too-many' }),
      binding,
    );
    await service.approve(ctx, extra.value.id, approvalId);
    const blocked = await service.send(ctx, extra.value.id);
    expect(blocked.ok).toBe(false);
    if (blocked.ok) {
      return;
    }
    expect(blocked.error.code).toBe('rate_limited');
  });
});

describe('OutboxService slack_app delivery', () => {
  it('records ts and permalink, emits outbox.sent, and reuses idempotency key after rejection', async () => {
    const deps = buildDeps(new StaticToggles({ 'slack.post': 'on' }));
    const poster = new FakeSlackPoster();
    poster.setOutcome({
      kind: 'rejected',
      statusCode: 400,
      beforeSideEffect: true,
    });
    const { service, approvalService, outbox } = buildService(
      deps,
      new ConfigurableScanner(),
      poster,
    );
    const drafted = await service.draft(ctx, draftInput());
    expect(drafted.ok).toBe(true);
    if (!drafted.ok) {
      return;
    }
    const binding = slackDestinationBinding(drafted.value.destination);
    const approvalId = await issueSlackApproval(approvalService, deps, draftInput(), binding);
    await service.approve(ctx, drafted.value.id, approvalId);
    const failed = await service.send(ctx, drafted.value.id);
    expect(failed.ok).toBe(false);
    const failedRow = await deps.uow.read((tx) => outbox.findById(tx, drafted.value.id));
    expect(failedRow?.status).toBe('failed');
    const firstKey = failedRow?.idempotencyKey;
    expect(firstKey).toBeDefined();

    poster.setOutcome({
      kind: 'confirmed',
      ts: '999.001',
      permalink: 'https://slack.example/archives/C/999.001',
    });
    const posted = await service.send(ctx, drafted.value.id);
    expect(posted.ok).toBe(true);
    if (!posted.ok) {
      return;
    }
    expect(poster.calls).toHaveLength(2);
    expect(poster.calls[0]?.idempotencyKey).toBe(firstKey);
    expect(poster.calls[1]?.idempotencyKey).toBe(firstKey);
    const stored = await deps.uow.read((tx) => outbox.findById(tx, drafted.value.id));
    expect(stored?.ts).toBe('999.001');
    expect(stored?.permalink).toBe('https://slack.example/archives/C/999.001');
    expect(stored?.postedAt).toBeDefined();
    const events = deps.events as RecordingEventSink;
    const sentEvent = events.events.find((entry) => entry.type === 'outbox.sent');
    expect(sentEvent?.payload).toEqual({
      outboxId: drafted.value.id,
      destination: binding,
      payloadHash: posted.value.message.payloadHash,
      deliveryPath: 'slack_app',
      permalink: 'https://slack.example/archives/C/999.001',
    });
  });

  it('resolveUnknown marks sent and appends outbox.sent when lookup confirms delivery', async () => {
    const deps = buildDeps(new StaticToggles({ 'slack.post': 'on' }));
    const poster = new FakeSlackPoster();
    poster.setOutcome({ kind: 'indeterminate', sent: true });
    const { service, approvalService, outbox } = buildService(
      deps,
      new ConfigurableScanner(),
      poster,
    );
    const drafted = await service.draft(ctx, draftInput());
    expect(drafted.ok).toBe(true);
    if (!drafted.ok) {
      return;
    }
    const binding = slackDestinationBinding(drafted.value.destination);
    const approvalId = await issueSlackApproval(approvalService, deps, draftInput(), binding);
    await service.approve(ctx, drafted.value.id, approvalId);
    await service.send(ctx, drafted.value.id);
    const resolved = await service.resolveUnknown(ctx, drafted.value.id, 'found', {
      confirmed: true,
      permalink: 'https://slack.example/archives/C/resolved',
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    expect(resolved.value.status).toBe('sent');
    const stored = await deps.uow.read((tx) => outbox.findById(tx, drafted.value.id));
    expect(stored?.permalink).toBe('https://slack.example/archives/C/resolved');
    const events = deps.events as RecordingEventSink;
    expect(events.events.some((entry) => entry.type === 'outbox.sent')).toBe(true);
  });
});

describe('OutboxService unknown delivery outcomes', () => {
  it('marks unknown on poster timeout and does not call the poster again on resend', async () => {
    const deps = buildDeps(new StaticToggles({ 'slack.post': 'on' }));
    const poster = new FakeSlackPoster();
    poster.setOutcome({ kind: 'indeterminate', sent: true });
    const { service, approvalService } = buildService(deps, new ConfigurableScanner(), poster);
    const drafted = await service.draft(ctx, draftInput());
    expect(drafted.ok).toBe(true);
    if (!drafted.ok) {
      return;
    }
    const binding = slackDestinationBinding(drafted.value.destination);
    const approvalId = await issueSlackApproval(approvalService, deps, draftInput(), binding);
    await service.approve(ctx, drafted.value.id, approvalId);
    const first = await service.send(ctx, drafted.value.id);
    expect(first.ok).toBe(false);
    poster.calls.length = 0;
    const second = await service.send(ctx, drafted.value.id);
    expect(second.ok).toBe(false);
    expect(poster.calls).toHaveLength(0);
  });
});

describe('OutboxService payload hash helper', () => {
  it('matches hashPayload for slack.post consume payloads', () => {
    const destination = { type: 'channel' as const, to: 'C-internal' };
    const payload = { destination, text: 'hello', blocks: null };
    expect(hashPayload(payload)).toBe(
      outboxPayloadHash(destination, 'hello', null).ok
        ? (outboxPayloadHash(destination, 'hello', null) as { ok: true; value: string }).value
        : '',
    );
  });
});
