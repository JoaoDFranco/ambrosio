// SPDX-License-Identifier: Apache-2.0
import { hashPayload, type Result } from '@ambrosio/kernel';
import { ContextManifestV2Schema } from '@ambrosio/schemas';
import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';

import type { CompiledContext, StepContextRequest } from './context-pack-v2-service';
import { buildContextHarness, indexUnit, testUuid, type ContextHarness } from './testing';

const POLICY_HASH = `sha256:${'a'.repeat(64)}`;
const COMMIT = 'c'.repeat(40);
const CHANGED = '[CHANGED SINCE CHECK]';

function value<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`expected ok, got ${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

function request(overrides: Partial<StepContextRequest> = {}): StepContextRequest {
  return {
    stepId: 'step-1',
    workItemId: testUuid(2),
    agentKey: 'writer',
    modelClass: 'writer',
    taskSpec: 'Implement refund handling.',
    dossierParts: [],
    artifacts: [],
    policyBundle: { hash: POLICY_HASH, text: 'Follow the team policy.', lockedT1: [] },
    rubrics: [],
    skills: [],
    query: { text: 'refund policy', scopes: [] },
    ...overrides,
  };
}

async function compile(
  h: ContextHarness,
  overrides: Partial<StepContextRequest> = {},
): Promise<CompiledContext> {
  return value(await h.compiler.compile(h.ctx(), request(overrides)));
}

function longStatement(label: string, chars: number): string {
  return `${label} ${'x'.repeat(chars)}`;
}

function unitRefs(compiled: CompiledContext): readonly string[] {
  return compiled.manifest.items.filter((item) => item.type === 'unit').map((item) => item.ref);
}

describe('ContextCompilerService budgets', () => {
  it('returns budget_exceeded when the policy bundle alone is larger than the budget', async () => {
    const h = buildContextHarness();
    const result = await h.compiler.compile(
      h.ctx(),
      request({ policyBundle: { hash: POLICY_HASH, text: 'p'.repeat(40_000), lockedT1: [] } }),
    );
    expect(!result.ok && result.error.code).toBe('budget_exceeded');
  });

  it('returns budget_exceeded when the task spec and extras alone exceed the budget', async () => {
    const h = buildContextHarness();
    const result = await h.compiler.compile(h.ctx(), request({ taskSpec: 't'.repeat(40_000) }));
    expect(!result.ok && result.error.code).toBe('budget_exceeded');
  });

  it('never truncates the policy bundle text', async () => {
    const h = buildContextHarness();
    const text = `Policy ${'rule '.repeat(500)}end`;
    const compiled = await compile(h, { policyBundle: { hash: POLICY_HASH, text, lockedT1: [] } });
    expect(compiled.rendered).toContain(text);
  });

  it('packs at most the configured number of units', async () => {
    const h = buildContextHarness();
    h.index.lexicalUnits = Array.from({ length: 30 }, (_, i) =>
      indexUnit(`rules/u${String(i).padStart(2, '0')}`),
    );
    const compiled = await compile(h, { query: { text: 'refund policy', scopes: [], limit: 30 } });
    expect(unitRefs(compiled)).toHaveLength(20);
    expect(compiled.manifest.maxUnits).toBe(20);
  });

  it('stops adding units when the token budget is full', async () => {
    const h = buildContextHarness();
    h.settings.set('brain.pack.maxTokens', 200);
    h.index.lexicalUnits = ['a', 'b', 'c', 'd'].map((key) =>
      indexUnit(`rules/${key}`, { statement: longStatement(key, 240) }),
    );
    const compiled = await compile(h);
    expect(unitRefs(compiled).length).toBeGreaterThan(0);
    expect(unitRefs(compiled).length).toBeLessThan(4);
    expect(compiled.manifest.usedTokens).toBeLessThanOrEqual(compiled.manifest.budgetTokens);
    expect(compiled.manifest.budgetTokens).toBe(200);
  });

  it('keeps bag references within the bag budget of 1,500 tokens', async () => {
    const h = buildContextHarness({ 'bags.enabled': 'on' });
    h.bags.references = ['one', 'two', 'three'].map((key) => ({
      ref: `bag:${key}`,
      text: `Bag ${key}`,
      tokens: 700,
      unconfirmed: false,
    }));
    const compiled = await compile(h);
    const bags = compiled.manifest.items.filter((item) => item.type === 'bag');
    expect(bags.map((item) => item.ref)).toEqual(['bag:one', 'bag:two']);
    expect(bags.reduce((sum, item) => sum + item.tokens, 0)).toBeLessThanOrEqual(1500);
  });

  it('records the bag snapshot hash on every bag item', async () => {
    const h = buildContextHarness({ 'bags.enabled': 'on' });
    h.bags.references = [{ ref: 'bag:one', text: 'Bag one', tokens: 10, unconfirmed: false }];
    const compiled = await compile(h);
    const bag = compiled.manifest.items.find((item) => item.type === 'bag');
    expect(bag?.reason).toContain(h.bags.snapshotHash);
  });

  it('leaves bags out while bags.enabled is off', async () => {
    const h = buildContextHarness({ 'bags.enabled': 'off' });
    h.bags.references = [{ ref: 'bag:one', text: 'Bag one', tokens: 10, unconfirmed: false }];
    const compiled = await compile(h);
    expect(h.bags.calls).toBe(0);
    expect(compiled.manifest.items.some((item) => item.type === 'bag')).toBe(false);
  });

  it('excludes candidate bag references unless bags.useCandidates is on', async () => {
    const references = [
      { ref: 'bag:confirmed', text: 'Confirmed', tokens: 10, unconfirmed: false },
      { ref: 'bag:candidate', text: 'Candidate', tokens: 10, unconfirmed: true },
    ];
    const off = buildContextHarness({ 'bags.enabled': 'on' });
    off.bags.references = references;
    const withoutCandidates = await compile(off);
    expect(off.bags.lastInput?.includeCandidates).toBe(false);
    expect(
      withoutCandidates.manifest.items.filter((item) => item.type === 'bag').map((i) => i.ref),
    ).toEqual(['bag:confirmed']);

    const on = buildContextHarness({ 'bags.enabled': 'on', 'bags.useCandidates': 'on' });
    on.bags.references = references;
    const withCandidates = await compile(on);
    expect(on.bags.lastInput?.includeCandidates).toBe(true);
    const candidate = withCandidates.manifest.items.find((item) => item.ref === 'bag:candidate');
    expect(candidate?.flags).toContain('[UNCONFIRMED]');
  });

  it('packs the locked principles of the policy bundle', async () => {
    const h = buildContextHarness();
    const compiled = await compile(h, {
      policyBundle: {
        hash: POLICY_HASH,
        text: 'Follow the team policy.',
        lockedT1: [{ ref: 'principles/one@r1', text: 'Always cite sources.' }],
      },
    });
    expect(compiled.manifest.items.some((item) => item.type === 't1')).toBe(true);
    expect(compiled.rendered).toContain('Always cite sources.');
  });
});

describe('ContextCompilerService sections', () => {
  it('orders policy, principles, scope, request items, changes and units', async () => {
    const h = buildContextHarness();
    h.index.watermark = 3;
    h.index.lexicalUnits = [indexUnit('rules/a', { concepts: ['refund', 'policy'] })];
    h.index.changes = [{ kind: 'accepted', key: 'rules/a', revision: 2 }];
    const compiled = await compile(h, {
      previousWatermark: 1,
      dossierParts: [{ id: 'dossier-1', hash: 'h1', text: 'Dossier text.' }],
      policyBundle: {
        hash: POLICY_HASH,
        text: 'Policy.',
        lockedT1: [{ ref: 'principles/one@r1', text: 'Principle.' }],
      },
      scopeDescriptions: [{ prefix: 'src', ref: 'scope:src', text: 'Source tree.' }],
      query: { text: 'refund policy', scopes: [], touchedPaths: ['src/a.ts'] },
    });
    expect(compiled.manifest.items.map((item) => item.type)).toEqual([
      'policy',
      't1',
      'scope',
      'spec',
      'dossier',
      'unit',
    ]);
    expect(compiled.blocks.map((block) => block.kind)).toEqual([
      'policy',
      't1',
      'scope',
      'spec',
      'dossier',
      'changes',
      'unit',
    ]);
    expect(compiled.manifest.changesSinceLastRun).toEqual(['rules/a@r2 accepted']);
  });

  it('packs the most specific scope description once per covered prefix', async () => {
    const h = buildContextHarness();
    const compiled = await compile(h, {
      scopeDescriptions: [
        { prefix: 'src', ref: 'scope:src', text: 'All code.' },
        { prefix: 'src/billing', ref: 'scope:billing', text: 'Billing code.' },
      ],
      query: {
        text: 'refund policy',
        scopes: [],
        touchedPaths: ['src/billing/a.ts', 'src/billing/b.ts'],
      },
    });
    const scopes = compiled.manifest.items.filter((item) => item.type === 'scope');
    expect(scopes.map((item) => item.ref)).toEqual(['scope:billing']);
  });

  it('produces a manifest that matches the manifest schema and carries its own hash', async () => {
    const h = buildContextHarness();
    h.index.lexicalUnits = [indexUnit('rules/a')];
    const compiled = await compile(h, { baseCommit: COMMIT, repo: 'repo.example/core' });
    expect(Value.Check(ContextManifestV2Schema, compiled.manifest)).toBe(true);
    const { hash, stepId, ...body } = compiled.manifest;
    expect(stepId).toBe('step-1');
    expect(hash).toBe(hashPayload(body));
    expect(compiled.manifest.baseCommit).toBe(COMMIT);
    expect(compiled.manifest.changesetWatermark).toBe(1);
  });

  it('caps the changes since the last run at ten one-line diffs', async () => {
    const h = buildContextHarness();
    h.index.watermark = 5;
    h.index.changes = Array.from({ length: 12 }, (_, i) => ({
      kind: 'accepted' as const,
      key: `rules/k${String(i).padStart(2, '0')}`,
      revision: 2,
    }));
    const compiled = await compile(h, { previousWatermark: 1 });
    expect(compiled.manifest.changesSinceLastRun).toHaveLength(10);
    expect(h.index.lastChangeWindow).toEqual({ fromWatermark: 1, toWatermark: 5 });
  });

  it('lists no changes without a previous watermark and reads none', async () => {
    const h = buildContextHarness();
    h.index.changes = [{ kind: 'accepted', key: 'rules/a', revision: 2 }];
    const compiled = await compile(h);
    expect(compiled.manifest.changesSinceLastRun).toEqual([]);
    expect(h.index.calls.changesBetween).toBe(0);
  });

  it('packs without the change list when it cannot be read', async () => {
    const h = buildContextHarness();
    h.index.watermark = 4;
    h.index.changesBetween = () =>
      Promise.resolve({ ok: false, error: { code: 'unavailable', message: 'down' } });
    const compiled = await compile(h, { previousWatermark: 1 });
    expect(compiled.manifest.changesSinceLastRun).toEqual([]);
  });
});

describe('ContextCompilerService determinism', () => {
  it('gives the writer and the reviewer the same manifest hash at the same watermark', async () => {
    const h = buildContextHarness();
    h.index.watermark = 4;
    h.index.lexicalUnits = [indexUnit('rules/a'), indexUnit('rules/b')];
    h.index.changes = [{ kind: 'deprecated', key: 'rules/old', revision: 3 }];
    const writer = await compile(h, {
      agentKey: 'writer',
      modelClass: 'writer',
      previousWatermark: 1,
    });
    h.index.lexicalUnits = [indexUnit('rules/a'), indexUnit('rules/b'), indexUnit('rules/late')];
    const reviewer = await compile(h, {
      agentKey: 'reviewer',
      modelClass: 'reviewer',
      previousWatermark: 1,
      watermark: writer.manifest.changesetWatermark,
    });
    expect(reviewer.manifest.hash).toBe(writer.manifest.hash);
    expect(reviewer.manifest.changesSinceLastRun).toEqual(writer.manifest.changesSinceLastRun);
  });

  it('keeps the same items for steps that share a watermark but differ in step id', async () => {
    const h = buildContextHarness();
    h.index.lexicalUnits = [indexUnit('rules/a')];
    const writer = await compile(h, { stepId: 'step-write', watermark: 1 });
    h.cache.entries.clear();
    const reviewer = await compile(h, { stepId: 'step-review', watermark: 1 });
    expect(writer.manifest.stepId).toBe('step-write');
    expect(reviewer.manifest.stepId).toBe('step-review');
    expect(reviewer.manifest.hash).toBe(writer.manifest.hash);
    expect(reviewer.manifest.items).toEqual(writer.manifest.items);
    expect(reviewer.manifest.changesetWatermark).toBe(writer.manifest.changesetWatermark);
  });

  it('renders identical inputs to byte-identical output', async () => {
    const first = buildContextHarness();
    const second = buildContextHarness();
    for (const h of [first, second]) {
      h.index.lexicalUnits = [
        indexUnit('rules/a', { concepts: ['refund'] }),
        indexUnit('rules/b', { disputed: true }),
      ];
    }
    const a = await compile(first);
    const b = await compile(second);
    expect(b.rendered).toBe(a.rendered);
    expect(b.manifest.hash).toBe(a.manifest.hash);
  });

  it('pins the watermark of the request in the manifest', async () => {
    const h = buildContextHarness();
    h.index.watermark = 9;
    const compiled = await compile(h, { watermark: 4 });
    expect(compiled.manifest.changesetWatermark).toBe(4);
    expect(h.index.calls.currentWatermark).toBe(0);
  });
});

describe('ContextCompilerService freshness', () => {
  function anchored(key: string, path: string) {
    return indexUnit(key, { anchors: [{ path, blobSha: 'b'.repeat(40) }] });
  }

  it('calls the anchor checker exactly once per compile for every anchor', async () => {
    const h = buildContextHarness();
    h.index.lexicalUnits = [
      anchored('rules/a', 'src/a.ts'),
      anchored('rules/b', 'src/b.ts'),
      anchored('rules/c', 'src/c.ts'),
    ];
    await compile(h, { baseCommit: COMMIT, repo: 'repo.example/core' });
    expect(h.anchors.calls).toHaveLength(1);
    expect(h.anchors.calls[0]?.anchors.map((anchor) => anchor.path)).toEqual([
      'src/a.ts',
      'src/b.ts',
      'src/c.ts',
    ]);
    expect(h.anchors.calls[0]).toMatchObject({ repo: 'repo.example/core', baseCommit: COMMIT });
  });

  it('does not call the anchor checker without a base commit and repository', async () => {
    const h = buildContextHarness();
    h.index.lexicalUnits = [anchored('rules/a', 'src/a.ts')];
    await compile(h);
    await compile(h, { baseCommit: COMMIT });
    expect(h.anchors.calls).toHaveLength(0);
  });

  it('marks a unit whose anchored blob changed and nothing else, without writing it back', async () => {
    const h = buildContextHarness();
    const changed = anchored('rules/a', 'src/a.ts');
    const steady = anchored('rules/b', 'src/b.ts');
    h.index.lexicalUnits = [changed, steady];
    h.anchors.changedUnitIds = new Set([changed.unitId]);
    const marked = await compile(h, { baseCommit: COMMIT, repo: 'repo.example/core' });
    const flagsOf = (key: string) =>
      marked.manifest.items.find((item) => item.ref === key)?.flags ?? [];
    expect(flagsOf('rules/a@r1')).toContain(CHANGED);
    expect(flagsOf('rules/b@r1')).not.toContain(CHANGED);
    expect(marked.rendered).toContain(`rules/a@r1 ${CHANGED}`);

    h.anchors.changedUnitIds = new Set();
    h.cache.entries.clear();
    const clean = await compile(h, { baseCommit: COMMIT, repo: 'repo.example/core' });
    expect(clean.rendered).not.toContain(CHANGED);
    expect(Object.getOwnPropertyNames(Object.getPrototypeOf(h.anchors))).toEqual([
      'constructor',
      'check',
    ]);
  });

  it('packs without marks when the anchor check fails', async () => {
    const h = buildContextHarness();
    h.index.lexicalUnits = [anchored('rules/a', 'src/a.ts')];
    h.anchors.fail = true;
    const compiled = await compile(h, { baseCommit: COMMIT, repo: 'repo.example/core' });
    expect(compiled.rendered).not.toContain(CHANGED);
    expect(unitRefs(compiled)).toEqual(['rules/a@r1']);
  });

  it('renders a successor pointer for a superseded unit', async () => {
    const h = buildContextHarness();
    h.index.lexicalUnits = [
      indexUnit('rules/old', { successor: { key: 'rules/new', revision: 3 } }),
    ];
    const compiled = await compile(h);
    expect(compiled.rendered).toContain('superseded-by rules/new@r3');
    expect(compiled.manifest.items.find((item) => item.type === 'unit')?.reason).toContain(
      'superseded-by rules/new@r3',
    );
  });

  it('marks machine-only units and carries the brain label of mounted brains', async () => {
    const h = buildContextHarness();
    h.index.lexicalUnits = [
      indexUnit('rules/a', { machineOnly: true, originBrain: 'brain-x', disputed: true }),
    ];
    const compiled = await compile(h);
    const item = compiled.manifest.items.find((entry) => entry.type === 'unit');
    expect(item?.flags).toEqual(
      expect.arrayContaining(['[UNCONFIRMED]', '[DISPUTED]', '[BRAIN: brain-x]']),
    );
    expect(compiled.manifest.federatedBrainsMounted).toEqual(['brain-x']);
  });
});

describe('ContextCompilerService coverage', () => {
  it('opens one question for the concept a half-covered pack misses', async () => {
    const h = buildContextHarness();
    h.index.lexicalUnits = [indexUnit('rules/a', { concepts: ['refund'] })];
    const compiled = await compile(h);
    expect(compiled.manifest.coverage).toMatchObject({
      ratio: 0.5,
      matchedConcepts: ['refund'],
      missingConcepts: ['policy'],
      gapInstruction: 'Ask or state this gap; do not guess.',
    });
    expect(compiled.rendered).toContain('Ask or state this gap; do not guess.');
    expect(h.pipeline.submitted).toHaveLength(1);
    const proposal = h.pipeline.submitted[0]?.proposal;
    expect(proposal).toMatchObject({ kind: 'ku_create', op: 'ADD' });
    expect(JSON.stringify(proposal?.payload)).toContain('policy');
  });

  it('submits coverage questions for human review with validation still pending', async () => {
    const h = buildContextHarness();
    h.index.lexicalUnits = [indexUnit('rules/a', { concepts: ['refund'] })];
    await compile(h);
    const proposal = h.pipeline.submitted[0]?.proposal;
    expect(proposal?.riskClass).not.toBe('A');
    expect(proposal?.riskClass).toBe('C');
    expect(proposal?.validation).toEqual({
      schemaOk: false,
      citationSpansOk: false,
      classificationOk: false,
      scopeOk: false,
      flags: ['validation_pending'],
    });
  });

  it('opens no duplicate questions when the same step is compiled again', async () => {
    const h = buildContextHarness();
    h.index.lexicalUnits = [indexUnit('rules/a', { concepts: ['refund'] })];
    await compile(h);
    h.cache.entries.clear();
    await compile(h);
    expect(h.pipeline.submitted).toHaveLength(1);
  });

  it('opens a question per missing concept for different work items', async () => {
    const h = buildContextHarness();
    h.index.lexicalUnits = [indexUnit('rules/a', { concepts: ['refund'] })];
    await compile(h, { workItemId: testUuid(5) });
    await compile(h, { workItemId: testUuid(6) });
    expect(h.pipeline.submitted).toHaveLength(2);
  });

  it('opens no question when the coverage reaches the threshold', async () => {
    const h = buildContextHarness();
    h.index.lexicalUnits = [indexUnit('rules/a', { concepts: ['refund', 'policy'] })];
    const compiled = await compile(h);
    expect(compiled.manifest.coverage.ratio).toBe(1);
    expect(compiled.manifest.coverage.missingConcepts).toEqual([]);
    expect(h.pipeline.submitted).toHaveLength(0);
  });

  it('still compiles when a coverage question cannot be submitted', async () => {
    const h = buildContextHarness();
    h.pipeline.fail = true;
    h.index.lexicalUnits = [indexUnit('rules/a', { concepts: ['refund'] })];
    const compiled = await compile(h);
    expect(compiled.manifest.coverage.missingConcepts).toEqual(['policy']);
    expect(h.logger.entries.some((entry) => entry.level === 'warn')).toBe(true);
  });
});

describe('ContextCompilerService classification', () => {
  it('counts a restricted dossier part as excluded and leaves its text out', async () => {
    const h = buildContextHarness();
    h.gate.blockedFragments.push('TOP-SECRET');
    const compiled = await compile(h, {
      dossierParts: [
        { id: 'dossier-ok', hash: 'h1', text: 'Plain dossier notes.' },
        { id: 'dossier-secret', hash: 'h2', text: 'TOP-SECRET launch plan.' },
      ],
    });
    expect(compiled.manifest.exclusions.restricted).toBe(1);
    expect(compiled.rendered).not.toContain('TOP-SECRET');
    expect(compiled.rendered).toContain('Plain dossier notes.');
    expect(compiled.manifest.items.map((item) => item.ref)).not.toContain('dossier-secret');
    expect(JSON.stringify(compiled)).not.toContain('TOP-SECRET');
  });

  it('gates artifacts, rubrics, skills, principles and scope descriptions', async () => {
    const h = buildContextHarness();
    h.gate.blockedFragments.push('TOP-SECRET');
    const compiled = await compile(h, {
      artifacts: [{ ref: 'artifact:a', text: 'TOP-SECRET artifact' }],
      rubrics: [{ ref: 'rubric:a', text: 'TOP-SECRET rubric' }],
      skills: [{ ref: 'skill:a', text: 'TOP-SECRET skill' }],
      policyBundle: {
        hash: POLICY_HASH,
        text: 'Policy.',
        lockedT1: [{ ref: 'principles/a@r1', text: 'TOP-SECRET principle' }],
      },
      scopeDescriptions: [{ prefix: 'src', ref: 'scope:src', text: 'TOP-SECRET scope' }],
      query: { text: 'refund policy', scopes: [], touchedPaths: ['src/a.ts'] },
    });
    expect(compiled.manifest.exclusions.restricted).toBe(5);
    expect(compiled.rendered).not.toContain('TOP-SECRET');
  });

  it('counts a unit the gate blocks and keeps its statement out of the pack', async () => {
    const h = buildContextHarness();
    h.gate.blockedRefs.add('rules/b@r1');
    h.index.lexicalUnits = [
      indexUnit('rules/a'),
      indexUnit('rules/b', { statement: 'Blocked statement text' }),
    ];
    const compiled = await compile(h);
    expect(unitRefs(compiled)).toEqual(['rules/a@r1']);
    expect(compiled.manifest.exclusions.restricted).toBe(1);
    expect(compiled.rendered).not.toContain('Blocked statement text');
  });

  it('refuses a task spec that may not enter a prompt', async () => {
    const h = buildContextHarness();
    h.gate.blockedFragments.push('TOP-SECRET');
    const result = await h.compiler.compile(h.ctx(), request({ taskSpec: 'TOP-SECRET plan' }));
    expect(!result.ok && result.error.code).toBe('forbidden');
  });

  it('keeps restricted units out of the pack even when the index returns them', async () => {
    const h = buildContextHarness();
    h.index.lexicalUnits = [
      indexUnit('rules/a'),
      indexUnit('rules/restricted', { classification: 'restricted' }),
    ];
    const compiled = await compile(h);
    expect(unitRefs(compiled)).toEqual(['rules/a@r1']);
  });

  it('fails when retrieval is unavailable', async () => {
    const h = buildContextHarness();
    h.index.failing.add('lexical');
    const result = await h.compiler.compile(h.ctx(), request());
    expect(!result.ok && result.error.code).toBe('unavailable');
  });
});

describe('ContextCompilerService citations', () => {
  async function compiledWithUnit(): Promise<{ h: ContextHarness; compiled: CompiledContext }> {
    const h = buildContextHarness();
    h.index.lexicalUnits = [indexUnit('rules/a'), indexUnit('rules/b')];
    return { h, compiled: await compile(h) };
  }

  it('accepts claims that cite the manifest or the tool log', async () => {
    const { h, compiled } = await compiledWithUnit();
    const toolId = '11111111-1111-4111-8111-111111111111';
    const report = value(
      h.compiler.validateCitations(
        compiled.manifest,
        [{ id: toolId, tool: 'run_tests' }],
        `Refunds need approval [rules/a@r1]\nTests passed [${toolId}]`,
      ),
    );
    expect(report.issues).toEqual([]);
  });

  it('flags an uncited claim', async () => {
    const { h, compiled } = await compiledWithUnit();
    const report = value(
      h.compiler.validateCitations(compiled.manifest, [], 'Refunds are always allowed.'),
    );
    expect(report.issues).toEqual([{ kind: 'uncited', claimId: 'claim-1' }]);
  });

  it('flags a citation outside the manifest and the tool log', async () => {
    const { h, compiled } = await compiledWithUnit();
    const report = value(
      h.compiler.validateCitations(
        compiled.manifest,
        [],
        'Something [rules/unknown@r1]\nElse [22222222-2222-4222-8222-222222222222]',
      ),
    );
    expect(report.issues).toEqual([
      { kind: 'unknown_ref', claimId: 'claim-1', citation: 'rules/unknown@r1' },
      {
        kind: 'unknown_ref',
        claimId: 'claim-2',
        citation: '22222222-2222-4222-8222-222222222222',
      },
    ]);
  });

  it('flags a citation of a revision the manifest does not hold', async () => {
    const { h, compiled } = await compiledWithUnit();
    const report = value(
      h.compiler.validateCitations(compiled.manifest, [], 'Old fact [rules/a@r5]'),
    );
    expect(report.issues).toEqual([
      {
        kind: 'revision_mismatch',
        claimId: 'claim-1',
        citation: 'rules/a@r5',
        manifestRevision: 1,
        citedRevision: 5,
      },
    ]);
  });
});

describe('ContextCompilerService pack use', () => {
  const DAY_MS = 86_400_000;

  async function manifestOfTwoUnits(h: ContextHarness): Promise<CompiledContext> {
    h.index.lexicalUnits = [indexUnit('rules/a'), indexUnit('rules/b')];
    return compile(h);
  }

  function seed(h: ContextHarness, daysAgo: number, ratios: readonly number[]): void {
    const at = new Date(h.clock.now().getTime() - daysAgo * DAY_MS).toISOString();
    for (const ratio of ratios) {
      h.packUse.rows.push({ stepId: `seed-${daysAgo}`, at, ratio });
    }
  }

  it('records the share of packed units the answer cited', async () => {
    const h = buildContextHarness();
    const compiled = await manifestOfTwoUnits(h);
    const outcome = value(
      await h.compiler.recordPackUse(h.ctx(), {
        stepId: 'step-1',
        manifest: compiled.manifest,
        citedKeys: ['rules/a@r1'],
      }),
    );
    expect(outcome.ratio).toBe(0.5);
    expect(h.packUse.rows).toEqual([{ stepId: 'step-1', at: h.clock.iso(), ratio: 0.5 }]);
  });

  it('has a ratio of zero when nothing is packed', async () => {
    const h = buildContextHarness();
    const compiled = await compile(h);
    const outcome = value(
      await h.compiler.recordPackUse(h.ctx(), {
        stepId: 'step-1',
        manifest: compiled.manifest,
        citedKeys: ['rules/a@r1'],
      }),
    );
    expect(outcome.ratio).toBe(0);
  });

  it('raises an alert when the 7-day median falls more than 0.10 below the previous 7 days', async () => {
    const h = buildContextHarness();
    const compiled = await manifestOfTwoUnits(h);
    seed(h, 10, [0.8, 0.8, 0.8]);
    seed(h, 3, [0.6, 0.6]);
    const outcome = value(
      await h.compiler.recordPackUse(h.ctx(), {
        stepId: 'step-1',
        manifest: compiled.manifest,
        citedKeys: ['rules/a@r1'],
      }),
    );
    expect(outcome.alert).toBe(true);
  });

  it('raises no alert for a drop of 0.10 or less', async () => {
    const h = buildContextHarness();
    const compiled = await manifestOfTwoUnits(h);
    seed(h, 10, [0.8, 0.8, 0.8]);
    seed(h, 3, [0.75, 0.75]);
    const outcome = value(
      await h.compiler.recordPackUse(h.ctx(), {
        stepId: 'step-1',
        manifest: compiled.manifest,
        citedKeys: ['rules/a@r1', 'rules/b@r1'],
      }),
    );
    expect(outcome.alert).toBe(false);
  });

  it('raises no alert without a previous window to compare with', async () => {
    const h = buildContextHarness();
    const compiled = await manifestOfTwoUnits(h);
    seed(h, 3, [0.1, 0.1]);
    const outcome = value(
      await h.compiler.recordPackUse(h.ctx(), {
        stepId: 'step-1',
        manifest: compiled.manifest,
        citedKeys: [],
      }),
    );
    expect(outcome.alert).toBe(false);
  });

  it('returns the ratio and logs when the pack-use write fails', async () => {
    const h = buildContextHarness();
    const compiled = await manifestOfTwoUnits(h);
    h.packUse.failRecord = true;
    const outcome = value(
      await h.compiler.recordPackUse(h.ctx(), {
        stepId: 'step-1',
        manifest: compiled.manifest,
        citedKeys: ['rules/b@r1'],
      }),
    );
    expect(outcome.ratio).toBe(0.5);
    expect(h.logger.entries.some((entry) => entry.level === 'warn')).toBe(true);
  });
});
