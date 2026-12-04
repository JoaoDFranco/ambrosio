// SPDX-License-Identifier: Apache-2.0
import { ApprovalService } from '@ambrosio/app-platform';
import { LOCKED_POLICY_KEYS, TOGGLE_KEYS, isLockedToggle } from '@ambrosio/schemas';
import { afterEach, describe, expect, it } from 'vitest';

import {
  FakeClock,
  createFaultInjector,
  createInvariantHarnessV2,
  federationPromoteInput,
  type InvariantHarnessV2,
} from './harness-v2';

const open: InvariantHarnessV2[] = [];

function harness(seed = 7): InvariantHarnessV2 {
  const built = createInvariantHarnessV2({ seed });
  open.push(built);
  return built;
}

afterEach(() => {
  for (const built of open.splice(0)) {
    built.dispose();
  }
});

describe('fault injector', () => {
  it('produces the same fault sequence for the same seed', () => {
    const first = createFaultInjector(42);
    const second = createFaultInjector(42);
    expect(first.crashAtCheckpoint(4, 9).batchIndex).toBe(
      second.crashAtCheckpoint(4, 9).batchIndex,
    );
    expect(first.duplicateDelivery(6).order).toEqual(second.duplicateDelivery(6).order);
    expect(first.random().next()).toBe(second.random().next());
  });

  it('produces a different delivery order for a different seed', () => {
    const orders = new Set(
      [1, 2, 3, 4, 5, 6].map((seed) =>
        createFaultInjector(seed).duplicateDelivery(8).order.join(','),
      ),
    );
    expect(orders.size).toBeGreaterThan(1);
  });

  it('keeps every redelivered position exactly once', () => {
    const delivery = createFaultInjector(9).duplicateDelivery(5);
    expect([...delivery.order].sort()).toEqual([0, 1, 2, 3, 4]);
    expect(() => createFaultInjector(9).duplicateDelivery(1)).toThrow('at least two copies');
  });

  it('aborts a crash signal only when the chosen checkpoint commits, and only once', () => {
    const crash = createFaultInjector(3).crashAtCheckpoint(4, 5);
    crash.afterCommit({ stage: 3, batchIndex: crash.batchIndex });
    crash.afterCommit({ stage: 4, batchIndex: crash.batchIndex + 1 });
    expect(crash.signal.aborted).toBe(false);
    crash.afterCommit({ stage: 4, batchIndex: crash.batchIndex });
    expect(crash.signal.aborted).toBe(true);
    expect(crash.fired()).toBe(true);
  });

  it('marks the previous lease epoch stale after a bump', () => {
    const fence = createFaultInjector(1).bumpLeaseEpoch(3);
    const held = fence.current();
    expect(fence.isStale(held)).toBe(false);
    expect(fence.bump()).toBe(4);
    expect(fence.isStale(held)).toBe(true);
  });

  it('fails a consumer the requested number of times and then runs the handler', async () => {
    const handled: string[] = [];
    const consumer = createFaultInjector(1).failConsumer<string>(2, (item) => {
      handled.push(item);
      return Promise.resolve();
    });
    await expect(consumer('a')).rejects.toThrow('consumer failure 1 of 2');
    await expect(consumer('a')).rejects.toThrow('consumer failure 2 of 2');
    await consumer('a');
    expect(handled).toEqual(['a']);
    expect(consumer.attempts()).toBe(3);
    expect(consumer.failures()).toBe(2);
  });

  it('refuses only the named host', async () => {
    const connector = createFaultInjector(1).refuseConnection('blocked.example.com');
    await expect(connector.connect('blocked.example.com')).rejects.toThrow('refused');
    await connector.connect('open.example.com');
    expect(connector.refused).toEqual(['blocked.example.com']);
    expect(connector.connected).toEqual(['open.example.com']);
  });

  it('moves the fake clock forward for clock jumps and sleep cycles', () => {
    const clock = new FakeClock('2026-01-15T12:00:00.000Z');
    const injector = createFaultInjector(1);
    expect(injector.jumpClock(clock, 90_000).toISOString()).toBe('2026-01-15T12:01:30.000Z');
    const cycle = injector.sleepWake(clock, 3_600_000);
    expect(cycle.slept.toISOString()).toBe('2026-01-15T12:01:30.000Z');
    expect(cycle.woke.toISOString()).toBe('2026-01-15T13:01:30.000Z');
  });

  it('never reads the global random source', () => {
    const original = Math.random;
    Math.random = (): number => {
      throw new Error('global random source was read');
    };
    try {
      const injector = createFaultInjector(11);
      injector.crashAtCheckpoint(2);
      injector.duplicateDelivery(4);
      expect(injector.random().int(1, 3)).toBeGreaterThanOrEqual(1);
    } finally {
      Math.random = original;
    }
  });
});

describe('invariant harness v2', () => {
  it('reuses the first harness and its real approval service as the only gate', () => {
    const h = harness();
    expect(h.base.approvals).toBeInstanceOf(ApprovalService);
    expect(h.clock).toBe(h.base.clock);
    expect(h.seed).toBe(7);
  });

  it('refuses an override of any locked toggle or locked policy key', () => {
    for (const key of TOGGLE_KEYS.filter((candidate) => isLockedToggle(candidate))) {
      expect(() =>
        createInvariantHarnessV2({ seed: 1, overrides: { toggles: { [key]: 'off' } } }),
      ).toThrow(`locked toggle ${key} cannot be overridden`);
    }
    for (const key of LOCKED_POLICY_KEYS) {
      expect(() =>
        createInvariantHarnessV2({ seed: 1, overrides: { policies: { [key]: false } } }),
      ).toThrow(`locked policy ${key} cannot be overridden`);
    }
  });

  it('refuses a seed that is not an integer', () => {
    expect(() => createInvariantHarnessV2({ seed: 1.5 })).toThrow('seed must be an integer');
  });

  it('builds every V2 stack with fresh state on each call', () => {
    const h = harness();
    expect(h.ingest()).not.toBe(h.ingest());
    expect(h.dream().runs).not.toBe(h.dream().runs);
    expect(h.retrieval()).not.toBe(h.retrieval());
    expect(h.evaluation().runs).not.toBe(h.evaluation().runs);
    expect(h.ticketProviders().provider).not.toBe(h.ticketProviders().provider);
  });

  it('removes the temporary directory on dispose', async () => {
    const { existsSync, mkdirSync } = await import('node:fs');
    const h = harness();
    const directory = h.tempDir('scratch');
    mkdirSync(directory, { recursive: true });
    expect(existsSync(directory)).toBe(true);
    h.dispose();
    expect(existsSync(directory)).toBe(false);
  });

  it('has no gate that accepts an approval it did not issue', async () => {
    const h = harness();
    const binding = { destination: 'C-internal' };
    const issued = await h.base.issueApproval('slack.post', { text: 'hello' }, binding);
    const verdict = await h.base.deps.uow.run((tx) =>
      h.base.approvals.consume(tx, {
        approvalId: issued,
        action: 'slack.post',
        payload: { text: 'different' },
        binding,
      }),
    );
    expect(verdict.ok).toBe(false);
  });

  it('wires collab, transfer-book and federation to the shared approval service', () => {
    const h = harness();
    const collab = h.collab();
    const transfer = h.transferBook();
    const federation = h.federation();
    for (const approvals of [collab.approvals, transfer.approvals, federation.approvals]) {
      expect(approvals).toBe(h.base.approvals);
      expect(approvals).toBeInstanceOf(ApprovalService);
    }
    expect(collab.service['ports'].approvals).toBe(h.base.approvals);
    expect(transfer.service['ports'].approvals).toBe(h.base.approvals);
    expect(federation.ports.approvals).toBe(h.base.approvals);
  });

  it('refuses a missing token, an unknown token and a token bound to another payload on every V2 write port', async () => {
    const h = harness();
    const rule = {
      principal: 'role:reviewer',
      effect: 'deny',
      resourceKind: 'path',
      pattern: 'docs/**',
      permissions: ['read'],
    } as const;
    const collab = h.collab();
    const other = await collab.approve([{ ...rule, pattern: 'src/**' }]);
    for (const approvalId of [undefined, 'approval-unknown', other]) {
      const refused = await collab.service.updateAcl(
        collab.ctx,
        collab.as('m-owner'),
        [rule],
        approvalId,
      );
      expect(refused.ok).toBe(false);
    }
    expect(collab.collab.rules).toEqual([]);

    const transfer = h.transferBook();
    const drafted = await transfer.draft();
    const row = await transfer.review(drafted.transferId, [drafted.citedUnitRevs[0] ?? '']);
    const wrongForTransfer = await h.base.issueApproval('brain.promote', { other: true }, {});
    for (const approvalId of [undefined, 'approval-unknown', wrongForTransfer]) {
      const refused = await transfer.service.inject(
        transfer.ctx,
        row.transferId,
        approvalId === undefined ? undefined : { approvalId },
      );
      expect(refused.ok).toBe(false);
    }
    expect(transfer.injection.teams).toHaveLength(0);

    const federation = h.federation();
    const input = federationPromoteInput();
    const wrongForFederation = await h.base.issueApproval('brain.promote', { other: true }, {});
    for (const approvalId of ['', 'approval-unknown', wrongForFederation]) {
      const refused = await federation.service.promote(federation.ctx, { ...input, approvalId });
      expect(refused.ok).toBe(false);
    }
    expect(federation.outbox.rows).toHaveLength(0);
  });
});
