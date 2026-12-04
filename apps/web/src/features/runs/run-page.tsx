// SPDX-License-Identifier: Apache-2.0
/** Run detail screen: live timeline, per-step harness, gates, notes and cancellation. */

/* eslint-disable react-refresh/only-export-components -- event mapping is shared with tests */

import { assertNever } from '@ambrosio/kernel';
import {
  HARNESS_KINDS,
  type EventEnvelope,
  type HarnessKind,
  type RunResponse,
} from '@ambrosio/schemas';
import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';

import { isApiError } from '../../api/errors';
import { useToggles } from '../../api/hooks/platform';
import { useAddRunNote, useCancelRun, usePlan, useRun, useRunEvents } from '../../api/hooks/work';
import {
  StreamTimeline,
  reduceTimeline,
  type TimelineRunEvent,
  type TimelineState,
  type TimelineStep,
  type TimelineStepStatus,
} from '../../components/ai/stream-timeline';
import { Badge, type BadgeTone } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogFooter } from '../../components/ui/dialog';
import { EmptyState } from '../../components/ui/empty-state';
import { Skeleton } from '../../components/ui/skeleton';
import { Textarea } from '../../components/ui/textarea';
import { formatDateTime } from '../../lib/format';

import { GateCard, parseGateKind, type GateDetails, type GateKind } from './gate-card';
import { NotesPanel, parseNoteKind, type RunNoteView } from './notes-panel';

type RunStatus = RunResponse['status'];

const TERMINAL_STATUSES: readonly RunStatus[] = ['succeeded', 'failed', 'cancelled'];
const COMPLETED_STEP_STATUSES: readonly TimelineStepStatus[] = [
  'succeeded',
  'failed',
  'cancelled',
  'skipped',
];

type StepRuntimeInfo = {
  readonly harness?: HarnessKind;
  readonly modelFamily?: string;
  readonly deniedCapability?: string;
};

type GateRuntimeInfo = {
  readonly kind: GateKind;
  readonly details?: GateDetails;
};

function runStatusLabel(status: RunStatus): string {
  switch (status) {
    case 'queued':
      return 'Queued';
    case 'running':
      return 'Running';
    case 'waiting_gate':
      return 'Waiting for a gate';
    case 'succeeded':
      return 'Succeeded';
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
    default:
      return assertNever(status);
  }
}

function runStatusTone(status: RunStatus): BadgeTone {
  switch (status) {
    case 'queued':
      return 'neutral';
    case 'running':
      return 'info';
    case 'waiting_gate':
      return 'warning';
    case 'succeeded':
      return 'success';
    case 'failed':
      return 'danger';
    case 'cancelled':
      return 'neutral';
    default:
      return assertNever(status);
  }
}

function harnessLabel(harness: HarnessKind): string {
  switch (harness) {
    case 'cursor':
      return 'Cursor';
    case 'claude-code':
      return 'Claude Code';
    case 'codex':
      return 'Codex';
    case 'gemini':
      return 'Gemini';
    case 'opencode':
      return 'OpenCode';
    default:
      return assertNever(harness);
  }
}

function parseHarness(value: unknown): HarnessKind | undefined {
  return HARNESS_KINDS.find((kind) => kind === value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function stepKeyOf(payload: Record<string, unknown>): string | undefined {
  return asString(payload['stepKey']) ?? asString(payload['stepId']);
}

function completedStatus(
  value: unknown,
): Extract<TimelineRunEvent, { type: 'run.step.completed' }>['status'] {
  const match = COMPLETED_STEP_STATUSES.find((status) => status === value);
  switch (match) {
    case 'succeeded':
    case 'failed':
    case 'cancelled':
    case 'skipped':
      return match;
    case 'queued':
    case 'running':
    case 'waiting_gate':
    case undefined:
      return 'succeeded';
    default:
      return assertNever(match);
  }
}

function gatePayloadStatus(
  value: unknown,
  fallback: 'pending' | 'approved',
): 'pending' | 'approved' | 'rejected' | 'stale' {
  return value === 'pending' || value === 'approved' || value === 'rejected' || value === 'stale'
    ? value
    : fallback;
}

/** Maps a stored run event to the timeline vocabulary; events the timeline does not draw map to null. */
export function toTimelineEvent(envelope: EventEnvelope): TimelineRunEvent | null {
  const payload = asRecord(envelope.payload);
  const stepKey = stepKeyOf(payload);
  if (envelope.type === 'run.step.started') {
    if (stepKey === undefined) {
      return null;
    }
    return {
      id: envelope.id,
      type: 'run.step.started',
      stepKey,
      title: asString(payload['title']) ?? asString(payload['role']) ?? stepKey,
      agent: asString(payload['agent']) ?? asString(payload['blueprint']) ?? '',
      startedAt: asString(payload['startedAt']) ?? envelope.occurredAt,
    };
  }
  if (envelope.type === 'run.step.completed') {
    if (stepKey === undefined) {
      return null;
    }
    return {
      id: envelope.id,
      type: 'run.step.completed',
      stepKey,
      status: completedStatus(payload['status']),
      endedAt: asString(payload['endedAt']) ?? envelope.occurredAt,
    };
  }
  if (envelope.type === 'gate.requested' || envelope.type === 'gate.decided') {
    const gateId = asString(payload['gateId']);
    if (stepKey === undefined || gateId === undefined) {
      return null;
    }
    return {
      id: envelope.id,
      type: envelope.type,
      stepKey,
      gateId,
      status: gatePayloadStatus(
        payload['status'],
        envelope.type === 'gate.requested' ? 'pending' : 'approved',
      ),
    };
  }
  if (envelope.type === 'run.completed') {
    return { id: envelope.id, type: 'run.completed' };
  }
  if (envelope.type === 'run.cancelled') {
    return { id: envelope.id, type: 'run.cancelled' };
  }
  return null;
}

function initialSteps(run: RunResponse): readonly TimelineStep[] {
  return run.steps.map((step) => ({
    key: step.id,
    title: step.role,
    agent: step.kind === 'agent' ? step.blueprintKey : step.kind,
    status: step.status,
  }));
}

function buildTimeline(run: RunResponse, events: readonly EventEnvelope[]): TimelineState {
  let state: TimelineState = {
    steps: initialSteps(run),
    seenEventIds: [],
    announcement: null,
    banners: [],
    runComplete: false,
    runCancelled: false,
  };
  for (const envelope of events) {
    const mapped = toTimelineEvent(envelope);
    if (mapped !== null) {
      state = reduceTimeline(state, mapped);
    }
  }
  return state;
}

function collectStepInfo(events: readonly EventEnvelope[]): ReadonlyMap<string, StepRuntimeInfo> {
  const info = new Map<string, StepRuntimeInfo>();
  for (const envelope of events) {
    if (envelope.type !== 'run.step.started' && envelope.type !== 'run.step.completed') {
      continue;
    }
    const payload = asRecord(envelope.payload);
    const stepKey = stepKeyOf(payload);
    if (stepKey === undefined) {
      continue;
    }
    const previous = info.get(stepKey) ?? {};
    const harness = parseHarness(payload['harness']) ?? previous.harness;
    const modelFamily = asString(payload['modelFamily']) ?? previous.modelFamily;
    const cage = asRecord(payload['cage']);
    const deniedCapability =
      cage['status'] === 'denied'
        ? (asString(cage['capability']) ?? 'capability not named')
        : previous.deniedCapability;
    info.set(stepKey, {
      ...(harness !== undefined ? { harness } : {}),
      ...(modelFamily !== undefined ? { modelFamily } : {}),
      ...(deniedCapability !== undefined ? { deniedCapability } : {}),
    });
  }
  return info;
}

function collectGateInfo(events: readonly EventEnvelope[]): ReadonlyMap<string, GateRuntimeInfo> {
  const info = new Map<string, GateRuntimeInfo>();
  for (const envelope of events) {
    if (envelope.type !== 'gate.requested') {
      continue;
    }
    const payload = asRecord(envelope.payload);
    const gateId = asString(payload['gateId']);
    if (gateId === undefined) {
      continue;
    }
    const action = asString(payload['action']);
    const destination = asString(payload['destination']);
    const payloadHash = asString(payload['payloadHash']);
    const details: GateDetails = {
      ...(action !== undefined ? { action } : {}),
      ...(destination !== undefined ? { destination } : {}),
      ...(payload['payload'] !== undefined ? { payload: payload['payload'] } : {}),
      ...(payloadHash !== undefined ? { payloadHash } : {}),
    };
    info.set(gateId, { kind: parseGateKind(payload['kind']), details });
  }
  return info;
}

function collectNotes(events: readonly EventEnvelope[]): readonly RunNoteView[] {
  const notes: RunNoteView[] = [];
  for (const envelope of events) {
    if (envelope.type !== 'note.added') {
      continue;
    }
    const payload = asRecord(envelope.payload);
    const kind = parseNoteKind(payload['kind']);
    const body = asString(payload['body']);
    if (kind === null || body === undefined) {
      continue;
    }
    notes.push({
      id: envelope.id,
      kind,
      body,
      stepId: asString(payload['stepId']),
      html: asString(payload['html']),
    });
  }
  return notes;
}

function problemTitle(error: unknown): string {
  return isApiError(error) ? error.title : 'The request failed. Try again in a moment.';
}

export function RunPage(): React.JSX.Element {
  const params = useParams();
  const runId = params['id'];
  const slug = params['slug'];

  const runQuery = useRun(runId);
  const run = runQuery.data;
  const eventStream = useRunEvents(runId);
  const planQuery = usePlan(run?.planId);
  const togglesQuery = useToggles();
  const cancelRun = useCancelRun();
  const addNote = useAddRunNote();

  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const [problem, setProblem] = useState<string | null>(null);

  const events = eventStream.events;
  const timeline = useMemo(
    () => (run === undefined ? null : buildTimeline(run, events)),
    [run, events],
  );
  const stepInfo = useMemo(() => collectStepInfo(events), [events]);
  const gateInfo = useMemo(() => collectGateInfo(events), [events]);
  const notes = useMemo(() => collectNotes(events), [events]);

  if (runQuery.isLoading) {
    return (
      <div className="stack" data-gap="4" data-testid="run-page">
        <Skeleton lines={4} />
      </div>
    );
  }
  if (run === undefined || timeline === null) {
    return (
      <div data-testid="run-page">
        <EmptyState
          title="Run not available"
          description={runQuery.isError ? problemTitle(runQuery.error) : 'No run selected.'}
        />
      </div>
    );
  }

  const prefix = slug === undefined ? '' : `/ws/${slug}`;
  const plan = planQuery.data;
  const terminal = TERMINAL_STATUSES.includes(run.status);
  const freeformToggle = togglesQuery.data?.items.find(
    (toggle) => toggle.key === 'explainers.freeform',
  );
  const htmlEnabled =
    freeformToggle !== undefined &&
    (freeformToggle.mode === 'on' || freeformToggle.mode === 'locked_on');
  const now = new Date();

  const reportProblem = (title: string, recoverable: boolean): void => {
    setProblem(title);
    if (recoverable) {
      void runQuery.refetch();
    }
  };

  const confirmCancel = async (): Promise<void> => {
    try {
      await cancelRun.mutateAsync({ id: run.id, reason: cancelReason.trim() });
      setCancelOpen(false);
      setCancelReason('');
    } catch (error: unknown) {
      setCancelOpen(false);
      setProblem(problemTitle(error));
    }
  };

  return (
    <div className="stack work-screen" data-gap="4" data-testid="run-page">
      <header className="stack" data-gap="2">
        <div className="cluster" data-gap="2">
          <h2>Run</h2>
          <Badge tone={runStatusTone(run.status)} data-testid="run-status">
            {runStatusLabel(run.status)}
          </Badge>
          <Link to={`${prefix}/plans/${run.planId}`} data-testid="run-plan-link">
            View plan
          </Link>
        </div>
        <p className="muted">
          Started {run.startedAt === null ? 'not yet' : formatDateTime(run.startedAt, now)} ·
          Finished {run.completedAt === null ? 'not yet' : formatDateTime(run.completedAt, now)}
        </p>
        <div>
          <Button
            variant="danger"
            disabled={terminal || cancelRun.isPending}
            data-testid="run-cancel"
            onClick={() => {
              setCancelOpen(true);
            }}
          >
            Cancel run
          </Button>
        </div>
      </header>

      {eventStream.status === 'error' ? (
        <p
          role="status"
          className="work-banner"
          data-tone="warning"
          data-testid="stream-reconnecting"
        >
          Live updates dropped. Reconnecting.
        </p>
      ) : null}
      {problem !== null ? (
        <p role="alert" className="work-banner" data-tone="danger" data-testid="run-error">
          {problem}
        </p>
      ) : null}

      <div className="work-run-layout">
        <section className="stack" data-gap="3" data-testid="run-timeline" aria-label="Timeline">
          <h3>Timeline</h3>
          <StreamTimeline
            steps={timeline.steps}
            banners={timeline.banners}
            announcement={timeline.announcement}
          />
          <ol className="stack work-list" data-gap="2" aria-label="Step harnesses">
            {timeline.steps.map((step, index) => {
              const info = stepInfo.get(step.key);
              const planned = plan?.plan.steps.find((candidate) => candidate.id === step.key);
              const harness = info?.harness ?? planned?.harness;
              return (
                <li key={step.key} className="work-row cluster" data-gap="2">
                  <strong>{step.title}</strong>
                  <Badge data-testid={`run-step-harness-${index}`}>
                    {harness === undefined ? 'harness unknown' : harnessLabel(harness)}
                  </Badge>
                  {info?.modelFamily !== undefined ? (
                    <span className="muted">{info.modelFamily}</span>
                  ) : null}
                  {info?.deniedCapability !== undefined ? (
                    <span role="alert" data-testid={`run-step-denied-${index}`}>
                      Denied by the cage: {info.deniedCapability}
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ol>
        </section>

        <aside className="stack" data-gap="3" aria-label="Gates">
          <h3>Gates</h3>
          {run.gates.length === 0 ? <p className="muted">No gates on this run.</p> : null}
          {run.gates.map((gate) => {
            const info = gateInfo.get(gate.id);
            return (
              <GateCard
                key={gate.id}
                runId={run.id}
                gate={gate}
                kind={info?.kind ?? 'unknown'}
                details={info?.details}
                workspaceSlug={slug}
                planId={run.planId}
                intakeId={plan?.intakeRunId}
                onProblem={reportProblem}
              />
            );
          })}
        </aside>
      </div>

      <NotesPanel
        notes={notes}
        htmlEnabled={htmlEnabled}
        adding={addNote.isPending}
        onAddInstruction={(body) => {
          setProblem(null);
          addNote.mutate(
            { id: run.id, kind: 'instruction', body },
            {
              onError: (error) => {
                setProblem(problemTitle(error));
              },
            },
          );
        }}
      />

      <Dialog
        open={cancelOpen}
        onOpenChange={(open) => {
          if (!open) {
            setCancelOpen(false);
          }
        }}
      >
        <DialogContent
          title="Cancel this run?"
          description="Running steps stop and queued steps are cancelled. This cannot be undone."
          testId="run-cancel-dialog"
        >
          <Textarea
            aria-label="Reason for cancelling"
            value={cancelReason}
            data-testid="run-cancel-reason"
            onChange={(event) => {
              setCancelReason(event.target.value);
            }}
          />
          <DialogFooter>
            <Button
              onClick={() => {
                setCancelOpen(false);
              }}
            >
              Keep running
            </Button>
            <Button
              variant="danger"
              disabled={cancelReason.trim().length === 0 || cancelRun.isPending}
              data-testid="run-cancel-confirm"
              onClick={() => {
                void confirmCancel();
              }}
            >
              Cancel run
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
