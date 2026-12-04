// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the Dream runner bar. */

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DreamRunnerBar } from './dream-runner-bar';
import { computeStageStates } from './dream-stages';

const hooks = vi.hoisted(() => ({
  useDreamStatus: vi.fn(),
  useDreamEvents: vi.fn(),
  useStartDreamRun: vi.fn(),
  usePauseDream: vi.fn(),
  useResumeDream: vi.fn(),
}));

vi.mock('../../api/hooks/knowledge', () => hooks);

const start = vi.fn();
const pause = vi.fn();
const resume = vi.fn();

type Status = {
  state: 'idle' | 'running' | 'paused';
  stage: number | null;
  cursor: null;
  leaseEpoch: number;
};

function setup(status: Status, events: readonly unknown[] = []): void {
  hooks.useDreamStatus.mockReturnValue({ data: status });
  hooks.useDreamEvents.mockReturnValue({ events, status: 'open' });
  render(
    <MemoryRouter>
      <DreamRunnerBar />
    </MemoryRouter>,
  );
}

const idle: Status = { state: 'idle', stage: null, cursor: null, leaseEpoch: 0 };

beforeEach(() => {
  start.mockResolvedValue({});
  pause.mockResolvedValue({});
  resume.mockResolvedValue({});
  hooks.useStartDreamRun.mockReturnValue({ mutateAsync: start, isPending: false });
  hooks.usePauseDream.mockReturnValue({ mutateAsync: pause, isPending: false });
  hooks.useResumeDream.mockReturnValue({ mutateAsync: resume, isPending: false });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('DreamRunnerBar', () => {
  it('renders seven stage chips that follow the stream events', () => {
    setup({ state: 'running', stage: 3, cursor: null, leaseEpoch: 1 }, [
      { type: 'stage_started', data: { stage: 1 } },
      { type: 'stage_committed', data: { stage: 1 } },
      { type: 'stage_started', data: { stage: 2 } },
      { type: 'stage_committed', data: { stage: 2 } },
      { type: 'stage_started', data: { stage: 3 } },
    ]);
    expect(screen.getByTestId('dream-stage-1')).toHaveAttribute('data-state', 'done');
    expect(screen.getByTestId('dream-stage-2')).toHaveAttribute('data-state', 'done');
    expect(screen.getByTestId('dream-stage-3')).toHaveAttribute('data-state', 'running');
    expect(screen.getByTestId('dream-stage-4')).toHaveAttribute('data-state', 'pending');
    expect(screen.getByTestId('dream-stage-7')).toBeInTheDocument();
  });

  it('marks the running stage failed and remaining pending stages skipped after completion', () => {
    const failed = computeStageStates(undefined, [
      { type: 'stage_started', data: { stage: 1 } },
      { type: 'failed', data: {} },
    ]);
    expect(failed.get(1)).toBe('failed');
    const skipped = computeStageStates(undefined, [
      { type: 'stage_started', data: { stage: 4 } },
      { type: 'stage_committed', data: { stage: 4 } },
      { type: 'completed', data: {} },
    ]);
    expect(skipped.get(4)).toBe('done');
    expect(skipped.get(5)).toBe('skipped');
  });

  it('disables Run while another run holds the lease', () => {
    setup({ state: 'running', stage: 2, cursor: null, leaseEpoch: 4 });
    expect(screen.getByTestId('dream-run')).toBeDisabled();
    expect(screen.getByTestId('dream-lease')).toBeInTheDocument();
    expect(screen.getByTestId('dream-pause')).toBeEnabled();
    expect(screen.getByTestId('dream-resume')).toBeDisabled();
  });

  it('shows the lease epoch and stage while another run holds the lease', () => {
    setup({ state: 'running', stage: 2, cursor: null, leaseEpoch: 4 });
    expect(screen.getByTestId('dream-lease')).toHaveTextContent('lease epoch 4, stage 2');
  });

  it('disables pause and resume while their request is pending', () => {
    hooks.usePauseDream.mockReturnValue({ mutateAsync: pause, isPending: true });
    hooks.useResumeDream.mockReturnValue({ mutateAsync: resume, isPending: true });
    setup({ state: 'running', stage: 2, cursor: null, leaseEpoch: 4 });
    expect(screen.getByTestId('dream-pause')).toBeDisabled();
    cleanup();
    setup({ state: 'paused', stage: 2, cursor: null, leaseEpoch: 4 });
    expect(screen.getByTestId('dream-resume')).toBeDisabled();
  });

  it('forgets completed events from an earlier run once a new run starts', async () => {
    const user = userEvent.setup();
    const events = [{ type: 'completed', data: {} }];
    hooks.useDreamStatus.mockReturnValue({ data: idle });
    hooks.useDreamEvents.mockImplementation(() => ({ events, status: 'open' }));
    render(
      <MemoryRouter>
        <DreamRunnerBar />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('dream-results')).toBeInTheDocument();
    await user.click(screen.getByTestId('dream-run'));
    await waitFor(() => {
      expect(screen.queryByTestId('dream-results')).toBeNull();
    });
  });

  it('starts a quick run when idle', async () => {
    const user = userEvent.setup();
    setup(idle);
    await user.click(screen.getByTestId('dream-run'));
    expect(start).toHaveBeenCalledWith({ mode: 'quick' });
  });

  it('sends the stage number for a single-stage run', async () => {
    const user = userEvent.setup();
    setup(idle);
    await user.selectOptions(screen.getByTestId('dream-mode'), 'stage');
    const input = screen.getByTestId('dream-stage-number');
    await user.clear(input);
    await user.type(input, '5');
    await user.click(screen.getByTestId('dream-run'));
    expect(start).toHaveBeenCalledWith({ mode: 'stage', stage: 5 });
  });

  it('resumes a paused run', async () => {
    const user = userEvent.setup();
    setup({ state: 'paused', stage: 2, cursor: null, leaseEpoch: 4 });
    await user.click(screen.getByTestId('dream-resume'));
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it('links finished results to proposals and never accepts anything itself', () => {
    setup(idle, [{ type: 'completed', data: {} }]);
    expect(screen.getByTestId('dream-results')).toHaveTextContent('Review the proposals');
    expect(screen.queryByRole('button', { name: /accept/i })).toBeNull();
  });
});
