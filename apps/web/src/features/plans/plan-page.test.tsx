// SPDX-License-Identifier: Apache-2.0
import type {
  AgentRequestResponse,
  AmendPlanResponse,
  OrchestrationPlan,
  PlanResponse,
} from '@ambrosio/schemas';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PlanPage } from './plan-page';

const hooks = vi.hoisted(() => ({
  usePlan: vi.fn(),
  useIntake: vi.fn(),
  useAmendPlan: vi.fn(),
  useApprovePlan: vi.fn(),
  useCreateAgentRequest: vi.fn(),
  useCreateApproval: vi.fn(),
}));

vi.mock('../../api/hooks/work', () => ({
  usePlan: hooks.usePlan,
  useIntake: hooks.useIntake,
  useAmendPlan: hooks.useAmendPlan,
  useApprovePlan: hooks.useApprovePlan,
  useCreateAgentRequest: hooks.useCreateAgentRequest,
}));

vi.mock('../../api/hooks/platform', () => ({
  useCreateApproval: hooks.useCreateApproval,
}));

const PLAN_ID = '66666666-6666-4666-8666-666666666666';
const INTAKE_ID = '33333333-3333-4333-8333-333333333333';
const WORK_ID = '11111111-1111-4111-8111-111111111111';
const PLAN_HASH = `sha256:${'a'.repeat(64)}`;
const NEW_PLAN_HASH = `sha256:${'b'.repeat(64)}`;
const DOSSIER_HASH = `sha256:${'d'.repeat(64)}`;
const APPROVAL_ID = '77777777-7777-4777-8777-777777777777';

function orchestrationPlan(openBlockingQuestions = 0): OrchestrationPlan {
  return {
    planId: PLAN_ID,
    workItem: 'PROJ-1',
    profile: 'engineering',
    variant: 'default',
    intake: {
      id: INTAKE_ID,
      origin: 'imported',
      depth: 'standard',
      dossierHash: DOSSIER_HASH,
      openBlockingQuestions,
      assumptions: ['Use the default locale'],
    },
    steps: [
      {
        id: 'implement',
        role: 'Implementer',
        blueprint: 'coder@1',
        modelClass: 'fast-coder',
        harness: 'codex',
        dependsOn: [],
      },
      {
        id: 'review',
        role: 'Reviewer',
        blueprint: 'critic@1',
        modelClass: 'reviewer',
        dependsOn: ['implement'],
      },
    ],
    expectedPrs: [],
    prEdges: [],
    policyBundleHash: `sha256:${'c'.repeat(64)}`,
    risks: [],
    questions: [],
    estimate: { minutes: 30, cursorUsage: 'low' },
    consideredAgents: [{ agent: 'security-auditor', used: false, reason: 'not needed' }],
  };
}

function planResponse(overrides: Partial<PlanResponse> = {}, blocking = 0): PlanResponse {
  return {
    id: PLAN_ID,
    plan: orchestrationPlan(blocking),
    planHash: PLAN_HASH,
    dossierHash: DOSSIER_HASH,
    intakeRunId: INTAKE_ID,
    stale: false,
    status: 'proposed',
    ...overrides,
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

let mutations: Record<'amend' | 'approve' | 'request' | 'approval', Mutation>;

function renderPage(): ReturnType<typeof render> {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/ws/acme/plans/${PLAN_ID}`]}>
        <Routes>
          <Route path="/ws/:slug/plans/:id" element={<PlanPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function addRequest(agentKey: string): Promise<void> {
  await userEvent.type(screen.getByTestId('agent-request-key'), agentKey);
  await userEvent.click(screen.getByTestId('agent-request-add'));
}

beforeEach(() => {
  mutations = { amend: mutation(), approve: mutation(), request: mutation(), approval: mutation() };
  mutations.approval.mutateAsync.mockResolvedValue({ id: APPROVAL_ID });
  hooks.usePlan.mockReturnValue(query(planResponse()));
  hooks.useIntake.mockReturnValue(query({ id: INTAKE_ID, workItemId: WORK_ID }));
  hooks.useAmendPlan.mockReturnValue(mutations.amend);
  hooks.useApprovePlan.mockReturnValue(mutations.approve);
  hooks.useCreateAgentRequest.mockReturnValue(mutations.request);
  hooks.useCreateApproval.mockReturnValue(mutations.approval);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('PlanPage', () => {
  it('shows the status, hashes, intake link and an ordered list of steps', () => {
    renderPage();
    expect(screen.getByTestId('plan-status').textContent).toBe('Proposed');
    expect(screen.getByTestId('plan-hash').textContent).toBe(PLAN_HASH);
    expect(screen.getByTestId('plan-dossier-hash').textContent).toBe(DOSSIER_HASH);
    expect(
      within(screen.getByTestId('plan-intake-summary'))
        .getByRole('link', { name: 'Open intake' })
        .getAttribute('href'),
    ).toBe(`/ws/acme/intake/${INTAKE_ID}`);
    const first = screen.getByTestId('plan-step-0');
    expect(first.textContent).toContain('Implementer');
    expect(first.textContent).toContain('codex');
    expect(first.textContent).toContain('fast-coder');
    expect(screen.getByTestId('plan-step-1').textContent).toContain('Depends on implement');
  });

  it('does not offer a reject action', () => {
    renderPage();
    expect(screen.queryByTestId('plan-reject')).toBeNull();
  });

  it('enables approval for a clean proposed plan', () => {
    renderPage();
    expect(screen.getByTestId('plan-approve').hasAttribute('disabled')).toBe(false);
  });

  it('disables approval and shows a banner for a stale plan', () => {
    hooks.usePlan.mockReturnValue(query(planResponse({ stale: true })));
    renderPage();
    expect(screen.getByTestId('plan-stale-banner')).toBeTruthy();
    expect(screen.getByTestId('plan-approve').hasAttribute('disabled')).toBe(true);
  });

  it('disables approval while blocking findings remain', () => {
    hooks.usePlan.mockReturnValue(query(planResponse({}, 2)));
    renderPage();
    expect(screen.getByTestId('plan-approve').hasAttribute('disabled')).toBe(true);
    expect(screen.getByTestId('plan-approve-blockers').textContent).toContain(
      '2 blocking findings',
    );
  });

  it('disables approval when a required agent is missing from the plan', async () => {
    const created: AgentRequestResponse = {
      id: '99999999-9999-4999-8999-999999999999',
      agentKey: 'security-auditor',
      mode: 'require',
      scope: 'work_item',
      waivedInPlan: false,
    };
    mutations.request.mutateAsync.mockResolvedValue(created);
    renderPage();
    await addRequest('security-auditor');
    await waitFor(() => {
      expect(screen.getByTestId('agent-request-violation-0')).toBeTruthy();
    });
    expect(mutations.request.mutateAsync).toHaveBeenCalledWith({
      workItemId: WORK_ID,
      agentKey: 'security-auditor',
      mode: 'require',
      scope: 'work_item',
    });
    expect(screen.getByTestId('plan-approve').hasAttribute('disabled')).toBe(true);
  });

  it('does not block approval for a required agent the plan already includes', async () => {
    mutations.request.mutateAsync.mockResolvedValue({
      id: '99999999-9999-4999-8999-999999999999',
      agentKey: 'coder',
      mode: 'require',
      scope: 'work_item',
      waivedInPlan: false,
    } satisfies AgentRequestResponse);
    renderPage();
    await addRequest('coder');
    await waitFor(() => {
      expect(screen.getByTestId('agent-request-0')).toBeTruthy();
    });
    expect(screen.queryByTestId('agent-request-violation-0')).toBeNull();
    expect(screen.getByTestId('plan-approve').hasAttribute('disabled')).toBe(false);
  });

  it('shows a diff and the new hash after an amendment', async () => {
    const amended: AmendPlanResponse = {
      plan: planResponse({ planHash: NEW_PLAN_HASH }),
      diff: [
        'diff --git a/plan.json b/plan.json',
        '--- a/plan.json',
        '+++ b/plan.json',
        '@@ -1,2 +1,2 @@',
        ' {',
        '-  "variant": "default"',
        '+  "variant": "careful"',
        '',
      ].join('\n'),
    };
    mutations.amend.mutateAsync.mockResolvedValue(amended);
    renderPage();
    await userEvent.type(screen.getByTestId('plan-amend-reason'), 'be more careful');
    await userEvent.click(screen.getByTestId('plan-amend-submit'));
    await waitFor(() => {
      expect(screen.getByTestId('plan-amend-diff')).toBeTruthy();
    });
    expect(screen.getByTestId('plan-amend-hash').textContent).toBe(NEW_PLAN_HASH);
    expect(screen.getByTestId('plan-amend-diff').textContent).toContain('careful');
    expect(mutations.amend.mutateAsync).toHaveBeenCalledWith({
      id: PLAN_ID,
      plan: orchestrationPlan(),
      reason: 'be more careful',
    });
  });

  it('rejects an amendment whose plan JSON is invalid', async () => {
    renderPage();
    fireEvent.change(screen.getByTestId('plan-amend-input'), {
      target: { value: '{"planId": 1}' },
    });
    await userEvent.type(screen.getByTestId('plan-amend-reason'), 'why');
    await userEvent.click(screen.getByTestId('plan-amend-submit'));
    expect(screen.getByTestId('plan-amend-error').textContent).toContain('not valid');
    expect(mutations.amend.mutateAsync).not.toHaveBeenCalled();
  });

  it('approves through the dialog with a plan.approve approval id', async () => {
    renderPage();
    await userEvent.click(screen.getByTestId('plan-approve'));
    const dialog = screen.getByTestId('confirm-write-dialog');
    expect(dialog.textContent).toContain(PLAN_HASH);
    expect(dialog.textContent).toContain(DOSSIER_HASH);
    await userEvent.click(within(dialog).getByText('Confirm'));
    await waitFor(() => {
      expect(mutations.approve.mutateAsync).toHaveBeenCalledWith({
        id: PLAN_ID,
        planHash: PLAN_HASH,
        approvalId: APPROVAL_ID,
      });
    });
    expect(mutations.approval.mutateAsync).toHaveBeenCalledWith({
      action: 'plan.approve',
      payload: { planHash: PLAN_HASH, dossierHash: DOSSIER_HASH },
    });
  });

  it('shows the problem title and refetches without retrying when the plan went stale', async () => {
    const refetch = vi.fn();
    hooks.usePlan.mockReturnValue({ ...query(planResponse()), refetch });
    mutations.approve.mutateAsync.mockRejectedValue({
      status: 409,
      code: 'stale',
      title: 'The plan is stale',
    });
    renderPage();
    await userEvent.click(screen.getByTestId('plan-approve'));
    await userEvent.click(within(screen.getByTestId('confirm-write-dialog')).getByText('Confirm'));
    await waitFor(() => {
      expect(screen.getByTestId('plan-error').textContent).toBe('The plan is stale');
    });
    expect(refetch).toHaveBeenCalled();
    expect(mutations.approve.mutateAsync).toHaveBeenCalledTimes(1);
  });
});
