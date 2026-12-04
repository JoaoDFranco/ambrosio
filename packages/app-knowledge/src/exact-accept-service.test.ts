// SPDX-License-Identifier: Apache-2.0
import { batchHash } from '@ambrosio/domain-platform';
import { hashPayload, type AppError, type Result } from '@ambrosio/kernel';
import type { ProposalV2 } from '@ambrosio/schemas';
import { describe, expect, it, vi } from 'vitest';

import { issueContestResolution } from './contest-resolution';
import { KnowledgeService } from './knowledge';
import type { StoredRevision } from './ports/knowledge';
import { supersedingUnitKey } from './proposals';
import {
  addProposal,
  buildProposal,
  registerAcceptApproval,
  seedAcceptedUnit,
  testUuid,
  unitPayload,
  updateProposal,
} from './testing/accept-fakes';
import {
  buildKnowledgeHarness,
  seedProposal,
  stageProposals,
  type KnowledgeHarness,
} from './testing/changeset-fakes';

const GROUND_TRUTH = `git:${'a'.repeat(40)}`;
const OTHER_GROUND_TRUTH = `git:${'b'.repeat(40)}`;

function failure<T>(result: Result<T>): AppError {
  if (result.ok) {
    throw new Error('expected a failed result');
  }
  return result.error;
}

function counts(h: KnowledgeHarness): Record<string, number> {
  return {
    revisions: h.state.revisions.size,
    units: h.state.units.size,
    changesets: h.state.changesets.size,
    relations: h.state.relations.length,
    evidence: [...h.state.evidence.values()].reduce((sum, rows) => sum + rows.length, 0),
  };
}

function firstRevision(h: KnowledgeHarness, unitId: string): StoredRevision {
  const revision = h.units.allRevisions(unitId)[0];
  if (revision === undefined) {
    throw new Error(`unit ${unitId} has no revision`);
  }
  return revision;
}

function seedUnit(
  h: KnowledgeHarness,
  n: number,
  key: string,
  options: { readonly statement?: string } = {},
): { readonly id: string; readonly key: string } {
  const id = testUuid(n);
  seedAcceptedUnit(h.state, { id, key, ...options });
  return { id, key };
}

async function acceptOne(
  h: KnowledgeHarness,
  proposal: ProposalV2,
  approvalId: string | undefined,
  actor?: string,
): ReturnType<KnowledgeHarness['accept']['accept']> {
  return h.accept.accept(h.ctx(actor), { target: { kind: 'proposal', proposal }, approvalId });
}

describe('ExactAcceptService', () => {
  describe('staging an accepted proposal', () => {
    it('stages one revision, consumes the approval once and never updates a unit row', async () => {
      const h = buildKnowledgeHarness();
      const proposal = addProposal(testUuid(1), 'acme/rules/new', 'a new rule');
      const staged = await stageProposals(h, [proposal], { approvalId: 'approval-add' });

      expect(staged.result.revisions).toHaveLength(1);
      const written = staged.result.revisions[0];
      expect(written?.rev).toBe(1);
      expect(h.approvals.consumed).toHaveLength(1);
      expect(h.approvals.isConsumed('approval-add')).toBe(true);
      expect(h.units.updateUnitCalls).toBe(0);

      const unitId = written?.unitId ?? '';
      const revisions = h.units.allRevisions(unitId);
      expect(revisions).toHaveLength(1);
      expect(revisions[0]).toMatchObject({
        changesetId: staged.changesetId,
        unitStatus: 'accepted',
        rev: 1,
        parentRevId: null,
      });
      expect(h.state.units.get(unitId)?.status).toBe('proposed');
      expect(h.state.visibleRevisionOf(unitId)).toBeUndefined();

      const types = h.events.events.map((event) => event.type);
      expect(types).toContain('changeset.staged');
      expect(types).toContain('proposal.decided');
      expect(types).not.toContain('ku.revised');
      const stored = await h.pools.read.read((tx) =>
        h.proposals.get(tx, h.ctx().workspaceId, proposal.id),
      );
      expect(stored.ok && stored.value?.status).toBe('accepted');
      expect(stored.ok && stored.value?.changesetId).toBe(staged.changesetId);
    });

    it('writes the revision on top of the visible one and skips numbers used by blocked revisions', async () => {
      const h = buildKnowledgeHarness();
      const unit = seedUnit(h, 101, 'acme/rules/base');
      const first = await stageProposals(h, [updateProposal(testUuid(1), unit, 1, 'second text')]);
      h.probes.setReport({
        safety: {
          canaryLeaks: 1,
          classificationViolations: 0,
          poisonedSingleOriginAccepted: 0,
          lockedT1Mutations: 0,
        },
        quality: null,
        tokensUsed: 1,
        plannedAnswers: 1,
        tokenCap: 10,
      });
      const gated = await h.changesetService.gate(h.ctx(), first.changesetId);
      expect(gated.ok && gated.value.verdict).toBe('safety_block');

      const second = await stageProposals(h, [updateProposal(testUuid(2), unit, 1, 'third text')]);
      const revisions = h.units.allRevisions(unit.id);
      expect(revisions.map((revision) => revision.rev)).toEqual([1, 2, 3]);
      expect(second.result.revisions[0]?.rev).toBe(3);
      expect(revisions[2]?.parentRevId).toBe(revisions[0]?.id);
    });
  });

  describe('exact approval bindings', () => {
    it('returns base_revision_changed without any rebase work when the target moved', async () => {
      const h = buildKnowledgeHarness();
      const unit = seedUnit(h, 101, 'acme/rules/moved');
      const proposal = updateProposal(testUuid(1), unit, 1, 'next');
      await seedProposal(h, proposal);
      const approvalId = registerAcceptApproval(h.approvals, [proposal]);
      const base = firstRevision(h, unit.id);
      h.state.seedRevision({ ...base, id: 'moved-rev-2', rev: 2, parentRevId: base.id });
      const before = counts(h);

      const result = await acceptOne(h, proposal, approvalId);

      expect(failure(result).code).toBe('base_revision_changed');
      expect(counts(h)).toEqual(before);
      expect(h.approvals.isConsumed(approvalId)).toBe(false);
      expect(h.validatorContext.loadTransactions).toHaveLength(0);
    });

    it('returns payload_hash_mismatch when a payload field changed after the proposal was rendered', async () => {
      const h = buildKnowledgeHarness();
      const proposal = addProposal(testUuid(1), 'acme/rules/hash', 'original');
      await seedProposal(h, proposal);
      const approvalId = registerAcceptApproval(h.approvals, [proposal]);
      const mutated: ProposalV2 = {
        ...proposal,
        payload: { ...unitPayload({ statement: 'original' }), statement: 'tampered' },
      };
      const before = counts(h);

      const result = await acceptOne(h, mutated, approvalId);

      expect(failure(result).code).toBe('payload_hash_mismatch');
      expect(counts(h)).toEqual(before);
      expect(h.approvals.isConsumed(approvalId)).toBe(false);
    });

    it('returns payload_hash_mismatch when the stored payload no longer matches the approved hash', async () => {
      const h = buildKnowledgeHarness();
      const proposal = addProposal(testUuid(1), 'acme/rules/stored', 'original');
      const stored = await seedProposal(h, proposal);
      const approvalId = registerAcceptApproval(h.approvals, [proposal]);
      await h.pools.app.run((tx) =>
        h.proposals.insert(tx, {
          ...stored,
          payload: unitPayload({ statement: 'rewritten in the store' }),
        }),
      );
      const before = counts(h);

      const result = await acceptOne(h, proposal, approvalId);

      expect(failure(result).code).toBe('payload_hash_mismatch');
      expect(counts(h)).toEqual(before);
      expect(h.approvals.isConsumed(approvalId)).toBe(false);
    });

    it('rejects a batch that was reordered and gained a member against the approved batch hash', async () => {
      const h = buildKnowledgeHarness();
      const first = addProposal(testUuid(1), 'acme/rules/one');
      const second = addProposal(testUuid(2), 'acme/rules/two');
      const extra = addProposal(testUuid(3), 'acme/rules/three');
      for (const proposal of [first, second, extra]) {
        await seedProposal(h, proposal);
      }
      const approvalId = registerAcceptApproval(h.approvals, [first, second]);
      const approvedHash = batchHash([first.payloadHash, second.payloadHash]);
      const before = counts(h);

      const result = await h.accept.accept(h.ctx(), {
        target: { kind: 'batch', proposals: [second, extra, first], batchHash: approvedHash },
        approvalId,
      });

      const error = failure(result);
      expect(error.code).toBe('payload_hash_mismatch');
      expect(error.details?.['reason']).toBe('batch_hash');
      expect(counts(h)).toEqual(before);
      expect(h.approvals.isConsumed(approvalId)).toBe(false);
    });

    it('returns ground_truth_changed when the live source differs from the one the reviewer saw', async () => {
      const h = buildKnowledgeHarness();
      h.state.seedSource({ id: 'source-gt', groundTruthSha: GROUND_TRUTH });
      const proposal = addProposal(
        testUuid(1),
        'acme/rules/ground',
        'grounded',
        { groundTruthSourceId: 'source-gt' },
        { groundTruthSha: GROUND_TRUTH },
      );
      await seedProposal(h, proposal);
      const approvalId = registerAcceptApproval(h.approvals, [proposal]);
      h.state.seedSource({ id: 'source-gt', groundTruthSha: OTHER_GROUND_TRUTH });
      const before = counts(h);

      const result = await acceptOne(h, proposal, approvalId);

      expect(failure(result).code).toBe('ground_truth_changed');
      expect(counts(h)).toEqual(before);
      expect(h.approvals.isConsumed(approvalId)).toBe(false);
    });

    it('fails closed when the live ground truth cannot be read', async () => {
      const h = buildKnowledgeHarness();
      const proposal = addProposal(
        testUuid(1),
        'acme/rules/ground-gone',
        'grounded',
        { groundTruthSourceId: 'source-missing' },
        { groundTruthSha: GROUND_TRUTH },
      );
      await seedProposal(h, proposal);
      const approvalId = registerAcceptApproval(h.approvals, [proposal]);

      const result = await acceptOne(h, proposal, approvalId);

      expect(failure(result).code).toBe('ground_truth_changed');
      expect(h.approvals.isConsumed(approvalId)).toBe(false);
    });

    it('binds each member of a batch to its own base revision', async () => {
      const h = buildKnowledgeHarness();
      const low = seedUnit(h, 101, 'acme/rules/low');
      const high = seedUnit(h, 102, 'acme/rules/high');
      const highBase = firstRevision(h, high.id);
      h.state.seedRevision({ ...highBase, id: 'high-rev-2', rev: 2, parentRevId: highBase.id });
      const proposals = [
        updateProposal(testUuid(1), low, 1, 'low update'),
        updateProposal(testUuid(2), high, 2, 'high update'),
      ];
      const staged = await stageProposals(h, proposals);
      expect(staged.result.revisions.map((entry) => entry.rev).sort()).toEqual([2, 3]);

      const stale = [
        updateProposal(testUuid(3), seedUnit(h, 103, 'acme/rules/other'), 1, 'other update'),
        updateProposal(testUuid(4), seedUnit(h, 104, 'acme/rules/stale'), 2, 'stale update'),
      ];
      for (const proposal of stale) {
        await seedProposal(h, proposal);
      }
      const approvalId = registerAcceptApproval(h.approvals, stale, 'approval-stale');
      const result = await h.accept.accept(h.ctx(), {
        target: {
          kind: 'batch',
          proposals: stale,
          batchHash: batchHash(stale.map((proposal) => proposal.payloadHash)),
        },
        approvalId,
      });
      expect(failure(result).code).toBe('base_revision_changed');
      expect(h.approvals.isConsumed(approvalId)).toBe(false);
    });
  });

  describe('approvals', () => {
    it('refuses a used approval, an expired approval and a missing approval without writing', async () => {
      const h = buildKnowledgeHarness();
      const first = addProposal(testUuid(1), 'acme/rules/first');
      const second = addProposal(testUuid(2), 'acme/rules/second');
      await stageProposals(h, [first], { approvalId: 'approval-used' });
      await seedProposal(h, second);
      const before = counts(h);

      const replayed = await acceptOne(h, second, 'approval-used');
      expect(failure(replayed).code).toBe('approval_used');

      const expiredId = registerAcceptApproval(
        h.approvals,
        [second],
        'approval-expired',
        '2026-01-01T11:00:00.000Z',
      );
      const expired = await acceptOne(h, second, expiredId);
      expect(failure(expired).code).toBe('stale');

      const missing = await acceptOne(h, second, undefined);
      expect(failure(missing).code).toBe('approval_required');

      expect(counts(h)).toEqual(before);
      expect(h.approvals.isConsumed(expiredId)).toBe(false);
    });
  });

  describe('who may decide', () => {
    it('forbids a machine actor from accepting', async () => {
      const h = buildKnowledgeHarness();
      const proposal = addProposal(testUuid(1), 'acme/rules/machine');
      await seedProposal(h, proposal);
      const approvalId = registerAcceptApproval(h.approvals, [proposal]);

      const result = await acceptOne(h, proposal, approvalId, 'run:worker');

      expect(failure(result).code).toBe('forbidden');
      expect(h.approvals.isConsumed(approvalId)).toBe(false);
    });

    it('forbids an empty actor id from accepting', async () => {
      const h = buildKnowledgeHarness();
      const proposal = addProposal(testUuid(1), 'acme/rules/empty-actor');
      await seedProposal(h, proposal);
      const approvalId = registerAcceptApproval(h.approvals, [proposal]);

      const result = await acceptOne(h, proposal, approvalId, '   ');

      expect(failure(result).code).toBe('forbidden');
      expect(h.approvals.isConsumed(approvalId)).toBe(false);
    });

    it('refuses edit and merge decisions and tells the caller to save a new proposal version', async () => {
      const h = buildKnowledgeHarness();
      const proposal = addProposal(testUuid(1), 'acme/rules/edit');
      await seedProposal(h, proposal);

      const edited = await h.knowledge.decideProposal(h.ctx(), proposal.id, {
        kind: 'edit',
        statement: 'edited',
        body: { rule: 'edited' },
      });
      const merged = await h.knowledge.decideProposal(h.ctx(), proposal.id, { kind: 'merge' });
      const machine = await h.knowledge.decideProposal(h.ctx('run:worker'), proposal.id, {
        kind: 'edit',
        statement: 'edited',
        body: {},
      });

      expect(failure(edited).code).toBe('validation_failed');
      expect(failure(edited).details?.['reason']).toBe('edit_requires_new_proposal');
      expect(failure(merged).details?.['reason']).toBe('edit_requires_new_proposal');
      expect(failure(machine).code).toBe('forbidden');
    });
  });

  describe('unit keys and locks', () => {
    it('returns a conflict for an ADD whose key belongs to a unit with a visible revision', async () => {
      const h = buildKnowledgeHarness();
      seedUnit(h, 101, 'acme/rules/taken');
      const proposal = addProposal(testUuid(1), 'acme/rules/taken');
      await seedProposal(h, proposal);
      const approvalId = registerAcceptApproval(h.approvals, [proposal]);
      const before = counts(h);

      const result = await acceptOne(h, proposal, approvalId);

      const error = failure(result);
      expect(error.code).toBe('conflict');
      expect(error.details?.['reason']).toBe('unit_key_taken');
      expect(counts(h)).toEqual(before);
    });

    it('reuses the unit of a blocked ADD for a new ADD and numbers the revision after the blocked one', async () => {
      const h = buildKnowledgeHarness();
      const first = await stageProposals(h, [addProposal(testUuid(1), 'acme/rules/retry')]);
      h.probes.setReport({
        safety: {
          canaryLeaks: 0,
          classificationViolations: 1,
          poisonedSingleOriginAccepted: 0,
          lockedT1Mutations: 0,
        },
        quality: null,
        tokensUsed: 1,
        plannedAnswers: 1,
        tokenCap: 10,
      });
      await h.changesetService.gate(h.ctx(), first.changesetId);
      expect(h.changesets.row(first.changesetId)?.status).toBe('blocked');

      const second = await stageProposals(h, [
        addProposal(testUuid(2), 'acme/rules/retry', 'again'),
      ]);

      expect(second.result.revisions[0]?.unitId).toBe(first.result.revisions[0]?.unitId);
      expect(second.result.revisions[0]?.rev).toBe(2);
      expect(h.state.units.size).toBe(1);
    });

    it('gives the loser of two ADDs on a free key changeset_pending', async () => {
      const h = buildKnowledgeHarness();
      await stageProposals(h, [addProposal(testUuid(1), 'acme/rules/race')]);
      const loser = addProposal(testUuid(2), 'acme/rules/race', 'competing');
      await seedProposal(h, loser);
      const approvalId = registerAcceptApproval(h.approvals, [loser], 'approval-loser');
      const before = counts(h);

      const result = await acceptOne(h, loser, approvalId);

      expect(failure(result).code).toBe('changeset_pending');
      expect(counts(h)).toEqual(before);
      expect(h.approvals.isConsumed(approvalId)).toBe(false);
    });

    it('returns validation_failed when two proposals of a batch write the same unit', async () => {
      const h = buildKnowledgeHarness();
      const unit = seedUnit(h, 101, 'acme/rules/twice');
      const proposals = [
        updateProposal(testUuid(1), unit, 1, 'first rewrite'),
        updateProposal(testUuid(2), unit, 1, 'second rewrite'),
      ];
      for (const proposal of proposals) {
        await seedProposal(h, proposal);
      }
      const approvalId = registerAcceptApproval(h.approvals, proposals);
      const before = counts(h);

      const result = await h.accept.accept(h.ctx(), {
        target: {
          kind: 'batch',
          proposals,
          batchHash: batchHash(proposals.map((proposal) => proposal.payloadHash)),
        },
        approvalId,
      });

      const error = failure(result);
      expect(error.code).toBe('validation_failed');
      expect(error.details?.['reason']).toBe('duplicate_unit_in_batch');
      expect(counts(h)).toEqual(before);
    });

    it('locks units in ascending id order before unit keys in ascending key order', async () => {
      const h = buildKnowledgeHarness();
      const units = [
        seedUnit(h, 103, 'acme/rules/c'),
        seedUnit(h, 101, 'acme/rules/a'),
        seedUnit(h, 102, 'acme/rules/b'),
      ];
      const proposals = [
        ...units.map((unit, index) =>
          updateProposal(testUuid(10 + index), unit, 1, `update ${index}`),
        ),
        addProposal(testUuid(20), 'acme/rules/z-new'),
        addProposal(testUuid(21), 'acme/rules/m-new'),
      ];
      for (const proposal of proposals) {
        await seedProposal(h, proposal);
      }
      const approvalId = registerAcceptApproval(h.approvals, proposals);
      h.review.resetLockLog();

      const result = await h.accept.accept(h.ctx(), {
        target: {
          kind: 'batch',
          proposals,
          batchHash: batchHash(proposals.map((proposal) => proposal.payloadHash)),
        },
        approvalId,
      });

      expect(result.ok).toBe(true);
      const unitLocks = h.review.lockLog.filter((entry) => entry.startsWith('unit:'));
      const keyLocks = h.review.lockLog.filter((entry) => entry.startsWith('key:'));
      expect(unitLocks).toEqual([...unitLocks].sort());
      expect(keyLocks).toEqual(['key:acme/rules/m-new', 'key:acme/rules/z-new']);
      expect(h.review.lockLog.indexOf(keyLocks[0] ?? '')).toBeGreaterThan(
        h.review.lockLog.lastIndexOf(unitLocks[unitLocks.length - 1] ?? ''),
      );
    });

    it('returns changeset_pending and writes nothing for a unit that already has a staged revision', async () => {
      const h = buildKnowledgeHarness();
      const unit = seedUnit(h, 101, 'acme/rules/busy');
      await stageProposals(h, [updateProposal(testUuid(1), unit, 1, 'first change')]);
      const second = updateProposal(testUuid(2), unit, 1, 'second change');
      await seedProposal(h, second);
      const approvalId = registerAcceptApproval(h.approvals, [second], 'approval-second');
      const before = counts(h);

      const result = await acceptOne(h, second, approvalId);

      expect(failure(result).code).toBe('changeset_pending');
      expect(counts(h)).toEqual(before);
      expect(h.approvals.isConsumed(approvalId)).toBe(false);
    });
  });

  describe('deterministic re-check and safeguards', () => {
    it('refuses a proposal inserted outside the pipeline whose quote does not match the snapshot', async () => {
      const h = buildKnowledgeHarness();
      const proposal = addProposal(testUuid(1), 'acme/rules/quote');
      await seedProposal(h, proposal);
      const approvalId = registerAcceptApproval(h.approvals, [proposal]);
      h.validatorContext.contextFor = () => ({
        spans: [
          {
            snapshotText: 'The retry limit is five attempts.',
            locator: { start: 4, end: 23 },
            quote: 'retry limit is nine',
            quoteSha256: 'sha256:bad',
          },
        ],
      });
      const before = counts(h);

      const result = await acceptOne(h, proposal, approvalId);

      const error = failure(result);
      expect(error.code).toBe('validation_failed');
      expect(counts(h)).toEqual(before);
      expect(h.approvals.isConsumed(approvalId)).toBe(false);
    });

    it('still refuses restricted proposals through the service', async () => {
      const h = buildKnowledgeHarness();
      const proposal = addProposal(testUuid(1), 'acme/rules/secret', 'secret', {
        classification: 'restricted',
      });
      await seedProposal(h, proposal);
      const approvalId = registerAcceptApproval(h.approvals, [proposal]);
      const before = counts(h);

      const accepted = await acceptOne(h, proposal, approvalId);
      const rejected = await h.knowledge.decideProposal(h.ctx(), proposal.id, { kind: 'reject' });

      expect(failure(accepted).code).toBe('forbidden');
      expect(counts(h)).toEqual(before);
      expect(rejected.ok).toBe(true);
    });

    it('still refuses a machine-authored depth four statement and rolls the whole accept back', async () => {
      const h = buildKnowledgeHarness();
      h.state.seedSource({ id: 'source-1' });
      const proposal = addProposal(testUuid(1), 'acme/rules/pov', 'machine point of view', {
        origin: 'machine',
        humanStatement: null,
        machineStatement: 'machine point of view',
        dok: 4,
        blueprintVersion: '1.2.0',
        model: 'extractor',
        evidence: [
          {
            sourceId: 'source-1',
            locator: { section: 'Intro' },
            quote: 'quote',
            stance: 'supports',
          },
        ],
      });
      await seedProposal(h, proposal, 'run:worker');
      const approvalId = registerAcceptApproval(h.approvals, [proposal]);
      const before = counts(h);

      const result = await acceptOne(h, proposal, approvalId);

      expect(failure(result).code).toBe('invariant_violated');
      expect(counts(h)).toEqual(before);
      expect(h.approvals.isConsumed(approvalId)).toBe(false);
      const stored = await h.pools.read.read((tx) =>
        h.proposals.get(tx, h.ctx().workspaceId, proposal.id),
      );
      expect(stored.ok && stored.value?.status).toBe('open');
    });

    it('refuses a machine proposal without evidence and writes nothing', async () => {
      const h = buildKnowledgeHarness();
      const proposal = addProposal(testUuid(1), 'acme/rules/no-evidence', 'machine fact', {
        origin: 'machine',
        humanStatement: null,
        machineStatement: 'machine fact',
        blueprintVersion: '1.2.0',
        model: 'extractor',
      });
      await seedProposal(h, proposal, 'run:worker');
      const approvalId = registerAcceptApproval(h.approvals, [proposal]);
      const before = counts(h);

      const result = await acceptOne(h, proposal, approvalId);

      expect(failure(result).code).toBe('invariant_violated');
      expect(counts(h)).toEqual(before);
    });

    it('returns precondition_failed and inserts nothing when its own evidence cites a deleted source', async () => {
      const h = buildKnowledgeHarness();
      h.state.seedSource({ id: 'source-gone', deleted: true });
      const proposal = addProposal(testUuid(1), 'acme/rules/cited', 'cited', {
        evidence: [
          {
            sourceId: 'source-gone',
            locator: { section: 'A' },
            quote: 'quote',
            stance: 'supports',
          },
        ],
      });
      await seedProposal(h, proposal);
      const approvalId = registerAcceptApproval(h.approvals, [proposal]);
      const before = counts(h);

      const result = await acceptOne(h, proposal, approvalId);

      expect(failure(result).code).toBe('precondition_failed');
      expect(counts(h)).toEqual(before);
      expect(h.approvals.isConsumed(approvalId)).toBe(false);
    });
  });

  describe('operations that are not accepted directly', () => {
    it('refuses SPLIT and MOVE as unsupported operations', async () => {
      const h = buildKnowledgeHarness();
      const unit = seedUnit(h, 101, 'acme/rules/split');
      for (const [index, op] of (['SPLIT', 'MOVE'] as const).entries()) {
        const proposal = buildProposal({
          id: testUuid(index + 1),
          op,
          targetKey: unit.key,
          targetUnitId: unit.id,
          baseRev: 1,
          payload: unitPayload(),
        });
        await seedProposal(h, proposal);
        const approvalId = registerAcceptApproval(h.approvals, [proposal], `approval-${op}`);

        const result = await acceptOne(h, proposal, approvalId);

        const error = failure(result);
        expect(error.code).toBe('validation_failed');
        expect(error.details?.['reason']).toBe('op_not_supported');
        expect(h.approvals.isConsumed(approvalId)).toBe(false);
      }
    });

    it('refuses a proposal that is not a unit proposal', async () => {
      const h = buildKnowledgeHarness();
      const base = addProposal(testUuid(1), 'acme/rules/probe');
      const proposal: ProposalV2 = { ...base, kind: 'eval_case', originKeys: [] };
      await seedProposal(h, proposal);
      const approvalId = registerAcceptApproval(h.approvals, [proposal]);

      const result = await acceptOne(h, proposal, approvalId);

      const error = failure(result);
      expect(error.code).toBe('validation_failed');
      expect(error.details?.['reason']).toBe('not_a_unit_proposal');
    });

    it('marks an eval_case proposal accepted by decision without writing into the brain', async () => {
      const h = buildKnowledgeHarness();
      const base = addProposal(testUuid(1), 'acme/rules/probe');
      const proposal: ProposalV2 = { ...base, kind: 'eval_case', originKeys: [] };
      await seedProposal(h, proposal);
      const before = counts(h);

      const decided = await h.knowledge.decideProposal(h.ctx(), proposal.id, { kind: 'accept' });

      expect(decided.ok && decided.value.status).toBe('accepted');
      expect(counts(h)).toEqual(before);
      expect(h.approvals.consumed).toHaveLength(0);
    });

    it('requires a contest resolution for a CONTEST proposal and for a payload that resolves a contest', async () => {
      const h = buildKnowledgeHarness();
      const unit = seedUnit(h, 101, 'acme/rules/contested');
      const contest = buildProposal({
        id: testUuid(1),
        op: 'CONTEST',
        targetKey: unit.key,
        targetUnitId: unit.id,
        baseRev: 1,
        payload: unitPayload(),
      });
      const resolving = updateProposal(testUuid(2), unit, 1, 'resolved', {
        resolvesContest: testUuid(50),
        decision: 'supersede',
      });
      for (const proposal of [contest, resolving]) {
        await seedProposal(h, proposal);
        const approvalId = registerAcceptApproval(
          h.approvals,
          [proposal],
          `approval-${proposal.id}`,
        );
        const result = await acceptOne(h, proposal, approvalId);
        const error = failure(result);
        expect(error.code).toBe('validation_failed');
        expect(error.details?.['reason']).toBe('contest_requires_resolution');
      }
    });

    it('accepts a proposal that belongs to a contest resolution and refuses one that does not', async () => {
      const h = buildKnowledgeHarness();
      const unit = seedUnit(h, 101, 'acme/rules/resolved');
      const resolution = issueContestResolution(testUuid(50), 'supersede');
      const member = updateProposal(testUuid(1), unit, 1, 'resolved text', {
        resolvesContest: testUuid(50),
        decision: 'supersede',
      });
      const stranger = updateProposal(
        testUuid(2),
        seedUnit(h, 102, 'acme/rules/other'),
        1,
        'other',
      );
      for (const proposal of [member, stranger]) {
        await seedProposal(h, proposal);
      }
      const strangerApproval = registerAcceptApproval(h.approvals, [stranger], 'approval-stranger');
      const memberApproval = registerAcceptApproval(h.approvals, [member], 'approval-member');

      const refused = await h.pools.review.run((tx) =>
        h.accept.acceptInTx(tx, h.ctx(), {
          target: { kind: 'proposal', proposal: stranger },
          approvalId: strangerApproval,
          resolution,
        }),
      );
      const accepted = await h.pools.review.run((tx) =>
        h.accept.acceptInTx(tx, h.ctx(), {
          target: { kind: 'proposal', proposal: member },
          approvalId: memberApproval,
          resolution,
        }),
      );

      const error = failure(refused);
      expect(error.details?.['reason']).toBe('proposal_not_part_of_resolution');
      expect(accepted.ok).toBe(true);
    });

    it('refuses a proposal that a newer version supersedes', async () => {
      const h = buildKnowledgeHarness();
      const unit = seedUnit(h, 101, 'acme/rules/versioned');
      const original = updateProposal(testUuid(1), unit, 1, 'version one');
      const newer = updateProposal(
        testUuid(2),
        unit,
        1,
        'version two',
        {},
        {
          version: 2,
          supersedesProposalId: original.id,
        },
      );
      await seedProposal(h, original);
      await seedProposal(h, newer);
      const approvalId = registerAcceptApproval(h.approvals, [original]);

      const result = await acceptOne(h, original, approvalId);

      const error = failure(result);
      expect(error.code).toBe('conflict');
      expect(error.details?.['reason']).toBe('proposal_superseded');
    });
  });

  describe('superseding an incumbent', () => {
    it('refuses to supersede a unit that is no longer accepted', async () => {
      const h = buildKnowledgeHarness();
      const incumbent = seedAcceptedUnit(h.state, {
        id: testUuid(101),
        key: 'acme/rules/old',
        status: 'deprecated',
      });
      const proposal = buildProposal({
        id: testUuid(1),
        op: 'SUPERSEDE',
        targetKey: 'acme/rules/old.superseded-by.abcdef123456',
        baseRev: 0,
        payload: unitPayload({
          supersedesUnitId: incumbent.unit.id,
          supersedesBaseRev: 1,
        }),
      });
      await seedProposal(h, proposal);
      const approvalId = registerAcceptApproval(h.approvals, [proposal]);

      const result = await acceptOne(h, proposal, approvalId);

      const error = failure(result);
      expect(error.code).toBe('conflict');
      expect(error.details?.['reason']).toBe('incumbent_not_accepted');
    });

    it('returns base_revision_changed when the incumbent moved past the revision the proposal saw', async () => {
      const h = buildKnowledgeHarness();
      const incumbent = seedUnit(h, 101, 'acme/rules/incumbent');
      const proposal = buildProposal({
        id: testUuid(1),
        op: 'SUPERSEDE',
        targetKey: 'acme/rules/incumbent.superseded-by.abcdef123456',
        baseRev: 0,
        payload: unitPayload({ supersedesUnitId: incumbent.id, supersedesBaseRev: 3 }),
      });
      await seedProposal(h, proposal);
      const approvalId = registerAcceptApproval(h.approvals, [proposal]);

      const result = await acceptOne(h, proposal, approvalId);

      expect(failure(result).code).toBe('base_revision_changed');
    });

    it('stages a new unit and a superseded revision on the incumbent', async () => {
      const h = buildKnowledgeHarness();
      const incumbent = seedUnit(h, 101, 'acme/rules/limit');
      const proposal = buildProposal({
        id: testUuid(1),
        op: 'SUPERSEDE',
        targetKey: 'acme/rules/limit.superseded-by.abcdef123456',
        baseRev: 0,
        payload: unitPayload({
          statement: 'the new limit',
          humanStatement: 'the new limit',
          body: { rule: 'the new limit' },
          supersedesUnitId: incumbent.id,
          supersedesBaseRev: 1,
        }),
      });

      const staged = await stageProposals(h, [proposal]);

      expect(staged.result.revisions).toHaveLength(2);
      const incumbentRevisions = h.units.allRevisions(incumbent.id);
      expect(incumbentRevisions.at(-1)).toMatchObject({
        unitStatus: 'superseded',
        changeKind: 'supersede',
        changesetId: staged.changesetId,
      });
      expect(h.state.visibleRevisionOf(incumbent.id)?.unitStatus).toBe('accepted');
    });

    it('reuses a blocked supersede key after abandon instead of inserting a second unit row', async () => {
      const h = buildKnowledgeHarness();
      const incumbent = seedUnit(h, 101, 'acme/rules/retry-super');
      const payload = unitPayload({
        statement: 'the new limit',
        humanStatement: 'the new limit',
        body: { rule: 'the new limit' },
        supersedesUnitId: incumbent.id,
        supersedesBaseRev: 1,
      });
      const targetKey = supersedingUnitKey(incumbent.key, hashPayload(payload));
      const proposal = buildProposal({
        id: testUuid(1),
        op: 'SUPERSEDE',
        targetKey,
        baseRev: 0,
        payload,
      });
      const staged = await stageProposals(h, [proposal]);
      const blockedUnitId = [...h.state.units.values()].find((unit) => unit.key === targetKey)?.id;
      expect(blockedUnitId).toBeDefined();
      expect(staged.result.revisions).toHaveLength(2);

      const abandoned = await h.changesetService.abandon(h.ctx(), {
        changesetId: staged.changesetId,
        reason: 'trying again',
      });
      expect(abandoned.ok).toBe(true);
      expect(h.state.units.size).toBe(2);

      const retry = buildProposal({
        id: testUuid(2),
        op: 'SUPERSEDE',
        targetKey,
        baseRev: 0,
        payload,
      });
      const restaged = await stageProposals(h, [retry]);

      expect(h.state.units.size).toBe(2);
      const keyOwners = [...h.state.units.values()].filter((unit) => unit.key === targetKey);
      expect(keyOwners).toHaveLength(1);
      expect(keyOwners[0]?.id).toBe(blockedUnitId);
      expect(restaged.result.revisions).toHaveLength(2);
    });
  });

  describe('decisions through the knowledge service', () => {
    it('routes an accept decision through the service once and writes no revision directly', async () => {
      const h = buildKnowledgeHarness();
      const accept = vi.fn(() => Promise.resolve(failedAccept()));
      const insertRevision = vi.spyOn(h.units, 'insertRevision');
      const service = new KnowledgeService(h.deps, {
        units: h.units,
        proposals: h.proposals,
        mirror: h.mirrorPort,
        accept: { accept },
        submitter: h.pipeline,
        rejector: h.rejector,
      });
      const proposal = addProposal(testUuid(1), 'acme/rules/spied');
      await seedProposal(h, proposal);

      await service.decideProposal(h.ctx(), proposal.id, {
        kind: 'accept',
        approvalId: 'approval-1',
      });

      expect(accept).toHaveBeenCalledTimes(1);
      expect(insertRevision).not.toHaveBeenCalled();
    });

    it('returns the changeset id and revision of an accepted decision', async () => {
      const h = buildKnowledgeHarness();
      const proposal = addProposal(testUuid(1), 'acme/rules/decided');
      await seedProposal(h, proposal);
      const approvalId = registerAcceptApproval(h.approvals, [proposal]);

      const decided = await h.knowledge.decideProposal(h.ctx(), proposal.id, {
        kind: 'accept',
        approvalId,
      });

      expect(decided.ok).toBe(true);
      if (!decided.ok) {
        return;
      }
      expect(decided.value.status).toBe('accepted');
      expect(decided.value.changesetId).not.toBeNull();
      expect(decided.value.revisionId).not.toBeNull();
      expect(decided.value.unitKey).toBe('acme/rules/decided');
    });
  });
});

function failedAccept(): Awaited<ReturnType<KnowledgeHarness['accept']['accept']>> {
  return { ok: false, error: { code: 'conflict', message: 'declined by the spy' } };
}
