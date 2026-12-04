// SPDX-License-Identifier: Apache-2.0
/** Run stream step timeline with reducer and accessible status updates. */

/* eslint-disable react-refresh/only-export-components -- reducer and timeline constants are part of the public API */

import { assertNever } from '@ambrosio/kernel';
import type { EventType } from '@ambrosio/schemas';

import { formatCost, formatDuration, formatTokens } from '../../lib/format.js';
import { EmptyState } from '../ui/empty-state.js';
import { Skeleton } from '../ui/skeleton.js';

export const TIMELINE_TAIL_LINES = 120;

export type TimelineStepStatus =
  'queued' | 'running' | 'waiting_gate' | 'succeeded' | 'failed' | 'cancelled' | 'skipped';

export type TimelineGateState = 'waiting' | 'approved' | 'rejected' | 'stale';

export type TimelineGate = {
  readonly state: TimelineGateState;
};

export type TimelineStep = {
  readonly key: string;
  readonly title: string;
  readonly agent: string;
  readonly status: TimelineStepStatus;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly durationSec?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly costUsd?: number | null;
  readonly outputTail?: string;
  readonly gate?: TimelineGate;
};

export type TimelineBannerKind = 'budget-exceeded' | 'rounds-exhausted';

export type TimelineBanner = {
  readonly kind: TimelineBannerKind;
  readonly message: string;
};

export type TimelineRunEventType = Extract<
  EventType,
  | 'run.step.started'
  | 'run.step.completed'
  | 'gate.requested'
  | 'gate.decided'
  | 'run.completed'
  | 'run.cancelled'
>;

const timelineRunEventTypes: Record<TimelineRunEventType, true> = {
  'run.step.started': true,
  'run.step.completed': true,
  'gate.requested': true,
  'gate.decided': true,
  'run.completed': true,
  'run.cancelled': true,
};

void timelineRunEventTypes;

type GatePayloadStatus = 'pending' | 'approved' | 'rejected' | 'stale';

export type TimelineRunEvent =
  | {
      readonly id: string;
      readonly type: 'run.step.started';
      readonly stepKey: string;
      readonly title: string;
      readonly agent: string;
      readonly startedAt: string;
      readonly outputLine?: string;
    }
  | {
      readonly id: string;
      readonly type: 'run.step.completed';
      readonly stepKey: string;
      readonly status: Exclude<TimelineStepStatus, 'queued' | 'running' | 'waiting_gate'>;
      readonly endedAt: string;
      readonly durationSec?: number;
      readonly inputTokens?: number;
      readonly outputTokens?: number;
      readonly costUsd?: number | null;
      readonly outputLine?: string;
    }
  | {
      readonly id: string;
      readonly type: 'gate.requested';
      readonly stepKey: string;
      readonly gateId: string;
      readonly status: GatePayloadStatus;
    }
  | {
      readonly id: string;
      readonly type: 'gate.decided';
      readonly stepKey: string;
      readonly gateId: string;
      readonly status: GatePayloadStatus;
    }
  | { readonly id: string; readonly type: 'run.completed' }
  | { readonly id: string; readonly type: 'run.cancelled' };

export type TimelineState = {
  readonly steps: readonly TimelineStep[];
  readonly seenEventIds: readonly string[];
  readonly announcement: string | null;
  readonly banners: readonly TimelineBanner[];
  readonly runComplete: boolean;
  readonly runCancelled: boolean;
};

export type StreamTimelineProps = {
  readonly steps?: readonly TimelineStep[];
  readonly banners?: readonly TimelineBanner[];
  readonly announcement?: string | null;
  readonly loading?: boolean;
  readonly error?: string;
  readonly onContinue?: () => void;
};

export function mapGateStatus(status: GatePayloadStatus): TimelineGateState {
  switch (status) {
    case 'pending':
      return 'waiting';
    case 'approved':
      return 'approved';
    case 'rejected':
      return 'rejected';
    case 'stale':
      return 'stale';
    default:
      return assertNever(status);
  }
}

function appendOutputTail(
  current: string | undefined,
  line: string | undefined,
): string | undefined {
  if (line === undefined || line.length === 0) {
    return current;
  }
  const combined = current === undefined || current.length === 0 ? line : `${current}\n${line}`;
  const rows = combined.split('\n');
  if (rows.length <= TIMELINE_TAIL_LINES) {
    return combined;
  }
  return rows.slice(rows.length - TIMELINE_TAIL_LINES).join('\n');
}

function upsertStep(steps: TimelineStep[], next: TimelineStep): TimelineStep[] {
  const index = steps.findIndex((step) => step.key === next.key);
  if (index < 0) {
    return [...steps, next];
  }
  const copy = steps.slice();
  copy[index] = next;
  return copy;
}

function findStep(steps: readonly TimelineStep[], stepKey: string): TimelineStep | undefined {
  return steps.find((step) => step.key === stepKey);
}

function stepStatusAfterGateDecision(
  existing: TimelineStep | undefined,
  gateState: TimelineGateState,
): TimelineStepStatus {
  if (gateState === 'waiting') {
    return 'waiting_gate';
  }
  if (existing?.status === 'waiting_gate') {
    return 'running';
  }
  return existing?.status ?? 'running';
}

function announcementForEvent(event: TimelineRunEvent, step?: TimelineStep): string | null {
  switch (event.type) {
    case 'run.step.started':
      return `Step ${event.title} started`;
    case 'run.step.completed':
      if (event.status === 'failed') {
        return `Step ${step?.title ?? event.stepKey} failed`;
      }
      if (event.status === 'succeeded') {
        return `Step ${step?.title ?? event.stepKey} completed`;
      }
      return null;
    case 'gate.requested':
      if (mapGateStatus(event.status) === 'waiting') {
        return `Gate waiting on step ${step?.title ?? event.stepKey}`;
      }
      return null;
    case 'gate.decided':
    case 'run.completed':
    case 'run.cancelled':
      return null;
    default:
      return assertNever(event);
  }
}

export function reduceTimeline(
  state: TimelineState | undefined,
  event: TimelineRunEvent,
): TimelineState {
  const base: TimelineState = state ?? {
    steps: [],
    seenEventIds: [],
    announcement: null,
    banners: [],
    runComplete: false,
    runCancelled: false,
  };

  if (base.seenEventIds.includes(event.id)) {
    return base;
  }

  const seenEventIds = [...base.seenEventIds, event.id];
  let steps = [...base.steps];
  let announcement = base.announcement;
  const banners = base.banners;
  let runComplete = base.runComplete;
  let runCancelled = base.runCancelled;

  switch (event.type) {
    case 'run.step.started': {
      const existing = findStep(steps, event.stepKey);
      const outputTail = appendOutputTail(existing?.outputTail, event.outputLine);
      const next: TimelineStep = {
        key: event.stepKey,
        title: event.title,
        agent: event.agent,
        status: 'running',
        startedAt: event.startedAt,
        gate: existing?.gate,
        outputTail,
      };
      steps = upsertStep(steps, next);
      announcement = announcementForEvent(event, next);
      break;
    }
    case 'run.step.completed': {
      const existing = findStep(steps, event.stepKey);
      const next: TimelineStep = {
        key: event.stepKey,
        title: existing?.title ?? event.stepKey,
        agent: existing?.agent ?? '',
        status: event.status,
        startedAt: existing?.startedAt,
        endedAt: event.endedAt,
        durationSec: event.durationSec,
        inputTokens: event.inputTokens,
        outputTokens: event.outputTokens,
        costUsd: event.costUsd,
        outputTail: appendOutputTail(existing?.outputTail, event.outputLine),
        gate: existing?.gate,
      };
      steps = upsertStep(steps, next);
      announcement = announcementForEvent(event, next);
      break;
    }
    case 'gate.requested':
    case 'gate.decided': {
      const existing = findStep(steps, event.stepKey);
      const gateState = mapGateStatus(event.status);
      const next: TimelineStep = {
        key: event.stepKey,
        title: existing?.title ?? event.stepKey,
        agent: existing?.agent ?? '',
        status: stepStatusAfterGateDecision(existing, gateState),
        startedAt: existing?.startedAt,
        endedAt: existing?.endedAt,
        durationSec: existing?.durationSec,
        inputTokens: existing?.inputTokens,
        outputTokens: existing?.outputTokens,
        costUsd: existing?.costUsd,
        outputTail: existing?.outputTail,
        gate: { state: gateState },
      };
      steps = upsertStep(steps, next);
      announcement = announcementForEvent(event, next);
      break;
    }
    case 'run.completed':
      runComplete = true;
      break;
    case 'run.cancelled':
      runCancelled = true;
      steps = steps.map((step) => {
        if (
          step.status === 'queued' ||
          step.status === 'running' ||
          step.status === 'waiting_gate'
        ) {
          return { ...step, status: 'cancelled' as const };
        }
        return step;
      });
      break;
    default:
      assertNever(event);
  }

  return {
    steps,
    seenEventIds,
    announcement,
    banners,
    runComplete,
    runCancelled,
  };
}

function formatStatusLabel(status: TimelineStepStatus): string {
  switch (status) {
    case 'queued':
      return 'queued';
    case 'running':
      return 'running';
    case 'waiting_gate':
      return 'waiting for gate';
    case 'succeeded':
      return 'succeeded';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
    case 'skipped':
      return 'skipped';
    default:
      return assertNever(status);
  }
}

type TimelineStepItemProps = {
  readonly step: TimelineStep;
};

function formatStepUsage(step: TimelineStep): string | null {
  const parts: string[] = [];
  if (step.durationSec !== undefined) {
    parts.push(formatDuration(step.durationSec * 1000));
  }
  if (step.inputTokens !== undefined || step.outputTokens !== undefined) {
    const inTok = step.inputTokens !== undefined ? formatTokens(step.inputTokens) : '—';
    const outTok = step.outputTokens !== undefined ? formatTokens(step.outputTokens) : '—';
    parts.push(`${inTok} in / ${outTok} out`);
  }
  if (step.costUsd !== undefined && step.costUsd !== null) {
    parts.push(formatCost(step.costUsd));
  }
  if (parts.length === 0) {
    return null;
  }
  return parts.join(' · ');
}

function TimelineStepItem({ step }: TimelineStepItemProps): React.JSX.Element {
  const usage = formatStepUsage(step);
  return (
    <li className="timeline-step" data-status={step.status}>
      <span className="timeline-dot" aria-hidden="true" />
      <div>
        <strong>{step.title}</strong>
        <div className="muted">
          {step.agent}
          {' · '}
          <span>Status: {formatStatusLabel(step.status)}</span>
          {step.gate !== undefined ? (
            <>
              {' · '}
              Gate: {step.gate.state}
            </>
          ) : null}
          {usage !== null ? (
            <>
              {' · '}
              {usage}
            </>
          ) : null}
        </div>
        {step.outputTail !== undefined && step.outputTail.length > 0 ? (
          <pre className="timeline-output">{step.outputTail}</pre>
        ) : null}
      </div>
    </li>
  );
}

export function StreamTimeline({
  steps,
  banners,
  announcement,
  loading = false,
  error,
  onContinue,
}: StreamTimelineProps): React.JSX.Element {
  const liveRegion = (
    <p className="sr-only" aria-live="polite">
      {announcement ?? ''}
    </p>
  );

  if (loading) {
    return (
      <div>
        {liveRegion}
        <div aria-label="Loading timeline">
          <Skeleton />
        </div>
      </div>
    );
  }

  if (error !== undefined && error.length > 0) {
    return (
      <div>
        {liveRegion}
        <div role="alert">
          <p>{error}</p>
        </div>
      </div>
    );
  }

  if (steps === undefined || steps.length === 0) {
    return (
      <div>
        {liveRegion}
        <EmptyState title="No run steps yet" description="Steps appear here as the run streams." />
      </div>
    );
  }

  return (
    <div>
      {liveRegion}
      {banners?.map((banner) => (
        <div key={banner.kind} className="timeline-banner" data-kind={banner.kind}>
          <p>{banner.message}</p>
          {onContinue !== undefined ? (
            <button type="button" onClick={onContinue}>
              Continue
            </button>
          ) : null}
        </div>
      ))}
      <ol className="timeline">
        {steps.map((step) => (
          <TimelineStepItem key={step.key} step={step} />
        ))}
      </ol>
    </div>
  );
}
