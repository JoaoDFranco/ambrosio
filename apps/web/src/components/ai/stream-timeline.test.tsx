// SPDX-License-Identifier: Apache-2.0
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import {
  reduceTimeline,
  StreamTimeline,
  TIMELINE_TAIL_LINES,
  type TimelineStep,
} from './stream-timeline.js';

describe('reduceTimeline', () => {
  it('applies step started, completed and gate events in order and ignores duplicate ids', () => {
    let state = reduceTimeline(undefined, {
      id: 'e1',
      type: 'run.step.started',
      stepKey: 'plan',
      title: 'Plan step',
      agent: 'orchestrator',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(state.steps[0]?.status).toBe('running');

    state = reduceTimeline(state, {
      id: 'e1',
      type: 'run.step.started',
      stepKey: 'plan',
      title: 'Plan step',
      agent: 'orchestrator',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(state.steps).toHaveLength(1);

    state = reduceTimeline(state, {
      id: 'e2',
      type: 'gate.requested',
      stepKey: 'plan',
      gateId: 'g1',
      status: 'pending',
    });
    expect(state.steps[0]?.gate?.state).toBe('waiting');
    expect(state.steps[0]?.status).toBe('waiting_gate');

    state = reduceTimeline(state, {
      id: 'e3',
      type: 'gate.decided',
      stepKey: 'plan',
      gateId: 'g1',
      status: 'approved',
    });
    expect(state.steps[0]?.gate?.state).toBe('approved');
    expect(state.steps[0]?.status).toBe('running');

    state = reduceTimeline(state, {
      id: 'e4',
      type: 'run.step.completed',
      stepKey: 'plan',
      status: 'succeeded',
      endedAt: '2026-01-01T00:05:00.000Z',
    });
    expect(state.steps[0]?.status).toBe('succeeded');
  });

  it('maps stale gate status from canonical payloads', () => {
    const state = reduceTimeline(undefined, {
      id: 'gate-stale',
      type: 'gate.requested',
      stepKey: 'implement',
      gateId: 'g2',
      status: 'stale',
    });
    expect(state.steps[0]?.gate?.state).toBe('stale');
  });

  it('leaves waiting_gate after gate rejection', () => {
    let state = reduceTimeline(undefined, {
      id: 's1',
      type: 'run.step.started',
      stepKey: 'plan',
      title: 'Plan',
      agent: 'agent',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    state = reduceTimeline(state, {
      id: 'g-req',
      type: 'gate.requested',
      stepKey: 'plan',
      gateId: 'g1',
      status: 'pending',
    });
    state = reduceTimeline(state, {
      id: 'g-dec',
      type: 'gate.decided',
      stepKey: 'plan',
      gateId: 'g1',
      status: 'rejected',
    });
    expect(state.steps[0]?.status).toBe('running');
    expect(state.steps[0]?.gate?.state).toBe('rejected');
  });

  it('trims step output to TIMELINE_TAIL_LINES', () => {
    let state = reduceTimeline(undefined, {
      id: 'start',
      type: 'run.step.started',
      stepKey: 'work',
      title: 'Work',
      agent: 'agent',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    for (let index = 0; index < TIMELINE_TAIL_LINES + 5; index += 1) {
      state = reduceTimeline(state, {
        id: `line-${index}`,
        type: 'run.step.started',
        stepKey: 'work',
        title: 'Work',
        agent: 'agent',
        startedAt: '2026-01-01T00:00:00.000Z',
        outputLine: `line-${index}`,
      });
    }
    const tail = state.steps[0]?.outputTail ?? '';
    expect(tail.split('\n')).toHaveLength(TIMELINE_TAIL_LINES);
    expect(tail.startsWith('line-5')).toBe(true);
  });

  it('sets runComplete when the run completes', () => {
    const state = reduceTimeline(undefined, { id: 'done', type: 'run.completed' });
    expect(state.runComplete).toBe(true);
  });

  it('marks running steps cancelled when the run is cancelled', () => {
    let state = reduceTimeline(undefined, {
      id: 'start',
      type: 'run.step.started',
      stepKey: 'work',
      title: 'Work',
      agent: 'agent',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    state = reduceTimeline(state, {
      id: 'cancel',
      type: 'run.cancelled',
    });
    expect(state.steps[0]?.status).toBe('cancelled');
  });
});

describe('StreamTimeline', () => {
  const steps: TimelineStep[] = [
    {
      key: 'implement',
      title: 'Implement',
      agent: 'implementer',
      status: 'failed',
      outputTail: 'trace line',
    },
  ];

  it('aria-live announces step completion and failure, and status is shown as text', () => {
    render(<StreamTimeline steps={steps} announcement="Step Implement failed" />);

    const live = screen.getByText('Step Implement failed');
    expect(live).toHaveAttribute('aria-live', 'polite');
    expect(screen.getByText('Status: failed')).toBeInTheDocument();
  });

  it('shows duration, token and cost usage when present on a step', () => {
    const withUsage: TimelineStep[] = [
      {
        key: 'work',
        title: 'Work',
        agent: 'implementer',
        status: 'succeeded',
        durationSec: 42,
        inputTokens: 1200,
        outputTokens: 950,
        costUsd: 1.234,
      },
    ];
    render(<StreamTimeline steps={withUsage} />);
    expect(screen.getByText(/42 s/)).toBeInTheDocument();
    expect(screen.getByText(/1\.2k in \/ 950 out/)).toBeInTheDocument();
    expect(screen.getByText(/\$1\.23/)).toBeInTheDocument();
  });

  it('renders Continue on budget banners', async () => {
    const onContinue = vi.fn();
    const user = userEvent.setup();
    render(
      <StreamTimeline
        steps={steps}
        banners={[{ kind: 'budget-exceeded', message: 'Budget exceeded' }]}
        onContinue={onContinue}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onContinue).toHaveBeenCalledTimes(1);
  });
});
