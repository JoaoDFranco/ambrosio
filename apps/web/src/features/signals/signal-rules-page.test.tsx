// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the signal rules screen. */

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { canBreakFocus, describeMatch, SignalRulesPage } from './signal-rules-page';

const hooks = vi.hoisted(() => ({ useSignalRules: vi.fn(), usePutSignalRules: vi.fn() }));

vi.mock('../../api/hooks/federation-v2', () => hooks);

const put = vi.fn();

const ruleA = {
  id: 'a',
  priorityOrder: 2,
  match: { topicGlob: 'deploy-*', excludeBots: true },
  policy: 'P0_ask_now',
  allowFocusBreak: true,
  createdBy: 'user',
};
const ruleB = {
  id: 'b',
  priorityOrder: 1,
  match: { repoSlugs: ['api'] },
  policy: 'P2_queue_draft',
  allowFocusBreak: false,
  muteUntil: '2026-02-01T00:00:00Z',
  createdBy: 'auto_proposal',
};

beforeEach(() => {
  put.mockResolvedValue({});
  hooks.usePutSignalRules.mockReturnValue({ mutateAsync: put, isPending: false });
  hooks.useSignalRules.mockReturnValue({ data: { items: [ruleA, ruleB] }, isLoading: false });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('SignalRulesPage', () => {
  it('lists rules in priority order with match, focus permission and mute expiry', () => {
    render(<SignalRulesPage />);
    const cards = screen.getAllByTestId(/^signal-rule-(a|b)$/);
    expect(cards.map((card) => card.getAttribute('data-testid'))).toEqual([
      'signal-rule-b',
      'signal-rule-a',
    ]);
    expect(screen.getByTestId('signal-rule-b')).toHaveTextContent(
      'Muted until 2026-02-01T00:00:00Z',
    );
    expect(screen.getByTestId('signal-rule-a')).toHaveTextContent('May break focus');
    expect(screen.getByTestId('signal-rule-a')).toHaveTextContent('topic deploy-*');
  });

  it('allows focus break only for the immediate-ask policy', () => {
    expect(canBreakFocus('P0_ask_now')).toBe(true);
    expect(canBreakFocus('P1_ask_budgeted')).toBe(false);
    expect(describeMatch({})).toBe('matches everything');
  });

  it('clears the focus-break permission when the policy leaves P0', async () => {
    const user = userEvent.setup();
    render(<SignalRulesPage />);
    await user.click(screen.getByTestId('signal-rule-edit-a'));
    expect(screen.getByTestId('signal-rule-focus')).toBeChecked();
    await user.selectOptions(screen.getByTestId('signal-rule-policy'), 'P1_ask_budgeted');
    expect(screen.getByTestId('signal-rule-focus')).toBeDisabled();
    expect(screen.getByTestId('signal-rule-focus')).not.toBeChecked();
    await user.click(screen.getByTestId('signal-rule-save'));
    await waitFor(() => {
      expect(put).toHaveBeenCalledTimes(1);
    });
    const body = put.mock.calls[0]?.[0] as {
      rules: { id: string; policy: string; allowFocusBreak: boolean }[];
    };
    expect(body.rules.find((rule) => rule.id === 'a')).toMatchObject({
      policy: 'P1_ask_budgeted',
      allowFocusBreak: false,
    });
  });

  it('deletes a rule by writing the remaining list', async () => {
    const user = userEvent.setup();
    render(<SignalRulesPage />);
    await user.click(screen.getByTestId('signal-rule-delete-b'));
    await waitFor(() => {
      expect(put).toHaveBeenCalledTimes(1);
    });
    const body = put.mock.calls[0]?.[0] as { rules: { id: string }[] };
    expect(body.rules.map((rule) => rule.id)).toEqual(['a']);
  });
});
