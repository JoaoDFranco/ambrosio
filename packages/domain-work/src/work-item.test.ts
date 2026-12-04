// SPDX-License-Identifier: Apache-2.0
import { type Clock } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import {
  createWorkItem,
  parseTicketKey,
  ticketKeyPrefix,
  resolveOrigin,
  resolveProfileKey,
  transitionWorkItem,
  type WorkItem,
  type WorkItemReadiness,
} from './work-item';

function fixedClock(iso: string): Clock {
  const now = new Date(iso);
  return { now: (): Date => now };
}

function baseTicketItem(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    id: 'wi-1',
    workspaceId: 'ws-1',
    source: 'ticket',
    origin: 'imported',
    importedVia: 'key',
    ticketProvider: 'local_md',
    externalKey: 'PROJ-42',
    title: 'Queue domain',
    status: 'inbox',
    intakeSubstate: null,
    intakeReturnedFromWaiting: false,
    repo: 'ambrosio',
    priority: null,
    readiness: null,
    profileKey: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

const passingReadiness: WorkItemReadiness = {
  definitionOfReady: 'passes',
  missing: [],
  blocking: [],
};

const failingReadiness: WorkItemReadiness = {
  definitionOfReady: 'fails',
  missing: ['acceptance criteria'],
  blocking: [],
};

describe('resolveOrigin', () => {
  it('resolves origin studio for a linked key added by key, imported otherwise and local without a ticket', () => {
    expect(resolveOrigin({ hasTicket: true, ticketStudioLink: true })).toBe('studio');
    expect(resolveOrigin({ hasTicket: true, ticketStudioLink: false })).toBe('imported');
    expect(resolveOrigin({ hasTicket: false, ticketStudioLink: false })).toBe('local');
  });
});

describe('parseTicketKey', () => {
  it('accepts project keys and repository references and rejects path escapes', () => {
    for (const key of ['ENG-7', 'PROJ-42', 'acme/app#12', 'docs/tickets/one.md']) {
      expect(parseTicketKey(key)).toEqual({ ok: true, value: key });
    }
    for (const key of ['', '../x', 'a/../b', '.hidden', 'has space', '-lead']) {
      expect(parseTicketKey(key).ok).toBe(false);
    }
  });

  it('trims surrounding whitespace before checking the shape', () => {
    expect(parseTicketKey('  ENG-7  ')).toEqual({ ok: true, value: 'ENG-7' });
  });
});

describe('ticketKeyPrefix', () => {
  it('returns the text before the first dash or hash', () => {
    expect(ticketKeyPrefix('ENG-7')).toBe('ENG');
    expect(ticketKeyPrefix('acme/app#12')).toBe('acme/app');
    expect(ticketKeyPrefix('plain')).toBe('plain');
  });
});

describe('createWorkItem', () => {
  it('imported ticket failing Definition of Ready enters inbox with its readiness report', () => {
    const clock = fixedClock('2026-01-03T00:00:00.000Z');
    const result = createWorkItem(
      {
        kind: 'ticket',
        provider: 'local_md',
        id: 'wi-import',
        workspaceId: 'ws-1',
        origin: 'imported',
        externalKey: 'PROJ-999',
        importedVia: 'key',
        title: 'Not ready',
        readiness: failingReadiness,
      },
      {},
      clock,
      'operator',
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.item.status).toBe('inbox');
      expect(result.value.item.readiness).toEqual(failingReadiness);
      expect(result.value.event?.type).toBe('work.imported');
    }
  });

  it('studio ticket added by key is created with its import mode and emits work.created', () => {
    const clock = fixedClock('2026-01-03T00:00:00.000Z');
    const result = createWorkItem(
      {
        kind: 'ticket',
        provider: 'local_md',
        id: 'wi-studio',
        workspaceId: 'ws-1',
        origin: 'studio',
        externalKey: 'PROJ-7',
        importedVia: 'key',
        title: 'Published by the studio',
      },
      {},
      clock,
      'operator',
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.item.origin).toBe('studio');
      expect(result.value.item.importedVia).toBe('key');
      expect(result.value.event?.type).toBe('work.created');
    }
  });

  it('rejects invalid local and ticket field combinations', () => {
    const clock = fixedClock('2026-01-01T00:00:00.000Z');
    const importedMissingVia = createWorkItem(
      {
        kind: 'ticket',
        provider: 'local_md',
        id: 'x',
        workspaceId: 'ws-1',
        origin: 'imported',
        externalKey: 'PROJ-1',
        importedVia: null,
        title: 't',
      },
      {},
      clock,
      'operator',
    );
    expect(importedMissingVia.ok).toBe(false);
    if (!importedMissingVia.ok) {
      expect(importedMissingVia.error.code).toBe('validation_failed');
    }
  });
});

describe('transitionWorkItem lifecycle', () => {
  it('implement from inbox or ready always enters intake and planned is unreachable without confirmed intake', () => {
    const clock = fixedClock('2026-01-04T00:00:00.000Z');
    const inbox = baseTicketItem({ status: 'inbox' });
    const fromInbox = transitionWorkItem(inbox, { kind: 'implement' }, clock, 'operator');
    expect(fromInbox.ok).toBe(true);
    if (fromInbox.ok) {
      expect(fromInbox.value.item.status).toBe('intake');
      expect(fromInbox.value.item.intakeSubstate).toBe('gathering');
    }

    const ready = baseTicketItem({ status: 'ready', readiness: passingReadiness });
    const fromReady = transitionWorkItem(ready, { kind: 'implement' }, clock, 'operator');
    expect(fromReady.ok).toBe(true);

    const skipIntake = transitionWorkItem(inbox, { kind: 'advance_to_planned' }, clock, 'operator');
    expect(skipIntake.ok).toBe(false);
    if (!skipIntake.ok) {
      expect(skipIntake.error.code).toBe('precondition_failed');
    }
  });

  it('intake reaches planned only through gathering, a waiting state, gathering again and confirmed', () => {
    const clock = fixedClock('2026-01-04T00:00:00.000Z');
    const gathering = baseTicketItem({ status: 'intake', intakeSubstate: 'gathering' });

    const direct = transitionWorkItem(
      gathering,
      { kind: 'set_intake_substate', substate: 'confirmed' },
      clock,
      'operator',
    );
    expect(direct.ok).toBe(false);
    if (!direct.ok) {
      expect(direct.error.code).toBe('precondition_failed');
    }

    const earlyPlan = transitionWorkItem(
      gathering,
      { kind: 'advance_to_planned' },
      clock,
      'operator',
    );
    expect(earlyPlan.ok).toBe(false);
    if (!earlyPlan.ok) {
      expect(earlyPlan.error.code).toBe('precondition_failed');
    }

    const implementIntake = transitionWorkItem(gathering, { kind: 'implement' }, clock, 'operator');
    expect(implementIntake.ok).toBe(false);
    if (!implementIntake.ok) {
      expect(implementIntake.error.code).toBe('precondition_failed');
    }

    const waiting = transitionWorkItem(
      gathering,
      { kind: 'set_intake_substate', substate: 'waiting_for_others' },
      clock,
      'operator',
    );
    expect(waiting.ok).toBe(true);
    if (!waiting.ok) {
      return;
    }
    expect(waiting.value.item.intakeSubstate).toBe('waiting_for_others');
    expect(waiting.value.event?.type).toBe('work.state_changed');

    const back = transitionWorkItem(
      waiting.value.item,
      { kind: 'set_intake_substate', substate: 'gathering' },
      clock,
      'operator',
    );
    expect(back.ok).toBe(true);
    if (!back.ok) {
      return;
    }

    const confirmed = transitionWorkItem(
      back.value.item,
      { kind: 'set_intake_substate', substate: 'confirmed' },
      clock,
      'operator',
    );
    expect(confirmed.ok).toBe(true);
    if (!confirmed.ok) {
      return;
    }
    expect(confirmed.value.item.intakeSubstate).toBe('confirmed');

    const frozen = transitionWorkItem(
      confirmed.value.item,
      { kind: 'set_intake_substate', substate: 'gathering' },
      clock,
      'operator',
    );
    expect(frozen.ok).toBe(false);
    if (!frozen.ok) {
      expect(frozen.error.code).toBe('precondition_failed');
    }

    const planned = transitionWorkItem(
      confirmed.value.item,
      { kind: 'advance_to_planned' },
      clock,
      'operator',
    );
    expect(planned.ok).toBe(true);
    if (planned.ok) {
      expect(planned.value.item.status).toBe('planned');
      expect(planned.value.item.intakeSubstate).toBeNull();
    }
  });

  it('abandon is allowed from intake', () => {
    const clock = fixedClock('2026-01-04T00:00:00.000Z');
    const intake = baseTicketItem({ status: 'intake', intakeSubstate: 'waiting_for_me' });
    const abandoned = transitionWorkItem(intake, { kind: 'abandon' }, clock, 'operator');
    expect(abandoned.ok).toBe(true);
    if (abandoned.ok) {
      expect(abandoned.value.item.status).toBe('abandoned');
      expect(abandoned.value.item.intakeSubstate).toBeNull();
    }
  });

  it('illegal transition returns precondition_failed and legal transition emits work.state_changed', () => {
    const clock = fixedClock('2026-01-05T00:00:00.000Z');
    const item = baseTicketItem({ status: 'running' });
    const illegal = transitionWorkItem(item, { kind: 'implement' }, clock, 'operator');
    expect(illegal.ok).toBe(false);
    if (!illegal.ok) {
      expect(illegal.error.code).toBe('precondition_failed');
    }

    const planned = baseTicketItem({ status: 'planned' });
    const legal = transitionWorkItem(planned, { kind: 'advance_to_running' }, clock, 'operator');
    expect(legal.ok).toBe(true);
    if (legal.ok) {
      expect(legal.value.event?.type).toBe('work.state_changed');
      expect(legal.value.item.status).toBe('running');
    }
  });

  it('transitionWorkItem inbox→ready succeeds only when stored readiness passes and ready→inbox follows a failing refreshed report', () => {
    const clock = fixedClock('2026-01-06T00:00:00.000Z');
    const inbox = baseTicketItem({ status: 'inbox', readiness: passingReadiness });
    const promote = transitionWorkItem(inbox, { kind: 'promote_ready' }, clock, 'operator');
    expect(promote.ok).toBe(true);
    if (promote.ok) {
      expect(promote.value.item.status).toBe('ready');
    }

    const notReady = baseTicketItem({ status: 'inbox', readiness: failingReadiness });
    expect(transitionWorkItem(notReady, { kind: 'promote_ready' }, clock, 'operator').ok).toBe(
      false,
    );

    const ready = baseTicketItem({ status: 'ready', readiness: passingReadiness });
    const demote = transitionWorkItem(
      ready,
      { kind: 'demote_inbox', readiness: failingReadiness },
      clock,
      'operator',
    );
    expect(demote.ok).toBe(true);
    if (demote.ok) {
      expect(demote.value.item.status).toBe('inbox');
      expect(demote.value.item.readiness).toEqual(failingReadiness);
    }
  });

  it('abandon is rejected from terminal or post-completion states', () => {
    const clock = fixedClock('2026-01-07T00:00:00.000Z');
    const abandoned = baseTicketItem({ status: 'abandoned' });
    const again = transitionWorkItem(abandoned, { kind: 'abandon' }, clock, 'operator');
    expect(again.ok).toBe(false);
    if (!again.ok) {
      expect(again.error.code).toBe('precondition_failed');
    }

    const done = baseTicketItem({ status: 'done' });
    expect(transitionWorkItem(done, { kind: 'abandon' }, clock, 'operator').ok).toBe(false);

    const followed = baseTicketItem({ status: 'followed_up' });
    expect(transitionWorkItem(followed, { kind: 'abandon' }, clock, 'operator').ok).toBe(false);
  });
});

describe('resolveProfileKey', () => {
  it('maps ticket key prefixes and requires explicit local choice', () => {
    const ticket = baseTicketItem({ externalKey: 'PROJ-42' });
    const mapped = resolveProfileKey(ticket, { PROJ: 'platform' });
    expect(mapped.ok && mapped.value).toBe('platform');

    const unmapped = resolveProfileKey(ticket, {});
    expect(unmapped.ok).toBe(false);
    if (!unmapped.ok) {
      expect(unmapped.error.code).toBe('not_found');
    }

    const local = baseTicketItem({
      source: 'local',
      origin: 'local',
      externalKey: null,
      importedVia: null,
      profileKey: 'local-profile',
    });
    const localProfile = resolveProfileKey(local, {});
    expect(localProfile.ok && localProfile.value).toBe('local-profile');
  });
});
