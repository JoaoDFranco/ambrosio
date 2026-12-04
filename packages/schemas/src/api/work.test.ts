// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import {
  AnswerIntakeQuestionsRequest,
  ChangeIntakeDepthRequest,
  DecideIntakeToolRequest,
  ImportWorkItemRow,
  ImportWorkItemsRequest,
  IntakeQuestionSendResponse,
  IntakeRunResponse,
  RunResponse,
  StartIntakeRequest,
  WORK_ROUTES,
  WorkItemResponse,
} from './work';

const sha256 = `sha256:${'a'.repeat(64)}`;

describe('work API schemas', () => {
  it('registers twenty-seven work module routes', () => {
    expect(WORK_ROUTES).toHaveLength(27);
  });

  it('WorkItemResponse allows null importedVia for studio and local origins', () => {
    expect(
      Value.Check(WorkItemResponse, {
        id: '018f1234-5678-7890-abcd-ef1234567890',
        title: 'Example',
        origin: 'studio',
        importedVia: null,
        status: 'inbox',
        createdAt: '2026-03-28T12:00:00Z',
        updatedAt: '2026-03-28T12:00:00Z',
      }),
    ).toBe(true);
    expect(
      Value.Check(WorkItemResponse, {
        id: '018f1234-5678-7890-abcd-ef1234567890',
        title: 'Example',
        origin: 'imported',
        importedVia: 'key',
        status: 'intake',
        intakeSubstate: 'gathering',
        createdAt: '2026-03-28T12:00:00Z',
        updatedAt: '2026-03-28T12:00:00Z',
      }),
    ).toBe(true);
  });

  it('StartIntakeRequest accepts baseline, standard and deep', () => {
    expect(Value.Check(StartIntakeRequest, { depth: 'standard' })).toBe(true);
    expect(Value.Check(StartIntakeRequest, { depth: 'baseline' })).toBe(true);
    expect(Value.Check(StartIntakeRequest, { depth: 'minimal' as 'baseline' })).toBe(false);
  });

  it('AnswerIntakeQuestionsRequest accepts dontKnow without answer text', () => {
    expect(
      Value.Check(AnswerIntakeQuestionsRequest, {
        answers: [{ questionId: '018f1234-5678-7890-abcd-ef1234567890', dontKnow: true }],
      }),
    ).toBe(true);
  });

  it('ChangeIntakeDepthRequest accepts baseline through deep with optional reason', () => {
    expect(Value.Check(ChangeIntakeDepthRequest, { depth: 'standard', reason: 'I wrote it' })).toBe(
      true,
    );
  });

  it('DecideIntakeToolRequest rejects unknown decisions', () => {
    expect(Value.Check(DecideIntakeToolRequest, { decision: 'approved' })).toBe(true);
    expect(Value.Check(DecideIntakeToolRequest, { decision: 'maybe' })).toBe(false);
  });

  it('ImportWorkItemsRequest rejects mixed import selectors', () => {
    expect(Value.Check(ImportWorkItemsRequest, { keys: ['Y'], parent: 'Z' })).toBe(false);
  });

  it('RunResponse aligns run and step statuses with stored enums', () => {
    expect(
      Value.Check(RunResponse, {
        id: '018f1234-5678-7890-abcd-ef1234567890',
        workItemId: '018f1234-5678-7890-abcd-ef1234567891',
        planId: '018f1234-5678-7890-abcd-ef1234567892',
        workflowKey: 'core/default',
        status: 'queued',
        runner: 'manual',
        startedAt: null,
        completedAt: null,
        steps: [
          {
            id: 'step-1',
            role: 'lint',
            kind: 'deterministic',
            status: 'queued',
          },
        ],
        gates: [],
      }),
    ).toBe(true);
    expect(
      Value.Check(RunResponse, {
        id: '018f1234-5678-7890-abcd-ef1234567890',
        workItemId: '018f1234-5678-7890-abcd-ef1234567891',
        planId: '018f1234-5678-7890-abcd-ef1234567892',
        workflowKey: 'core/default',
        status: 'pending',
        runner: 'manual',
        startedAt: '2026-03-28T12:00:00Z',
        completedAt: null,
        steps: [],
        gates: [],
      }),
    ).toBe(false);
  });

  it('RunResponse requires blueprint hashes on agent steps only', () => {
    const baseRun = {
      id: '018f1234-5678-7890-abcd-ef1234567890',
      workItemId: '018f1234-5678-7890-abcd-ef1234567891',
      planId: '018f1234-5678-7890-abcd-ef1234567892',
      workflowKey: 'core/default',
      status: 'running' as const,
      runner: 'manual' as const,
      startedAt: '2026-03-28T12:00:00Z',
      completedAt: null,
      gates: [],
    };
    expect(
      Value.Check(RunResponse, {
        ...baseRun,
        steps: [
          {
            id: 'step-agent',
            role: 'implement',
            kind: 'agent',
            blueprintKey: 'core/implementer',
            blueprintVersion: '1.0.0',
            blueprintHash: sha256,
            status: 'running',
          },
        ],
      }),
    ).toBe(true);
    expect(
      Value.Check(RunResponse, {
        ...baseRun,
        steps: [
          {
            id: 'step-agent',
            role: 'implement',
            kind: 'agent',
            blueprintKey: 'core/implementer',
            blueprintVersion: '1.0.0',
            status: 'running',
          },
        ],
      }),
    ).toBe(false);
    expect(
      Value.Check(RunResponse, {
        ...baseRun,
        steps: [
          {
            id: 'step-agent',
            role: 'implement',
            kind: 'agent',
            blueprintKey: 'core/implementer',
            blueprintVersion: '1.0.0',
            blueprintHash: 'd'.repeat(64),
            status: 'running',
          },
        ],
      }),
    ).toBe(false);
  });

  it('IntakeRunResponse intake sources require closed status and classification', () => {
    const base = {
      id: '018f1234-5678-7890-abcd-ef1234567890',
      workItemId: '018f1234-5678-7890-abcd-ef1234567891',
      depth: 'standard' as const,
      depthReasons: [],
      budget: { minutes: 10, researchers: 1 },
      spent: { minutes: 0, researchers: 0 },
      dossier: null,
      dossierHash: null,
      stale: false,
      questions: [],
    };
    expect(
      Value.Check(IntakeRunResponse, {
        ...base,
        sources: [
          {
            kind: 'ticket',
            ref: 'DEMO-1',
            status: 'read',
            classification: 'internal',
            fetchedAt: '2026-03-28T12:00:00Z',
          },
        ],
      }),
    ).toBe(true);
    expect(
      Value.Check(IntakeRunResponse, {
        ...base,
        sources: [
          {
            kind: 'ticket',
            ref: 'DEMO-1',
            status: 'pending',
            fetchedAt: '2026-03-28T12:00:00Z',
          },
        ],
      }),
    ).toBe(false);
    expect(
      Value.Check(IntakeRunResponse, {
        ...base,
        sources: [
          {
            kind: 'ticket',
            ref: 'DEMO-1',
            status: 'read',
            classification: 'unknown',
            fetchedAt: '2026-03-28T12:00:00Z',
          },
        ],
      }),
    ).toBe(false);
  });

  it('WorkItemResponse accepts rows without optional list fields', () => {
    expect(
      Value.Check(WorkItemResponse, {
        id: '018f1234-5678-7890-abcd-ef1234567890',
        title: 'Example',
        origin: 'imported',
        importedVia: 'key',
        status: 'inbox',
        ticketKey: 'PROJ-1',
        createdAt: '2026-03-28T12:00:00Z',
        updatedAt: '2026-03-28T12:00:00Z',
      }),
    ).toBe(true);
  });

  it('ImportWorkItemRow rejects unknown disposition values', () => {
    const baseItem = {
      id: '018f1234-5678-7890-abcd-ef1234567890',
      title: 'Example',
      origin: 'imported' as const,
      importedVia: 'key' as const,
      status: 'inbox' as const,
      createdAt: '2026-03-28T12:00:00Z',
      updatedAt: '2026-03-28T12:00:00Z',
    };
    expect(
      Value.Check(ImportWorkItemRow, {
        item: baseItem,
        disposition: 'created',
        readiness: { definitionOfReady: 'passes', missing: [], blocking: [] },
      }),
    ).toBe(true);
    expect(
      Value.Check(ImportWorkItemRow, {
        item: baseItem,
        disposition: 'duplicate',
        readiness: { definitionOfReady: 'passes', missing: [], blocking: [] },
      }),
    ).toBe(false);
  });

  it('IntakeQuestionSendResponse types operation as TicketOperationStatus', () => {
    expect(
      Value.Check(IntakeQuestionSendResponse, {
        questionId: '018f1234-5678-7890-abcd-ef1234567890',
        operation: { status: 'pending' },
      }),
    ).toBe(true);
    expect(
      Value.Check(IntakeQuestionSendResponse, {
        questionId: '018f1234-5678-7890-abcd-ef1234567890',
        operation: { status: 'pending', needsRecoveryConfirmation: true },
      }),
    ).toBe(true);
  });
});
