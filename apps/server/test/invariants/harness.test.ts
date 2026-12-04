// SPDX-License-Identifier: Apache-2.0
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ApprovalService } from '@ambrosio/app-platform';
import {
  buildClaimHarness,
  buildContextHarness,
  buildDreamHarness,
  buildLibraryHarness,
} from '@ambrosio/app-knowledge/testing';
import {
  LOCKED_POLICY_KEYS,
  TOGGLES,
  TOGGLE_KEYS,
  isLockedToggle,
  type ToggleKey,
} from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { createInvariantHarness, type HarnessOverrides } from './harness';

const DIRECTORY = path.dirname(fileURLToPath(import.meta.url));

function lockedToggleKeys(): readonly ToggleKey[] {
  return TOGGLE_KEYS.filter((key) => isLockedToggle(key));
}

describe('invariant harness', () => {
  it('starts every toggle at its registry default', () => {
    const h = createInvariantHarness();
    for (const key of TOGGLE_KEYS) {
      expect(h.toggles.mode(key)).toBe(TOGGLES[key].default);
    }
  });

  it('applies an unlocked toggle override and leaves the others at their defaults', () => {
    const h = createInvariantHarness({ toggles: { 'tickets.writes.enabled': 'on' } });
    expect(h.toggles.isOn('tickets.writes.enabled')).toBe(true);
    expect(h.toggles.mode('slack.post')).toBe(TOGGLES['slack.post'].default);
  });

  it('keeps every locked toggle on and refuses an attempt to override one', () => {
    const locked = lockedToggleKeys();
    expect(locked.length).toBeGreaterThan(0);
    const h = createInvariantHarness();
    for (const key of locked) {
      expect(h.toggles.mode(key)).toBe('locked_on');
      expect(() => createInvariantHarness({ toggles: { [key]: 'off' } })).toThrow(
        `locked toggle ${key} cannot be overridden`,
      );
    }
  });

  it('refuses an override of any locked policy key', () => {
    expect(LOCKED_POLICY_KEYS.length).toBeGreaterThan(0);
    for (const key of LOCKED_POLICY_KEYS) {
      expect(() => createInvariantHarness({ policies: { [key]: false } })).toThrow(
        `locked policy ${key} cannot be overridden`,
      );
    }
  });

  it('refuses an override of a toggle the registry does not know', () => {
    const unknown = { 'not.a.toggle': 'on' } as unknown as HarnessOverrides['toggles'];
    expect(() => createInvariantHarness({ toggles: unknown })).toThrow('unknown toggle');
  });

  it('reads an unknown toggle as off', () => {
    const h = createInvariantHarness();
    expect(h.toggles.mode('not.a.toggle' as ToggleKey)).toBe('off');
    expect(h.toggles.isOn('not.a.toggle' as ToggleKey)).toBe(false);
  });

  it('refuses every keychain operation while the keychain is unreachable', async () => {
    const h = createInvariantHarness();
    h.keychain.seed('example-secret', 'value');
    expect((await h.keychain.has('example-secret')).ok).toBe(true);

    h.keychain.setReachable(false);
    for (const result of [
      await h.keychain.get('example-secret'),
      await h.keychain.has('example-secret'),
      await h.keychain.set('example-secret', 'other'),
      await h.keychain.delete('example-secret'),
    ]) {
      expect(result.ok ? null : result.error.code).toBe('unavailable');
    }

    h.keychain.setReachable(true);
    const restored = await h.keychain.get('example-secret');
    expect(restored.ok).toBe(true);
  });

  it('refuses to issue an approval for a payload that cannot be canonicalised', async () => {
    const h = createInvariantHarness();
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    const issued = await h.approvals.issue(h.ctx, {
      action: 'slack.post',
      payload: circular,
      binding: {},
    });
    expect(issued.ok ? null : issued.error.code).toBe('validation_failed');
    expect(h.eventTypes()).not.toContain('approval.issued');
  });

  it('expires an approval one second after its time to live and consumes it only once', async () => {
    const h = createInvariantHarness();
    const payload = { sqlHash: 'sha256:example', target: 'example' };
    const consume = (approvalId: string): ReturnType<typeof h.approvals.consume> =>
      h.uow.run((tx) => h.approvals.consume(tx, { approvalId, action: 'sql.execute', payload }));

    const first = await h.issueApproval('sql.execute', payload);
    expect((await consume(first)).ok).toBe(true);
    const replay = await consume(first);
    expect(replay.ok ? null : replay.error.code).toBe('approval_used');

    const expiring = await h.issueApproval('sql.execute', payload);
    h.clock.advance({ minutes: Number(h.settings.get('approvals.ttlMinutes')), seconds: 1 });
    const late = await consume(expiring);
    expect(late.ok ? null : late.error.code).toBe('stale');

    const unknown = await consume('never-issued');
    expect(unknown.ok ? null : unknown.error.code).toBe('approval_invalid');
  });

  it('gives every run, intake, planning and knowledge service the shared approval service as its approval port', () => {
    const h = createInvariantHarness();
    const runs = h.runs();
    expect(runs.ports.approvals).toBeInstanceOf(ApprovalService);
    expect(runs.ports.approvals).toBe(runs.approvals);

    const work = h.work();
    expect(work.intake['ports'].approvals).toBe(work.approvals);
    expect(work.orchestrator['ports'].approvals).toBe(work.approvals);
    expect(work.approvals).toBeInstanceOf(ApprovalService);

    const knowledge = h.knowledge();
    expect(knowledge.approvals).toBeInstanceOf(ApprovalService);
    expect(knowledge.accept['ports'].approvals).toBe(knowledge.approvals);

    expect(h.tickets.publish['ports'].approvals).toBe(h.approvals);
    expect(h.outbox.service['approvals']).toBe(h.approvals);
    expect(h.sql.service['approvals']).toBe(h.approvals);
    expect(h.reviews.service['ports'].approvals).toBe(h.approvals);
    expect(h.exports.service['ports'].approvals).toBe(h.approvals);
  });

  it('keeps the context, Dream, claim and library services free of any approval port', () => {
    const dream = buildDreamHarness();
    const claims = buildClaimHarness();
    const context = buildContextHarness();
    const library = buildLibraryHarness();
    for (const surface of [
      dream.corePorts,
      dream.orchestratorPorts,
      claims.ports,
      context.contextPorts,
      library,
    ]) {
      expect(Object.keys(surface)).not.toContain('approvals');
    }
  });

  it('keeps permissive approval gates out of every invariant test file', () => {
    const forbidden = [
      ['AllowAll', 'ApprovalGate'].join(''),
      ['Permissive', 'ApprovalGate'].join(''),
      ['HashBound', 'ApprovalGate'].join(''),
      ['Fake', 'ApprovalGate'].join(''),
    ];
    const files = readdirSync(DIRECTORY).filter((name) => name.endsWith('.ts'));
    expect(files).toEqual(
      expect.arrayContaining([
        'harness.ts',
        'i01-i06.test.ts',
        'i07-i12.test.ts',
        'i13-i18.test.ts',
        'i19-i22.test.ts',
        'i23-i27.test.ts',
      ]),
    );
    for (const name of files) {
      const source = readFileSync(path.join(DIRECTORY, name), 'utf8');
      for (const token of forbidden) {
        expect(source.includes(token), `${name} must not reference ${token}`).toBe(false);
      }
    }
  });
});
