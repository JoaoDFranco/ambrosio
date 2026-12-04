// SPDX-License-Identifier: Apache-2.0
import { hashPayload } from '@ambrosio/kernel';
import type {
  EventEnvelope,
  IntakeDossier,
  IntakeQuestion,
  IntakeRunResponse,
  IntakeToolResponse,
  WorkItemResponse,
} from '@ambrosio/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IntakePage } from './intake-page';

const hooks = vi.hoisted(() => ({
  useIntake: vi.fn(),
  useIntakeEvents: vi.fn(),
  useIntakeTools: vi.fn(),
  useWorkItem: vi.fn(),
  useChangeIntakeDepth: vi.fn(),
  useConfirmIntake: vi.fn(),
  useAnswerIntakeQuestions: vi.fn(),
  useSendIntakeQuestion: vi.fn(),
  useDecideIntakeTool: vi.fn(),
  useCreateApproval: vi.fn(),
  useCreateOutboxMessage: vi.fn(),
  useSettings: vi.fn(),
  useToggles: vi.fn(),
}));

vi.mock('../../api/hooks/work', () => ({
  useIntake: hooks.useIntake,
  useIntakeEvents: hooks.useIntakeEvents,
  useIntakeTools: hooks.useIntakeTools,
  useWorkItem: hooks.useWorkItem,
  useChangeIntakeDepth: hooks.useChangeIntakeDepth,
  useConfirmIntake: hooks.useConfirmIntake,
  useAnswerIntakeQuestions: hooks.useAnswerIntakeQuestions,
  useSendIntakeQuestion: hooks.useSendIntakeQuestion,
  useDecideIntakeTool: hooks.useDecideIntakeTool,
}));

vi.mock('../../api/hooks/platform', () => ({
  useCreateApproval: hooks.useCreateApproval,
  useCreateOutboxMessage: hooks.useCreateOutboxMessage,
  useSettings: hooks.useSettings,
  useToggles: hooks.useToggles,
}));

const INTAKE_ID = '33333333-3333-4333-8333-333333333333';
const WORK_ID = '11111111-1111-4111-8111-111111111111';
const DOSSIER_HASH = `sha256:${'d'.repeat(64)}`;
const SNAPSHOT_HASH = `sha256:${'e'.repeat(64)}`;

function question(index: number, overrides: Partial<IntakeQuestion> = {}): IntakeQuestion {
  return {
    id: `44444444-4444-4444-8444-${String(index).padStart(12, '0')}`,
    text: `Question ${index}`,
    why: 'Needed to scope the change',
    checkedRefs: [],
    options: [],
    blocking: true,
    audience: 'me',
    channel: 'console',
    status: 'open',
    ...overrides,
  };
}

function dossier(uncited = false): IntakeDossier {
  return {
    schema: 'ambrosio.intake-dossier@1',
    intakeId: INTAKE_ID,
    workItem: 'PROJ-1',
    origin: 'imported',
    depth: 'standard',
    depthReasons: ['imported work'],
    inputs: {
      ticketSnapshot: 'snapshot-1',
      snapshotHash: SNAPSHOT_HASH,
      brainWatermark: 0,
      repos: {},
    },
    spec: {
      flavour: 'engineering/default',
      status: 'refreshed',
      sections: {
        summary: { text: 'Add the export button', sources: uncited ? [] : ['ticket:PROJ-1'] },
      },
    },
    facts: [],
    conflicts: [],
    relatedWork: [],
    gaps: [],
    readiness: { definitionOfReady: 'passes', missing: [], blocking: [] },
    questions: [],
    assumptions: [],
    recommendation: { workKind: 'feature', profiles: [], repos: [] },
    usage: { toolCalls: 0, minutes: 0 },
    hash: DOSSIER_HASH,
  };
}

function intakeRun(overrides: Partial<IntakeRunResponse> = {}): IntakeRunResponse {
  return {
    id: INTAKE_ID,
    workItemId: WORK_ID,
    depth: 'standard',
    depthReasons: ['imported work', 'touches billing'],
    budget: { minutes: 30, researchers: 2 },
    spent: { minutes: 5, researchers: 1 },
    dossier: dossier(),
    dossierHash: DOSSIER_HASH,
    stale: false,
    questions: [],
    sources: [],
    ...overrides,
  };
}

function workItem(overrides: Partial<WorkItemResponse> = {}): WorkItemResponse {
  return {
    id: WORK_ID,
    title: 'Export button',
    origin: 'imported',
    importedVia: 'key',
    status: 'intake',
    intakeSubstate: 'gathering',
    ticketKey: 'PROJ-1',
    createdAt: '2026-01-01T12:00:00.000Z',
    updatedAt: '2026-01-01T12:00:00.000Z',
    ...overrides,
  };
}

function tool(overrides: Partial<IntakeToolResponse>): IntakeToolResponse {
  return {
    id: '55555555-5555-4555-8555-555555555555',
    server: 'docs',
    tool: 'search',
    capability: 'read',
    profile: 'default',
    status: 'suggested',
    decidedAt: null,
    lastSeenAt: '2026-01-01T12:00:00.000Z',
    ...overrides,
  };
}

function envelope(
  type: EventEnvelope['type'],
  id = '66666666-6666-4666-8666-666666666666',
): EventEnvelope {
  return {
    id,
    type,
    aggregate: 'intake',
    aggregateId: INTAKE_ID,
    occurredAt: '2026-01-01T12:00:00.000Z',
    actor: 'system',
    payload: {},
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

let mutations: Record<
  'depth' | 'confirm' | 'answer' | 'send' | 'tool' | 'approval' | 'outbox',
  Mutation
>;

function toggles(externalOn: boolean) {
  return query({
    items: [
      {
        key: 'intake.externalQuestions',
        mode: externalOn ? 'on' : 'off',
        locked: false,
        setByLayer: 'default',
      },
    ],
  });
}

function settings(provider: string) {
  return query({ values: { 'tickets.provider': provider } });
}

function renderPage(): ReturnType<typeof render> {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/ws/acme/intake/${INTAKE_ID}`]}>
        <Routes>
          <Route path="/ws/:slug/intake/:id" element={<IntakePage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mutations = {
    depth: mutation(),
    confirm: mutation(),
    answer: mutation(),
    send: mutation(),
    tool: mutation(),
    approval: mutation(),
    outbox: mutation(),
  };
  mutations.approval.mutateAsync.mockResolvedValue({ id: '77777777-7777-4777-8777-777777777777' });
  hooks.useIntake.mockReturnValue(query(intakeRun()));
  hooks.useIntakeEvents.mockReturnValue({ events: [], status: 'open', lastEventId: undefined });
  hooks.useIntakeTools.mockReturnValue(query({ items: [] }));
  hooks.useWorkItem.mockReturnValue(query(workItem()));
  hooks.useChangeIntakeDepth.mockReturnValue(mutations.depth);
  hooks.useConfirmIntake.mockReturnValue(mutations.confirm);
  hooks.useAnswerIntakeQuestions.mockReturnValue(mutations.answer);
  hooks.useSendIntakeQuestion.mockReturnValue(mutations.send);
  hooks.useDecideIntakeTool.mockReturnValue(mutations.tool);
  hooks.useCreateApproval.mockReturnValue(mutations.approval);
  hooks.useCreateOutboxMessage.mockReturnValue(mutations.outbox);
  hooks.useSettings.mockReturnValue(settings('hosted'));
  hooks.useToggles.mockReturnValue(toggles(false));
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('IntakePage depth', () => {
  it('lists every depth reason', () => {
    renderPage();
    expect(screen.getByTestId('intake-page')).toBeTruthy();
    expect(screen.getByTestId('intake-depth').textContent).toBe('standard');
    expect(screen.getByTestId('depth-reason-0').textContent).toBe('imported work');
    expect(screen.getByTestId('depth-reason-1').textContent).toBe('touches billing');
  });

  it('disables lowering the depth of work that was not imported', async () => {
    hooks.useIntake.mockReturnValue(query(intakeRun({ depth: 'deep' })));
    hooks.useWorkItem.mockReturnValue(query(workItem({ origin: 'local', importedVia: null })));
    renderPage();
    await userEvent.type(screen.getByTestId('intake-depth-reason-input'), 'simpler than it looked');
    expect(screen.getByTestId('intake-depth-set-standard').hasAttribute('disabled')).toBe(true);
    expect(screen.getByTestId('intake-depth-set-baseline').hasAttribute('disabled')).toBe(true);
  });

  it('refuses to lower imported work below standard and allows standard with a reason', async () => {
    hooks.useIntake.mockReturnValue(query(intakeRun({ depth: 'deep' })));
    renderPage();
    const toStandard = screen.getByTestId('intake-depth-set-standard');
    expect(toStandard.hasAttribute('disabled')).toBe(true);
    await userEvent.type(screen.getByTestId('intake-depth-reason-input'), 'ticket is tiny');
    expect(screen.getByTestId('intake-depth-set-baseline').hasAttribute('disabled')).toBe(true);
    expect(toStandard.hasAttribute('disabled')).toBe(false);
    await userEvent.click(toStandard);
    expect(mutations.depth.mutate).toHaveBeenCalledWith(
      { id: INTAKE_ID, depth: 'standard', reason: 'ticket is tiny' },
      expect.anything(),
    );
  });

  it('raises the depth without a reason', async () => {
    renderPage();
    await userEvent.click(screen.getByTestId('intake-depth-set-deep'));
    expect(mutations.depth.mutate).toHaveBeenCalledWith(
      { id: INTAKE_ID, depth: 'deep' },
      expect.anything(),
    );
  });
});

describe('IntakePage sources', () => {
  it('shows only the skipped label for a restricted source', () => {
    hooks.useIntake.mockReturnValue(
      query(
        intakeRun({
          sources: [
            {
              kind: 'document',
              ref: 'doc:secret',
              query: 'salary bands excerpt',
              classification: 'restricted',
              status: 'read',
              fetchedAt: '2026-01-01T12:00:00.000Z',
            },
          ],
        }),
      ),
    );
    renderPage();
    const row = screen.getByTestId('intake-source-restricted-0');
    expect(within(row).getByText('skipped: restricted')).toBeTruthy();
    expect(row.textContent).not.toContain('salary bands excerpt');
    expect(row.textContent).not.toContain('doc:secret');
  });

  it('cannot approve a write tool suggestion', async () => {
    const writeTool = tool({ id: '88888888-8888-4888-8888-888888888888', capability: 'write' });
    const readTool = tool({ id: '99999999-9999-4999-8999-999999999999', capability: 'read' });
    hooks.useIntakeTools.mockReturnValue(query({ items: [writeTool, readTool] }));
    renderPage();
    const writeApprove = screen.getByTestId(`intake-tool-approve-${writeTool.id}`);
    expect(writeApprove.hasAttribute('disabled')).toBe(true);
    expect(screen.getByTestId(`intake-tool-notice-${writeTool.id}`).textContent).toBe(
      'write tools are never allowed during intake',
    );
    await userEvent.click(screen.getByTestId(`intake-tool-approve-${readTool.id}`));
    expect(mutations.tool.mutate).toHaveBeenCalledWith(
      { id: readTool.id, decision: 'approved' },
      expect.anything(),
    );
  });
});

describe('IntakePage questions', () => {
  it('shows the round derived from server questions and only that round', () => {
    const questions = [
      ...Array.from({ length: 7 }, (_, i) => question(i + 1, { status: 'answered' })),
      question(8),
      question(9, { blocking: false }),
    ];
    hooks.useIntake.mockReturnValue(query(intakeRun({ questions })));
    renderPage();
    expect(screen.getByTestId('intake-round').textContent).toBe('Round 2 of 2');
    const panel = screen.getByTestId('intake-questions');
    expect(panel.querySelectorAll('li[data-testid^="intake-question-"]')).toHaveLength(2);
  });

  it('keeps every open blocking question visible beyond the current round', () => {
    const questions = [
      question(1),
      ...Array.from({ length: 6 }, (_, i) => question(i + 2, { status: 'answered' })),
      question(8),
    ];
    hooks.useIntake.mockReturnValue(query(intakeRun({ questions })));
    renderPage();
    const panel = screen.getByTestId('intake-questions');
    expect(panel.querySelectorAll('li[data-testid^="intake-question-"]')).toHaveLength(2);
    expect(screen.getByTestId(`intake-question-${questions[0]?.id ?? ''}`)).toBeTruthy();
  });

  it('drafts a slack outbox message for a slack question and links to the outbox', async () => {
    const q = question(1, { channel: 'slack_outbox' });
    hooks.useIntake.mockReturnValue(query(intakeRun({ questions: [q] })));
    renderPage();
    await userEvent.type(screen.getByTestId(`intake-question-${q.id}-slack-channel`), 'C123');
    await userEvent.click(screen.getByTestId(`intake-question-${q.id}-slack`));
    await waitFor(() => {
      expect(mutations.outbox.mutateAsync).toHaveBeenCalledWith({
        destination: { type: 'channel', to: 'C123' },
        text: 'Question 1',
        source: { kind: 'intake_question', id: q.id },
      });
    });
    const link = await screen.findByTestId(`intake-question-${q.id}-outbox-link`);
    expect(link.getAttribute('href')).toBe('/ws/acme/outbox');
  });

  it('records an assumption when the user does not know', async () => {
    const q = question(1, { assumption: 'Use the default locale' });
    hooks.useIntake.mockReturnValue(query(intakeRun({ questions: [q] })));
    renderPage();
    await userEvent.click(screen.getByTestId(`intake-question-${q.id}-unknown`));
    expect(mutations.answer.mutate).toHaveBeenCalledWith(
      { id: INTAKE_ID, answers: [{ questionId: q.id, acceptAssumption: true }] },
      expect.anything(),
    );
  });

  it('sends an answer typed into the question card', async () => {
    const q = question(1);
    hooks.useIntake.mockReturnValue(query(intakeRun({ questions: [q] })));
    renderPage();
    await userEvent.type(screen.getByTestId(`intake-question-${q.id}-answer`), 'CSV only');
    await userEvent.click(screen.getByTestId(`intake-question-${q.id}-submit`));
    expect(mutations.answer.mutate).toHaveBeenCalledWith(
      { id: INTAKE_ID, answers: [{ questionId: q.id, answer: 'CSV only' }] },
      expect.anything(),
    );
  });

  it('hides Ask externally when external questions are off', () => {
    hooks.useIntake.mockReturnValue(query(intakeRun({ questions: [question(1)] })));
    renderPage();
    expect(screen.queryByText(/ask externally/i)).toBeNull();
  });

  it('hides Ask externally when the ticket provider is none', () => {
    hooks.useIntake.mockReturnValue(query(intakeRun({ questions: [question(1)] })));
    hooks.useToggles.mockReturnValue(toggles(true));
    hooks.useSettings.mockReturnValue(settings('none'));
    renderPage();
    expect(screen.queryByText(/ask externally/i)).toBeNull();
    expect(screen.getByTestId('intake-external-unavailable')).toBeTruthy();
  });

  it('shows Ask externally and sends the ticket comment through an approval', async () => {
    const q = question(1);
    hooks.useIntake.mockReturnValue(query(intakeRun({ questions: [q] })));
    hooks.useToggles.mockReturnValue(toggles(true));
    renderPage();
    await userEvent.click(screen.getByTestId(`intake-question-${q.id}-external`));
    expect(screen.getByTestId('confirm-write-dialog').textContent).toContain(
      'ticket.comment.create',
    );
    await userEvent.click(within(screen.getByTestId('confirm-write-dialog')).getByText('Confirm'));
    await waitFor(() => {
      expect(mutations.send.mutateAsync).toHaveBeenCalledWith({
        id: INTAKE_ID,
        questionId: q.id,
        approvalId: '77777777-7777-4777-8777-777777777777',
      });
    });
    expect(mutations.approval.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ticket.comment.create',
        binding: { destination: 'hosted:PROJ-1' },
      }),
    );
  });
});

describe('IntakePage dossier', () => {
  it('disables confirmation while a statement is uncited', () => {
    hooks.useIntake.mockReturnValue(query(intakeRun({ dossier: dossier(true) })));
    renderPage();
    expect(screen.getByTestId('dossier-uncited-0').textContent).toBe('uncited');
    expect(screen.getByTestId('intake-confirm').hasAttribute('disabled')).toBe(true);
  });

  it('disables confirmation while a blocking question is open', () => {
    hooks.useIntake.mockReturnValue(query(intakeRun({ questions: [question(1)] })));
    renderPage();
    expect(screen.getByTestId('intake-confirm').hasAttribute('disabled')).toBe(true);
  });

  it('confirms through the dialog with both hashes and sends the approval id', async () => {
    const draft = dossier();
    hooks.useIntake.mockReturnValue(query(intakeRun({ dossier: draft })));
    renderPage();
    const confirm = screen.getByTestId('intake-confirm');
    expect(confirm.hasAttribute('disabled')).toBe(false);
    await userEvent.click(confirm);
    const dialog = screen.getByTestId('confirm-write-dialog');
    const specHash = hashPayload(draft.spec);
    expect(dialog.textContent).toContain(specHash);
    expect(dialog.textContent).toContain(DOSSIER_HASH);
    await userEvent.click(within(dialog).getByText('Confirm'));
    await waitFor(() => {
      expect(mutations.confirm.mutateAsync).toHaveBeenCalledWith({
        id: INTAKE_ID,
        specHash,
        dossierHash: DOSSIER_HASH,
        approvalId: '77777777-7777-4777-8777-777777777777',
      });
    });
    expect(mutations.approval.mutateAsync).toHaveBeenCalledWith({
      action: 'intake.confirm',
      payload: { specHash, dossierHash: DOSSIER_HASH },
    });
  });

  it('shows the stale banner after a dossier.stale event and blocks confirmation', async () => {
    hooks.useIntakeEvents.mockReturnValue({
      events: [envelope('dossier.stale')],
      status: 'open',
      lastEventId: undefined,
    });
    renderPage();
    await waitFor(() => {
      expect(screen.getByTestId('dossier-stale-banner')).toBeTruthy();
    });
    expect(screen.getByTestId('intake-confirm').hasAttribute('disabled')).toBe(true);
  });

  it('shows the stale banner when the session reports a stale dossier', () => {
    hooks.useIntake.mockReturnValue(query(intakeRun({ stale: true })));
    renderPage();
    expect(screen.getByTestId('dossier-stale-banner')).toBeTruthy();
  });
});

describe('IntakePage stream', () => {
  it('shows the reconnecting banner while the stream reconnects', () => {
    hooks.useIntakeEvents.mockReturnValue({ events: [], status: 'error', lastEventId: undefined });
    renderPage();
    expect(screen.getByTestId('stream-reconnecting')).toBeTruthy();
  });

  it('shows a problem title and refetches when the confirm approval was already used', async () => {
    const refetch = vi.fn();
    hooks.useIntake.mockReturnValue({ ...query(intakeRun()), refetch });
    mutations.confirm.mutateAsync.mockRejectedValue({
      status: 403,
      code: 'approval_invalid',
      title: 'Approval already used',
    });
    renderPage();
    fireEvent.click(screen.getByTestId('intake-confirm'));
    await userEvent.click(within(screen.getByTestId('confirm-write-dialog')).getByText('Confirm'));
    await waitFor(() => {
      expect(screen.getByTestId('intake-error').textContent).toBe('Approval already used');
    });
    expect(refetch).toHaveBeenCalled();
    expect(mutations.confirm.mutateAsync).toHaveBeenCalledTimes(1);
  });
});
