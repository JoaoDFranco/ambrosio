// SPDX-License-Identifier: Apache-2.0
import type { AppError, Result } from '@ambrosio/kernel';
import type { ProposalV2 } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import type { ProposalCandidate } from './validated-proposal-pipeline';
import {
  addProposal,
  buildProposal,
  registerAcceptApproval,
  seedAcceptedUnit,
  testContext,
  testUuid,
  unitPayload,
  updateProposal,
} from './testing/accept-fakes';
import {
  buildKnowledgeHarness,
  seedProposal,
  type KnowledgeHarness,
} from './testing/changeset-fakes';

const OTHER_WORKSPACE_ID = '22222222-2222-4222-8222-222222222222';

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

function candidateOf(proposal: ProposalV2): ProposalCandidate {
  return { origin: { key: 'origin-1' }, proposal };
}

function machineProposal(
  n: number,
  key: string,
  options: { readonly dok?: 1 | 2 | 3 | 4; readonly withEvidence?: boolean } = {},
): ProposalV2 {
  return addProposal(testUuid(n), key, 'machine canonical', {
    origin: 'machine',
    humanStatement: null,
    machineStatement: 'machine canonical',
    dok: options.dok ?? 1,
    blueprintVersion: '1.2.0',
    model: 'extractor',
    ...(options.withEvidence === true
      ? {
          evidence: [
            {
              sourceId: 'source-1',
              locator: { section: 'Intro' },
              quote: 'quote',
              stance: 'supports' as const,
            },
          ],
        }
      : {}),
  });
}

function eventTypes(h: KnowledgeHarness): readonly string[] {
  return h.events.events.map((event) => event.type);
}

function approve(h: KnowledgeHarness, proposal: ProposalV2, approvalId = 'approval-1'): string {
  return registerAcceptApproval(h.approvals, [proposal], approvalId);
}

function writtenRows(h: KnowledgeHarness): Record<string, number> {
  return {
    units: h.state.units.size,
    revisions: h.state.revisions.size,
    changesets: h.state.changesets.size,
    relations: h.state.relations.length,
  };
}

describe('KnowledgeService proposals', () => {
  describe('proposing', () => {
    it('lets run actors propose machine-origin drafts that stay open', async () => {
      const h = buildKnowledgeHarness();
      const proposal = machineProposal(1, 'acme/rules/run');

      const id = value(await h.knowledge.propose(h.ctx('run:018f-worker'), candidateOf(proposal)));

      expect(id).toBe(proposal.id);
      expect(h.proposals.all()).toMatchObject([
        { id: proposal.id, status: 'open', producedBy: 'run:018f-worker', version: 1 },
      ]);
      expect(eventTypes(h)).toEqual(['proposal.created']);
    });

    it('rejects run actors that claim a human origin on a proposal', async () => {
      const h = buildKnowledgeHarness();
      const forged = addProposal(testUuid(1), 'acme/rules/forged', 'machine canonical', {
        origin: 'human',
        humanStatement: 'machine canonical',
      });
      const mixed = addProposal(testUuid(2), 'acme/rules/mixed', 'machine canonical', {
        origin: 'machine',
        humanStatement: 'machine canonical',
        blueprintVersion: '1.2.0',
        model: 'extractor',
      });

      const forgedResult = await h.knowledge.propose(h.ctx('run:worker'), candidateOf(forged));
      const mixedResult = await h.knowledge.propose(h.ctx('run:worker'), candidateOf(mixed));

      expect(failure(forgedResult).code).toBe('forbidden');
      expect(failure(mixedResult).code).toBe('forbidden');
      expect(h.proposals.all()).toEqual([]);
    });

    it('requires a blueprint version and a model on a machine payload', async () => {
      const h = buildKnowledgeHarness();
      const anonymous = addProposal(testUuid(1), 'acme/rules/anonymous', 'machine canonical', {
        origin: 'machine',
        humanStatement: null,
        machineStatement: 'machine canonical',
      });

      const result = await h.knowledge.propose(h.ctx(), candidateOf(anonymous));

      expect(failure(result).code).toBe('validation_failed');
      expect(h.proposals.all()).toEqual([]);
    });

    it('refuses restricted content before it reaches the pipeline', async () => {
      const h = buildKnowledgeHarness();
      const restricted = addProposal(testUuid(1), 'acme/rules/restricted', 'text', {
        classification: 'restricted',
      });

      const result = await h.knowledge.propose(h.ctx(), candidateOf(restricted));

      expect(failure(result).code).toBe('forbidden');
      expect(h.repair.calls).toHaveLength(0);
      expect(h.proposals.all()).toEqual([]);
    });

    it('reports a proposal that failed validation as discarded and stores nothing', async () => {
      const h = buildKnowledgeHarness();
      h.validatorContext.contextFor = () => ({ allowedScopePrefixes: ['elsewhere'] });

      const result = await h.knowledge.propose(
        h.ctx(),
        candidateOf(addProposal(testUuid(1), 'acme/rules/discarded')),
      );

      const error = failure(result);
      expect(error.code).toBe('validation_failed');
      expect(error.details?.['reason']).toBe('proposal_discarded');
      expect(h.proposals.all()).toEqual([]);
    });

    it('reports a proposal that changes nothing as a conflict and stores nothing', async () => {
      const h = buildKnowledgeHarness();
      const unit = { id: testUuid(101), key: 'acme/rules/known' };
      seedAcceptedUnit(h.state, unit);
      const noop = buildProposal({
        id: testUuid(1),
        op: 'NOOP',
        targetKey: unit.key,
        targetUnitId: unit.id,
        baseRev: 1,
        payload: unitPayload(),
      });

      const result = await h.knowledge.propose(h.ctx(), candidateOf(noop));

      const error = failure(result);
      expect(error.code).toBe('conflict');
      expect(error.details?.['reason']).toBe('proposal_noop');
      expect(h.proposals.all()).toEqual([]);
    });

    it('lists open proposals through their stored target and status', async () => {
      const h = buildKnowledgeHarness();
      const proposal = machineProposal(1, 'acme/rules/listed');
      await h.knowledge.propose(h.ctx('run:worker'), candidateOf(proposal));

      const listed = value(await h.knowledge.listProposals(h.ctx(), { limit: 10 }));

      expect(listed.items).toMatchObject([
        { id: proposal.id, target: 'acme/rules/listed', status: 'open', producedBy: 'run:worker' },
      ]);
    });
  });

  describe('deciding', () => {
    it('forbids run actors from deciding and writes nothing', async () => {
      const h = buildKnowledgeHarness();
      const proposal = addProposal(testUuid(1), 'acme/rules/new');
      const id = value(await h.knowledge.propose(h.ctx(), candidateOf(proposal)));
      const before = writtenRows(h);

      const accepted = await h.knowledge.decideProposal(h.ctx('run:worker'), id, {
        kind: 'accept',
        approvalId: approve(h, proposal),
      });
      const rejected = await h.knowledge.decideProposal(h.ctx('run:worker'), id, {
        kind: 'reject',
      });

      expect(failure(accepted).code).toBe('forbidden');
      expect(failure(rejected).code).toBe('forbidden');
      expect(writtenRows(h)).toEqual(before);
      expect(eventTypes(h)).not.toContain('ku.revised');
    });

    it('stages the accepted proposal, emits the decision, and announces the revision only at publish', async () => {
      const h = buildKnowledgeHarness();
      const proposal = addProposal(testUuid(1), 'acme/rules/human', 'human statement');
      const id = value(await h.knowledge.propose(h.ctx(), candidateOf(proposal)));

      const outcome = value(
        await h.knowledge.decideProposal(h.ctx(), id, {
          kind: 'accept',
          approvalId: approve(h, proposal),
        }),
      );

      expect(outcome).toMatchObject({
        proposalId: id,
        status: 'accepted',
        unitKey: 'acme/rules/human',
      });
      expect(outcome.changesetId).not.toBeNull();
      expect(outcome.revisionId).not.toBeNull();
      expect(eventTypes(h)).toEqual(
        expect.arrayContaining(['proposal.created', 'proposal.decided', 'changeset.staged']),
      );
      expect(eventTypes(h)).not.toContain('ku.revised');
      const hidden = await h.knowledge.getUnit(h.ctx(), 'acme/rules/human');
      expect(failure(hidden).code).toBe('not_found');

      value(await h.changesetService.publish(h.ctx(), { changesetId: outcome.changesetId ?? '' }));

      expect(eventTypes(h)).toContain('ku.revised');
      const visible = value(await h.knowledge.getUnit(h.ctx(), 'acme/rules/human'));
      expect(visible).toMatchObject({ key: 'acme/rules/human', rev: 1, origin: 'human' });
    });

    it('conflicts on a second decision for a proposal that was already decided', async () => {
      const h = buildKnowledgeHarness();
      const proposal = addProposal(testUuid(1), 'acme/rules/twice');
      const id = value(await h.knowledge.propose(h.ctx(), candidateOf(proposal)));
      value(
        await h.knowledge.decideProposal(h.ctx(), id, {
          kind: 'accept',
          approvalId: approve(h, proposal),
        }),
      );

      const rejected = await h.knowledge.decideProposal(h.ctx(), id, { kind: 'reject' });
      const again = await h.knowledge.decideProposal(h.ctx(), id, {
        kind: 'accept',
        approvalId: approve(h, proposal, 'approval-2'),
      });

      expect(failure(rejected).code).toBe('conflict');
      const error = failure(again);
      expect(error.code).toBe('conflict');
      expect(error.details?.['reason']).toBe('proposal_not_open');
    });

    it('requires an approval to accept and consumes nothing without one', async () => {
      const h = buildKnowledgeHarness();
      const proposal = addProposal(testUuid(1), 'acme/rules/unapproved');
      const id = value(await h.knowledge.propose(h.ctx(), candidateOf(proposal)));
      const before = writtenRows(h);

      const result = await h.knowledge.decideProposal(h.ctx(), id, { kind: 'accept' });

      expect(failure(result).code).toBe('approval_required');
      expect(writtenRows(h)).toEqual(before);
      expect(h.proposals.all()[0]?.status).toBe('open');
    });

    it('records a rejection with its reason and writes no revision', async () => {
      const h = buildKnowledgeHarness();
      const proposal = addProposal(testUuid(1), 'acme/rules/declined');
      const id = value(await h.knowledge.propose(h.ctx(), candidateOf(proposal)));

      const outcome = value(
        await h.knowledge.decideProposal(h.ctx('maria'), id, {
          kind: 'reject',
          reason: 'not our rule',
        }),
      );

      expect(outcome).toMatchObject({ status: 'rejected', changesetId: null, revisionId: null });
      expect(h.rejector.rejections).toEqual([{ proposalId: id, reason: 'not our rule' }]);
      expect(h.proposals.all()[0]).toMatchObject({ status: 'rejected', decidedBy: 'maria' });
      expect(writtenRows(h)).toMatchObject({ revisions: 0, changesets: 0 });
    });

    it('does not decide proposals that belong to another workspace', async () => {
      const h = buildKnowledgeHarness();
      const proposal = addProposal(testUuid(1), 'acme/rules/cross');
      const id = value(await h.knowledge.propose(h.ctx(), candidateOf(proposal)));
      const foreign = testContext('jane.doe', OTHER_WORKSPACE_ID);

      const rejected = await h.knowledge.decideProposal(foreign, id, { kind: 'reject' });
      const accepted = await h.knowledge.decideProposal(foreign, id, {
        kind: 'accept',
        approvalId: approve(h, proposal),
      });

      expect(failure(rejected).code).toBe('not_found');
      expect(failure(accepted).code).toBe('not_found');
      expect(h.proposals.all()[0]?.status).toBe('open');
    });

    it('reports a proposal that does not exist as not found', async () => {
      const h = buildKnowledgeHarness();

      const rejected = await h.knowledge.decideProposal(h.ctx(), testUuid(77), { kind: 'reject' });
      const accepted = await h.knowledge.decideProposal(h.ctx(), testUuid(77), {
        kind: 'accept',
        approvalId: 'approval-1',
      });

      expect(failure(rejected).code).toBe('not_found');
      expect(failure(accepted).code).toBe('not_found');
    });

    it('refuses edit and merge decisions and points to a new proposal version', async () => {
      const h = buildKnowledgeHarness();
      const proposal = addProposal(testUuid(1), 'acme/rules/edited');
      const id = value(await h.knowledge.propose(h.ctx(), candidateOf(proposal)));

      const edit = await h.knowledge.decideProposal(h.ctx('maria'), id, {
        kind: 'edit',
        statement: 'rewritten',
        body: { rule: 'rewritten' },
      });
      const merge = await h.knowledge.decideProposal(h.ctx('maria'), id, { kind: 'merge' });

      for (const result of [edit, merge]) {
        const error = failure(result);
        expect(error.code).toBe('validation_failed');
        expect(error.details?.['reason']).toBe('edit_requires_new_proposal');
      }
      expect(h.proposals.all()).toHaveLength(1);
    });

    it('refuses SPLIT and MOVE proposals as unsupported operations', async () => {
      const h = buildKnowledgeHarness();
      const unit = { id: testUuid(101), key: 'acme/rules/shape' };
      seedAcceptedUnit(h.state, unit);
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

        const result = await h.knowledge.decideProposal(h.ctx(), proposal.id, {
          kind: 'accept',
          approvalId: approve(h, proposal, `approval-${op}`),
        });

        const error = failure(result);
        expect(error.code).toBe('validation_failed');
        expect(error.details?.['reason']).toBe('op_not_supported');
      }
      expect(h.state.changesets.size).toBe(0);
    });

    it('accepts an evaluation case without staging a changeset', async () => {
      const h = buildKnowledgeHarness();
      const evalCase: ProposalV2 = {
        ...addProposal(testUuid(1), 'acme/rules/eval-case'),
        kind: 'eval_case',
      };
      await seedProposal(h, evalCase);

      const outcome = value(
        await h.knowledge.decideProposal(h.ctx(), evalCase.id, { kind: 'accept' }),
      );

      expect(outcome).toMatchObject({ status: 'accepted', changesetId: null, revisionId: null });
      expect(h.proposals.all()[0]).toMatchObject({ status: 'accepted', changesetId: null });
      expect(eventTypes(h)).toContain('proposal.decided');
      expect(h.state.changesets.size).toBe(0);
    });
  });

  describe('safeguards that survive exact accept', () => {
    it('refuses to accept a machine proposal without evidence and writes nothing', async () => {
      const h = buildKnowledgeHarness();
      const proposal = machineProposal(1, 'acme/rules/no-evidence');
      const id = value(await h.knowledge.propose(h.ctx('run:worker'), candidateOf(proposal)));
      const before = writtenRows(h);

      const result = await h.knowledge.decideProposal(h.ctx(), id, {
        kind: 'accept',
        approvalId: approve(h, proposal),
      });

      expect(failure(result).code).toBe('invariant_violated');
      expect(writtenRows(h)).toEqual(before);
      expect(h.approvals.isConsumed('approval-1')).toBe(false);
    });

    it('refuses a machine depth four statement until a human edit is saved as a new version', async () => {
      const h = buildKnowledgeHarness();
      h.state.seedSource({ id: 'source-1' });
      const draft = machineProposal(1, 'acme/rules/pov', { dok: 4, withEvidence: true });
      const id = value(await h.knowledge.propose(h.ctx('run:worker'), candidateOf(draft)));
      const refused = await h.knowledge.decideProposal(h.ctx(), id, {
        kind: 'accept',
        approvalId: approve(h, draft),
      });
      expect(failure(refused).code).toBe('invariant_violated');

      const saved = value(
        await h.pipeline.saveEditedVersion(h.ctx('maria'), {
          proposalId: id,
          editedPayload: unitPayload({
            dok: 4,
            statement: 'human owned point of view',
            humanStatement: 'human owned point of view',
            body: { rule: 'human owned point of view' },
          }),
        }),
      );
      if (saved.status !== 'saved') {
        throw new Error('expected the edit to be saved');
      }
      const stale = await h.knowledge.decideProposal(h.ctx('maria'), id, {
        kind: 'accept',
        approvalId: approve(h, draft, 'approval-stale'),
      });
      const outcome = value(
        await h.knowledge.decideProposal(h.ctx('maria'), saved.proposal.id, {
          kind: 'accept',
          approvalId: approve(h, saved.proposal, 'approval-edited'),
        }),
      );
      value(
        await h.changesetService.publish(h.ctx('maria'), {
          changesetId: outcome.changesetId ?? '',
        }),
      );

      expect(failure(stale).details?.['reason']).toBe('proposal_superseded');
      const unit = value(await h.knowledge.getUnit(h.ctx('maria'), 'acme/rules/pov'));
      expect(unit.origin).toBe('human');
      const history = value(await h.knowledge.history(h.ctx('maria'), 'acme/rules/pov'));
      expect(history.lanes.human.at(-1)?.origin).toBe('human');
      expect(history.lanes.human.at(-1)?.mixed).toBeUndefined();
    });

    it('refuses a mixed depth four proposal without a human edit', async () => {
      const h = buildKnowledgeHarness();
      h.state.seedSource({ id: 'source-1' });
      const mixed = addProposal(testUuid(1), 'acme/rules/mixed', 'machine canonical', {
        origin: 'mixed',
        humanStatement: 'machine canonical',
        machineStatement: 'machine canonical',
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
      const id = value(await h.knowledge.propose(h.ctx(), candidateOf(mixed)));

      const result = await h.knowledge.decideProposal(h.ctx(), id, {
        kind: 'accept',
        approvalId: approve(h, mixed),
      });

      expect(failure(result).code).toBe('invariant_violated');
      expect(h.state.revisions.size).toBe(0);
    });

    it('refuses to accept a restricted stored proposal but still lets the owner reject it', async () => {
      const h = buildKnowledgeHarness();
      const restricted = addProposal(testUuid(1), 'acme/rules/restricted', 'text', {
        classification: 'restricted',
      });
      await seedProposal(h, restricted);

      const accepted = await h.knowledge.decideProposal(h.ctx(), restricted.id, {
        kind: 'accept',
        approvalId: approve(h, restricted),
      });
      const rejected = await h.knowledge.decideProposal(h.ctx(), restricted.id, { kind: 'reject' });

      expect(failure(accepted).code).toBe('forbidden');
      expect(rejected.ok).toBe(true);
    });

    it('refuses an update of a restricted unit and writes nothing', async () => {
      const h = buildKnowledgeHarness();
      const unit = { id: testUuid(101), key: 'acme/rules/secret' };
      seedAcceptedUnit(h.state, { ...unit, classification: 'restricted' });
      const update = updateProposal(testUuid(1), unit, 1, 'leak');
      await seedProposal(h, update);
      const before = writtenRows(h);

      const result = await h.knowledge.decideProposal(h.ctx(), update.id, {
        kind: 'accept',
        approvalId: approve(h, update),
      });

      expect(failure(result).code).toBe('forbidden');
      expect(writtenRows(h)).toEqual(before);
      expect(h.approvals.isConsumed('approval-1')).toBe(false);
    });
  });

  describe('operations on existing units', () => {
    it('stages a revision on top of the visible one and shows it only after publish', async () => {
      const h = buildKnowledgeHarness();
      const unit = { id: testUuid(101), key: 'acme/rules/edit' };
      seedAcceptedUnit(h.state, { ...unit, statement: 'v1 text' });
      const update = updateProposal(testUuid(1), unit, 1, 'v2 text');
      const id = value(await h.knowledge.propose(h.ctx(), candidateOf(update)));

      const outcome = value(
        await h.knowledge.decideProposal(h.ctx(), id, {
          kind: 'accept',
          approvalId: approve(h, update),
        }),
      );

      const before = value(await h.knowledge.getUnit(h.ctx(), unit.key));
      expect(before).toMatchObject({ rev: 1 });
      value(await h.changesetService.publish(h.ctx(), { changesetId: outcome.changesetId ?? '' }));
      const after = value(await h.knowledge.getUnit(h.ctx(), unit.key));
      expect(after).toMatchObject({ rev: 2, status: 'accepted' });
      const revisions = h.units.allRevisions(unit.id);
      expect(revisions.map((revision) => revision.rev)).toEqual([1, 2]);
      expect(revisions[1]?.parentRevId).toBe(revisions[0]?.id);
      expect(h.units.updateUnitCalls).toBe(0);
    });

    it('attributes the revision of an accepted machine update to the human who accepted it', async () => {
      const h = buildKnowledgeHarness();
      h.state.seedSource({ id: 'source-1' });
      const unit = { id: testUuid(101), key: 'acme/rules/human-owned' };
      seedAcceptedUnit(h.state, unit);
      const update = updateProposal(testUuid(1), unit, 1, 'machine suggestion', {
        origin: 'machine',
        humanStatement: null,
        machineStatement: 'machine suggestion',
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
      const id = value(await h.knowledge.propose(h.ctx('run:worker'), candidateOf(update)));
      const saved = value(
        await h.pipeline.saveEditedVersion(h.ctx('maria'), {
          proposalId: id,
          editedPayload: unitPayload({
            statement: 'human rewrite',
            humanStatement: 'human rewrite',
            body: { rule: 'human rewrite' },
          }),
        }),
      );
      if (saved.status !== 'saved') {
        throw new Error('expected the edit to be saved');
      }

      value(
        await h.knowledge.decideProposal(h.ctx('maria'), saved.proposal.id, {
          kind: 'accept',
          approvalId: approve(h, saved.proposal),
        }),
      );

      const latest = h.units.allRevisions(unit.id).at(-1);
      expect(latest).toMatchObject({ origin: 'human', actor: 'maria', runId: null });
    });

    it('stages a link as a relation row without writing a revision', async () => {
      const h = buildKnowledgeHarness();
      const from = { id: testUuid(101), key: 'acme/rules/from' };
      const to = { id: testUuid(102), key: 'acme/rules/to' };
      seedAcceptedUnit(h.state, from);
      seedAcceptedUnit(h.state, to);
      const link = buildProposal({
        id: testUuid(1),
        op: 'LINK',
        targetKey: from.key,
        targetUnitId: from.id,
        baseRev: 1,
        payload: { origin: 'human', relation: 'supports', toUnitId: to.id },
      });
      const id = value(await h.knowledge.propose(h.ctx(), candidateOf(link)));

      const outcome = value(
        await h.knowledge.decideProposal(h.ctx(), id, {
          kind: 'accept',
          approvalId: approve(h, link),
        }),
      );

      expect(h.state.relations).toMatchObject([
        {
          fromUnitId: from.id,
          toUnitId: to.id,
          relation: 'supports',
          origin: 'human',
          changesetId: outcome.changesetId,
        },
      ]);
      expect(outcome.revisionId).toBeNull();
      expect(h.state.revisions.size).toBe(2);
    });

    it('stages a deprecation that keeps the unit accepted until publish', async () => {
      const h = buildKnowledgeHarness();
      const unit = { id: testUuid(101), key: 'acme/rules/old' };
      seedAcceptedUnit(h.state, unit);
      const deprecation = buildProposal({
        id: testUuid(1),
        op: 'DEPRECATE',
        targetKey: unit.key,
        targetUnitId: unit.id,
        baseRev: 1,
        payload: unitPayload(),
      });
      const id = value(await h.knowledge.propose(h.ctx(), candidateOf(deprecation)));

      const outcome = value(
        await h.knowledge.decideProposal(h.ctx(), id, {
          kind: 'accept',
          approvalId: approve(h, deprecation),
        }),
      );

      expect(value(await h.knowledge.getUnit(h.ctx(), unit.key)).status).toBe('accepted');
      value(await h.changesetService.publish(h.ctx(), { changesetId: outcome.changesetId ?? '' }));
      expect(value(await h.knowledge.getUnit(h.ctx(), unit.key)).status).toBe('deprecated');
      expect(h.units.allRevisions(unit.id).at(-1)?.changeKind).toBe('deprecate');
    });

    it('rolls the whole accept back when a merge-away unit does not exist', async () => {
      const h = buildKnowledgeHarness();
      const unit = { id: testUuid(101), key: 'acme/rules/solo' };
      seedAcceptedUnit(h.state, unit);
      const merge = buildProposal({
        id: testUuid(1),
        op: 'MERGE',
        targetKey: unit.key,
        targetUnitId: unit.id,
        baseRev: 1,
        payload: unitPayload({ mergeAwayKeys: ['acme/rules/missing'] }),
      });
      await seedProposal(h, merge);
      const before = writtenRows(h);

      const result = await h.knowledge.decideProposal(h.ctx(), merge.id, {
        kind: 'accept',
        approvalId: approve(h, merge),
      });

      expect(failure(result).code).toBe('not_found');
      expect(writtenRows(h)).toEqual(before);
      expect(h.approvals.isConsumed('approval-1')).toBe(false);
      expect(h.proposals.all()[0]?.status).toBe('open');
    });

    it('accepts a merge, superseding the merged-away unit under the survivor', async () => {
      const h = buildKnowledgeHarness();
      const keep = { id: testUuid(101), key: 'acme/rules/keep' };
      const away = { id: testUuid(102), key: 'acme/rules/away' };
      seedAcceptedUnit(h.state, keep);
      seedAcceptedUnit(h.state, away);
      const merge = buildProposal({
        id: testUuid(1),
        op: 'MERGE',
        targetKey: keep.key,
        targetUnitId: keep.id,
        baseRev: 1,
        payload: unitPayload({
          statement: 'merged text',
          humanStatement: 'merged text',
          body: { rule: 'merged text' },
          mergeAwayKeys: [away.key],
        }),
      });
      await seedProposal(h, merge);

      const outcome = value(
        await h.knowledge.decideProposal(h.ctx(), merge.id, {
          kind: 'accept',
          approvalId: approve(h, merge),
        }),
      );
      value(await h.changesetService.publish(h.ctx(), { changesetId: outcome.changesetId ?? '' }));

      const survivor = h.state.visibleRevisionOf(keep.id);
      const folded = h.state.visibleRevisionOf(away.id);
      expect(survivor).toMatchObject({ rev: 2, statement: 'merged text', unitStatus: 'accepted' });
      expect(folded).toMatchObject({
        rev: 2,
        unitStatus: 'superseded',
        supersededBy: keep.id,
        changeKind: 'supersede',
        reviewStatus: 'accepted',
      });
    });
  });
});
