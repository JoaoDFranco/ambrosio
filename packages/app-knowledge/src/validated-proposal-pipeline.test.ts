// SPDX-License-Identifier: Apache-2.0
import type { Candidate, Neighbour } from '@ambrosio/domain-knowledge';
import { assertAllStepsDeclared } from '@ambrosio/domain-platform';
import {
  appError,
  err,
  hashPayload,
  ok,
  sha256Hex,
  type AppError,
  type Result,
} from '@ambrosio/kernel';
import type { ProposalV2 } from '@ambrosio/schemas';
import { describe, expect, it, vi } from 'vitest';

import { supersedingUnitKey } from './proposals';
import {
  addProposal,
  buildProposal,
  seedAcceptedUnit,
  testUuid,
  unitPayload,
  updateProposal,
} from './testing/accept-fakes';
import {
  buildKnowledgeHarness,
  seedProposal,
  type KnowledgeHarness,
} from './testing/changeset-fakes';
import {
  MAX_REPAIR_ATTEMPTS,
  PIPELINE_STEPS,
  PIPELINE_STEP_POLICIES,
  type ProposalCandidate,
  type ProposalUpdateContext,
} from './validated-proposal-pipeline';

function failure<T>(result: Result<T>): AppError {
  if (result.ok) {
    throw new Error('expected a failed result');
  }
  return result.error;
}

function candidateOf(proposal: ProposalV2, originKey = 'origin-1'): ProposalCandidate {
  return { origin: { key: originKey }, proposal };
}

function storedIds(h: KnowledgeHarness): readonly string[] {
  return h.proposals.all().map((row) => row.id);
}

function eventTypes(h: KnowledgeHarness): readonly string[] {
  return h.events.events.map((event) => event.type);
}

const SNAPSHOT = 'The retry limit is five attempts.';
const QUOTE = 'retry limit is five';

function quoteSpan(
  overrides: { snapshotText?: string; quote?: string; quoteSha256?: string; end?: number } = {},
): {
  readonly snapshotText: string;
  readonly locator: { readonly start: number; readonly end: number };
  readonly quote: string;
  readonly quoteSha256: string;
} {
  const quote = overrides.quote ?? QUOTE;
  return {
    snapshotText: overrides.snapshotText ?? SNAPSHOT,
    locator: { start: 4, end: overrides.end ?? 4 + QUOTE.length },
    quote,
    quoteSha256: overrides.quoteSha256 ?? sha256Hex(quote),
  };
}

function updateContext(
  candidate: Partial<Candidate> = {},
  neighbour: Partial<Neighbour> = {},
  relate?: ProposalUpdateContext['relate'],
): ProposalUpdateContext {
  const unitId = testUuid(101);
  return {
    candidate: {
      assertion: 'retry limit',
      value: '5',
      originKey: 'origin-1',
      scope: 'acme/rules',
      validFrom: null,
      validTo: null,
      ordering: null,
      sameAuthorEdit: false,
      ...candidate,
    },
    neighbours: [
      {
        unitId,
        rev: 3,
        assertion: 'retry limit',
        value: '5',
        originKeys: ['origin-other'],
        scope: 'acme/rules',
        validFrom: null,
        validTo: null,
        ordering: null,
        lockedT1: false,
        ...neighbour,
      },
    ],
    neighbourKeys: { [unitId]: 'acme/rules/retry' },
    equivalent: (a, b) => a === b,
    ...(relate !== undefined ? { relate } : {}),
  };
}

describe('ValidatedProposalPipeline', () => {
  describe('deterministic checks', () => {
    const cases = [
      {
        check: 'quoteHashOk',
        context: { spans: [quoteSpan({ quote: 'retry limit is nine' })] },
      },
      {
        check: 'relationsOk',
        context: { relationTargets: [{ unitKey: 'acme/rules/missing', status: null }] },
      },
      { check: 'schemaOk', context: { body: {} } },
      {
        check: 'timeOk',
        context: { validFrom: '2024-06', validTo: '2024-01', precision: 'month' as const },
      },
      { check: 'scopeOk', context: { allowedScopePrefixes: ['elsewhere'] } },
    ];

    it.each(cases)('reports $check on its own and discards after one repair', async (scenario) => {
      const h = buildKnowledgeHarness();
      h.validatorContext.contextFor = () => scenario.context;
      const proposal = addProposal(testUuid(1), 'acme/rules/checked');

      const prepared = await h.pipeline.prepare(h.ctx(), candidateOf(proposal));

      expect(prepared.ok && prepared.value.status).toBe('discarded');
      expect(h.repair.calls).toHaveLength(1);
      expect(h.repair.calls[0]?.checkErrors.map((error) => error.check)).toEqual([scenario.check]);
    });

    it('passes a proposal that satisfies every check', async () => {
      const h = buildKnowledgeHarness();
      h.validatorContext.contextFor = () => ({ spans: [quoteSpan()] });

      const prepared = await h.pipeline.prepare(
        h.ctx(),
        candidateOf(addProposal(testUuid(1), 'acme/rules/clean')),
      );

      expect(prepared.ok && prepared.value.status).toBe('ready');
      expect(h.repair.calls).toHaveLength(0);
    });

    it('accepts a quote that differs from the snapshot only in line endings and refuses a reworded one', async () => {
      const h = buildKnowledgeHarness();
      const crlfSnapshot = 'The retry limit\r\nis five attempts.';
      const folded = 'retry limit\nis five';
      const crlfQuote = 'retry limit\r\nis five';
      const proposal = addProposal(testUuid(1), 'acme/rules/lines');

      const outcomes: string[] = [];
      for (const span of [
        quoteSpan({ snapshotText: crlfSnapshot, quote: folded, end: 24 }),
        quoteSpan({ snapshotText: crlfSnapshot, quote: crlfQuote, end: 24 }),
        quoteSpan({ snapshotText: crlfSnapshot, quote: 'retry limit\nis nine', end: 24 }),
      ]) {
        h.validatorContext.contextFor = () => ({ spans: [span] });
        const prepared = await h.pipeline.prepare(h.ctx(), candidateOf(proposal));
        outcomes.push(prepared.ok ? prepared.value.status : 'error');
      }

      expect(outcomes).toEqual(['ready', 'ready', 'discarded']);
    });

    it('counts only the schema check for a proposal that is not a unit proposal', async () => {
      const h = buildKnowledgeHarness();
      const probe: ProposalV2 = {
        ...addProposal(testUuid(1), 'acme/rules/probe'),
        kind: 'eval_case',
        originKeys: [],
      };
      h.validatorContext.contextFor = () => ({ allowedScopePrefixes: ['elsewhere'] });

      const prepared = await h.pipeline.prepare(h.ctx(), candidateOf(probe, 'probe-origin'));

      expect(prepared.ok && prepared.value.status).toBe('ready');
      h.validatorContext.contextFor = () => ({ body: {} });
      const broken = await h.pipeline.prepare(h.ctx(), candidateOf(probe, 'probe-origin'));
      expect(broken.ok && broken.value.status).toBe('discarded');
    });

    it('refuses a candidate for another workspace', async () => {
      const h = buildKnowledgeHarness();
      const foreign = addProposal(
        testUuid(1),
        'acme/rules/foreign',
        'text',
        {},
        {
          workspaceId: testUuid(900),
        },
      );

      const prepared = await h.pipeline.prepare(h.ctx(), candidateOf(foreign));

      expect(failure(prepared).code).toBe('workspace_mismatch');
    });
  });

  describe('repair', () => {
    it('recovers the candidate with one repair and recomputes the payload hash', async () => {
      const h = buildKnowledgeHarness();
      const broken = addProposal(testUuid(1), 'acme/rules/fixable', 'fixable', { body: {} });
      h.repair.handler = ({ candidate }) =>
        ok({
          ...candidate,
          proposal: {
            ...candidate.proposal,
            payload: unitPayload({
              statement: 'fixable',
              humanStatement: 'fixable',
              body: { rule: 'fixable' },
            }),
          },
        });

      const submitted = await h.pipeline.submit(h.ctx(), candidateOf(broken));

      expect(submitted.ok && submitted.value.status).toBe('staged');
      expect(h.repair.calls).toHaveLength(1);
      const stored = h.proposals.all()[0];
      expect(stored?.payloadHash).toBe(hashPayload(stored?.payload));
      expect(stored?.payloadHash).not.toBe(broken.payloadHash);
      expect(stored?.validation.schemaOk).toBe(true);
    });

    it('discards after a second failure, audits the discard and inserts nothing', async () => {
      const h = buildKnowledgeHarness();
      h.validatorContext.contextFor = () => ({ allowedScopePrefixes: ['elsewhere'] });
      const proposal = addProposal(testUuid(1), 'acme/rules/doomed');

      const submitted = await h.pipeline.submit(h.ctx(), candidateOf(proposal, 'origin-doomed'));

      expect(submitted.ok).toBe(true);
      if (!submitted.ok || submitted.value.status !== 'discarded') {
        throw new Error('expected a discard');
      }
      expect(submitted.value.reasons.join(' ')).toContain('scopeOk');
      expect(h.repair.calls).toHaveLength(1);
      expect(storedIds(h)).toEqual([]);
      const audit = h.events.events.find((event) => event.type === 'proposal.discarded_invalid');
      expect(audit?.payload).toMatchObject({
        workspaceId: h.ctx().workspaceId,
        originKey: 'origin-doomed',
        reasons: submitted.value.reasons,
      });
      expect(eventTypes(h)).not.toContain('proposal.created');
    });

    it('holds no transaction while the repair port runs', async () => {
      const h = buildKnowledgeHarness();
      h.validatorContext.contextFor = () => ({ allowedScopePrefixes: ['elsewhere'] });
      let heldOpen = true;
      let probed = false;
      h.repair.handler = async ({ candidate }) => {
        const tx = h.validatorContext.loadTransactions[0];
        if (tx !== undefined) {
          probed = true;
          try {
            await h.events.append(tx, []);
          } catch (error) {
            heldOpen = !(error instanceof Error && error.message.includes('no longer active'));
          }
        }
        return ok(candidate);
      };

      await h.pipeline.prepare(h.ctx(), candidateOf(addProposal(testUuid(1), 'acme/rules/pinned')));

      expect(probed).toBe(true);
      expect(heldOpen).toBe(false);
    });

    it('applies the repair policy to a failing repair port and then discards', async () => {
      const h = buildKnowledgeHarness();
      h.validatorContext.contextFor = () => ({ body: {} });
      h.repair.handler = () => err(appError('unavailable', 'the repair model is down'));

      const prepared = await h.pipeline.prepare(
        h.ctx(),
        candidateOf(addProposal(testUuid(1), 'acme/rules/no-repair')),
      );

      expect(prepared.ok).toBe(true);
      if (!prepared.ok || prepared.value.status !== 'discarded') {
        throw new Error('expected a discard');
      }
      expect(prepared.value.reasons[0]).toContain('repair failed');
      expect(h.repair.calls).toHaveLength(MAX_REPAIR_ATTEMPTS);
      expect(h.digest.records).toEqual([]);
    });

    it('discards a repair that changes the identity of the proposal', async () => {
      const h = buildKnowledgeHarness();
      h.validatorContext.contextFor = (candidate) =>
        candidate.proposal.id === testUuid(1) ? { body: {} } : undefined;
      h.repair.handler = ({ candidate }) =>
        ok({ ...candidate, proposal: { ...candidate.proposal, id: testUuid(2) } });

      const prepared = await h.pipeline.prepare(
        h.ctx(),
        candidateOf(addProposal(testUuid(1), 'acme/rules/swapped')),
      );

      expect(prepared.ok && prepared.value.status).toBe('discarded');
    });

    it('discards a repair that returns a proposal the schema rejects', async () => {
      const h = buildKnowledgeHarness();
      h.validatorContext.contextFor = () => ({ body: {} });
      h.repair.handler = ({ candidate }) =>
        ok({ ...candidate, proposal: { ...candidate.proposal, baseRev: -1 } });

      const prepared = await h.pipeline.prepare(
        h.ctx(),
        candidateOf(addProposal(testUuid(1), 'acme/rules/malformed')),
      );

      expect(prepared.ok && prepared.value.status).toBe('discarded');
    });
  });

  describe('classification', () => {
    it('inserts nothing for a candidate that adds no evidence to a known assertion', async () => {
      const h = buildKnowledgeHarness();
      h.validatorContext.contextFor = () => ({
        update: updateContext({ originKey: '' }, { originKeys: [] }),
      });

      const submitted = await h.pipeline.submit(
        h.ctx(),
        candidateOf(addProposal(testUuid(1), 'acme/rules/known'), ''),
      );

      expect(submitted.ok && submitted.value.status).toBe('noop');
      expect(storedIds(h)).toEqual([]);
      expect(eventTypes(h)).toEqual([]);
    });

    it('inserts nothing for a duplicate of an assertion from the same origin', async () => {
      const h = buildKnowledgeHarness();
      h.validatorContext.contextFor = () => ({
        update: updateContext({}, { originKeys: ['origin-1'] }),
      });

      const submitted = await h.pipeline.submit(
        h.ctx(),
        candidateOf(addProposal(testUuid(1), 'acme/rules/duplicate')),
      );

      expect(submitted.ok && submitted.value.status).toBe('noop');
      expect(storedIds(h)).toEqual([]);
    });

    it('treats a proposal whose operation is already a no-op as nothing to store', async () => {
      const h = buildKnowledgeHarness();
      const noop = buildProposal({
        id: testUuid(1),
        op: 'NOOP',
        targetKey: 'acme/rules/noop',
        targetUnitId: testUuid(101),
        baseRev: 1,
        payload: unitPayload(),
      });

      const submitted = await h.pipeline.submit(h.ctx(), candidateOf(noop));

      expect(submitted.ok && submitted.value.status).toBe('noop');
      expect(storedIds(h)).toEqual([]);
    });

    it('stages an ADD that no neighbour states as version one with a creation event', async () => {
      const h = buildKnowledgeHarness();
      h.validatorContext.contextFor = () => ({
        update: updateContext({ assertion: 'something else entirely' }),
      });
      const proposal = addProposal(testUuid(1), 'acme/rules/fresh');

      const submitted = await h.pipeline.submit(h.ctx(), candidateOf(proposal));

      expect(submitted.ok && submitted.value).toMatchObject({
        status: 'staged',
        proposalId: proposal.id,
        classification: 'ADD',
      });
      const stored = h.proposals.all()[0];
      expect(stored).toMatchObject({
        status: 'open',
        version: 1,
        supersedesProposalId: null,
        op: 'ADD',
        baseRev: 0,
      });
      const created = h.events.events.find((event) => event.type === 'proposal.created');
      expect(created?.payload).toMatchObject({ proposalId: proposal.id });
    });

    it('turns an ADD that restates a known assertion into a CORROBORATE of that unit', async () => {
      const h = buildKnowledgeHarness();
      h.validatorContext.contextFor = () => ({ update: updateContext() });

      const submitted = await h.pipeline.submit(
        h.ctx(),
        candidateOf(addProposal(testUuid(1), 'acme/rules/restated')),
      );

      expect(submitted.ok && submitted.value).toMatchObject({ classification: 'CORROBORATE' });
      expect(h.proposals.all()[0]).toMatchObject({
        op: 'CORROBORATE',
        kind: 'ku_update',
        baseRev: 3,
        targetRef: 'acme/rules/retry',
        riskClass: 'B',
        extras: { targetUnitId: testUuid(101) },
      });
    });

    it('turns a strictly later conflicting assertion into a SUPERSEDE with a derived unit key', async () => {
      const h = buildKnowledgeHarness();
      h.validatorContext.contextFor = () => ({
        update: updateContext(
          { value: '6', ordering: { field: 'decision-date', value: '2025-06-01' } },
          { value: '5', ordering: { field: 'decision-date', value: '2024-01-01' } },
        ),
      });

      const submitted = await h.pipeline.submit(
        h.ctx(),
        candidateOf(addProposal(testUuid(1), 'acme/rules/later')),
      );

      expect(submitted.ok && submitted.value).toMatchObject({ classification: 'SUPERSEDE' });
      const stored = h.proposals.all()[0];
      expect(stored?.op).toBe('SUPERSEDE');
      expect(stored?.baseRev).toBe(0);
      expect(stored?.payload).toMatchObject({
        supersedesUnitId: testUuid(101),
        supersedesBaseRev: 3,
      });
      expect(stored?.payloadHash).toBe(hashPayload(stored?.payload));
      expect(stored?.targetRef).toBe(
        supersedingUnitKey('acme/rules/retry', stored?.payloadHash ?? ''),
      );
      expect(stored?.extras.targetUnitId).toBeNull();
    });

    it('stages a CONTEST for conflicting assertions over overlapping intervals', async () => {
      const h = buildKnowledgeHarness();
      h.validatorContext.contextFor = () => ({
        update: updateContext({ value: '9' }, { value: '5' }, () => 'overlaps'),
      });

      const submitted = await h.pipeline.submit(
        h.ctx(),
        candidateOf(addProposal(testUuid(1), 'acme/rules/disputed')),
      );

      expect(submitted.ok && submitted.value).toMatchObject({ classification: 'CONTEST' });
      expect(h.proposals.all()[0]).toMatchObject({
        op: 'CONTEST',
        baseRev: 3,
        extras: { targetUnitId: testUuid(101) },
      });
    });

    it('classifies an author editing their own earlier text as an UPDATE of that unit', async () => {
      const h = buildKnowledgeHarness();
      h.validatorContext.contextFor = () => ({
        update: updateContext(
          { value: '6', sameAuthorEdit: true },
          { value: '5', originKeys: ['origin-1'] },
        ),
      });

      const submitted = await h.pipeline.submit(
        h.ctx(),
        candidateOf(addProposal(testUuid(1), 'acme/rules/edited')),
      );

      expect(submitted.ok && submitted.value).toMatchObject({ classification: 'UPDATE' });
      expect(h.proposals.all()[0]).toMatchObject({ op: 'UPDATE', baseRev: 3 });
    });

    it('keeps the declared operation of a deprecation and does not classify it', async () => {
      const h = buildKnowledgeHarness();
      const unit = seedAcceptedUnit(h.state, { id: testUuid(101), key: 'acme/rules/old' });
      const deprecation = buildProposal({
        id: testUuid(1),
        op: 'DEPRECATE',
        targetKey: unit.unit.key,
        targetUnitId: unit.unit.id,
        baseRev: 1,
        payload: unitPayload(),
      });

      const submitted = await h.pipeline.submit(h.ctx(), candidateOf(deprecation));

      expect(submitted.ok && submitted.value).toMatchObject({ classification: 'UPDATE' });
      expect(h.proposals.all()[0]).toMatchObject({ op: 'DEPRECATE', kind: 'ku_deprecate' });
    });
  });

  describe('staging', () => {
    it('retries a staging failure that the store reports as unavailable under the stage policy', async () => {
      const h = buildKnowledgeHarness();
      const real = h.pipeline.stageInTx.bind(h.pipeline);
      const stage = vi
        .spyOn(h.pipeline, 'stageInTx')
        .mockResolvedValueOnce(err(appError('unavailable', 'store busy')))
        .mockResolvedValueOnce(err(appError('unavailable', 'store busy')))
        .mockImplementation(real);

      const submitted = await h.pipeline.submit(
        h.ctx(),
        candidateOf(addProposal(testUuid(1), 'acme/rules/retried')),
      );

      expect(submitted.ok && submitted.value.status).toBe('staged');
      expect(stage).toHaveBeenCalledTimes(3);
      expect(h.sleeps).toEqual([500, 1000]);
      expect(storedIds(h)).toEqual([testUuid(1)]);
    });

    it('gives up after the last stage attempt and returns the failure', async () => {
      const h = buildKnowledgeHarness();
      vi.spyOn(h.pipeline, 'stageInTx').mockResolvedValue(
        err(appError('unavailable', 'store busy')),
      );

      const submitted = await h.pipeline.submit(
        h.ctx(),
        candidateOf(addProposal(testUuid(1), 'acme/rules/exhausted')),
      );

      expect(failure(submitted).code).toBe('unavailable');
      expect(h.sleeps).toEqual([500, 1000]);
      expect(storedIds(h)).toEqual([]);
    });

    it('returns other staging failures at once without retrying', async () => {
      const h = buildKnowledgeHarness();
      const stage = vi
        .spyOn(h.pipeline, 'stageInTx')
        .mockResolvedValue(err(appError('conflict', 'duplicate proposal')));

      const submitted = await h.pipeline.submit(
        h.ctx(),
        candidateOf(addProposal(testUuid(1), 'acme/rules/conflicting')),
      );

      expect(failure(submitted).code).toBe('conflict');
      expect(stage).toHaveBeenCalledTimes(1);
      expect(h.sleeps).toEqual([]);
    });

    it('stages a proposal derived by the application after the five checks without repair', async () => {
      const h = buildKnowledgeHarness();
      const derived = addProposal(testUuid(1), 'acme/rules/derived');

      const staged = await h.pipeline.stageDerived(h.ctx(), {
        proposal: derived,
        originKey: 'derived-origin',
      });

      expect(staged.ok && staged.value).toEqual({ status: 'staged', proposalId: derived.id });
      expect(h.repair.calls).toHaveLength(0);
      expect(storedIds(h)).toEqual([derived.id]);
    });

    it('discards a derived proposal that fails a check without repair and audits it', async () => {
      const h = buildKnowledgeHarness();
      h.validatorContext.contextFor = () => ({ allowedScopePrefixes: ['elsewhere'] });
      const derived = addProposal(testUuid(1), 'acme/rules/derived-bad');

      const staged = await h.pipeline.stageDerived(h.ctx(), {
        proposal: derived,
        originKey: 'derived-origin',
      });

      expect(staged.ok && staged.value.status).toBe('discarded');
      expect(h.repair.calls).toHaveLength(0);
      expect(storedIds(h)).toEqual([]);
      expect(eventTypes(h)).toContain('proposal.discarded_invalid');
    });
  });

  describe('check', () => {
    it('runs the checks on the transaction it is given and never repairs or inserts', async () => {
      const h = buildKnowledgeHarness();
      h.validatorContext.contextFor = () => ({ allowedScopePrefixes: ['elsewhere'] });
      const proposal = addProposal(testUuid(1), 'acme/rules/rechecked');
      let used: unknown;

      const result = await h.pools.review.run(async (tx) => {
        used = tx;
        return h.pipeline.check(tx, proposal);
      });

      const error = failure(result);
      expect(error.code).toBe('validation_failed');
      expect(error.details?.['checks']).toEqual(['scopeOk']);
      expect(h.validatorContext.loadTransactions).toEqual([used]);
      expect(h.repair.calls).toHaveLength(0);
      expect(storedIds(h)).toEqual([]);
    });

    it('passes a proposal that satisfies every check', async () => {
      const h = buildKnowledgeHarness();

      const result = await h.pools.review.run((tx) =>
        h.pipeline.check(tx, addProposal(testUuid(1), 'acme/rules/fine')),
      );

      expect(result.ok).toBe(true);
    });
  });

  describe('policies', () => {
    it('declares a policy for every step', () => {
      expect(assertAllStepsDeclared(PIPELINE_STEP_POLICIES, PIPELINE_STEPS).ok).toBe(true);
      expect(PIPELINE_STEP_POLICIES).toEqual({
        validate: { mode: 'fail' },
        repair: { mode: 'retry', maxAttempts: 1, backoffMs: 0 },
        classify: { mode: 'fail' },
        stage: { mode: 'retry', maxAttempts: 3, backoffMs: 500 },
      });
      expect(MAX_REPAIR_ATTEMPTS).toBe(1);
    });
  });

  describe('rebase', () => {
    function seedRebasable(h: KnowledgeHarness): {
      readonly proposal: ProposalV2;
      readonly unit: { id: string; key: string };
    } {
      const unit = { id: testUuid(101), key: 'acme/rules/rebase' };
      const { revision } = seedAcceptedUnit(h.state, { ...unit, statement: 'v1' });
      h.state.seedRevision({
        ...revision,
        id: 'rebase-rev-2',
        rev: 2,
        parentRevId: revision.id,
        body: { rule: 'changed on top' },
      });
      const proposal = updateProposal(testUuid(1), unit, 1, 'proposed statement', {
        body: { rule: 'v1' },
      });
      return { proposal, unit };
    }

    it('inserts version two that supersedes the old row and never updates the old row', async () => {
      const h = buildKnowledgeHarness();
      const { proposal } = seedRebasable(h);
      const stored = await seedProposal(h, proposal);

      const rebased = await h.pipeline.rebase(h.ctx(), proposal.id);

      expect(rebased.ok).toBe(true);
      if (!rebased.ok || rebased.value.status !== 'rebased') {
        throw new Error('expected a rebase');
      }
      const next = rebased.value.rebased[0];
      expect(next).toMatchObject({ version: 2, supersedesProposalId: proposal.id, baseRev: 2 });
      expect(next?.id).not.toBe(proposal.id);
      const rows = h.proposals.all();
      expect(rows).toHaveLength(2);
      const old = rows.find((row) => row.id === proposal.id);
      expect(old).toMatchObject({
        status: 'open',
        decidedBy: null,
        payloadHash: stored.payloadHash,
        supersededBy: next?.id,
      });
      expect(rows.find((row) => row.id === next?.id)).toMatchObject({ status: 'open', version: 2 });
      const listed = await h.knowledge.listProposals(h.ctx(), { limit: 50 });
      expect(listed.ok && listed.value.items.map((item) => item.id)).toEqual([next?.id]);
    });

    it('refuses to rebase a proposal that a newer version already supersedes', async () => {
      const h = buildKnowledgeHarness();
      const { proposal } = seedRebasable(h);
      await seedProposal(h, proposal);
      await h.pipeline.rebase(h.ctx(), proposal.id);

      const again = await h.pipeline.rebase(h.ctx(), proposal.id);

      const error = failure(again);
      expect(error.code).toBe('conflict');
      expect(error.details?.['reason']).toBe('proposal_superseded');
      expect(h.proposals.all()).toHaveLength(2);
    });

    it('discards a rebase whose fields conflict with the current revision and inserts nothing', async () => {
      const h = buildKnowledgeHarness();
      const unit = { id: testUuid(101), key: 'acme/rules/conflicting' };
      const { revision } = seedAcceptedUnit(h.state, { ...unit, statement: 'v1' });
      h.state.seedRevision({
        ...revision,
        id: 'conflict-rev-2',
        rev: 2,
        parentRevId: revision.id,
        statement: 'rewritten elsewhere',
        body: { rule: 'rewritten elsewhere' },
      });
      const proposal = updateProposal(testUuid(1), unit, 1, 'my rewrite');
      await seedProposal(h, proposal);

      const rebased = await h.pipeline.rebase(h.ctx(), proposal.id);

      expect(rebased.ok).toBe(true);
      if (!rebased.ok || rebased.value.status !== 'discarded') {
        throw new Error('expected a discard');
      }
      expect(rebased.value.reasons[0]).toContain('conflict');
      expect(h.proposals.all()).toHaveLength(1);
    });

    it('discards a rebase whose result still fails after one repair', async () => {
      const h = buildKnowledgeHarness();
      const { proposal } = seedRebasable(h);
      await seedProposal(h, proposal);
      h.validatorContext.contextFor = () => ({ allowedScopePrefixes: ['elsewhere'] });

      const rebased = await h.pipeline.rebase(h.ctx(), proposal.id);

      expect(rebased.ok && rebased.value.status).toBe('discarded');
      expect(h.repair.calls).toHaveLength(1);
      expect(h.proposals.all()).toHaveLength(1);
    });

    it('refuses to rebase an ADD, which has no base revision', async () => {
      const h = buildKnowledgeHarness();
      const proposal = addProposal(testUuid(1), 'acme/rules/add');
      await seedProposal(h, proposal);

      const rebased = await h.pipeline.rebase(h.ctx(), proposal.id);

      expect(failure(rebased).code).toBe('validation_failed');
    });

    it('reports a missing proposal as not found', async () => {
      const h = buildKnowledgeHarness();

      const rebased = await h.pipeline.rebase(h.ctx(), testUuid(77));

      expect(failure(rebased).code).toBe('not_found');
    });
  });

  describe('saveEditedVersion', () => {
    it('stores the edit as the next version without touching the old row', async () => {
      const h = buildKnowledgeHarness();
      const unit = { id: testUuid(101), key: 'acme/rules/edited' };
      seedAcceptedUnit(h.state, unit);
      const proposal = updateProposal(testUuid(1), unit, 1, 'first draft');
      await seedProposal(h, proposal);
      const edited = unitPayload({
        statement: 'second draft',
        humanStatement: 'second draft',
        body: { rule: 'second draft' },
      });

      const saved = await h.pipeline.saveEditedVersion(h.ctx('maria'), {
        proposalId: proposal.id,
        editedPayload: edited,
      });

      expect(saved.ok).toBe(true);
      if (!saved.ok || saved.value.status !== 'saved') {
        throw new Error('expected a saved version');
      }
      const savedId = saved.value.proposal.id;
      expect(saved.value.proposal).toMatchObject({
        version: 2,
        supersedesProposalId: proposal.id,
        payloadHash: hashPayload(edited),
      });
      const rows = h.proposals.all();
      expect(rows).toHaveLength(2);
      expect(rows.find((row) => row.id === proposal.id)).toMatchObject({
        status: 'open',
        payloadHash: proposal.payloadHash,
      });
      expect(rows.find((row) => row.id === savedId)?.producedBy).toBe('maria');
    });

    it('discards an edit that fails the checks after one repair and inserts nothing', async () => {
      const h = buildKnowledgeHarness();
      const unit = { id: testUuid(101), key: 'acme/rules/bad-edit' };
      seedAcceptedUnit(h.state, unit);
      const proposal = updateProposal(testUuid(1), unit, 1);
      await seedProposal(h, proposal);
      h.validatorContext.contextFor = () => ({ allowedScopePrefixes: ['elsewhere'] });

      const saved = await h.pipeline.saveEditedVersion(h.ctx(), {
        proposalId: proposal.id,
        editedPayload: unitPayload(),
      });

      expect(saved.ok && saved.value.status).toBe('discarded');
      expect(h.repair.calls).toHaveLength(1);
      expect(h.proposals.all()).toHaveLength(1);
    });

    it('forbids a machine actor and refuses a restricted edit', async () => {
      const h = buildKnowledgeHarness();
      const unit = { id: testUuid(101), key: 'acme/rules/guarded' };
      seedAcceptedUnit(h.state, unit);
      const proposal = updateProposal(testUuid(1), unit, 1);
      await seedProposal(h, proposal);

      const machine = await h.pipeline.saveEditedVersion(h.ctx('run:worker'), {
        proposalId: proposal.id,
        editedPayload: unitPayload(),
      });
      const restricted = await h.pipeline.saveEditedVersion(h.ctx(), {
        proposalId: proposal.id,
        editedPayload: unitPayload({ classification: 'restricted' }),
      });

      expect(failure(machine).code).toBe('forbidden');
      expect(failure(restricted).code).toBe('forbidden');
      expect(h.proposals.all()).toHaveLength(1);
    });
  });
});
