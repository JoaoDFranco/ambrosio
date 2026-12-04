// SPDX-License-Identifier: Apache-2.0
import type { EventEnvelope, PlanResponse, RunResponse } from '@ambrosio/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RunPage } from './run-page';

const hooks = vi.hoisted(() => ({
  useRun: vi.fn(),
  useRunEvents: vi.fn(),
  usePlan: vi.fn(),
  useCancelRun: vi.fn(),
  useAddRunNote: vi.fn(),
  useDecideGate: vi.fn(),
  useCreateApproval: vi.fn(),
  useToggles: vi.fn(),
}));

vi.mock('../../api/hooks/work', () => ({
  useRun: hooks.useRun,
  useRunEvents: hooks.useRunEvents,
  usePlan: hooks.usePlan,
  useCancelRun: hooks.useCancelRun,
  useAddRunNote: hooks.useAddRunNote,
  useDecideGate: hooks.useDecideGate,
}));

vi.mock('../../api/hooks/platform', () => ({
  useCreateApproval: hooks.useCreateApproval,
  useToggles: hooks.useToggles,
}));

const RUN_ID = '77777777-7777-4777-8777-777777777777';
const PLAN_ID = '66666666-6666-4666-8666-666666666666';
const INTAKE_ID = '33333333-3333-4333-8333-333333333333';
const APPROVAL_ID = '88888888-8888-4888-8888-888888888888';

function agentStep(id: string, role: string, status: 'running' | 'queued' | 'succeeded') {
  return {
    id,
    role,
    kind: 'agent' as const,
    blueprintKey: 'coder',
    blueprintVersion: '1',
    blueprintHash: `sha256:${'a'.repeat(64)}`,
    status,
  };
}

function run(overrides: Partial<RunResponse> = {}): RunResponse {
  return {
    id: RUN_ID,
    workItemId: '11111111-1111-4111-8111-111111111111',
    planId: PLAN_ID,
    workflowKey: 'workflow/implement',
    status: 'running',
    runner: 'cursor-sdk-local',
    startedAt: '2026-01-01T10:00:00.000Z',
    completedAt: null,
    steps: [
      agentStep('implement', 'Implementer', 'running'),
      agentStep('review', 'Reviewer', 'queued'),
    ],
    gates: [],
    ...overrides,
  };
}

let eventCounter = 0;

function event(type: EventEnvelope['type'], payload: Record<string, unknown>): EventEnvelope {
  eventCounter += 1;
  return {
    id: `00000000-0000-4000-8000-${String(eventCounter).padStart(12, '0')}`,
    type,
    aggregate: 'run',
    aggregateId: RUN_ID,
    occurredAt: '2026-01-01T10:00:00.000Z',
    actor: 'system',
    payload,
  };
}

function plan(): PlanResponse {
  return {
    id: PLAN_ID,
    plan: {
      planId: PLAN_ID,
      workItem: 'PROJ-1',
      profile: 'engineering',
      variant: 'default',
      intake: {
        id: INTAKE_ID,
        origin: 'imported',
        depth: 'standard',
        dossierHash: `sha256:${'d'.repeat(64)}`,
        openBlockingQuestions: 0,
        assumptions: [],
      },
      steps: [
        {
          id: 'review',
          role: 'Reviewer',
          blueprint: 'critic@1',
          modelClass: 'reviewer',
          harness: 'gemini',
          dependsOn: [],
        },
      ],
      expectedPrs: [],
      prEdges: [],
      policyBundleHash: `sha256:${'c'.repeat(64)}`,
      risks: [],
      questions: [],
      estimate: { minutes: 10, cursorUsage: 'low' },
    },
    planHash: `sha256:${'a'.repeat(64)}`,
    dossierHash: `sha256:${'d'.repeat(64)}`,
    intakeRunId: INTAKE_ID,
    stale: false,
    status: 'approved',
  };
}

function query<T>(data: T) {
  return { data, isLoading: false, isError: false, error: null, refetch: vi.fn() };
}

type Mutation = {
  mutate: ReturnType<typeof vi.fn>;
  mutateAsync: ReturnType<typeof vi.fn>;
  isPending: boolean;
};

function mutation(): Mutation {
  return { mutate: vi.fn(), mutateAsync: vi.fn().mockResolvedValue({}), isPending: false };
}

let mutations: Record<'cancel' | 'note' | 'decide' | 'approval', Mutation>;

function streamOf(events: readonly EventEnvelope[], status: 'open' | 'error' = 'open') {
  return { events, status, lastEventId: undefined };
}

function renderPage(): ReturnType<typeof render> {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/ws/acme/runs/${RUN_ID}`]}>
        <Routes>
          <Route path="/ws/:slug/runs/:id" element={<RunPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  eventCounter = 0;
  mutations = { cancel: mutation(), note: mutation(), decide: mutation(), approval: mutation() };
  mutations.approval.mutateAsync.mockResolvedValue({ id: APPROVAL_ID });
  hooks.useRun.mockReturnValue(query(run()));
  hooks.useRunEvents.mockReturnValue(streamOf([]));
  hooks.usePlan.mockReturnValue(query(plan()));
  hooks.useCancelRun.mockReturnValue(mutations.cancel);
  hooks.useAddRunNote.mockReturnValue(mutations.note);
  hooks.useDecideGate.mockReturnValue(mutations.decide);
  hooks.useCreateApproval.mockReturnValue(mutations.approval);
  hooks.useToggles.mockReturnValue(query({ items: [] }));
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('RunPage', () => {
  it('shows the status and a link to the plan', () => {
    renderPage();
    expect(screen.getByTestId('run-status').textContent).toBe('Running');
    expect(screen.getByTestId('run-plan-link').getAttribute('href')).toBe(
      `/ws/acme/plans/${PLAN_ID}`,
    );
    expect(screen.getByTestId('run-timeline')).toBeTruthy();
  });

  it('names the harness that ran each step from the stream or the plan', () => {
    hooks.useRunEvents.mockReturnValue(
      streamOf([
        event('run.step.started', {
          stepId: 'implement',
          title: 'Implementer',
          harness: 'claude-code',
          modelFamily: 'sonnet',
        }),
      ]),
    );
    renderPage();
    expect(screen.getByTestId('run-step-harness-0').textContent).toBe('Claude Code');
    expect(screen.getByText('sonnet')).toBeTruthy();
    expect(screen.getByTestId('run-step-harness-1').textContent).toBe('Gemini');
  });

  it('shows the denied capability for a step the cage denied', () => {
    hooks.useRunEvents.mockReturnValue(
      streamOf([
        event('run.step.completed', {
          stepId: 'implement',
          status: 'failed',
          harness: 'codex',
          cage: { status: 'denied', capability: 'network access' },
        }),
      ]),
    );
    renderPage();
    expect(screen.getByTestId('run-step-denied-0').textContent).toContain('network access');
  });

  it('shows the reconnect banner while the stream reconnects', () => {
    hooks.useRunEvents.mockReturnValue(streamOf([], 'error'));
    renderPage();
    expect(screen.getByTestId('stream-reconnecting')).toBeTruthy();
  });

  it('asks for confirmation before cancelling and then cancels with a reason', async () => {
    renderPage();
    await userEvent.click(screen.getByTestId('run-cancel'));
    expect(mutations.cancel.mutateAsync).not.toHaveBeenCalled();
    const dialog = screen.getByTestId('run-cancel-dialog');
    expect(within(dialog).getByTestId('run-cancel-confirm').hasAttribute('disabled')).toBe(true);
    await userEvent.type(within(dialog).getByTestId('run-cancel-reason'), 'wrong ticket');
    await userEvent.click(within(dialog).getByTestId('run-cancel-confirm'));
    await waitFor(() => {
      expect(mutations.cancel.mutateAsync).toHaveBeenCalledWith({
        id: RUN_ID,
        reason: 'wrong ticket',
      });
    });
  });

  it('disables cancel for a finished run', () => {
    hooks.useRun.mockReturnValue(query(run({ status: 'succeeded' })));
    renderPage();
    expect(screen.getByTestId('run-cancel').hasAttribute('disabled')).toBe(true);
  });

  it('approves a pr_open gate through the dialog with the github.pr.create action', async () => {
    hooks.useRun.mockReturnValue(
      query(
        run({
          status: 'waiting_gate',
          gates: [{ id: 'gate-pr', status: 'pending', label: 'Open the PR' }],
        }),
      ),
    );
    hooks.useRunEvents.mockReturnValue(
      streamOf([
        event('gate.requested', {
          gateId: 'gate-pr',
          stepId: 'review',
          kind: 'pr_open',
          destination: 'acme/app',
          payload: { title: 'Add export', head: 'feature' },
        }),
      ]),
    );
    renderPage();
    await userEvent.click(screen.getByTestId('gate-card-gate-pr-approve'));
    const dialog = screen.getByTestId('confirm-write-dialog');
    expect(dialog.textContent).toContain('github.pr.create');
    await userEvent.click(within(dialog).getByText('Confirm'));
    await waitFor(() => {
      expect(mutations.decide.mutateAsync).toHaveBeenCalledWith({
        id: RUN_ID,
        gateId: 'gate-pr',
        decision: 'approved',
        approvalId: APPROVAL_ID,
      });
    });
    expect(mutations.approval.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'github.pr.create' }),
    );
  });

  it('keeps a pr_open gate read-only when no payload was stored', () => {
    hooks.useRun.mockReturnValue(
      query(
        run({
          status: 'waiting_gate',
          gates: [{ id: 'gate-pr', status: 'pending', label: 'Open the PR' }],
        }),
      ),
    );
    hooks.useRunEvents.mockReturnValue(
      streamOf([event('gate.requested', { gateId: 'gate-pr', stepId: 'review', kind: 'pr_open' })]),
    );
    renderPage();
    expect(screen.queryByTestId('gate-card-gate-pr-approve')).toBeNull();
    expect(screen.getByTestId('gate-card-gate-pr-read-only')).toBeTruthy();
  });

  it('keeps a pr_open gate read-only when the stored hash does not match the payload', () => {
    hooks.useRun.mockReturnValue(
      query(
        run({
          status: 'waiting_gate',
          gates: [{ id: 'gate-pr', status: 'pending', label: 'Open the PR' }],
        }),
      ),
    );
    hooks.useRunEvents.mockReturnValue(
      streamOf([
        event('gate.requested', {
          gateId: 'gate-pr',
          stepId: 'review',
          kind: 'pr_open',
          destination: 'acme/app',
          payload: { title: 'Add export' },
          payloadHash: `sha256:${'0'.repeat(64)}`,
        }),
      ]),
    );
    renderPage();
    expect(screen.queryByTestId('gate-card-gate-pr-approve')).toBeNull();
  });

  it('approves an external_write gate with exactly the stored action and shows its hash', async () => {
    const payload = { channel: 'team', text: 'done' };
    hooks.useRun.mockReturnValue(
      query(run({ gates: [{ id: 'gate-slack', status: 'pending', label: 'Post to channel' }] })),
    );
    hooks.useRunEvents.mockReturnValue(
      streamOf([
        event('gate.requested', {
          gateId: 'gate-slack',
          stepId: 'review',
          kind: 'external_write',
          action: 'slack.post',
          destination: 'team',
          payload,
        }),
      ]),
    );
    renderPage();
    expect(screen.getByTestId('gate-card-gate-slack-action').textContent).toBe('slack.post');
    expect(screen.getByTestId('gate-card-gate-slack-hash').textContent).toMatch(/^sha256:/);
    await userEvent.click(screen.getByTestId('gate-card-gate-slack-approve'));
    await userEvent.click(within(screen.getByTestId('confirm-write-dialog')).getByText('Confirm'));
    await waitFor(() => {
      expect(mutations.approval.mutateAsync).toHaveBeenCalledWith({
        action: 'slack.post',
        payload,
        binding: { destination: 'team' },
      });
    });
  });

  it('links plan gates to the plan page and the spec gate to the intake page', () => {
    hooks.useRun.mockReturnValue(
      query(
        run({
          gates: [
            { id: 'gate-plan', status: 'pending', label: 'Approve plan' },
            { id: 'gate-amend', status: 'pending', label: 'Approve amendment' },
            { id: 'gate-spec', status: 'pending', label: 'Confirm spec' },
          ],
        }),
      ),
    );
    hooks.useRunEvents.mockReturnValue(
      streamOf([
        event('gate.requested', { gateId: 'gate-plan', stepId: 'review', kind: 'plan_approval' }),
        event('gate.requested', { gateId: 'gate-amend', stepId: 'review', kind: 'plan_amendment' }),
        event('gate.requested', {
          gateId: 'gate-spec',
          stepId: 'review',
          kind: 'spec_confirmation',
        }),
      ]),
    );
    renderPage();
    expect(screen.getByTestId('gate-card-gate-plan-link').getAttribute('href')).toBe(
      `/ws/acme/plans/${PLAN_ID}`,
    );
    expect(screen.getByTestId('gate-card-gate-amend-link').getAttribute('href')).toBe(
      `/ws/acme/plans/${PLAN_ID}`,
    );
    expect(screen.getByTestId('gate-card-gate-spec-link').getAttribute('href')).toBe(
      `/ws/acme/intake/${INTAKE_ID}`,
    );
    expect(screen.queryByTestId('gate-card-gate-plan-approve')).toBeNull();
  });

  it('renders a gate of an unknown kind read-only', () => {
    hooks.useRun.mockReturnValue(
      query(run({ gates: [{ id: 'gate-x', status: 'pending', label: 'Mystery' }] })),
    );
    renderPage();
    const card = screen.getByTestId('gate-card-gate-x');
    expect(card.textContent).toContain('pending');
    expect(within(card).queryByRole('button')).toBeNull();
  });

  it('groups notes by kind and keeps agent HTML inside the sandbox switch', () => {
    hooks.useRunEvents.mockReturnValue(
      streamOf([
        event('note.added', { kind: 'finding', body: 'Found a **bug**', html: '<b>hi</b>' }),
        event('note.added', { kind: 'decision', body: 'Use CSV' }),
      ]),
    );
    renderPage();
    const findings = screen.getByTestId('run-notes-finding');
    expect(findings.textContent).toContain('Found a bug');
    expect(findings.querySelector('iframe')).toBeNull();
    expect(findings.textContent).toContain('Sandboxed free-form explainers are off');
    expect(screen.getByTestId('run-notes-decision').textContent).toContain('Use CSV');
  });

  it('renders agent HTML only in a sandboxed frame when free-form explainers are on', () => {
    hooks.useToggles.mockReturnValue(
      query({
        items: [{ key: 'explainers.freeform', mode: 'on', locked: false, setByLayer: 'default' }],
      }),
    );
    hooks.useRunEvents.mockReturnValue(
      streamOf([event('note.added', { kind: 'finding', body: 'See below', html: '<b>hi</b>' })]),
    );
    renderPage();
    const frame = screen.getByTestId('run-notes-finding').querySelector('iframe');
    expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');
  });

  it('adds an instruction note to the run', async () => {
    renderPage();
    await userEvent.type(screen.getByTestId('run-note-input'), 'Prefer small commits');
    await userEvent.click(screen.getByTestId('run-note-add'));
    expect(mutations.note.mutate).toHaveBeenCalledWith(
      { id: RUN_ID, kind: 'instruction', body: 'Prefer small commits' },
      expect.anything(),
    );
  });
});
