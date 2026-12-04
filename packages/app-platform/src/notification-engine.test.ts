// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { describe, expect, it } from 'vitest';

import {
  NotificationEngine,
  type NotificationOutcome,
  type NotificationRequest,
} from './notification-engine';
import {
  InMemoryNotificationStore,
  RecordingBagFeedback,
  ScriptedSampling,
  StaticAttentionState,
  StaticAuditSources,
} from './testing/signal-fakes';

const ctx: UseCaseContext = {
  actor: 'user',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

const NO_QUIET = { startMinutes: 0, endMinutes: 0 };

function setup(
  overrides: ConstructorParameters<typeof StaticSettings>[0] = {},
  attention: Partial<ConstructorParameters<typeof StaticAttentionState>[0]> = {},
) {
  let tick = 0;
  const clock = { current: new Date('2026-03-01T12:00:00.000Z') };
  const deps: AppDeps = {
    clock: { now: () => clock.current },
    ids: { next: () => `n-${++tick}` },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    settings: new StaticSettings({ 'notification.quietHours': NO_QUIET, ...overrides }),
    toggles: new StaticToggles(),
    logger: newRecordingLogger(),
  };
  const store = new InMemoryNotificationStore();
  const state = new StaticAttentionState({
    focusMode: false,
    activeHoursSinceDream: 1,
    localDay: '2026-03-01',
    localMinutes: 720,
    ...attention,
  });
  const audits = new StaticAuditSources({
    dreamStale: false,
    t3Candidates: 0,
    federatedConflicts: 0,
    highRiskSourceEvents: 0,
  });
  const bag = new RecordingBagFeedback();
  const sampling = new ScriptedSampling(0.5);
  const engine = new NotificationEngine(deps, {
    store,
    attention: state,
    audits,
    bagFeedback: bag,
    sampling,
  });
  return { engine, store, state, audits, bag, sampling, clock };
}

function request(overrides: Partial<NotificationRequest> = {}): NotificationRequest {
  return {
    key: 'k',
    priority: 'P1',
    titleSte100: 'Deploy failed',
    bodySte100: 'The deploy of service a failed.',
    patternKey: 'pattern-a',
    allowFocusBreak: false,
    ...overrides,
  };
}

async function outcomeOf(
  promise: ReturnType<NotificationEngine['notify']>,
): Promise<NotificationOutcome> {
  const result = await promise;
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

describe('NotificationEngine', () => {
  it('sends the third P1 banner of the day to the digest', async () => {
    const { engine } = setup();
    expect(await outcomeOf(engine.notify(ctx, request({ key: '1' })))).toEqual({ kind: 'banner' });
    expect(await outcomeOf(engine.notify(ctx, request({ key: '2' })))).toEqual({ kind: 'banner' });
    expect(await outcomeOf(engine.notify(ctx, request({ key: '3' })))).toEqual({
      kind: 'queued_digest',
      reason: 'p1_cap',
    });
  });

  it('starts a one-day cooldown after two dismissals and doubles it after two more', async () => {
    const { engine, store, clock } = setup();
    const dismissTwice = async (): Promise<void> => {
      for (let index = 0; index < 2; index += 1) {
        const shown = await outcomeOf(engine.notify(ctx, request({ key: `d${index}` })));
        expect(shown.kind).toBe('banner');
        const row = store.rows[store.rows.length - 1];
        if (row === undefined) throw new Error('missing row');
        await engine.react(ctx, { notificationId: row.id, reaction: 'dismissed' });
        store.rows.length = 0;
      }
    };
    await dismissTwice();
    expect(await outcomeOf(engine.notify(ctx, request()))).toEqual({
      kind: 'queued_digest',
      reason: 'cooldown',
    });
    clock.current = new Date('2026-03-02T12:00:01.000Z');
    await dismissTwice();
    clock.current = new Date('2026-03-03T12:00:00.000Z');
    expect(await outcomeOf(engine.notify(ctx, request()))).toEqual({
      kind: 'queued_digest',
      reason: 'cooldown',
    });
    clock.current = new Date('2026-03-04T12:00:02.000Z');
    expect(await outcomeOf(engine.notify(ctx, request()))).toEqual({ kind: 'banner' });
  });

  it('resets the cooldown when the person acts on a notification', async () => {
    const { engine, store } = setup();
    for (let index = 0; index < 2; index += 1) {
      await engine.notify(ctx, request({ key: `d${index}` }));
      const row = store.rows[store.rows.length - 1];
      if (row === undefined) throw new Error('missing row');
      await engine.react(ctx, { notificationId: row.id, reaction: 'dismissed' });
      store.rows.length = 0;
    }
    const queued = await outcomeOf(engine.notify(ctx, request({ key: 'q' })));
    expect(queued.kind).toBe('queued_digest');
    const row = store.rows[store.rows.length - 1];
    if (row === undefined) throw new Error('missing row');
    await engine.react(ctx, { notificationId: row.id, reaction: 'acted' });
    expect(store.streaks.get('pattern-a')).toEqual({
      consecutive: 0,
      lastAt: null,
      cooldownLevel: 0,
    });
    expect(await outcomeOf(engine.notify(ctx, request({ key: 'after' })))).toEqual({
      kind: 'banner',
    });
  });

  it('holds alerts during quiet hours that wrap past midnight', async () => {
    const window = { startMinutes: 1320, endMinutes: 420 };
    const late = setup({ 'notification.quietHours': window }, { localMinutes: 1400 });
    expect(await outcomeOf(late.engine.notify(ctx, request()))).toEqual({
      kind: 'queued_digest',
      reason: 'quiet_hours',
    });
    const early = setup({ 'notification.quietHours': window }, { localMinutes: 60 });
    expect((await outcomeOf(early.engine.notify(ctx, request()))).kind).toBe('queued_digest');
    const noon = setup({ 'notification.quietHours': window }, { localMinutes: 720 });
    expect(await outcomeOf(noon.engine.notify(ctx, request()))).toEqual({ kind: 'banner' });
  });

  it('queues alerts in focus mode and lets a P0 with focus break through', async () => {
    const { engine } = setup({}, { focusMode: true });
    expect(await outcomeOf(engine.notify(ctx, request()))).toEqual({
      kind: 'queued_digest',
      reason: 'focus',
    });
    expect(
      await outcomeOf(engine.notify(ctx, request({ priority: 'P0', allowFocusBreak: false }))),
    ).toEqual({ kind: 'queued_digest', reason: 'focus' });
    expect(
      await outcomeOf(engine.notify(ctx, request({ priority: 'P0', allowFocusBreak: true }))),
    ).toEqual({ kind: 'banner' });
  });

  it('lets a P0 with focus break through quiet hours', async () => {
    const { engine } = setup(
      { 'notification.quietHours': { startMinutes: 0, endMinutes: 1439 } },
      { localMinutes: 100 },
    );
    expect(
      await outcomeOf(engine.notify(ctx, request({ priority: 'P0', allowFocusBreak: true }))),
    ).toEqual({ kind: 'banner' });
  });

  it('never raises an operating-system popup at the default setting', async () => {
    const { engine } = setup();
    const outcome = await outcomeOf(engine.notify(ctx, request({ priority: 'P0' })));
    expect(outcome.kind).toBe('banner');
    const popups = setup({ 'notification.osPopups': true });
    expect(await outcomeOf(popups.engine.notify(ctx, request({ priority: 'P0' })))).toEqual({
      kind: 'os_popup',
    });
  });

  it('keeps P2 and P3 alerts in the inbox', async () => {
    const { engine } = setup();
    expect(await outcomeOf(engine.notify(ctx, request({ priority: 'P2' })))).toEqual({
      kind: 'inbox_only',
    });
    expect(await outcomeOf(engine.notify(ctx, request({ priority: 'P3' })))).toEqual({
      kind: 'inbox_only',
    });
  });

  it('rejects a title longer than 80 characters', async () => {
    const { engine } = setup();
    const result = await engine.notify(ctx, request({ titleSte100: 'x'.repeat(81) }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('validation_failed');
  });

  it('shows the pack chip for a sample of 0.05 and hides it for 0.15', () => {
    const { engine, sampling } = setup();
    sampling.value = 0.05;
    const shown = engine.maybeChip(ctx, { packId: 'core/a' });
    expect(shown.ok && shown.value).toEqual({ show: true, autoDismissMs: 12_000 });
    sampling.value = 0.15;
    const hidden = engine.maybeChip(ctx, { packId: 'core/a' });
    expect(hidden.ok && hidden.value.show).toBe(false);
  });

  it('sends a chip answer to bag feedback only', async () => {
    const { engine, bag, store } = setup();
    await engine.answerChip(ctx, { packId: 'core/a', answer: { missing: 'rollback steps' } });
    await engine.answerChip(ctx, { packId: 'core/a', answer: 'useful' });
    expect(bag.answers).toEqual([
      { packId: 'core/a', answer: { missing: 'rollback steps' } },
      { packId: 'core/a', answer: 'useful' },
    ]);
    expect(store.rows).toEqual([]);
  });

  it('flags Dream staleness on wake after more than 18 active hours', async () => {
    const stale = setup({}, { activeHoursSinceDream: 19 });
    stale.audits.values.dreamStale = true;
    const flagged = await stale.engine.runAudit(ctx, { trigger: 'wake' });
    expect(flagged.ok && flagged.value).toEqual([{ kind: 'inbox_only' }]);
    expect(stale.store.rows.map((row) => row.key)).toEqual(['audit:dream-stale']);

    const fresh = setup({}, { activeHoursSinceDream: 18 });
    fresh.audits.values.dreamStale = true;
    const quiet = await fresh.engine.runAudit(ctx, { trigger: 'wake' });
    expect(quiet.ok && quiet.value).toEqual([]);
  });

  it('turns audit counts into requests that pass through the notify rules', async () => {
    const { engine, audits, store } = setup();
    audits.values.t3Candidates = 2;
    audits.values.federatedConflicts = 3;
    audits.values.highRiskSourceEvents = 1;
    const result = await engine.runAudit(ctx, { trigger: 'interval' });
    expect(result.ok && result.value).toEqual([
      { kind: 'inbox_only' },
      { kind: 'banner' },
      { kind: 'banner' },
    ]);
    expect(store.rows.map((row) => row.priority)).toEqual(['P2', 'P1', 'P1']);
  });
});
