// SPDX-License-Identifier: Apache-2.0
/** Dream controls: run, pause, resume and live progress across the seven stages. */

import { assertNever } from '@ambrosio/kernel';
import type { DreamMode, DreamStatusResponse } from '@ambrosio/schemas';
import { useState } from 'react';
import { Link } from 'react-router';

import { isApiError } from '../../api/errors';
import {
  useDreamEvents,
  useDreamStatus,
  usePauseDream,
  useResumeDream,
  useStartDreamRun,
} from '../../api/hooks/knowledge';
import { Badge, type BadgeTone } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { useWorkspacePath } from '../../lib/workspace-path';
import { DREAM_STAGE_NUMBERS, computeStageStates, type DreamStageState } from './dream-stages';

type RunnableMode = Extract<DreamMode, 'quick' | 'full' | 'stage'>;

const RUN_MODES: readonly { readonly value: RunnableMode; readonly label: string }[] = [
  { value: 'quick', label: 'Quick' },
  { value: 'full', label: 'Full' },
  { value: 'stage', label: 'Single stage' },
];

function stageTone(state: DreamStageState): BadgeTone {
  switch (state) {
    case 'pending':
      return 'neutral';
    case 'running':
      return 'info';
    case 'done':
      return 'success';
    case 'skipped':
      return 'warning';
    case 'failed':
      return 'danger';
    default:
      return assertNever(state);
  }
}

function leaseDetail(status: DreamStatusResponse | undefined): string | undefined {
  if (status === undefined || status.state === 'idle') {
    return undefined;
  }
  const stage = status.stage === null ? '' : `, stage ${status.stage}`;
  return `lease epoch ${status.leaseEpoch}${stage}`;
}

export function DreamRunnerBar(): React.JSX.Element {
  const workspacePath = useWorkspacePath();
  const statusQuery = useDreamStatus();
  const stream = useDreamEvents();
  const startRun = useStartDreamRun();
  const pause = usePauseDream();
  const resume = useResumeDream();
  const [mode, setMode] = useState<RunnableMode>('quick');
  const [stageText, setStageText] = useState('1');
  const [message, setMessage] = useState<string | undefined>();
  const [runStartIndex, setRunStartIndex] = useState(0);

  const status = statusQuery.data;
  const runEvents = stream.events.slice(runStartIndex);
  const states = computeStageStates(status, runEvents);
  const completed = runEvents.some((event) => event.type === 'completed');
  const leaseHeld = status !== undefined && status.state !== 'idle';
  const stageNumber = Number.parseInt(stageText, 10);
  const stageValid = Number.isInteger(stageNumber) && stageNumber >= 1 && stageNumber <= 7;
  const runBlocked = leaseHeld || (mode === 'stage' && !stageValid);

  const handleRun = async (): Promise<void> => {
    setMessage(undefined);
    try {
      await startRun.mutateAsync(mode === 'stage' ? { mode, stage: stageNumber } : { mode });
      setRunStartIndex(stream.events.length);
    } catch (error) {
      setMessage(
        isApiError(error) && error.status === 409
          ? 'Another Dream run holds the lease.'
          : 'The Dream run could not start.',
      );
    }
  };

  const handleStateChange = async (action: 'pause' | 'resume'): Promise<void> => {
    setMessage(undefined);
    try {
      await (action === 'pause' ? pause.mutateAsync() : resume.mutateAsync());
    } catch {
      setMessage(action === 'pause' ? 'Pause failed.' : 'Resume failed.');
    }
  };

  const lease = leaseHeld ? leaseDetail(status) : undefined;

  return (
    <section
      className="dream-bar stack"
      data-gap="3"
      data-testid="dream-runner-bar"
      aria-label="Dream runner"
    >
      <div className="cluster" data-gap="3">
        <label className="cluster" data-gap="2">
          <span className="field-label">Mode</span>
          <select
            className="input"
            data-testid="dream-mode"
            value={mode}
            onChange={(event) => {
              setMode(event.target.value as RunnableMode);
            }}
          >
            {RUN_MODES.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        {mode === 'stage' ? (
          <label className="cluster" data-gap="2">
            <span className="field-label">Stage</span>
            <Input
              type="number"
              min={1}
              max={7}
              value={stageText}
              data-testid="dream-stage-number"
              onChange={(event) => {
                setStageText(event.target.value);
              }}
            />
          </label>
        ) : null}
        <Button
          variant="primary"
          size="sm"
          data-testid="dream-run"
          disabled={runBlocked}
          loading={startRun.isPending}
          onClick={() => {
            void handleRun();
          }}
        >
          Run now
        </Button>
        <Button
          size="sm"
          data-testid="dream-pause"
          disabled={status?.state !== 'running' || pause.isPending}
          onClick={() => {
            void handleStateChange('pause');
          }}
        >
          Pause
        </Button>
        <Button
          size="sm"
          data-testid="dream-resume"
          disabled={status?.state !== 'paused' || resume.isPending}
          onClick={() => {
            void handleStateChange('resume');
          }}
        >
          Resume
        </Button>
        {status !== undefined ? (
          <Badge data-testid="dream-state" tone={status.state === 'running' ? 'info' : 'neutral'}>
            {status.state}
          </Badge>
        ) : null}
      </div>
      {leaseHeld ? (
        <p className="muted" data-testid="dream-lease" role="status">
          Another run holds the lease{lease !== undefined ? ` (${lease})` : ''}. Run is unavailable
          until it finishes.
        </p>
      ) : null}
      <ol className="dream-stages cluster" data-gap="2" aria-label="Dream stages">
        {DREAM_STAGE_NUMBERS.map((stage) => {
          const state = states.get(stage) ?? 'pending';
          return (
            <li key={stage}>
              <Badge
                tone={stageTone(state)}
                data-testid={`dream-stage-${stage}`}
                data-state={state}
              >
                {`Stage ${stage}: ${state}`}
              </Badge>
            </li>
          );
        })}
      </ol>
      {completed ? (
        <p data-testid="dream-results">
          Dream finished. <Link to={workspacePath('brain/proposals')}>Review the proposals</Link>;
          nothing changes until you accept one.
        </p>
      ) : null}
      {message !== undefined ? (
        <p role="alert" data-testid="dream-error">
          {message}
        </p>
      ) : null}
    </section>
  );
}
