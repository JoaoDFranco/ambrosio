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

import { DebateArenaService } from './debate-arena-service';
import { SensorCompilerService } from './sensor-compiler-service';
import {
  EmptySyntaxEngineSource,
  InMemoryCompiledSensorRepository,
  InMemoryDebateRepository,
  RecordingSpecAmendments,
  RecordingVerdictWriter,
  ScriptedDebateTurns,
  StaticCockpitMaterial,
  StaticCriticSelector,
  StaticGroundTruth,
  StaticMergedPrCorpus,
  StaticPreferenceEvidence,
} from './testing/sensors-fakes';
import { VerificationCockpitService } from './verification-cockpit-service';

const ctx: UseCaseContext = {
  actor: 'user:owner',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

function makeDeps(): AppDeps {
  let counter = 0;
  return {
    clock: { now: () => new Date('2026-01-20T12:00:00.000Z') },
    ids: {
      next: () => {
        counter += 1;
        return `id-${String(counter).padStart(3, '0')}`;
      },
    },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    toggles: new StaticToggles(),
    settings: new StaticSettings(),
    logger: newRecordingLogger(),
  };
}

function makeSensors(deps: AppDeps): {
  service: SensorCompilerService;
  repo: InMemoryCompiledSensorRepository;
} {
  const repo = new InMemoryCompiledSensorRepository();
  const service = new SensorCompilerService(deps, {
    sensors: repo,
    evidence: new StaticPreferenceEvidence(),
    corpus: new StaticMergedPrCorpus(),
    syntax: new EmptySyntaxEngineSource(),
  });
  return { service, repo };
}

function cockpitSetup(): {
  cockpit: VerificationCockpitService;
  material: StaticCockpitMaterial;
  truth: StaticGroundTruth;
  writer: RecordingVerdictWriter;
} {
  const deps = makeDeps();
  const material = new StaticCockpitMaterial();
  const truth = new StaticGroundTruth();
  const writer = new RecordingVerdictWriter();
  const cockpit = new VerificationCockpitService(deps, {
    material,
    truth,
    verdicts: writer,
    sensors: makeSensors(deps).service,
  });
  material.subjects.set('claim_vs_code:doc-a', {
    baseRev: 4,
    payloadHash: 'sha256:aaaa',
    text: 'The function `retry` has signature retry(): Promise. It uses 3 retries.',
    anchors: [{ claimSentenceIndex: 0, repo: 'org/repo', path: 'src/retry.ts' }],
  });
  material.spans.set('org/repo:src/retry.ts:retry', {
    startLine: 10,
    endLine: 20,
    symbolExists: true,
    signature: 'retry(): Promise',
  });
  truth.shas.set('code:org/repo:src/retry.ts', 'blob-1');
  material.subjects.set('doc_vs_schema:doc-b', {
    baseRev: 1,
    payloadHash: 'sha256:bbbb',
    text: 'The column `events.ts` is a TIMESTAMP partition column.',
    anchors: [{ claimSentenceIndex: 0, asset: 'warehouse' }],
  });
  material.columns.set('warehouse', [
    { table: 'events', column: 'ts', type: 'TIMESTAMP', partition: true, grain: null },
  ]);
  truth.shas.set('schema:warehouse', 'ddl-1');
  material.subjects.set('artifact_vs_source:doc-c', {
    baseRev: 2,
    payloadHash: 'sha256:cccc',
    text: 'The contract says net 30.',
    anchors: [{ claimSentenceIndex: 0, sourceId: 's1', quote: 'net 30' }],
  });
  material.quotes.set('s1:net 30', { start: 5, end: 11 });
  truth.shas.set('source:s1', 'snap-1');
  return { cockpit, material, truth, writer };
}

describe('VerificationCockpitService rendering', () => {
  it('aligns a claim with its code span and badges it against live code', async () => {
    const { cockpit } = cockpitSetup();
    const view = await cockpit.render(ctx, { mode: 'claim_vs_code', subjectId: 'doc-a' });
    expect(view.ok).toBe(true);
    if (!view.ok) {
      return;
    }
    expect(view.value.groundTruthSha).toBe('blob-1');
    expect(view.value.claims).toHaveLength(2);
    expect(view.value.claims[0]?.span).toEqual({ kind: 'lines', startLine: 10, endLine: 20 });
    expect(view.value.claims[0]?.badges).toEqual([
      { kind: 'symbol_exists', passed: true },
      { kind: 'signature_matches', passed: true },
    ]);
    expect(view.value.claims[1]?.badges).toEqual([{ kind: 'unreferenced_claim', passed: false }]);
  });

  it('aligns a document claim with the live schema columns', async () => {
    const { cockpit } = cockpitSetup();
    const view = await cockpit.render(ctx, { mode: 'doc_vs_schema', subjectId: 'doc-b' });
    expect(view.ok).toBe(true);
    if (view.ok) {
      expect(view.value.groundTruthSha).toBe('ddl-1');
      expect(view.value.claims[0]?.span).toEqual({ kind: 'columns', columns: ['events.ts'] });
      expect(view.value.claims[0]?.badges).toEqual([
        { kind: 'column_known', passed: true },
        { kind: 'type_matches', passed: true },
        { kind: 'partition_matches', passed: true },
      ]);
    }
  });

  it('aligns an artefact claim with the verbatim quote span', async () => {
    const { cockpit } = cockpitSetup();
    const view = await cockpit.render(ctx, { mode: 'artifact_vs_source', subjectId: 'doc-c' });
    expect(view.ok).toBe(true);
    if (view.ok) {
      expect(view.value.groundTruthSha).toBe('snap-1');
      expect(view.value.claims[0]?.span).toEqual({ kind: 'quote', start: 5, end: 11 });
      expect(view.value.claims[0]?.badges).toEqual([{ kind: 'quote_found', passed: true }]);
    }
  });
});

describe('VerificationCockpitService verdicts', () => {
  async function rendered(
    setup: ReturnType<typeof cockpitSetup>,
  ): Promise<{ baseRev: number; payloadHash: string; groundTruthSha: string }> {
    const view = await setup.cockpit.render(ctx, { mode: 'claim_vs_code', subjectId: 'doc-a' });
    if (!view.ok) {
      throw new Error('render failed');
    }
    return view.value;
  }

  it('refuses a cockpit verdict from a run actor', async () => {
    const setup = cockpitSetup();
    const view = await rendered(setup);
    const result = await setup.cockpit.verdict({ ...ctx, actor: 'run:fixer-1' }, {
      mode: 'claim_vs_code',
      claimId: 'doc-a#0',
      key: 'v',
      baseRev: view.baseRev,
      payloadHash: view.payloadHash,
      renderedGroundTruthSha: view.groundTruthSha,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('forbidden');
    }
    expect(setup.writer.written).toHaveLength(0);
  });

  it('fails with ground_truth_changed and writes nothing when the code changed after render', async () => {
    const setup = cockpitSetup();
    const view = await rendered(setup);
    setup.truth.shas.set('code:org/repo:src/retry.ts', 'blob-2');
    const result = await setup.cockpit.verdict(ctx, {
      mode: 'claim_vs_code',
      claimId: 'doc-a#0',
      key: 'v',
      baseRev: view.baseRev,
      payloadHash: view.payloadHash,
      renderedGroundTruthSha: view.groundTruthSha,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('ground_truth_changed');
    }
    expect(setup.writer.written).toHaveLength(0);
  });

  it('ignores the ground-truth value the client submits and uses the live one', async () => {
    const setup = cockpitSetup();
    const view = await rendered(setup);
    const forged = await setup.cockpit.verdict(ctx, {
      mode: 'claim_vs_code',
      claimId: 'doc-a#0',
      key: 'v',
      baseRev: view.baseRev,
      payloadHash: view.payloadHash,
      renderedGroundTruthSha: 'forged-sha',
    });
    expect(forged.ok).toBe(false);
    expect(setup.writer.written).toHaveLength(0);
    const accepted = await setup.cockpit.verdict(ctx, {
      mode: 'claim_vs_code',
      claimId: 'doc-a#0',
      key: 'v',
      baseRev: view.baseRev,
      payloadHash: view.payloadHash,
      renderedGroundTruthSha: view.groundTruthSha,
    });
    expect(accepted.ok && accepted.value.outcome === 'recorded').toBe(true);
    expect(setup.writer.written[0]?.liveGroundTruthSha).toBe('blob-1');
    expect(setup.writer.written[0]?.binding).toEqual({
      baseRev: 4,
      payloadHash: 'sha256:aaaa',
      groundTruthSha: 'blob-1',
    });
  });

  it('rejects a dispute without a correction and records one with a correction', async () => {
    const setup = cockpitSetup();
    const view = await rendered(setup);
    const base = {
      mode: 'claim_vs_code' as const,
      claimId: 'doc-a#0',
      key: 'd' as const,
      baseRev: view.baseRev,
      payloadHash: view.payloadHash,
      renderedGroundTruthSha: view.groundTruthSha,
    };
    const missing = await setup.cockpit.verdict(ctx, base);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('validation_failed');
    }
    expect(setup.writer.written).toHaveLength(0);
    const disputed = await setup.cockpit.verdict(ctx, { ...base, correction: 'Use retry(n).' });
    expect(disputed.ok && disputed.value.outcome === 'correction_proposed').toBe(true);
    expect(setup.writer.written[0]?.correction).toBe('Use retry(n).');
  });

  it('records a fixer dispatch request for the f key', async () => {
    const setup = cockpitSetup();
    const view = await rendered(setup);
    const result = await setup.cockpit.verdict(ctx, {
      mode: 'claim_vs_code',
      claimId: 'doc-a#0',
      key: 'f',
      baseRev: view.baseRev,
      payloadHash: view.payloadHash,
      renderedGroundTruthSha: view.groundTruthSha,
    });
    expect(result.ok && result.value.outcome === 'fixer_dispatched').toBe(true);
    expect(setup.writer.written[0]?.action).toBe('dispatch_fixer');
  });

  it('fails with base_revision_changed when the subject moved on', async () => {
    const setup = cockpitSetup();
    const view = await rendered(setup);
    const result = await setup.cockpit.verdict(ctx, {
      mode: 'claim_vs_code',
      claimId: 'doc-a#0',
      key: 'v',
      baseRev: view.baseRev - 1,
      payloadHash: view.payloadHash,
      renderedGroundTruthSha: view.groundTruthSha,
    });
    expect(!result.ok && result.error.code === 'base_revision_changed').toBe(true);
  });
});

function debateSetup(): {
  arena: DebateArenaService;
  turns: ScriptedDebateTurns;
  critic: StaticCriticSelector;
  amendments: RecordingSpecAmendments;
  sensors: InMemoryCompiledSensorRepository;
  debates: InMemoryDebateRepository;
} {
  const deps = makeDeps();
  const turns = new ScriptedDebateTurns();
  const critic = new StaticCriticSelector();
  const amendments = new RecordingSpecAmendments();
  const sensors = makeSensors(deps);
  const debates = new InMemoryDebateRepository();
  const arena = new DebateArenaService(deps, {
    debates,
    turns,
    critic,
    amendments,
    sensors: sensors.service,
  });
  return { arena, turns, critic, amendments, sensors: sensors.repo, debates };
}

const AUTHOR = { familyId: 'frontier-family', kind: 'frontier_cloud' } as const;

function wordCount(text: string): number {
  return text.split(/\s+/).filter((word) => word.length > 0).length;
}

describe('DebateArenaService rounds', () => {
  it('stops after round three even while the sides still disagree', async () => {
    const { arena } = debateSetup();
    const started = await arena.start(ctx, { specId: 'spec-1', authorFamily: AUTHOR });
    if (!started.ok) {
      throw new Error('start failed');
    }
    for (let round = 1; round <= 3; round += 1) {
      const next = await arena.nextRound(ctx, started.value.id);
      expect(next.ok && next.value.round === round).toBe(true);
    }
    const fourth = await arena.nextRound(ctx, started.value.id);
    expect(fourth.ok).toBe(false);
    if (!fourth.ok) {
      expect(fourth.error.code).toBe('precondition_failed');
      expect(fourth.error.details?.['reason']).toBe('max_rounds');
    }
  });

  it('never stores a turn over ninety words, with a persona skin on', async () => {
    const { arena, turns } = debateSetup();
    const sentence = 'The spec leaves the retry limit open for readers to guess.';
    turns.refuterScript = [Array.from({ length: 11 }, () => sentence).join(' ')];
    turns.authorScript = [Array.from({ length: 11 }, () => sentence).join(' ')];
    const started = await arena.start(ctx, {
      specId: 'spec-1',
      authorFamily: AUTHOR,
      personaSkin: { id: 'pirate' },
    });
    if (!started.ok) {
      throw new Error('start failed');
    }
    const next = await arena.nextRound(ctx, started.value.id);
    expect(next.ok).toBe(true);
    if (!next.ok) {
      return;
    }
    expect(next.value.turns.length).toBeGreaterThan(0);
    for (const turn of next.value.turns) {
      expect(wordCount(turn.text)).toBeLessThanOrEqual(90);
      expect(turn.truncated).toBe(true);
    }
    expect(next.value.lintRecords.length).toBe(2);
  });

  it('drops a turn when no sentence passes the lint', async () => {
    const { arena, turns } = debateSetup();
    turns.refuterScript = ['Certainly, the spec has a gap.'];
    const started = await arena.start(ctx, { specId: 'spec-1', authorFamily: AUTHOR });
    if (!started.ok) {
      throw new Error('start failed');
    }
    const next = await arena.nextRound(ctx, started.value.id);
    expect(next.ok).toBe(true);
    if (next.ok) {
      expect(next.value.turns.every((turn) => turn.side === 'author')).toBe(true);
      expect(next.value.critiques).toHaveLength(0);
      expect(next.value.lintRecords.some((record) => record.dropped)).toBe(true);
    }
  });

  it('refuses a refuter from the author model family', async () => {
    const { arena, critic } = debateSetup();
    critic.family = { familyId: AUTHOR.familyId, kind: 'frontier_cloud' };
    const started = await arena.start(ctx, { specId: 'spec-1', authorFamily: AUTHOR });
    expect(started.ok).toBe(false);
    if (!started.ok) {
      expect(started.error.code).toBe('invariant_violated');
    }
  });

  it('keeps the fallback banners on the view', async () => {
    const { arena, critic } = debateSetup();
    critic.banners = ['Fallback critic in use.'];
    const started = await arena.start(ctx, { specId: 'spec-1', authorFamily: AUTHOR });
    expect(started.ok && started.value.banners[0] === 'Fallback critic in use.').toBe(true);
  });
});

describe('DebateArenaService referee', () => {
  async function threeRounds(setup: ReturnType<typeof debateSetup>): Promise<{
    debateId: string;
    critiqueIds: readonly string[];
  }> {
    setup.turns.refuterScript = [
      'The spec omits a retry limit.',
      'The spec omits an audit trail.',
      'The spec omits a rollback path.',
    ];
    const started = await setup.arena.start(ctx, { specId: 'spec-1', authorFamily: AUTHOR });
    if (!started.ok) {
      throw new Error('start failed');
    }
    let last = started.value;
    for (let round = 0; round < 3; round += 1) {
      const next = await setup.arena.nextRound(ctx, started.value.id);
      if (!next.ok) {
        throw new Error('round failed');
      }
      last = next.value;
    }
    return { debateId: last.id, critiqueIds: last.critiques.map((critique) => critique.id) };
  }

  it('applies agree, dismiss and hard constraint, and suppresses a dismissed critique later', async () => {
    const setup = debateSetup();
    const { debateId, critiqueIds } = await threeRounds(setup);
    const [first, second, third] = critiqueIds;
    if (first === undefined || second === undefined || third === undefined) {
      throw new Error('expected three critiques');
    }

    const agreed = await setup.arena.referee(ctx, debateId, { critiqueId: first, action: 'agree' });
    expect(agreed.ok).toBe(true);
    expect(setup.amendments.amendments).toHaveLength(1);
    expect(setup.amendments.amendments[0]?.text).toBe('The spec omits a retry limit.');

    const noReason = await setup.arena.referee(ctx, debateId, {
      critiqueId: second,
      action: 'dismiss',
    });
    expect(!noReason.ok && noReason.error.code === 'validation_failed').toBe(true);
    const dismissed = await setup.arena.referee(ctx, debateId, {
      critiqueId: second,
      action: 'dismiss',
      reason: 'Audit is out of scope.',
    });
    expect(dismissed.ok).toBe(true);

    const constrained = await setup.arena.referee(ctx, debateId, {
      critiqueId: third,
      action: 'hard_constraint',
      constraintRules: [
        {
          dsl: 'diff_path',
          pathGlob: 'src/**/*.ts',
          forbidAddedLinePattern: 'rollback_disabled',
          message: 'Keep rollback enabled.',
        },
      ],
    });
    expect(constrained.ok).toBe(true);
    expect(setup.amendments.constraints).toHaveLength(1);
    const staged = [...setup.sensors.rows.values()];
    expect(staged).toHaveLength(1);
    expect(staged[0]?.origin).toBe('debate_constraint');
    expect(staged[0]?.status).toBe('candidate');

    setup.turns.refuterScript = ['The spec omits an audit trail.'];
    const again = await setup.arena.start(ctx, { specId: 'spec-1', authorFamily: AUTHOR });
    if (!again.ok) {
      throw new Error('start failed');
    }
    const round = await setup.arena.nextRound(ctx, again.value.id);
    expect(round.ok).toBe(true);
    if (round.ok) {
      expect(round.value.critiques).toHaveLength(0);
      expect(round.value.suppressedCritiques).toBe(1);
      expect(round.value.turns.some((turn) => turn.side === 'refuter')).toBe(false);
    }
  });

  it('refuses a referee action from a run actor', async () => {
    const setup = debateSetup();
    const { debateId, critiqueIds } = await threeRounds(setup);
    const result = await setup.arena.referee({ ...ctx, actor: 'run:fixer-1' }, debateId, {
      critiqueId: critiqueIds[0] ?? 'missing',
      action: 'agree',
    });
    expect(!result.ok && result.error.code === 'forbidden').toBe(true);
    expect(setup.amendments.amendments).toHaveLength(0);
  });
});
