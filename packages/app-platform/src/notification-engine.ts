// SPDX-License-Identifier: Apache-2.0
// Notification engine: the anti-noise budget, cooldowns, quiet hours, focus mode and audit checks.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, isErr, ok, toIso, type Iso8601, type Result } from '@ambrosio/kernel';

export const P1_DAILY_CAP = 2;
export const DISMISSAL_BACKOFF_AFTER = 2;
export const AUDIT_INTERVAL_MS = 900_000;
export const DREAM_STALE_ACTIVE_HOURS = 18;
export const CHIP_SAMPLE_RATE = 0.1;
export const CHIP_AUTO_DISMISS_MS = 12_000;
export const NOTIFICATION_TITLE_MAX = 80;

const DAY_MS = 86_400_000;
const T3_ESCALATION_COUNT = 10;
const CONFLICT_ESCALATION_COUNT = 3;

export type NotificationPriority = 'P0' | 'P1' | 'P2' | 'P3';

export interface NotificationRequest {
  readonly key: string;
  readonly priority: NotificationPriority;
  readonly titleSte100: string;
  readonly bodySte100: string;
  readonly patternKey: string;
  readonly allowFocusBreak: boolean;
  readonly link?: string;
}

export type NotificationOutcome =
  | { readonly kind: 'banner' }
  | { readonly kind: 'os_popup' }
  | {
      readonly kind: 'queued_digest';
      readonly reason: 'p1_cap' | 'quiet_hours' | 'focus' | 'cooldown';
    }
  | { readonly kind: 'inbox_only' };

export interface NotificationRow {
  readonly id: string;
  readonly key: string;
  readonly priority: NotificationPriority;
  readonly titleSte100: string;
  readonly bodySte100: string;
  readonly patternKey: string;
  readonly link: string | null;
  readonly outcome: NotificationOutcome;
  readonly day: string;
  readonly createdAt: Iso8601;
}

/**
 * Dismissal state of one pattern. `cooldownLevel` counts the cooldowns started so far; level n
 * lasts 2^(n-1) days, so the lengths run 1, 2, 4 days.
 */
export interface DismissalStreak {
  readonly consecutive: number;
  readonly lastAt: Iso8601 | null;
  readonly cooldownLevel: number;
}

export interface NotificationStore {
  countBannersOn(tx: Tx, day: string, priority: 'P1'): Promise<Result<number>>;
  record(tx: Tx, row: NotificationRow): Promise<Result<void>>;
  find(tx: Tx, notificationId: string): Promise<Result<NotificationRow | null>>;
  dismissalStreak(tx: Tx, patternKey: string): Promise<Result<DismissalStreak>>;
  saveDismissalStreak(tx: Tx, patternKey: string, streak: DismissalStreak): Promise<Result<void>>;
  recordReaction(
    tx: Tx,
    input: { notificationId: string; reaction: 'acted' | 'dismissed' },
  ): Promise<Result<void>>;
}

export interface AttentionState {
  snapshot(): Promise<
    Result<{
      focusMode: boolean;
      activeHoursSinceDream: number;
      localDay: string;
      localMinutes: number;
    }>
  >;
}

export interface AuditSources {
  dreamStale(ctx: UseCaseContext): Promise<Result<boolean>>;
  t3Candidates(ctx: UseCaseContext): Promise<Result<number>>;
  federatedConflicts(ctx: UseCaseContext): Promise<Result<number>>;
  highRiskSourceEvents(ctx: UseCaseContext): Promise<Result<number>>;
}

export type ChipAnswer = 'useful' | 'noisy' | { readonly missing: string };

/** Receives pack chip answers; it adjusts knowledge-bag weights and nothing else. */
export interface BagFeedback {
  record(ctx: UseCaseContext, input: { packId: string; answer: ChipAnswer }): Promise<Result<void>>;
}

/** Injected value in [0, 1) so sampling is deterministic in tests. */
export interface SamplingSource {
  next(): number;
}

interface NotificationPorts {
  readonly store: NotificationStore;
  readonly attention: AttentionState;
  readonly audits: AuditSources;
  readonly bagFeedback: BagFeedback;
  readonly sampling: SamplingSource;
}

function isQuiet(window: { startMinutes: number; endMinutes: number }, minutes: number): boolean {
  const { startMinutes, endMinutes } = window;
  if (startMinutes === endMinutes) {
    return false;
  }
  if (startMinutes < endMinutes) {
    return minutes >= startMinutes && minutes < endMinutes;
  }
  return minutes >= startMinutes || minutes < endMinutes;
}

function cooldownMs(level: number): number {
  return DAY_MS * 2 ** Math.max(0, level - 1);
}

function cooldownActive(streak: DismissalStreak, nowMs: number): boolean {
  if (streak.consecutive < DISMISSAL_BACKOFF_AFTER || streak.lastAt === null) {
    return false;
  }
  return nowMs < Date.parse(streak.lastAt) + cooldownMs(streak.cooldownLevel);
}

export class NotificationEngine {
  private readonly deps: AppDeps;
  private readonly ports: NotificationPorts;

  constructor(deps: AppDeps, ports: NotificationPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async notify(
    _ctx: UseCaseContext,
    request: NotificationRequest,
  ): Promise<Result<NotificationOutcome>> {
    if (request.titleSte100.length === 0 || request.titleSte100.length > NOTIFICATION_TITLE_MAX) {
      return err(
        appError(
          'validation_failed',
          `A notification title needs 1 to ${NOTIFICATION_TITLE_MAX} characters.`,
        ),
      );
    }
    const attention = await this.ports.attention.snapshot();
    if (isErr(attention)) {
      return attention;
    }
    const state = attention.value;
    const nowDate = this.deps.clock.now();
    return this.deps.uow.run(async (tx) => {
      const streak = await this.ports.store.dismissalStreak(tx, request.patternKey);
      if (isErr(streak)) {
        return streak;
      }
      const breaksFocus = request.priority === 'P0' && request.allowFocusBreak;
      const decided = await this.decide(tx, request, {
        breaksFocus,
        cooldown: cooldownActive(streak.value, nowDate.getTime()),
        quiet: isQuiet(this.deps.settings.get('notification.quietHours'), state.localMinutes),
        focus: state.focusMode,
        day: state.localDay,
      });
      if (isErr(decided)) {
        return decided;
      }
      const recorded = await this.ports.store.record(tx, {
        id: this.deps.ids.next(),
        key: request.key,
        priority: request.priority,
        titleSte100: request.titleSte100,
        bodySte100: request.bodySte100,
        patternKey: request.patternKey,
        link: request.link ?? null,
        outcome: decided.value,
        day: state.localDay,
        createdAt: toIso(nowDate),
      });
      if (isErr(recorded)) {
        return recorded;
      }
      return decided;
    });
  }

  async react(
    _ctx: UseCaseContext,
    input: { notificationId: string; reaction: 'acted' | 'dismissed' },
  ): Promise<Result<void>> {
    const nowDate = this.deps.clock.now();
    return this.deps.uow.run(async (tx) => {
      const row = await this.ports.store.find(tx, input.notificationId);
      if (isErr(row)) {
        return row;
      }
      if (row.value === null) {
        return err(appError('not_found', 'Notification not found.'));
      }
      const { patternKey } = row.value;
      const reacted = await this.ports.store.recordReaction(tx, input);
      if (isErr(reacted)) {
        return reacted;
      }
      if (input.reaction === 'acted') {
        return this.ports.store.saveDismissalStreak(tx, patternKey, {
          consecutive: 0,
          lastAt: null,
          cooldownLevel: 0,
        });
      }
      const current = await this.ports.store.dismissalStreak(tx, patternKey);
      if (isErr(current)) {
        return current;
      }
      const expired =
        current.value.consecutive >= DISMISSAL_BACKOFF_AFTER &&
        !cooldownActive(current.value, nowDate.getTime());
      const base = expired ? 0 : current.value.consecutive;
      const consecutive = base + 1;
      const cooldownLevel =
        consecutive === DISMISSAL_BACKOFF_AFTER
          ? current.value.cooldownLevel + 1
          : current.value.cooldownLevel;
      return this.ports.store.saveDismissalStreak(tx, patternKey, {
        consecutive,
        lastAt: toIso(nowDate),
        cooldownLevel,
      });
    });
  }

  async runAudit(
    ctx: UseCaseContext,
    input: { trigger: 'interval' | 'wake' },
  ): Promise<Result<readonly NotificationOutcome[]>> {
    void input;
    const attention = await this.ports.attention.snapshot();
    if (isErr(attention)) {
      return attention;
    }
    const requests: NotificationRequest[] = [];
    if (attention.value.activeHoursSinceDream > DREAM_STALE_ACTIVE_HOURS) {
      const stale = await this.ports.audits.dreamStale(ctx);
      if (isErr(stale)) {
        return stale;
      }
      if (stale.value) {
        requests.push(
          this.auditRequest(
            'dream-stale',
            'P2',
            'Dream run is overdue',
            'No Dream run finished in the last 18 active hours.',
          ),
        );
      }
    }
    const t3 = await this.ports.audits.t3Candidates(ctx);
    if (isErr(t3)) {
      return t3;
    }
    if (t3.value > 0) {
      requests.push(
        this.auditRequest(
          't3-candidates',
          t3.value >= T3_ESCALATION_COUNT ? 'P1' : 'P2',
          'Retirement candidates are waiting',
          `${t3.value} knowledge units are candidates for retirement.`,
        ),
      );
    }
    const conflicts = await this.ports.audits.federatedConflicts(ctx);
    if (isErr(conflicts)) {
      return conflicts;
    }
    if (conflicts.value > 0) {
      requests.push(
        this.auditRequest(
          'federated-conflicts',
          conflicts.value >= CONFLICT_ESCALATION_COUNT ? 'P1' : 'P2',
          'Team knowledge conflicts need review',
          `${conflicts.value} federated conflicts are open.`,
        ),
      );
    }
    const risky = await this.ports.audits.highRiskSourceEvents(ctx);
    if (isErr(risky)) {
      return risky;
    }
    if (risky.value > 0) {
      requests.push(
        this.auditRequest(
          'high-risk-source-events',
          'P1',
          'High-risk source changes need review',
          `${risky.value} source events changed access or content.`,
        ),
      );
    }
    const outcomes: NotificationOutcome[] = [];
    for (const request of requests) {
      const outcome = await this.notify(ctx, request);
      if (isErr(outcome)) {
        return outcome;
      }
      outcomes.push(outcome.value);
    }
    return ok(outcomes);
  }

  maybeChip(
    ctx: UseCaseContext,
    input: { packId: string },
  ): Result<{ show: boolean; autoDismissMs: number }> {
    void ctx;
    void input;
    return ok({
      show: this.ports.sampling.next() < CHIP_SAMPLE_RATE,
      autoDismissMs: CHIP_AUTO_DISMISS_MS,
    });
  }

  answerChip(
    ctx: UseCaseContext,
    input: { packId: string; answer: ChipAnswer },
  ): Promise<Result<void>> {
    return this.ports.bagFeedback.record(ctx, input);
  }

  private auditRequest(
    name: string,
    priority: NotificationPriority,
    title: string,
    body: string,
  ): NotificationRequest {
    return {
      key: `audit:${name}`,
      priority,
      titleSte100: title,
      bodySte100: body,
      patternKey: `audit|${name}`,
      allowFocusBreak: false,
    };
  }

  private async decide(
    tx: Tx,
    request: NotificationRequest,
    state: {
      breaksFocus: boolean;
      cooldown: boolean;
      quiet: boolean;
      focus: boolean;
      day: string;
    },
  ): Promise<Result<NotificationOutcome>> {
    if (state.cooldown) {
      return ok({ kind: 'queued_digest', reason: 'cooldown' });
    }
    if (state.quiet && !state.breaksFocus) {
      return ok({ kind: 'queued_digest', reason: 'quiet_hours' });
    }
    if (state.focus && !state.breaksFocus) {
      return ok({ kind: 'queued_digest', reason: 'focus' });
    }
    if (request.priority === 'P1') {
      const cap = Math.min(P1_DAILY_CAP, this.deps.settings.get('attention.maxProactiveP1PerDay'));
      const shown = await this.ports.store.countBannersOn(tx, state.day, 'P1');
      if (isErr(shown)) {
        return shown;
      }
      if (shown.value >= cap) {
        return ok({ kind: 'queued_digest', reason: 'p1_cap' });
      }
    }
    if (request.priority === 'P0' || request.priority === 'P1') {
      return ok({
        kind: this.deps.settings.get('notification.osPopups') ? 'os_popup' : 'banner',
      });
    }
    return ok({ kind: 'inbox_only' });
  }
}
