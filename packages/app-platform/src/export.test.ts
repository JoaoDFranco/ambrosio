// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, ApprovalGate, UseCaseContext } from '@ambrosio/app-kit';
import {
  AllowAllApprovalGate,
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { appError, err, ok } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import type { AcceptedProposalSource } from './model-registration';
import { ModelRegistrationService } from './model-registration';
import { InMemoryExportWriter, InMemoryModelRegistrations } from './testing/gateway-fakes';

const WORKSPACE = '22222222-2222-4222-8222-222222222222';
const REQUEST = '33333333-3333-4333-8333-333333333333';
const ctx: UseCaseContext = { actor: 'test', workspaceId: WORKSPACE, requestId: REQUEST };

function buildDeps(toggles: StaticToggles): AppDeps {
  const clock = { now: () => new Date('2026-01-01T12:00:00.000Z') };
  return {
    clock,
    ids: { next: () => '00000000-0000-4000-8000-000000000001' },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    settings: new StaticSettings(),
    toggles,
    logger: newRecordingLogger(),
  };
}

const proposalSource: AcceptedProposalSource = {
  loadByIds: (_ctx, ids) =>
    Promise.resolve(
      ok(
        ids.map((id) => ({
          id,
          workspaceId: WORKSPACE,
          classification: 'confidential' as const,
          visibility: 'personal' as const,
          fields: { body: `proposal:${id}` },
        })),
      ),
    ),
};

describe('ModelRegistrationService exportAcceptedProposals', () => {
  it('returns forbidden for public destinations without writing a file', async () => {
    const writer = new InMemoryExportWriter();
    const clock = { now: () => new Date('2026-01-01T12:00:00.000Z') };
    const service = new ModelRegistrationService(
      buildDeps(new StaticToggles({ 'export.allowConfidential': 'on' })),
      {
        registrations: new InMemoryModelRegistrations(),
        proposals: proposalSource,
        exports: writer,
        approvals: new AllowAllApprovalGate(clock),
      },
    );
    const result = await service.exportAcceptedProposals(ctx, {
      proposalIds: ['p1'],
      targetVisibility: 'public',
      destinationPath: '/tmp/out.jsonl',
      approvalId: 'appr-1',
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('forbidden');
    expect(writer.writes).toHaveLength(0);
  });

  it('returns toggle_off when confidential export is disabled', async () => {
    const writer = new InMemoryExportWriter();
    const clock = { now: () => new Date('2026-01-01T12:00:00.000Z') };
    const service = new ModelRegistrationService(buildDeps(new StaticToggles()), {
      registrations: new InMemoryModelRegistrations(),
      proposals: proposalSource,
      exports: writer,
      approvals: new AllowAllApprovalGate(clock),
    });
    const result = await service.exportAcceptedProposals(ctx, {
      proposalIds: ['p1'],
      targetVisibility: 'personal',
      destinationPath: '/tmp/out.jsonl',
      approvalId: 'appr-1',
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('toggle_off');
    expect(writer.writes).toHaveLength(0);
  });

  it('writes confidential accepted proposals as JSONL after approval consumption', async () => {
    const writer = new InMemoryExportWriter();
    const clock = { now: () => new Date('2026-01-01T12:00:00.000Z') };
    const service = new ModelRegistrationService(
      buildDeps(new StaticToggles({ 'export.allowConfidential': 'on' })),
      {
        registrations: new InMemoryModelRegistrations(),
        proposals: proposalSource,
        exports: writer,
        approvals: new AllowAllApprovalGate(clock),
      },
    );
    const result = await service.exportAcceptedProposals(ctx, {
      proposalIds: ['p1'],
      targetVisibility: 'personal',
      destinationPath: '/tmp/out.jsonl',
      approvalId: 'appr-1',
    });
    expect(result.ok).toBe(true);
    expect(writer.writes).toHaveLength(1);
    expect(writer.writes[0]?.body).toContain('confidential');
  });

  it('writes confidential classification even when the source item is internal', async () => {
    const writer = new InMemoryExportWriter();
    const clock = { now: () => new Date('2026-01-01T12:00:00.000Z') };
    const internalSource: AcceptedProposalSource = {
      loadByIds: (_ctx, ids) =>
        Promise.resolve(
          ok(
            ids.map((id) => ({
              id,
              workspaceId: WORKSPACE,
              classification: 'internal' as const,
              visibility: 'personal' as const,
              fields: { body: `proposal:${id}` },
            })),
          ),
        ),
    };
    const service = new ModelRegistrationService(
      buildDeps(new StaticToggles({ 'export.allowConfidential': 'on' })),
      {
        registrations: new InMemoryModelRegistrations(),
        proposals: internalSource,
        exports: writer,
        approvals: new AllowAllApprovalGate(clock),
      },
    );
    const result = await service.exportAcceptedProposals(ctx, {
      proposalIds: ['p1'],
      targetVisibility: 'personal',
      destinationPath: '/tmp/out.jsonl',
      approvalId: 'appr-1',
    });
    expect(result.ok).toBe(true);
    const line = JSON.parse(writer.writes[0]?.body.split('\n')[0] ?? '{}') as {
      classification: string;
    };
    expect(line.classification).toBe('confidential');
  });

  it('returns forbidden for an exclusion-only batch without consuming approval', async () => {
    const writer = new InMemoryExportWriter();
    let consumeCalls = 0;
    const approvals: ApprovalGate = {
      consume: () => {
        consumeCalls += 1;
        return Promise.resolve(
          ok({
            approvalId: 'appr-1',
            payloadHash: 'sha256:000',
            consumedAt: '2026-01-01T12:00:00.000Z',
          }),
        );
      },
    };
    const restrictedSource: AcceptedProposalSource = {
      loadByIds: (_ctx, ids) =>
        Promise.resolve(
          ok(
            ids.map((id) => ({
              id,
              workspaceId: WORKSPACE,
              classification: 'restricted' as const,
              visibility: 'personal' as const,
              fields: { body: `proposal:${id}` },
            })),
          ),
        ),
    };
    const service = new ModelRegistrationService(
      buildDeps(new StaticToggles({ 'export.allowConfidential': 'on' })),
      {
        registrations: new InMemoryModelRegistrations(),
        proposals: restrictedSource,
        exports: writer,
        approvals,
      },
    );
    const result = await service.exportAcceptedProposals(ctx, {
      proposalIds: ['p1'],
      targetVisibility: 'personal',
      destinationPath: '/tmp/out.jsonl',
      approvalId: 'appr-1',
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('forbidden');
    expect(consumeCalls).toBe(0);
    expect(writer.writes).toHaveLength(0);
  });

  it('leaves no write when approval consumption fails', async () => {
    const writer = new InMemoryExportWriter();
    const approvals: ApprovalGate = {
      consume: () => Promise.resolve(err(appError('forbidden', 'Approval was rejected.'))),
    };
    const service = new ModelRegistrationService(
      buildDeps(new StaticToggles({ 'export.allowConfidential': 'on' })),
      {
        registrations: new InMemoryModelRegistrations(),
        proposals: proposalSource,
        exports: writer,
        approvals,
      },
    );
    const result = await service.exportAcceptedProposals(ctx, {
      proposalIds: ['p1'],
      targetVisibility: 'personal',
      destinationPath: '/tmp/out.jsonl',
      approvalId: 'appr-1',
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('forbidden');
    expect(writer.writes).toHaveLength(0);
  });
});
