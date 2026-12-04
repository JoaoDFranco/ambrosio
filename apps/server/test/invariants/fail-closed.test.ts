// SPDX-License-Identifier: Apache-2.0
import { createTicketProviderRegistry } from '@ambrosio/adapters/tickets';
import { slackDestinationBinding } from '@ambrosio/app-platform';
import type { AppError, Result } from '@ambrosio/kernel';
import type { TicketProviderPort } from '@ambrosio/app-tickets';
import type { ToggleKey } from '@ambrosio/schemas';
import { describe, expect, it, vi } from 'vitest';

import { SLACK_ALLOWLIST, createInvariantHarness, type InvariantHarness } from './harness';

function failure<T>(result: Result<T>): AppError {
  if (result.ok) {
    throw new Error('expected a failed result');
  }
  return result.error;
}

async function teamProvider(
  h: InvariantHarness,
  fetchFn: typeof fetch,
): Promise<TicketProviderPort> {
  const registry = createTicketProviderRegistry({
    clock: h.deps.clock,
    ids: h.deps.ids,
    toggles: h.deps.toggles,
    logger: h.deps.logger,
    workspaceSlug: 'demo',
    workspaceRoot: '/tmp/ambrosio-invariants-workspace',
    repoRoots: [],
    secrets: h.keychain,
    fetchFn,
    sleep: () => Promise.resolve(),
  });
  const created = await registry.create({
    id: 'linear',
    linear: { teamKey: 'ENG', statusConfig: { reviewStateNames: [] } },
  });
  if (!created.ok) {
    throw new Error('the provider was not built');
  }
  return created.value.provider;
}

describe('checks that cannot run fail closed', () => {
  it('a service call that needs a credential is refused without any network call while the keychain is unreachable', async () => {
    const h = createInvariantHarness();
    h.keychain.seed('linear.apikey', 'example-key');
    const fetchFn = vi.fn(() => Promise.reject(new Error('no network in tests')));
    const provider = await teamProvider(h, fetchFn);

    h.keychain.setReachable(false);
    const refused = await provider.getIssue('ENG-1');
    expect(failure(refused).code).toBe('unavailable');
    expect(h.keychain.reads).toContain('linear.apikey');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('a service call whose credential is not stored is refused without any network call', async () => {
    const h = createInvariantHarness();
    const fetchFn = vi.fn(() => Promise.reject(new Error('no network in tests')));
    const provider = await teamProvider(h, fetchFn);

    const refused = await provider.getIssue('ENG-1');
    expect(failure(refused).code).toBe('precondition_failed');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('a service gate that reads a toggle the registry does not know falls back to copy delivery and posts nothing', async () => {
    const h = createInvariantHarness({ toggles: { 'slack.post': 'on' } });
    const destination = SLACK_ALLOWLIST[0];
    const text = 'release notes are ready';
    const drafted = await h.outbox.service.draft(h.ctx, {
      destination,
      text,
      blocks: null,
      source: { kind: 'run', id: 'run-1' },
    });
    if (!drafted.ok) {
      throw new Error('the draft was not created');
    }
    const approvalId = await h.issueApproval(
      'slack.post',
      { destination, text, blocks: null },
      { destination: slackDestinationBinding(destination) },
    );
    const approved = await h.outbox.service.approve(h.ctx, drafted.value.id, approvalId);
    expect(approved.ok).toBe(true);

    const unregistered = 'slack.unregistered' as ToggleKey;
    const originalMode = h.toggles.mode.bind(h.toggles);
    const originalIsOn = h.toggles.isOn.bind(h.toggles);
    vi.spyOn(h.toggles, 'mode').mockImplementation((key) =>
      originalMode(key === 'slack.post' ? unregistered : key),
    );
    vi.spyOn(h.toggles, 'isOn').mockImplementation((key) =>
      originalIsOn(key === 'slack.post' ? unregistered : key),
    );

    const sent = await h.outbox.service.send(h.ctx, drafted.value.id);
    if (!sent.ok) {
      throw new Error(`the send was refused: ${sent.error.code}`);
    }
    expect(sent.value.message.deliveryPath).toBe('copy_and_deep_link');
    expect(h.outbox.poster.calls).toHaveLength(0);
  });
});
