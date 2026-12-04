// SPDX-License-Identifier: Apache-2.0
import { appError, type AppError, type Result } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { GATE_BACKLOG_MS, GATE_LEASE_MS, RESTORE_DEPRECATED_WARNING } from './changeset-service';
import type { StoredEvidence, UnitProposalPayload } from './ports/knowledge';
import {
  addProposal,
  buildProposal,
  registerAcceptApproval,
  seedAcceptedUnit,
  testUuid,
  unitPayload,
  updateProposal,
  type SeedUnitOptions,
} from './testing/accept-fakes';
import {
  buildKnowledgeHarness,
  leakingProbeReport,
  passingProbeReport,
  regressingProbeReport,
  seedProposal,
  stageProposals,
  type KnowledgeHarness,
  type KnowledgeHarnessOptions,
  type StagedChangeset,
} from './testing/changeset-fakes';

type UnitRef = { readonly id: string; readonly key: string };

const ENFORCE: KnowledgeHarnessOptions = { settings: { 'gate.qualityMode': 'enforce' } };

function value<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`expected success, got ${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

function failure<T>(result: Result<T>): AppError {
  if (result.ok) {
    throw new Error('expected a failed result');
  }
  return result.error;
}

function seedUnit(
  h: KnowledgeHarness,
  n: number,
  key: string,
  options: Omit<SeedUnitOptions, 'id' | 'key'> = {},
): UnitRef {
  const id = testUuid(n);
  seedAcceptedUnit(h.state, { id, key, ...options });
  return { id, key };
}

function visibleRev(h: KnowledgeHarness, unit: UnitRef): number {
  return h.state.visibleRevisionOf(unit.id)?.rev ?? 0;
}

function stageUpdate(
  h: KnowledgeHarness,
  unit: UnitRef,
  statement: string,
  proposalNumber: number,
): Promise<StagedChangeset> {
  return stageProposals(h, [
    updateProposal(testUuid(proposalNumber), unit, visibleRev(h, unit), statement),
  ]);
}

async function publishChangeset(h: KnowledgeHarness, changesetId: string): Promise<number> {
  return value(await h.changesetService.publish(h.ctx(), { changesetId })).watermark;
}

function rowOf(
  h: KnowledgeHarness,
  changesetId: string,
): NonNullable<ReturnType<KnowledgeHarness['changesets']['row']>> {
  const row = h.changesets.row(changesetId);
  if (row === undefined) {
    throw new Error(`changeset ${changesetId} does not exist`);
  }
  return row;
}

function eventTypes(h: KnowledgeHarness): readonly string[] {
  return h.events.events.map((event) => event.type);
}

function overrideApproval(
  h: KnowledgeHarness,
  changesetId: string,
  reason: string,
  approvalId = 'override-1',
): { readonly approvalId: string; readonly reason: string } {
  h.approvals.register(
    approvalId,
    { changesetId, batchHash: rowOf(h, changesetId).batchHash, reason },
    'changeset.override_quality',
  );
  return { approvalId, reason };
}

function evidenceOf(h: KnowledgeHarness, revisionId: string): readonly StoredEvidence[] {
  return h.state.evidence.get(revisionId) ?? [];
}

function machineAdd(n: number, key: string, sourceId: string): ReturnType<typeof addProposal> {
  return addProposal(testUuid(n), key, 'machine fact', {
    origin: 'machine',
    humanStatement: null,
    machineStatement: 'machine fact',
    blueprintVersion: '1.2.0',
    model: 'extractor',
    evidence: [{ sourceId, locator: { section: 'A' }, quote: 'quote', stance: 'supports' }],
  });
}

async function pendingIds(h: KnowledgeHarness): Promise<readonly string[]> {
  return value(await h.pools.read.read((tx) => h.changesets.listPendingPublish(tx, 50)));
}

describe('ChangesetService', () => {
  describe('publishing', () => {
    it('publishes under the publish-order lock with strictly increasing watermarks', async () => {
      const h = buildKnowledgeHarness();
      const first = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/a'), 'a changed', 1);
      const second = await stageUpdate(h, seedUnit(h, 102, 'acme/rules/b'), 'b changed', 2);

      const firstMark = await publishChangeset(h, first.changesetId);
      const secondMark = await publishChangeset(h, second.changesetId);

      expect([firstMark, secondMark]).toEqual([1, 2]);
      expect(h.changesets.publishLog).toEqual([first.changesetId, second.changesetId]);
      expect(h.changesets.lockCalls).toBe(2);
    });

    it('takes its watermark after the lock is granted, above one a concurrent session published first', async () => {
      const h = buildKnowledgeHarness();
      const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/a'), 'a changed', 1);
      let fired = false;
      h.changesets.onLockPublishOrder = () => {
        if (!fired) {
          fired = true;
          h.state.nextWatermark();
        }
      };

      const watermark = await publishChangeset(h, staged.changesetId);

      expect(watermark).toBe(2);
    });

    it('keeps the view at a pinned watermark unchanged when a later changeset publishes', async () => {
      const h = buildKnowledgeHarness();
      const unit = seedUnit(h, 101, 'acme/rules/pinned');
      const first = await stageUpdate(h, unit, 'second text', 1);
      const pinned = await publishChangeset(h, first.changesetId);
      const second = await stageUpdate(h, unit, 'third text', 2);
      await publishChangeset(h, second.changesetId);

      expect(h.state.visibleRevisionOf(unit.id, 0)?.rev).toBe(1);
      expect(h.state.visibleRevisionOf(unit.id, pinned)?.statement).toBe('second text');
      expect(h.state.visibleRevisionOf(unit.id)?.statement).toBe('third text');
    });

    it('announces every revision and the changeset once the publish commits', async () => {
      const h = buildKnowledgeHarness();
      const unit = seedUnit(h, 101, 'acme/rules/announced');
      const staged = await stageUpdate(h, unit, 'announced text', 1);
      expect(eventTypes(h)).not.toContain('ku.revised');

      const outcome = value(await h.changesetService.gateAndPublish(h.ctx(), staged.changesetId));

      expect(outcome).toEqual({ verdict: 'pass', watermark: 1, warnings: [] });
      const revised = h.events.events.filter((event) => event.type === 'ku.revised');
      expect(revised.map((event) => event.payload)).toMatchObject([
        { unitId: unit.id, unitKey: unit.key, rev: 2 },
      ]);
      const published = h.events.events.find((event) => event.type === 'changeset.published');
      expect(published?.payload).toMatchObject({
        changesetId: staged.changesetId,
        watermark: 1,
        overridden: false,
      });
      expect(h.units.updateUnitCalls).toBe(0);
    });

    it('refuses to publish a changeset twice or one that does not exist', async () => {
      const h = buildKnowledgeHarness();
      const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/once'), 'changed', 1);
      await publishChangeset(h, staged.changesetId);

      const again = await h.changesetService.publish(h.ctx(), { changesetId: staged.changesetId });
      const missing = await h.changesetService.publish(h.ctx(), { changesetId: testUuid(999) });

      expect(failure(again).details?.['reason']).toBe('changeset_not_publishable');
      expect(failure(missing).code).toBe('not_found');
    });

    it('calls the unit state sync with the sorted unit ids of the changeset', async () => {
      const h = buildKnowledgeHarness();
      const high = seedUnit(h, 102, 'acme/rules/high');
      const low = seedUnit(h, 101, 'acme/rules/low');
      const staged = await stageProposals(h, [
        updateProposal(testUuid(1), high, 1, 'high changed'),
        updateProposal(testUuid(2), low, 1, 'low changed'),
      ]);

      await publishChangeset(h, staged.changesetId);

      expect(h.changesets.syncLog).toEqual([[low.id, high.id]]);
    });

    it('publishes a link-only changeset without writing a revision', async () => {
      const h = buildKnowledgeHarness();
      const from = seedUnit(h, 102, 'acme/rules/from');
      const to = seedUnit(h, 101, 'acme/rules/to');
      const link = buildProposal({
        id: testUuid(1),
        op: 'LINK',
        targetKey: from.key,
        targetUnitId: from.id,
        baseRev: 1,
        payload: { origin: 'mixed', relation: 'depends_on', toUnitId: to.id },
      });
      const staged = await stageProposals(h, [link]);
      expect(h.state.relations).toMatchObject([
        {
          fromUnitId: from.id,
          toUnitId: to.id,
          relation: 'depends_on',
          origin: 'mixed',
          changesetId: staged.changesetId,
        },
      ]);
      expect(h.review.lockLog.filter((entry) => entry.startsWith('unit:'))).toEqual([
        `unit:${to.id}`,
        `unit:${from.id}`,
      ]);
      expect(h.state.revisions.size).toBe(2);

      const watermark = await publishChangeset(h, staged.changesetId);

      expect(watermark).toBe(1);
      expect(h.state.revisions.size).toBe(2);
      expect(eventTypes(h)).not.toContain('ku.revised');
      expect(eventTypes(h)).toContain('changeset.published');
    });
  });

  describe('the regression gate', () => {
    it('blocks a changeset with a safety finding, keeps every unit as it was and does not probe twice', async () => {
      const h = buildKnowledgeHarness();
      const unit = seedUnit(h, 101, 'acme/rules/guarded');
      const staged = await stageUpdate(h, unit, 'leaky text', 1);
      h.probes.setReport(leakingProbeReport());

      const first = value(await h.changesetService.gate(h.ctx(), staged.changesetId));
      const second = value(await h.changesetService.gate(h.ctx(), staged.changesetId));

      expect(first).toMatchObject({ verdict: 'safety_block', reasons: ['canary_leak'] });
      expect(second.verdict).toBe('safety_block');
      expect(h.probes.calls).toHaveLength(1);
      expect(rowOf(h, staged.changesetId)).toMatchObject({
        status: 'blocked',
        gateVerdict: 'safety_block',
      });
      expect(visibleRev(h, unit)).toBe(1);
      const stored = h.state.units.get(unit.id);
      expect(stored === undefined ? null : h.state.projectUnit(stored).status).toBe('accepted');
    });

    it('reports a blocked verdict from gateAndPublish without a watermark', async () => {
      const h = buildKnowledgeHarness();
      const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/blocked'), 'leaky', 1);
      h.probes.setReport(leakingProbeReport());

      const outcome = value(await h.changesetService.gateAndPublish(h.ctx(), staged.changesetId));

      expect(outcome).toEqual({ verdict: 'safety_block', watermark: null, warnings: [] });
      expect(eventTypes(h)).not.toContain('changeset.published');
    });

    it('lets a quality regression publish in shadow mode and reports it as a warning', async () => {
      const h = buildKnowledgeHarness();
      const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/shadow'), 'regressed', 1);
      h.probes.setReport(regressingProbeReport());

      const outcome = value(await h.changesetService.gateAndPublish(h.ctx(), staged.changesetId));

      expect(outcome.verdict).toBe('pass');
      expect(outcome.watermark).toBe(1);
      expect(outcome.warnings).toContain('net_regression:default');
    });

    it('blocks a quality regression in enforce mode and publishes it only with an override', async () => {
      const h = buildKnowledgeHarness(ENFORCE);
      const unit = seedUnit(h, 101, 'acme/rules/enforced');
      const staged = await stageUpdate(h, unit, 'regressed', 1);
      h.probes.setReport(regressingProbeReport());

      const gated = value(await h.changesetService.gate(h.ctx(), staged.changesetId));
      const plain = await h.changesetService.publish(h.ctx(), { changesetId: staged.changesetId });
      const override = overrideApproval(h, staged.changesetId, 'accepted regression on purpose');
      const forced = await h.changesetService.publish(h.ctx(), {
        changesetId: staged.changesetId,
        override,
      });

      expect(gated).toMatchObject({
        verdict: 'quality_block',
        reasons: ['net_regression:default'],
      });
      expect(failure(plain).code).toBe('precondition_failed');
      expect(value(forced).watermark).toBe(1);
      expect(rowOf(h, staged.changesetId)).toMatchObject({
        status: 'published',
        overrideReason: 'accepted regression on purpose',
        overrideApprovalId: 'override-1',
      });
      expect(h.approvals.isConsumed('override-1')).toBe(true);
      const published = h.events.events.find((event) => event.type === 'changeset.published');
      expect(published?.payload).toMatchObject({ overridden: true });
      expect(visibleRev(h, unit)).toBe(2);
    });

    it('never lets an override publish a safety block', async () => {
      const h = buildKnowledgeHarness();
      const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/unsafe'), 'leaky', 1);
      h.probes.setReport(leakingProbeReport());
      value(await h.changesetService.gate(h.ctx(), staged.changesetId));
      const override = overrideApproval(h, staged.changesetId, 'ship it anyway');

      const result = await h.changesetService.publish(h.ctx(), {
        changesetId: staged.changesetId,
        override,
      });

      expect(failure(result).code).toBe('invariant_violated');
      expect(h.approvals.isConsumed('override-1')).toBe(false);
      expect(rowOf(h, staged.changesetId).status).toBe('blocked');
    });

    it('answers publish and canPublish with the same code for every blocked case', async () => {
      const scenarios: readonly {
        readonly report: ReturnType<typeof leakingProbeReport>;
        readonly options: KnowledgeHarnessOptions;
        readonly reason: string | null;
        readonly code: string;
      }[] = [
        {
          report: leakingProbeReport(),
          options: {},
          reason: 'because',
          code: 'invariant_violated',
        },
        { report: leakingProbeReport(), options: {}, reason: null, code: 'invariant_violated' },
        {
          report: regressingProbeReport(),
          options: ENFORCE,
          reason: null,
          code: 'precondition_failed',
        },
        {
          report: regressingProbeReport(),
          options: ENFORCE,
          reason: '   ',
          code: 'validation_failed',
        },
        {
          report: regressingProbeReport(),
          options: ENFORCE,
          reason: 'x'.repeat(2001),
          code: 'validation_failed',
        },
      ];

      for (const [index, scenario] of scenarios.entries()) {
        const h = buildKnowledgeHarness(scenario.options);
        const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/same'), 'changed', 1);
        h.probes.setReport(scenario.report);
        value(await h.changesetService.gate(h.ctx(), staged.changesetId));
        const override =
          scenario.reason === null
            ? undefined
            : overrideApproval(h, staged.changesetId, scenario.reason);
        const input = {
          changesetId: staged.changesetId,
          ...(override === undefined ? {} : { override }),
        };

        const checked = await h.changesetService.canPublish(h.ctx(), input);
        const published = await h.changesetService.publish(h.ctx(), input);

        expect([index, failure(checked).code]).toEqual([index, scenario.code]);
        expect([index, failure(published).code]).toEqual([index, scenario.code]);
        expect(h.changesets.publishLog).toEqual([]);
      }
    });

    it('answers canPublish before the gate ran with a precondition failure', async () => {
      const h = buildKnowledgeHarness();
      const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/early'), 'changed', 1);

      const result = await h.changesetService.canPublish(h.ctx(), {
        changesetId: staged.changesetId,
      });

      expect(failure(result).code).toBe('precondition_failed');
      expect(failure(result).details?.['reason']).toBe('gate_pending');
    });

    it('refuses an override from a machine actor', async () => {
      const h = buildKnowledgeHarness(ENFORCE);
      const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/machine'), 'regressed', 1);
      h.probes.setReport(regressingProbeReport());
      value(await h.changesetService.gate(h.ctx(), staged.changesetId));
      const override = overrideApproval(h, staged.changesetId, 'automated override');

      const result = await h.changesetService.publish(h.ctx('run:worker'), {
        changesetId: staged.changesetId,
        override,
      });

      expect(failure(result).code).toBe('forbidden');
      expect(h.approvals.isConsumed('override-1')).toBe(false);
    });

    it('refuses an override whose approval is bound to a different reason', async () => {
      const h = buildKnowledgeHarness(ENFORCE);
      const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/bound'), 'regressed', 1);
      h.probes.setReport(regressingProbeReport());
      value(await h.changesetService.gate(h.ctx(), staged.changesetId));
      overrideApproval(h, staged.changesetId, 'the approved reason');

      const result = await h.changesetService.publish(h.ctx(), {
        changesetId: staged.changesetId,
        override: { approvalId: 'override-1', reason: 'a different reason' },
      });

      expect(failure(result).code).toBe('approval_invalid');
      expect(rowOf(h, staged.changesetId).status).toBe('blocked');
      expect(h.changesets.publishLog).toEqual([]);
    });

    it('refuses an override with base_revision_changed when another changeset published first', async () => {
      const h = buildKnowledgeHarness(ENFORCE);
      const unit = seedUnit(h, 101, 'acme/rules/raced');
      const blocked = await stageUpdate(h, unit, 'blocked text', 1);
      h.probes.setReport(regressingProbeReport());
      value(await h.changesetService.gate(h.ctx(), blocked.changesetId));
      h.probes.setReport(passingProbeReport());
      const rival = await stageUpdate(h, unit, 'rival text', 2);
      await publishChangeset(h, rival.changesetId);
      const override = overrideApproval(h, blocked.changesetId, 'ship the blocked text');

      const result = await h.changesetService.publish(h.ctx(), {
        changesetId: blocked.changesetId,
        override,
      });

      expect(failure(result).code).toBe('base_revision_changed');
      expect(h.approvals.isConsumed('override-1')).toBe(false);
      expect(rowOf(h, blocked.changesetId)).toMatchObject({
        status: 'blocked',
        lastPublishError: 'base_revision_changed',
      });
      expect(h.state.visibleRevisionOf(unit.id)?.statement).toBe('rival text');
    });

    it('rejects a net regression limit that is not a negative integer', async () => {
      const h = buildKnowledgeHarness({ settings: { 'gate.netRegressionLimit': 3 } });
      const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/limit'), 'changed', 1);

      const result = await h.changesetService.gate(h.ctx(), staged.changesetId);

      expect(failure(result).code).toBe('validation_failed');
      expect(h.probes.calls).toHaveLength(0);
    });
  });

  describe('gate scope and availability', () => {
    it('runs the safety probes against the local profile in shadow mode', async () => {
      const h = buildKnowledgeHarness();
      const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/local'), 'changed', 1);

      const outcome = value(await h.changesetService.gate(h.ctx(), staged.changesetId));

      expect(outcome.warnings).toEqual([]);
      expect(h.probes.calls).toMatchObject([
        { scope: 'safety', repeats: 1, profileId: 'profile-local', acceptanceFileVersion: 1 },
      ]);
    });

    it('runs the full probes with three repeats in enforce mode', async () => {
      const h = buildKnowledgeHarness(ENFORCE);
      const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/full'), 'changed', 1);

      value(await h.changesetService.gate(h.ctx(), staged.changesetId));

      expect(h.probes.calls).toMatchObject([{ scope: 'full', repeats: 3 }]);
    });

    it('narrows the scope for a changeset that only corroborates', async () => {
      const shadow = buildKnowledgeHarness();
      const enforce = buildKnowledgeHarness(ENFORCE);
      for (const h of [shadow, enforce]) {
        const unit = seedUnit(h, 101, 'acme/rules/corroborated');
        const corroborate = buildProposal({
          id: testUuid(1),
          op: 'CORROBORATE',
          targetKey: unit.key,
          targetUnitId: unit.id,
          baseRev: 1,
          payload: unitPayload(),
        });
        const staged = await stageProposals(h, [corroborate]);
        value(await h.changesetService.gate(h.ctx(), staged.changesetId));
      }

      expect(shadow.probes.calls).toMatchObject([{ scope: 'static', repeats: 1, profileId: null }]);
      expect(enforce.probes.calls).toMatchObject([{ scope: 'safety', repeats: 1 }]);
    });

    it('runs only the static checks and warns when there is no probe set in shadow mode', async () => {
      const h = buildKnowledgeHarness();
      h.acceptance.set(null);
      const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/bare'), 'changed', 1);

      const outcome = value(await h.changesetService.gate(h.ctx(), staged.changesetId));

      expect(outcome.warnings).toEqual(['no_probe_set']);
      expect(h.probes.calls).toMatchObject([
        { scope: 'static', acceptanceFileVersion: null, profileId: null },
      ]);
    });

    it('prefers the static fallback over an unusable profile when there is no probe set to run', async () => {
      const h = buildKnowledgeHarness();
      h.acceptance.set(null);
      h.profiles.set({ usable: false, allLocal: true, profileId: null });
      const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/fresh'), 'changed', 1);

      const outcome = value(await h.changesetService.gateAndPublish(h.ctx(), staged.changesetId));

      expect(outcome).toEqual({ verdict: 'pass', watermark: 1, warnings: ['no_probe_set'] });
      expect(h.probes.calls).toMatchObject([{ scope: 'static' }]);
    });

    it('keeps the changeset staged when there is no probe set in enforce mode', async () => {
      const h = buildKnowledgeHarness(ENFORCE);
      h.acceptance.set(null);
      const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/bare'), 'changed', 1);

      const result = await h.changesetService.gate(h.ctx(), staged.changesetId);

      expect(failure(result).code).toBe('unavailable');
      expect(failure(result).details?.['warnings']).toEqual(['no_probe_set']);
      expect(h.probes.calls).toHaveLength(0);
      expect(rowOf(h, staged.changesetId)).toMatchObject({ status: 'staged', gateVerdict: null });
    });

    it('runs a static gate in shadow mode when no model profile is usable', async () => {
      const h = buildKnowledgeHarness();
      h.profiles.set({ usable: false, allLocal: true, profileId: null });
      const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/profile'), 'changed', 1);

      const result = await h.changesetService.gate(h.ctx(), staged.changesetId);

      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      expect(result.value.verdict).toBe('pass');
      expect(result.value.warnings).toContain('gate_profile_unavailable');
      expect(h.probes.calls.map((call) => call.scope)).toEqual(['static']);
    });

    it('keeps the changeset staged in enforce mode when no model profile is usable', async () => {
      const h = buildKnowledgeHarness(ENFORCE);
      h.profiles.set({ usable: false, allLocal: true, profileId: null });
      const staged = await stageUpdate(
        h,
        seedUnit(h, 101, 'acme/rules/profile-enforce'),
        'changed',
        1,
      );

      const result = await h.changesetService.gate(h.ctx(), staged.changesetId);

      expect(failure(result).code).toBe('unavailable');
      expect(failure(result).details?.['warnings']).toEqual(['gate_profile_unavailable']);
      expect(h.probes.calls).toHaveLength(0);
    });

    it('skips remote profiles in shadow mode but uses them in enforce mode', async () => {
      const shadow = buildKnowledgeHarness();
      const enforce = buildKnowledgeHarness(ENFORCE);
      const outcomes: string[][] = [];
      for (const h of [shadow, enforce]) {
        h.profiles.set({ usable: true, allLocal: false, profileId: 'profile-remote' });
        const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/remote'), 'changed', 1);
        outcomes.push([
          ...value(await h.changesetService.gate(h.ctx(), staged.changesetId)).warnings,
        ]);
      }

      expect(outcomes).toEqual([['gate_remote_profiles_skipped'], []]);
      expect(shadow.probes.calls).toMatchObject([{ scope: 'static', profileId: null }]);
      expect(enforce.probes.calls).toMatchObject([{ scope: 'full', profileId: 'profile-remote' }]);
    });

    it('warns about a backlog when the oldest pending changeset is older than a day', async () => {
      const h = buildKnowledgeHarness();
      await stageUpdate(h, seedUnit(h, 101, 'acme/rules/old'), 'old change', 1);
      h.clock.advanceMs(GATE_BACKLOG_MS + 1000);
      const fresh = await stageUpdate(h, seedUnit(h, 102, 'acme/rules/new'), 'new change', 2);

      const outcome = value(await h.changesetService.gate(h.ctx(), fresh.changesetId));

      expect(outcome.warnings).toEqual(['gate_backlog']);
    });

    it.each([
      { mode: 'shadow' as const, options: {} },
      { mode: 'enforce' as const, options: ENFORCE },
    ])(
      'keeps the changeset staged when the probe runner is down in $mode mode',
      async (scenario) => {
        const h = buildKnowledgeHarness(scenario.options);
        const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/down'), 'changed', 1);
        h.probes.setError(appError('unavailable', 'the eval pool is down'));

        const result = await h.changesetService.gate(h.ctx(), staged.changesetId);

        expect(failure(result).code).toBe('unavailable');
        expect(rowOf(h, staged.changesetId)).toMatchObject({ status: 'staged', gateVerdict: null });
        h.clock.advanceMs(GATE_LEASE_MS + 1000);
        const publish = await h.changesetService.publish(h.ctx(), {
          changesetId: staged.changesetId,
        });
        expect(failure(publish).code).toBe('unavailable');
        expect(h.changesets.publishLog).toEqual([]);
        expect(rowOf(h, staged.changesetId)).toMatchObject({ status: 'staged', gateVerdict: null });
      },
    );

    it('reports a runner failure of any other kind as unavailable with its cause', async () => {
      const h = buildKnowledgeHarness();
      const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/odd'), 'changed', 1);
      h.probes.setError(appError('external_failed', 'the judge returned garbage'));

      const result = await h.changesetService.gate(h.ctx(), staged.changesetId);

      expect(failure(result).code).toBe('unavailable');
      expect(failure(result).details?.['cause']).toBe('external_failed');
    });
  });

  describe('gate lease', () => {
    it('renews the lease while the probes run so a long run keeps its lease', async () => {
      const h = buildKnowledgeHarness();
      const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/long'), 'changed', 1);
      h.probes.beforeRenew = () => h.clock.advanceMs(GATE_LEASE_MS - 60_000);

      const outcome = value(await h.changesetService.gate(h.ctx(), staged.changesetId));

      expect(outcome.verdict).toBe('pass');
      expect(h.probes.renewCalls).toBe(3);
    });

    it('stops without a verdict when another session takes the lease during the run', async () => {
      const h = buildKnowledgeHarness();
      const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/stolen'), 'changed', 1);
      h.probes.beforeRenew = (renewal) => {
        if (renewal === 2) {
          h.state.changesets.set(staged.changesetId, {
            ...rowOf(h, staged.changesetId),
            leaseToken: 'other-session',
          });
        }
      };

      const result = await h.changesetService.gate(h.ctx(), staged.changesetId);

      expect(failure(result).code).toBe('unavailable');
      expect(rowOf(h, staged.changesetId)).toMatchObject({ status: 'staged', gateVerdict: null });
    });

    it('does not record a verdict when the lease is lost after the last renewal', async () => {
      const h = buildKnowledgeHarness();
      const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/late'), 'changed', 1);
      h.probes.answers = 0;
      h.probes.onRun = () => {
        h.state.changesets.set(staged.changesetId, {
          ...rowOf(h, staged.changesetId),
          leaseToken: 'other-session',
        });
      };

      const result = await h.changesetService.gate(h.ctx(), staged.changesetId);

      expect(failure(result).details?.['reason']).toBe('gate_lease_lost');
      expect(rowOf(h, staged.changesetId).gateVerdict).toBeNull();
    });

    it('runs the probes once when two callers gate and publish the same changeset together', async () => {
      const h = buildKnowledgeHarness();
      const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/shared'), 'changed', 1);

      const outcomes = await Promise.all([
        h.changesetService.gateAndPublish(h.ctx(), staged.changesetId),
        h.changesetService.gateAndPublish(h.ctx(), staged.changesetId),
      ]);

      expect(h.probes.calls).toHaveLength(1);
      expect(outcomes.map((outcome) => value(outcome).verdict).sort()).toEqual([
        'pass',
        'skipped_lease_held',
      ]);
      expect(h.changesets.publishLog).toEqual([staged.changesetId]);
    });

    it('lets a later caller gate again once an abandoned lease has expired', async () => {
      const h = buildKnowledgeHarness();
      const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/expired'), 'changed', 1);
      h.probes.setError(appError('unavailable', 'the eval pool is down'));
      await h.changesetService.gate(h.ctx(), staged.changesetId);
      h.probes.setReport(passingProbeReport());

      const held = value(await h.changesetService.gate(h.ctx(), staged.changesetId));
      h.clock.advanceMs(GATE_LEASE_MS + 1000);
      const retried = value(await h.changesetService.gate(h.ctx(), staged.changesetId));

      expect(held.verdict).toBe('skipped_lease_held');
      expect(retried.verdict).toBe('pass');
    });
  });

  describe('gating a backlog', () => {
    it('gates and publishes every pending changeset and skips ones that fail', async () => {
      const h = buildKnowledgeHarness();
      const first = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/one'), 'one', 1);
      h.clock.advanceMs(1000);
      const second = await stageUpdate(h, seedUnit(h, 102, 'acme/rules/two'), 'two', 2);
      h.clock.advanceMs(1000);
      const third = await stageUpdate(h, seedUnit(h, 103, 'acme/rules/three'), 'three', 3);
      h.probes.onRun = (input) => {
        if (input.changesetId === second.changesetId) {
          h.probes.setReport(leakingProbeReport());
        } else {
          h.probes.setReport(passingProbeReport());
        }
      };

      const result = value(await h.changesetService.gatePending(h.ctx(), { limit: 10 }));

      expect(result).toEqual({ attempted: 3, published: 2 });
      expect(rowOf(h, first.changesetId).status).toBe('published');
      expect(rowOf(h, second.changesetId).status).toBe('blocked');
      expect(rowOf(h, third.changesetId).status).toBe('published');
    });
  });

  describe('support withdrawn before publish', () => {
    it('refuses the publish, records the error in a second transaction and stops listing the changeset', async () => {
      const h = buildKnowledgeHarness();
      h.state.seedSource({ id: 'source-1' });
      const staged = await stageProposals(h, [machineAdd(1, 'acme/rules/cited', 'source-1')], {
        producedBy: 'run:worker',
      });
      value(await h.changesetService.gate(h.ctx(), staged.changesetId));
      expect(await pendingIds(h)).toEqual([staged.changesetId]);
      h.state.withdrawForSource('source-1', h.clock.iso());
      const rollbacks = h.pools.review.rollbacks;

      const result = await h.changesetService.publish(h.ctx(), { changesetId: staged.changesetId });

      const error = failure(result);
      expect(error.code).toBe('conflict');
      expect(error.details?.['reason']).toBe('support_withdrawn');
      expect(h.pools.review.rollbacks).toBe(rollbacks + 1);
      expect(rowOf(h, staged.changesetId)).toMatchObject({
        status: 'staged',
        watermark: null,
        lastPublishError: 'support_withdrawn',
      });
      expect(await pendingIds(h)).toEqual([]);
      expect(eventTypes(h)).not.toContain('changeset.published');
      const unitId = staged.result.revisions[0]?.unitId ?? '';
      expect(h.state.visibleRevisionOf(unitId)).toBeUndefined();
    });

    it('never makes unsupported content visible when the source is withdrawn just before the publish locks it', async () => {
      const h = buildKnowledgeHarness();
      h.state.seedSource({ id: 'source-1' });
      const staged = await stageProposals(h, [machineAdd(1, 'acme/rules/raced', 'source-1')], {
        producedBy: 'run:worker',
      });
      value(await h.changesetService.gate(h.ctx(), staged.changesetId));
      h.review.beforeSourceLock = () => {
        h.review.beforeSourceLock = null;
        h.state.withdrawForSource('source-1', h.clock.iso());
      };

      const result = await h.changesetService.publish(h.ctx(), { changesetId: staged.changesetId });

      expect(failure(result).details?.['reason']).toBe('support_withdrawn');
      const unitId = staged.result.revisions[0]?.unitId ?? '';
      expect(h.state.visibleRevisionOf(unitId)).toBeUndefined();
      expect(rowOf(h, staged.changesetId).status).toBe('staged');
    });

    it('publishes content that had live support when the source is withdrawn right after the publish', async () => {
      const h = buildKnowledgeHarness();
      h.state.seedSource({ id: 'source-1' });
      const staged = await stageProposals(h, [machineAdd(1, 'acme/rules/raced', 'source-1')], {
        producedBy: 'run:worker',
      });
      value(await h.changesetService.gate(h.ctx(), staged.changesetId));

      const watermark = await publishChangeset(h, staged.changesetId);
      h.state.withdrawForSource('source-1', h.clock.iso());

      const unitId = staged.result.revisions[0]?.unitId ?? '';
      expect(h.state.visibleRevisionOf(unitId, watermark)).toBeDefined();
      expect(
        evidenceOf(h, staged.result.revisions[0]?.revisionId ?? '').every(
          (row) => row.withdrawnAt !== null,
        ),
      ).toBe(true);
    });

    it('frees the unit and reopens the proposal when the owner abandons the changeset', async () => {
      const h = buildKnowledgeHarness();
      h.state.seedSource({ id: 'source-1' });
      const proposal = machineAdd(1, 'acme/rules/cited', 'source-1');
      const staged = await stageProposals(h, [proposal], { producedBy: 'run:worker' });
      const unitId = staged.result.revisions[0]?.unitId ?? '';
      expect(h.state.hasStagedRevision(unitId)).toBe(true);

      const abandoned = await h.changesetService.abandon(h.ctx(), {
        changesetId: staged.changesetId,
        reason: 'the source was withdrawn',
      });

      expect(abandoned.ok).toBe(true);
      expect(rowOf(h, staged.changesetId).status).toBe('abandoned');
      expect(h.state.hasStagedRevision(unitId)).toBe(false);
      expect(h.proposals.all()[0]).toMatchObject({
        status: 'open',
        changesetId: null,
        decidedBy: null,
      });
    });

    it('requires a human actor and a reason to abandon', async () => {
      const h = buildKnowledgeHarness();
      const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/keep'), 'changed', 1);

      const machine = await h.changesetService.abandon(h.ctx('run:worker'), {
        changesetId: staged.changesetId,
        reason: 'cleanup',
      });
      const blank = await h.changesetService.abandon(h.ctx(), {
        changesetId: staged.changesetId,
        reason: '  ',
      });

      expect(failure(machine).code).toBe('forbidden');
      expect(failure(blank).code).toBe('validation_failed');
      expect(rowOf(h, staged.changesetId).status).toBe('staged');
    });
  });

  describe('evidence copied forward', () => {
    function seedEvidencedUnit(h: KnowledgeHarness): { unit: UnitRef; revisionId: string } {
      h.state.seedSource({ id: 'source-old' });
      h.state.seedSource({ id: 'source-new' });
      const unit = { id: testUuid(101), key: 'acme/rules/evidenced' };
      const { revision } = seedAcceptedUnit(h.state, unit);
      h.state.seedEvidence(
        {
          id: 'evidence-old',
          revisionId: revision.id,
          sourceId: 'source-old',
          locator: { section: 'A' },
          quote: 'old quote',
          stance: 'supports',
        },
        { supportLabel: 'entailed' },
      );
      return { unit, revisionId: revision.id };
    }

    const newEvidence: NonNullable<UnitProposalPayload['evidence']> = [
      { sourceId: 'source-new', locator: { section: 'B' }, quote: 'new quote', stance: 'supports' },
    ];

    it('carries the live evidence of the previous revision onto an update and adds its own', async () => {
      const h = buildKnowledgeHarness();
      const { unit, revisionId } = seedEvidencedUnit(h);
      const staged = await stageProposals(h, [
        updateProposal(testUuid(1), unit, 1, 'updated', { evidence: newEvidence }),
      ]);

      const written = staged.result.revisions[0];
      const rows = evidenceOf(h, written?.revisionId ?? '');
      expect(rows.map((row) => row.sourceId)).toEqual(['source-old', 'source-new']);
      expect(rows[0]).toMatchObject({
        quote: 'old quote',
        locator: { section: 'A' },
        supportLabel: null,
      });
      expect(rows[0]?.id).not.toBe('evidence-old');
      expect(rows.every((row) => row.revisionId === written?.revisionId)).toBe(true);
      expect(evidenceOf(h, revisionId).map((row) => row.id)).toEqual(['evidence-old']);
    });

    it('keeps the support label when an update leaves the statement unchanged', async () => {
      const h = buildKnowledgeHarness();
      const { unit } = seedEvidencedUnit(h);
      const staged = await stageProposals(h, [
        updateProposal(testUuid(1), unit, 1, `${unit.key} text`, { evidence: newEvidence }),
      ]);

      const rows = evidenceOf(h, staged.result.revisions[0]?.revisionId ?? '');

      expect(rows[0]).toMatchObject({ quote: 'old quote', supportLabel: 'entailed' });
      expect(rows[1]).toMatchObject({ quote: 'new quote', supportLabel: null });
    });

    it('carries evidence onto a corroboration that keeps the statement', async () => {
      const h = buildKnowledgeHarness();
      const { unit } = seedEvidencedUnit(h);
      const corroborate = buildProposal({
        id: testUuid(1),
        op: 'CORROBORATE',
        targetKey: unit.key,
        targetUnitId: unit.id,
        baseRev: 1,
        payload: unitPayload({ evidence: newEvidence }),
      });

      const staged = await stageProposals(h, [corroborate]);

      const written = staged.result.revisions[0];
      const revision = h.state.revisions.get(written?.revisionId ?? '');
      expect(revision?.statement).toBe(`${unit.key} text`);
      const rows = evidenceOf(h, written?.revisionId ?? '');
      expect(rows.map((row) => row.sourceId)).toEqual(['source-old', 'source-new']);
      expect(rows[0]).toMatchObject({
        quote: 'old quote',
        locator: { section: 'A' },
        supportLabel: 'entailed',
      });
    });

    it('keeps machine origin on a corroboration that copies the incumbent statement', async () => {
      const h = buildKnowledgeHarness();
      h.state.seedSource({ id: 'source-1' });
      h.state.seedSource({ id: 'source-new' });
      const { revision } = seedAcceptedUnit(h.state, {
        id: testUuid(101),
        key: 'acme/rules/machine',
        origin: 'machine',
        statement: 'machine rule',
      });
      const unit = { id: testUuid(101), key: 'acme/rules/machine' };
      h.state.seedEvidence(
        {
          id: 'evidence-1',
          revisionId: revision.id,
          sourceId: 'source-1',
          locator: { section: 'A' },
          quote: 'quote',
          stance: 'supports',
        },
        { supportLabel: 'entailed' },
      );
      const corroborate = buildProposal({
        id: testUuid(1),
        op: 'CORROBORATE',
        targetKey: unit.key,
        targetUnitId: unit.id,
        baseRev: 1,
        payload: unitPayload({
          statement: 'machine rule',
          evidence: newEvidence,
        }),
      });

      const staged = await stageProposals(h, [corroborate]);
      const written = staged.result.revisions[0];
      const stored = h.state.revisions.get(written?.revisionId ?? '');

      expect(stored).toMatchObject({
        origin: 'machine',
        humanStatement: null,
        machineStatement: 'machine rule',
        statement: 'machine rule',
      });
    });

    it('restores the live evidence of the revision a reverted changeset was written on', async () => {
      const h = buildKnowledgeHarness();
      const { unit } = seedEvidencedUnit(h);
      const staged = await stageProposals(h, [
        updateProposal(testUuid(1), unit, 1, 'updated', { evidence: newEvidence }),
      ]);
      await publishChangeset(h, staged.changesetId);

      value(await h.changesetService.revert(h.ctx(), staged.changesetId));

      const restoring = h.units.allRevisions(unit.id).find((row) => row.rev === 3);
      expect(restoring?.statement).toBe(`${unit.key} text`);
      const rows = evidenceOf(h, restoring?.id ?? '');
      expect(rows.map((row) => row.sourceId)).toEqual(['source-old']);
      expect(rows[0]).toMatchObject({
        quote: 'old quote',
        locator: { section: 'A' },
        supportLabel: 'entailed',
        revisionId: restoring?.id,
      });
    });

    it('never leaves a live copy of evidence that was withdrawn just before the copy-forward locked its source', async () => {
      const h = buildKnowledgeHarness();
      const { unit } = seedEvidencedUnit(h);
      const proposal = updateProposal(testUuid(1), unit, 1, 'updated');
      await seedProposal(h, proposal);
      const approvalId = registerAcceptApproval(h.approvals, [proposal]);
      h.review.beforeSourceLock = () => {
        h.review.beforeSourceLock = null;
        h.state.withdrawForSource('source-old', h.clock.iso());
      };

      const accepted = await h.accept.accept(h.ctx(), {
        target: { kind: 'proposal', proposal },
        approvalId,
      });

      expect(accepted.ok).toBe(true);
      const live = [...h.state.evidence.values()]
        .flat()
        .filter((row) => row.sourceId === 'source-old' && row.withdrawnAt === null);
      expect(live).toEqual([]);
    });

    it('withdraws the copy as well when the source is withdrawn right after the copy-forward', async () => {
      const h = buildKnowledgeHarness();
      const { unit } = seedEvidencedUnit(h);
      await stageProposals(h, [updateProposal(testUuid(1), unit, 1, 'updated')]);
      const before = [...h.state.evidence.values()]
        .flat()
        .filter((row) => row.sourceId === 'source-old');
      expect(before).toHaveLength(2);

      h.state.withdrawForSource('source-old', h.clock.iso());

      const live = [...h.state.evidence.values()]
        .flat()
        .filter((row) => row.sourceId === 'source-old' && row.withdrawnAt === null);
      expect(live).toEqual([]);
    });

    it('leaves withdrawn evidence out of a restoring revision', async () => {
      const h = buildKnowledgeHarness();
      const { unit } = seedEvidencedUnit(h);
      const staged = await stageProposals(h, [updateProposal(testUuid(1), unit, 1, 'updated')]);
      await publishChangeset(h, staged.changesetId);
      h.state.withdrawForSource('source-old', h.clock.iso());

      value(await h.changesetService.revert(h.ctx(), staged.changesetId));

      const restoring = h.units.allRevisions(unit.id).find((row) => row.rev === 3);
      expect(evidenceOf(h, restoring?.id ?? '')).toEqual([]);
    });
  });

  describe('blocked deprecation', () => {
    it('keeps the unit accepted while the changeset is blocked and deprecates it once published', async () => {
      const h = buildKnowledgeHarness();
      const unit = seedUnit(h, 101, 'acme/rules/retiring');
      const deprecate = buildProposal({
        id: testUuid(1),
        op: 'DEPRECATE',
        targetKey: unit.key,
        targetUnitId: unit.id,
        baseRev: 1,
        payload: unitPayload(),
      });
      const blocked = await stageProposals(h, [deprecate]);
      h.probes.setReport(leakingProbeReport());
      value(await h.changesetService.gate(h.ctx(), blocked.changesetId));
      const stored = h.state.units.get(unit.id);

      expect(h.state.visibleRevisionOf(unit.id)?.unitStatus).toBe('accepted');
      expect(stored === undefined ? null : h.state.projectUnit(stored).status).toBe('accepted');

      const abandoned = await h.changesetService.abandon(h.ctx(), {
        changesetId: blocked.changesetId,
        reason: 'blocked by the gate',
      });
      expect(abandoned.ok).toBe(true);
      h.probes.setReport(passingProbeReport());
      const retry = await stageProposals(h, [
        buildProposal({
          id: testUuid(2),
          op: 'DEPRECATE',
          targetKey: unit.key,
          targetUnitId: unit.id,
          baseRev: 1,
          payload: unitPayload(),
        }),
      ]);
      await publishChangeset(h, retry.changesetId);

      expect(h.state.visibleRevisionOf(unit.id)?.unitStatus).toBe('deprecated');
      expect(h.changesets.syncLog).toEqual([[unit.id]]);
      expect(h.units.updateUnitCalls).toBe(0);
    });
  });

  describe('reverting', () => {
    it('restores the state before a changeset after another one was blocked and numbers the restoring revision after both', async () => {
      const h = buildKnowledgeHarness();
      const unit = seedUnit(h, 101, 'acme/rules/reverted', { statement: 'original text' });
      const blocked = await stageUpdate(h, unit, 'blocked text', 1);
      h.probes.setReport(leakingProbeReport());
      value(await h.changesetService.gate(h.ctx(), blocked.changesetId));
      h.probes.setReport(passingProbeReport());
      const published = await stageUpdate(h, unit, 'published text', 2);
      const watermark = await publishChangeset(h, published.changesetId);
      const publishedRevision = h.state.visibleRevisionOf(unit.id);

      const reverted = value(
        await h.changesetService.revert(h.ctx('maria'), published.changesetId),
      );

      expect(reverted).toEqual({
        restored: [{ unitId: unit.id, rev: 4 }],
        warnings: [],
        unsupportedUnitIds: [],
      });
      const restoring = h.state.visibleRevisionOf(unit.id);
      expect(restoring).toMatchObject({
        rev: 4,
        statement: 'original text',
        changeKind: 'restore',
        parentRevId: publishedRevision?.id,
        restoresChangesetId: published.changesetId,
        actor: 'maria',
        reviewedBy: 'maria',
        reviewStatus: 'accepted',
        unitStatus: 'accepted',
        changesetId: null,
      });
      const row = rowOf(h, published.changesetId);
      expect(row.status).toBe('reverted');
      expect(row.revertWatermark).toBeGreaterThan(watermark);
      expect(rowOf(h, blocked.changesetId).status).toBe('blocked');
      expect(h.state.visibleRevisionOf(unit.id, watermark)?.statement).toBe('published text');
      const types = eventTypes(h);
      expect(types).toContain('changeset.reverted');
      expect(types.filter((type) => type === 'ku.revised')).toHaveLength(2);
    });

    it('refuses to revert when a later published changeset touches the same unit', async () => {
      const h = buildKnowledgeHarness();
      const unit = seedUnit(h, 101, 'acme/rules/later');
      const first = await stageUpdate(h, unit, 'first change', 1);
      await publishChangeset(h, first.changesetId);
      const second = await stageUpdate(h, unit, 'second change', 2);
      await publishChangeset(h, second.changesetId);

      const result = await h.changesetService.revert(h.ctx(), first.changesetId);

      const error = failure(result);
      expect(error.code).toBe('conflict');
      expect(error.details?.['reason']).toBe('later_changes_exist');
      expect(error.details?.['changesetIds']).toEqual([second.changesetId]);
      expect(rowOf(h, first.changesetId).status).toBe('published');
    });

    it('refuses to revert while a staged changeset holds a revision of the unit', async () => {
      const h = buildKnowledgeHarness();
      const unit = seedUnit(h, 101, 'acme/rules/pending');
      const first = await stageUpdate(h, unit, 'first change', 1);
      await publishChangeset(h, first.changesetId);
      await stageUpdate(h, unit, 'second change', 2);

      const result = await h.changesetService.revert(h.ctx(), first.changesetId);

      const error = failure(result);
      expect(error.code).toBe('changeset_pending');
      expect(error.details?.['unitIds']).toEqual([unit.id]);
    });

    it('refuses to revert an unpublished changeset and a machine actor', async () => {
      const h = buildKnowledgeHarness();
      const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/early'), 'changed', 1);

      const unpublished = await h.changesetService.revert(h.ctx(), staged.changesetId);
      await publishChangeset(h, staged.changesetId);
      const machine = await h.changesetService.revert(h.ctx('run:worker'), staged.changesetId);

      expect(failure(unpublished).details?.['reason']).toBe('changeset_not_published');
      expect(failure(machine).code).toBe('forbidden');
    });

    it('restores the effective classification when the reverted changeset had raised it', async () => {
      const h = buildKnowledgeHarness();
      h.state.seedSource({ id: 'source-secret', classification: 'confidential' });
      const unit = seedUnit(h, 101, 'acme/rules/classified');
      const staged = await stageProposals(h, [
        updateProposal(testUuid(1), unit, 1, 'now cites a secret', {
          evidence: [
            {
              sourceId: 'source-secret',
              locator: { section: 'A' },
              quote: 'secret quote',
              stance: 'supports',
            },
          ],
        }),
      ]);
      await publishChangeset(h, staged.changesetId);
      expect(h.state.effective.get(unit.id)).toBe('confidential');

      value(await h.changesetService.revert(h.ctx(), staged.changesetId));

      expect(h.state.effective.get(unit.id)).toBe('internal');
      expect(h.changesets.syncLog).toEqual([[unit.id], [unit.id]]);
    });

    it('turns the revert of an ADD into a deprecated restoring revision', async () => {
      const h = buildKnowledgeHarness();
      const staged = await stageProposals(h, [addProposal(testUuid(1), 'acme/rules/added')]);
      await publishChangeset(h, staged.changesetId);
      const unitId = staged.result.revisions[0]?.unitId ?? '';
      const added = h.state.visibleRevisionOf(unitId);

      const reverted = value(await h.changesetService.revert(h.ctx(), staged.changesetId));

      expect(reverted.restored).toEqual([{ unitId, rev: 2 }]);
      expect(h.state.visibleRevisionOf(unitId)).toMatchObject({
        rev: 2,
        unitStatus: 'deprecated',
        statement: added?.statement,
        parentRevId: added?.id,
        restoresChangesetId: staged.changesetId,
      });
      const revertWatermark = rowOf(h, staged.changesetId).revertWatermark ?? 0;
      expect(h.state.visibleRevisionOf(unitId, revertWatermark)?.unitStatus).toBe('deprecated');
      expect(h.state.visibleRevisionOf(unitId, revertWatermark - 1)?.unitStatus).toBe('accepted');
    });

    it('locks and syncs the units of a revert in ascending id order', async () => {
      const h = buildKnowledgeHarness();
      const high = seedUnit(h, 102, 'acme/rules/high');
      const low = seedUnit(h, 101, 'acme/rules/low');
      const staged = await stageProposals(h, [
        updateProposal(testUuid(1), high, 1, 'high changed'),
        updateProposal(testUuid(2), low, 1, 'low changed'),
      ]);
      await publishChangeset(h, staged.changesetId);
      h.review.resetLockLog();

      value(await h.changesetService.revert(h.ctx(), staged.changesetId));

      expect(h.review.lockLog.filter((entry) => entry.startsWith('unit:'))).toEqual([
        `unit:${low.id}`,
        `unit:${high.id}`,
      ]);
      expect(h.changesets.syncLog.at(-1)).toEqual([low.id, high.id]);
      expect(h.changesets.lockCalls).toBe(2);
    });

    it('keeps the evidence of the restored revision so the effective classification is unchanged', async () => {
      const h = buildKnowledgeHarness();
      h.state.seedSource({ id: 'source-secret', classification: 'confidential' });
      const unit = { id: testUuid(101), key: 'acme/rules/secret' };
      const { revision } = seedAcceptedUnit(h.state, unit);
      h.state.seedEvidence({
        id: 'evidence-secret',
        revisionId: revision.id,
        sourceId: 'source-secret',
        locator: { section: 'A' },
        quote: 'secret quote',
        stance: 'supports',
      });
      const staged = await stageUpdate(h, unit, 'changed', 1);
      await publishChangeset(h, staged.changesetId);
      expect(h.state.effective.get(unit.id)).toBe('confidential');

      value(await h.changesetService.revert(h.ctx(), staged.changesetId));

      const restoring = h.state.visibleRevisionOf(unit.id);
      expect(evidenceOf(h, restoring?.id ?? '').map((row) => row.sourceId)).toEqual([
        'source-secret',
      ]);
      expect(h.state.effective.get(unit.id)).toBe('confidential');
    });

    it('adds a deprecation after a restored revision whose content has no live support', async () => {
      const h = buildKnowledgeHarness();
      const unit = seedUnit(h, 101, 'acme/rules/unsupported', { origin: 'machine' });
      const staged = await stageUpdate(h, unit, 'human rewrite', 1);
      await publishChangeset(h, staged.changesetId);

      const reverted = value(await h.changesetService.revert(h.ctx(), staged.changesetId));

      expect(reverted.warnings).toEqual([RESTORE_DEPRECATED_WARNING]);
      expect(reverted.unsupportedUnitIds).toEqual([unit.id]);
      expect(reverted.restored).toEqual([{ unitId: unit.id, rev: 4 }]);
      expect(h.state.visibleRevisionOf(unit.id)).toMatchObject({
        rev: 4,
        changeKind: 'deprecate',
        unitStatus: 'deprecated',
      });
    });
  });

  describe('raising a classification', () => {
    it('raises the unit classification and records who raised it and why', async () => {
      const h = buildKnowledgeHarness();
      const unit = seedUnit(h, 101, 'acme/rules/raised');

      const raised = await h.changesetService.raiseUnitClassification(h.ctx('maria'), {
        unitId: unit.id,
        classification: 'confidential',
        reason: 'contains customer names',
      });

      expect(value(raised)).toEqual({ effectiveClassification: 'confidential' });
      const event = h.events.events.find((entry) => entry.type === 'unit.classification_raised');
      expect(event).toMatchObject({
        actor: 'maria',
        payload: {
          unitKey: unit.key,
          from: 'internal',
          to: 'confidential',
          reason: 'contains customer names',
        },
      });
    });

    it('takes a unit out of reach of new revisions at once and bumps the visibility epoch', async () => {
      const h = buildKnowledgeHarness();
      const unit = seedUnit(h, 101, 'acme/rules/secret');
      const epoch = h.state.visibilityEpoch;

      const raised = await h.changesetService.raiseUnitClassification(h.ctx(), {
        unitId: unit.id,
        classification: 'restricted',
        reason: 'holds credentials',
      });

      expect(value(raised)).toEqual({ effectiveClassification: 'restricted' });
      expect(h.state.visibilityEpoch).toBeGreaterThan(epoch);
      expect(h.state.effective.get(unit.id)).toBe('restricted');
      expect(h.state.revisions.size).toBe(1);
      const proposal = updateProposal(testUuid(1), unit, 1, 'new text');
      await seedProposal(h, proposal);
      const approvalId = registerAcceptApproval(h.approvals, [proposal]);
      const accepted = await h.accept.accept(h.ctx(), {
        target: { kind: 'proposal', proposal },
        approvalId,
      });
      expect(failure(accepted).code).toBe('forbidden');
      expect(h.approvals.isConsumed(approvalId)).toBe(false);
    });

    it('refuses a machine actor, a blank reason, a missing unit and a lower classification', async () => {
      const h = buildKnowledgeHarness();
      const unit = seedUnit(h, 101, 'acme/rules/guarded');
      const input = { unitId: unit.id, classification: 'confidential' as const, reason: 'why' };

      const machine = await h.changesetService.raiseUnitClassification(h.ctx('run:worker'), input);
      const blank = await h.changesetService.raiseUnitClassification(h.ctx(), {
        ...input,
        reason: ' ',
      });
      const missing = await h.changesetService.raiseUnitClassification(h.ctx(), {
        ...input,
        unitId: testUuid(999),
      });
      const lower = await h.changesetService.raiseUnitClassification(h.ctx(), {
        ...input,
        classification: 'public',
      });

      expect(failure(machine).code).toBe('forbidden');
      expect(failure(blank).code).toBe('validation_failed');
      expect(failure(missing).code).toBe('not_found');
      expect(failure(lower).code).toBe('precondition_failed');
      expect(eventTypes(h)).not.toContain('unit.classification_raised');
    });
  });

  describe('mirroring published changesets', () => {
    it('catches the mirror up in watermark order and advances the written position', async () => {
      const h = buildKnowledgeHarness();
      const first = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/a'), 'a changed', 1);
      const second = await stageUpdate(h, seedUnit(h, 102, 'acme/rules/b'), 'b changed', 2);
      await publishChangeset(h, first.changesetId);
      await publishChangeset(h, second.changesetId);
      expect(h.mirrorPort.commitCalls).toHaveLength(0);

      const outcome = value(await h.changesetService.mirrorPending(h.ctx(), 10));

      expect(outcome).toEqual({ written: 2, failed: 0, writtenWatermark: 2, currentWatermark: 2 });
      expect(h.mirrorPort.commitCalls.map((call) => call.meta.watermark)).toEqual([1, 2]);
      expect(h.mirrorPort.commitCalls[0]?.meta.unitKeys).toEqual(['acme/rules/a']);
    });

    it('publishes even when the mirror is down and writes the backlog on the next pass', async () => {
      const h = buildKnowledgeHarness();
      const first = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/a'), 'a changed', 1);
      const second = await stageUpdate(h, seedUnit(h, 102, 'acme/rules/b'), 'b changed', 2);
      h.mirrorPort.setFailNextCommit(true);

      const firstMark = await publishChangeset(h, first.changesetId);
      const secondMark = await publishChangeset(h, second.changesetId);
      const failed = value(await h.changesetService.mirrorPending(h.ctx(), 10));
      const caughtUp = value(await h.changesetService.mirrorPending(h.ctx(), 10));

      expect([firstMark, secondMark]).toEqual([1, 2]);
      expect(failed).toEqual({ written: 0, failed: 1, writtenWatermark: 0, currentWatermark: 2 });
      expect(caughtUp).toEqual({ written: 2, failed: 0, writtenWatermark: 2, currentWatermark: 2 });
    });

    it('mirrors the restoring revisions of a revert under the revert watermark', async () => {
      const h = buildKnowledgeHarness();
      const unit = seedUnit(h, 101, 'acme/rules/a');
      const staged = await stageUpdate(h, unit, 'a changed', 1);
      await publishChangeset(h, staged.changesetId);
      value(await h.changesetService.mirrorPending(h.ctx(), 10));
      value(await h.changesetService.revert(h.ctx(), staged.changesetId));

      const outcome = value(await h.changesetService.mirrorPending(h.ctx(), 10));

      expect(outcome).toMatchObject({ written: 1, failed: 0, writtenWatermark: 2 });
      const last = h.mirrorPort.commitCalls.at(-1);
      expect(last?.meta.watermark).toBe(rowOf(h, staged.changesetId).revertWatermark);
    });

    it('reports the current watermark', async () => {
      const h = buildKnowledgeHarness();
      const staged = await stageUpdate(h, seedUnit(h, 101, 'acme/rules/a'), 'a changed', 1);
      expect(value(await h.changesetService.currentWatermark(h.ctx()))).toBe(0);

      await publishChangeset(h, staged.changesetId);

      expect(value(await h.changesetService.currentWatermark(h.ctx()))).toBe(1);
    });
  });
});
