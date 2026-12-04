// SPDX-License-Identifier: Apache-2.0
// Intervention policy, work-in-progress warning and the context resume packet that lets a person
// pick a parked project back up.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

import type { ChangelogEntry } from './feature-hub-and-affinity';

export const INTERRUPT_KINDS = [
  't1_authoring',
  'ambiguous_requirement',
  'semantic_contest',
  'cross_model_tradeoff',
  'cockpit_signoff',
  'approval_token',
] as const;
export type InterruptKind = (typeof INTERRUPT_KINDS)[number];

export type ProjectNotice = {
  readonly kind: string;
  readonly projectId: string;
  readonly ref: string;
  readonly at: string;
};

export type InterventionDecision =
  | { readonly deliver: 'interrupt' }
  | { readonly deliver: 'queue'; readonly reason: 'intervention_policy' | 'focus_mode' };

function isInterruptKind(kind: string): kind is InterruptKind {
  return (INTERRUPT_KINDS as readonly string[]).includes(kind);
}

/**
 * Decides whether a notice interrupts the person. Only the listed kinds interrupt; while a focus
 * project is set, other projects' notices queue, except approvals which always interrupt.
 */
export function evaluateIntervention(
  notice: ProjectNotice,
  context: { readonly focusProjectId: string | null },
): InterventionDecision {
  if (!isInterruptKind(notice.kind)) {
    return { deliver: 'queue', reason: 'intervention_policy' };
  }
  if (notice.kind === 'approval_token') {
    return { deliver: 'interrupt' };
  }
  if (context.focusProjectId !== null && context.focusProjectId !== notice.projectId) {
    return { deliver: 'queue', reason: 'focus_mode' };
  }
  return { deliver: 'interrupt' };
}

export const WIP_WARNING_THRESHOLD = 2;

/** True when more feature runs are active than the warning threshold. */
export function wipWarning(activeFeatureRuns: number): boolean {
  return activeFeatureRuns > WIP_WARNING_THRESHOLD;
}

export type Section<T> =
  | { readonly state: 'ok'; readonly value: T }
  | { readonly state: 'unavailable'; readonly reason: string };

export type WorktreeState = {
  readonly path: string;
  readonly branch: string;
  readonly dirtyFiles: readonly string[];
  readonly headSha: string;
};

export type OpenPrState = {
  readonly repoSlug: string;
  readonly number: number;
  readonly title: string;
  readonly checks: 'passing' | 'failing' | 'pending';
};

export type TicketStatusSnapshot = {
  readonly pendingOps: number;
  readonly unknownOps: number;
  readonly lastSyncAt: string | null;
};

export type PendingReviewCounts = {
  readonly proposals: number;
  readonly contests: number;
};

export type NextStepSpec = {
  readonly text: string;
  readonly ref: string;
};

export type ContextResumePacket = {
  readonly projectId: string;
  readonly breadcrumbNote: string | null;
  readonly worktreeState: Section<readonly WorktreeState[]>;
  readonly openPrs: Section<readonly OpenPrState[]>;
  readonly pendingTicketOps: Section<TicketStatusSnapshot>;
  readonly pendingProposals: Section<number>;
  readonly pendingContests: Section<number>;
  readonly nextStep: Section<NextStepSpec | null>;
  readonly parkedAt: string;
};

export const BREADCRUMB_MAX_CHARS = 200;

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Builds a packet with deterministic ordering; the breadcrumb must be one short line. */
export function buildContextResumePacket(
  input: ContextResumePacket,
): Result<ContextResumePacket, AppError> {
  const note = input.breadcrumbNote;
  if (note !== null) {
    if (/[\r\n]/.test(note)) {
      return err(appError('validation_failed', 'breadcrumb note must be a single line'));
    }
    if (note.length > BREADCRUMB_MAX_CHARS) {
      return err(
        appError(
          'validation_failed',
          `breadcrumb note exceeds ${BREADCRUMB_MAX_CHARS} characters`,
          {
            length: note.length,
          },
        ),
      );
    }
  }
  const worktreeState: Section<readonly WorktreeState[]> =
    input.worktreeState.state === 'ok'
      ? {
          state: 'ok',
          value: [...input.worktreeState.value]
            .map((tree) => ({ ...tree, dirtyFiles: [...tree.dirtyFiles].sort(compare) }))
            .sort((a, b) => compare(a.path, b.path)),
        }
      : input.worktreeState;
  const openPrs: Section<readonly OpenPrState[]> =
    input.openPrs.state === 'ok'
      ? {
          state: 'ok',
          value: [...input.openPrs.value].sort(
            (a, b) => compare(a.repoSlug, b.repoSlug) || a.number - b.number,
          ),
        }
      : input.openPrs;
  return ok({ ...input, worktreeState, openPrs });
}

export type ResumeView = {
  readonly whereYouLeftOff: string;
  readonly whatChanged: readonly string[];
  readonly nextStep: string;
};

function describe<T>(section: Section<T>, render: (value: T) => string): string {
  return section.state === 'ok' ? render(section.value) : `unavailable: ${section.reason}`;
}

/** Renders the packet and the changes since parking as plain strings. */
export function renderResumeView(
  packet: ContextResumePacket,
  changesSince: readonly ChangelogEntry[],
): ResumeView {
  const lines: string[] = [];
  if (packet.breadcrumbNote !== null) {
    lines.push(`Note: ${packet.breadcrumbNote}`);
  }
  lines.push(
    `Worktrees: ${describe(packet.worktreeState, (trees) =>
      trees.length === 0
        ? 'none'
        : trees
            .map((tree) => `${tree.path} on ${tree.branch} (${tree.dirtyFiles.length} dirty)`)
            .join('; '),
    )}`,
    `Open pull requests: ${describe(packet.openPrs, (prs) =>
      prs.length === 0
        ? 'none'
        : prs.map((pr) => `${pr.repoSlug}#${pr.number} ${pr.checks}`).join('; '),
    )}`,
    `Ticket operations: ${describe(
      packet.pendingTicketOps,
      (ops) => `${ops.pendingOps} pending, ${ops.unknownOps} unknown`,
    )}`,
    `Proposals waiting: ${describe(packet.pendingProposals, String)}`,
    `Contests waiting: ${describe(packet.pendingContests, String)}`,
    `Parked at: ${packet.parkedAt}`,
  );
  const nextStep = describe(packet.nextStep, (step) =>
    step === null ? 'none recorded' : `${step.text} (${step.ref})`,
  );
  return {
    whereYouLeftOff: lines.join('\n'),
    whatChanged: changesSince.map((entry) => `${entry.kind}: ${entry.summary} (${entry.ref})`),
    nextStep,
  };
}
