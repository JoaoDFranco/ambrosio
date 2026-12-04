// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { InvariantError, hashPayload } from '@ambrosio/kernel';

import {
  AllowAllApprovalGate,
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from './fakes';
import type { Tx } from '../tx';

const sampleEvent = {
  type: 'note.added' as const,
  aggregate: 'work',
  aggregateId: 'work-1',
  payload: { text: 'hello' },
  actor: 'tester',
  occurredAt: '2026-01-01T00:00:00.000Z',
};

describe('InMemoryUnitOfWork with RecordingEventSink', () => {
  it('commits appended events in order after a successful run', async () => {
    const uow = new InMemoryUnitOfWork();
    const sink = new RecordingEventSink();
    const second = { ...sampleEvent, aggregateId: 'work-2' };

    await uow.run(async (tx) => {
      await sink.append(tx, [sampleEvent]);
      await sink.append(tx, [second]);
    });

    expect(sink.events).toEqual([sampleEvent, second]);
    expect(uow.commits).toBe(1);
  });

  it('rejects appends on read-only transactions', async () => {
    const uow = new InMemoryUnitOfWork();
    const sink = new RecordingEventSink();

    await expect(
      uow.read(async (tx) => {
        await sink.append(tx, [sampleEvent]);
      }),
    ).rejects.toThrow(InvariantError);
  });

  it('rollback discards events appended to RecordingEventSink and rethrows the original error', async () => {
    const uow = new InMemoryUnitOfWork();
    const sink = new RecordingEventSink();
    const failure = new Error('run failed');

    await expect(
      uow.run(async (tx) => {
        await sink.append(tx, [sampleEvent]);
        throw failure;
      }),
    ).rejects.toBe(failure);

    expect(sink.events).toEqual([]);
    expect(uow.commits).toBe(0);
    expect(uow.rollbacks).toBe(1);
  });

  it('rejects a transaction handle after its callback settles', async () => {
    const uow = new InMemoryUnitOfWork();
    const sink = new RecordingEventSink();
    let settledTx: Tx | undefined;

    await uow.run((tx) => {
      settledTx = tx;
      return Promise.resolve();
    });

    await expect(sink.append(settledTx as Tx, [sampleEvent])).rejects.toThrow(InvariantError);
  });
});

describe('StaticToggles', () => {
  it('returns TOGGLES defaults, isOn is false for shadow and trial, and overriding intake.enabled to off throws', () => {
    const toggles = new StaticToggles();

    expect(toggles.mode('tickets.writes.enabled')).toBe('off');
    expect(toggles.mode('dream.enabled')).toBe('shadow');
    expect(toggles.mode('agents.import')).toBe('trial');
    expect(toggles.mode('intake.enabled')).toBe('locked_on');

    expect(toggles.isOn('dream.enabled')).toBe(false);
    expect(toggles.isOn('agents.import')).toBe(false);
    expect(toggles.isOn('intake.enabled')).toBe(true);

    expect(() => new StaticToggles({ 'intake.enabled': 'off' })).toThrow(InvariantError);
  });

  it('keeps every added mandatory toggle locked_on and refuses to override it', () => {
    const toggles = new StaticToggles();
    for (const key of [
      'admission.dualHorizonGate',
      'ingest.dlqReplay',
      'models.local.airgapSidecars',
      'security.skillSpectorGate',
    ] as const) {
      expect(toggles.mode(key)).toBe('locked_on');
      expect(toggles.isOn(key)).toBe(true);
      expect(() => new StaticToggles({ [key]: 'off' })).toThrow(InvariantError);
    }
  });

  it('defaults local models on and leaves optional added subsystems off', () => {
    const toggles = new StaticToggles();
    expect(toggles.mode('models.local')).toBe('on');
    expect(toggles.mode('brain.federation.enabled')).toBe('off');
    expect(toggles.mode('selfImprovement.enabled')).toBe('off');
  });
});

describe('StaticSettings', () => {
  it('returns registry defaults for added keys and typed overrides when given', () => {
    const settings = new StaticSettings({ 'harness.allowed': ['claude-code'] });
    expect(settings.get('harness.allowed')).toEqual(['claude-code']);
    expect(settings.get('harness.default')).toBe('claude-code');
    expect(settings.get('gate.qualityMode')).toBe('shadow');
    expect(new StaticSettings().get('harness.allowed')).toEqual([
      'cursor',
      'claude-code',
      'codex',
      'gemini',
      'opencode',
    ]);
  });
});

describe('AllowAllApprovalGate', () => {
  it('returns approval_required without an id and approval_used on second consume, with payloadHash equal to hashPayload(payload)', async () => {
    const clock = { now: () => new Date('2026-03-01T12:00:00.000Z') };
    const gate = new AllowAllApprovalGate(clock);
    const uow = new InMemoryUnitOfWork();
    const payload = { action: 'publish', id: 'draft-1' };

    await uow.run(async (tx) => {
      const missing = await gate.consume(tx, {
        approvalId: undefined,
        action: 'ticket.issue.create',
        payload,
      });
      expect(missing.ok).toBe(false);
      if (!missing.ok) {
        expect(missing.error.code).toBe('approval_required');
      }

      const first = await gate.consume(tx, {
        approvalId: 'approval-1',
        action: 'ticket.issue.create',
        payload,
      });
      expect(first.ok).toBe(true);
      if (first.ok) {
        expect(first.value.payloadHash).toBe(hashPayload(payload));
        expect(first.value.consumedAt).toBe('2026-03-01T12:00:00.000Z');
      }

      const second = await gate.consume(tx, {
        approvalId: 'approval-1',
        action: 'ticket.issue.create',
        payload,
      });
      expect(second.ok).toBe(false);
      if (!second.ok) {
        expect(second.error.code).toBe('approval_used');
      }
    });
  });
});

describe('RecordingLogger and StaticSettings', () => {
  it('child merges fields and StaticSettings returns intake.maxQuestionsPerRound 7 by default', () => {
    const root = newRecordingLogger();
    const parent = root.child({ scope: 'root', keep: 'root' });
    parent.info('root');

    const child = parent.child({ scope: 'child' });
    child.warn('child', { detail: true });

    expect(root.entries).toHaveLength(2);
    expect(root.entries[1]?.fields).toEqual({
      scope: 'child',
      keep: 'root',
      detail: true,
    });

    const settings = new StaticSettings();
    expect(settings.get('intake.maxQuestionsPerRound')).toBe(7);
  });
});
