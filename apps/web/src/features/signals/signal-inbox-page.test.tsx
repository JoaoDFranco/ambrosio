// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the signal inbox. */

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clampWords, SignalInboxPage } from './signal-inbox-page';

const hooks = vi.hoisted(() => ({
  useSignals: vi.fn(),
  useSignalRules: vi.fn(),
  useProceedSignal: vi.fn(),
  useIgnoreSignal: vi.fn(),
  usePutSignalRules: vi.fn(),
  useCreateApproval: vi.fn(),
}));

vi.mock('../../api/hooks/federation-v2', () => ({
  useSignals: hooks.useSignals,
  useSignalRules: hooks.useSignalRules,
  useProceedSignal: hooks.useProceedSignal,
  useIgnoreSignal: hooks.useIgnoreSignal,
  usePutSignalRules: hooks.usePutSignalRules,
}));
vi.mock('../../api/hooks/platform', () => ({ useCreateApproval: hooks.useCreateApproval }));

const proceed = vi.fn();
const ignore = vi.fn();
const putRules = vi.fn();
const createApproval = vi.fn();

function signal(
  id: string,
  topic: string,
  summary = 'Disk is nearly full.',
): Record<string, unknown> {
  return {
    id,
    status: 'new',
    priority: 'P1_high',
    receivedAt: '2026-01-01T00:00:00Z',
    card: {
      signalEventId: `evt-${id}`,
      connectorId: 'alerts',
      topicOrChannel: topic,
      partitionKey: topic,
      triage: {
        classifierTier: 'L0_rule',
        urgency: 'P1_high',
        matchedProjectSlug: 'demo',
        summarySte100: summary,
        recommendedWorkflowKey: 'ops/triage',
        cMin: 0.9,
        uncertain: false,
      },
      promptQuestion: 'What should happen next?',
      actions: [
        'run:ops/triage',
        'choose_workflow',
        'park_in_hub',
        'ignore_once',
        'mute_rule:24h',
        'mute_rule:7d',
        'mute_rule:always',
      ],
    },
  };
}

function listReturn(items: readonly Record<string, unknown>[]): void {
  hooks.useSignals.mockReturnValue({ data: { items, nextCursor: null }, isLoading: false });
}

beforeEach(() => {
  proceed.mockResolvedValue({});
  ignore.mockResolvedValue({});
  putRules.mockResolvedValue({});
  hooks.useProceedSignal.mockReturnValue({ mutateAsync: proceed, isPending: false });
  hooks.useIgnoreSignal.mockReturnValue({ mutateAsync: ignore, isPending: false });
  hooks.usePutSignalRules.mockReturnValue({ mutateAsync: putRules, isPending: false });
  hooks.useSignalRules.mockReturnValue({
    data: {
      items: [
        {
          id: 'r1',
          priorityOrder: 4,
          match: {},
          policy: 'P2_queue_draft',
          allowFocusBreak: false,
          createdBy: 'user',
        },
      ],
    },
  });
  hooks.useCreateApproval.mockReturnValue({ mutateAsync: createApproval });
  listReturn([signal('s1', 'disk-alerts'), signal('s2', 'disk-alerts')]);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('SignalInboxPage', () => {
  it('offers the five choices on a card and keeps the mute options behind one button', async () => {
    const user = userEvent.setup();
    listReturn([signal('s1', 'disk-alerts')]);
    render(<SignalInboxPage />);
    const card = screen.getByTestId('signal-card-s1');
    expect(card.querySelectorAll('[data-testid^="signal-choice-"]')).toHaveLength(5);
    await user.click(screen.getByTestId('signal-choice-mute_rule'));
    expect(screen.getByTestId('signal-mute-24h')).toBeInTheDocument();
    expect(screen.getByTestId('signal-mute-7d')).toBeInTheDocument();
    expect(screen.getByTestId('signal-mute-always')).toHaveTextContent('Always ignore similar');
  });

  it('shows priority, triage evidence and a summary of at most 28 words', () => {
    const long = Array.from({ length: 40 }, (_, index) => `w${index}`).join(' ');
    listReturn([signal('s1', 'disk-alerts', long)]);
    render(<SignalInboxPage />);
    expect(screen.getByTestId('signal-card-s1')).toHaveTextContent('P1_high');
    expect(screen.getByTestId('signal-evidence-s1')).toHaveTextContent('ops/triage');
    expect(screen.getByTestId('signal-summary-s1').textContent?.split(/\s+/)).toHaveLength(28);
    expect(clampWords('a b c', 28)).toBe('a b c');
  });

  it('launches the recommended workflow without creating an approval or ignoring', async () => {
    const user = userEvent.setup();
    listReturn([signal('s1', 'disk-alerts')]);
    render(<SignalInboxPage />);
    await user.click(screen.getByTestId('signal-choice-run'));
    await waitFor(() => {
      expect(proceed).toHaveBeenCalledWith({ id: 's1', choice: 'run:ops/triage' });
    });
    expect(createApproval).not.toHaveBeenCalled();
    expect(ignore).not.toHaveBeenCalled();
    expect(putRules).not.toHaveBeenCalled();
  });

  it('runs the workflow the user picks instead of the default', async () => {
    const user = userEvent.setup();
    listReturn([signal('s1', 'disk-alerts')]);
    render(<SignalInboxPage />);
    await user.click(screen.getByTestId('signal-choice-choose_workflow'));
    expect(screen.getByTestId('signal-workflow-run-s1')).toBeDisabled();
    await user.type(screen.getByTestId('signal-workflow-key-s1'), 'ops/cleanup');
    await user.click(screen.getByTestId('signal-workflow-run-s1'));
    await waitFor(() => {
      expect(proceed).toHaveBeenCalledWith({ id: 's1', choice: 'run:ops/cleanup' });
    });
  });

  it('proposes an always-ignore rule after two consecutive ignores of one pattern', async () => {
    const user = userEvent.setup();
    render(<SignalInboxPage />);
    await user.click(within1('signal-card-s1', 'signal-choice-ignore_once'));
    expect(screen.queryByTestId('signal-always-ignore')).not.toBeInTheDocument();
    await user.click(within1('signal-card-s2', 'signal-choice-ignore_once'));
    expect(await screen.findByTestId('signal-always-ignore')).toHaveTextContent('disk-alerts');
    await user.click(screen.getByTestId('signal-always-ignore-confirm'));
    await waitFor(() => {
      expect(putRules).toHaveBeenCalledTimes(1);
    });
    const body = putRules.mock.calls[0]?.[0] as {
      rules: { policy: string; createdBy: string; priorityOrder: number }[];
    };
    expect(body.rules).toHaveLength(2);
    expect(body.rules[1]).toMatchObject({
      policy: 'ignore',
      createdBy: 'auto_proposal',
      priorityOrder: 5,
    });
  });

  it('resets the ignore streak when another choice is made on the same pattern', async () => {
    const user = userEvent.setup();
    render(<SignalInboxPage />);
    await user.click(within1('signal-card-s1', 'signal-choice-ignore_once'));
    await user.click(within1('signal-card-s2', 'signal-choice-park_in_hub'));
    await user.click(within1('signal-card-s1', 'signal-choice-ignore_once'));
    expect(screen.queryByTestId('signal-always-ignore')).not.toBeInTheDocument();
  });

  it('mutes similar signals with the chosen duration', async () => {
    const user = userEvent.setup();
    listReturn([signal('s1', 'disk-alerts')]);
    render(<SignalInboxPage />);
    await user.click(screen.getByTestId('signal-choice-mute_rule'));
    await user.click(screen.getByTestId('signal-mute-7d'));
    await waitFor(() => {
      expect(ignore).toHaveBeenCalledWith({ id: 's1', mute: '7d' });
    });
  });
});

function within1(cardId: string, choiceId: string): HTMLElement {
  const card = screen.getByTestId(cardId);
  const button = card.querySelector(`[data-testid="${choiceId}"]`);
  if (!(button instanceof HTMLElement)) {
    throw new Error(`missing ${choiceId}`);
  }
  return button;
}
