// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Type } from '@sinclair/typebox';

import {
  checkSemanticOutput,
  countBy,
  createCapabilityState,
  dedupeBy,
  exactLookup,
  meanBy,
  registerCitation,
  resolveHandles,
  setIntersection,
  sortChronological,
  sumBy,
  topologicalSort,
  verifyExtractiveNumbers,
  type CapabilityState,
  type SemanticPrimitive,
} from './capability-state-and-primitives';
import { assembleDigest, planDigestDag, type DigestFact } from './library/digest-and-synthesis-dag';
import {
  FROZEN_CAPABILITY_LIBRARY,
  getCapability,
  verifyCapabilityManifest,
} from './library/frozen-capability-library';
import {
  createStageEngine,
  verifyReceiptChain,
  type StageDefinition,
  type StageEngine,
  type WorkflowDefinitionSpec,
} from './stage-engine';

const TextOutput = Type.Object({ text: Type.String(), next: Type.Optional(Type.String()) });
const AnyInput = Type.Object({ topic: Type.String() });

function stage(
  id: string,
  targets: readonly string[],
  next: (output: { text: string }) => string,
  maxRetries = 1,
): StageDefinition {
  return {
    id,
    inputSchema: AnyInput,
    outputSchema: TextOutput,
    maxRetries,
    targets,
    next: (output) => next(output as { text: string }),
  };
}

const DEFINITION: WorkflowDefinitionSpec = {
  id: 'demo',
  stages: [
    stage('one', ['two'], () => 'two'),
    stage('two', ['three', 'four'], (output) => (output.text === 'branch' ? 'four' : 'three')),
    stage('three', ['four'], () => 'four'),
    stage('four', ['complete'], () => 'complete'),
  ],
};

function engineOf(definition: WorkflowDefinitionSpec): StageEngine {
  const created = createStageEngine(definition);
  if (!created.ok) throw new Error(created.error.message);
  return created.value;
}

describe('stage engine', () => {
  it('rejects skipping from the second stage to the fourth', () => {
    const engine = engineOf(DEFINITION);
    const started = engine.start('wf', { topic: 'x' });
    if (!started.ok) throw new Error('start failed');
    const first = engine.complete(started.value, 'one', { text: 'a' });
    if (!first.ok) throw new Error('first failed');
    const skipped = engine.complete(first.value.state, 'four', { text: 'z' });
    expect(!skipped.ok && skipped.error.code).toBe('conflict');
  });

  it('ignores a model-claimed next stage and follows the deterministic branch', () => {
    const engine = engineOf(DEFINITION);
    const started = engine.start('wf', { topic: 'x' });
    if (!started.ok) throw new Error('start failed');
    const first = engine.complete(started.value, 'one', { text: 'a', next: 'four' });
    if (!first.ok) throw new Error('first failed');
    expect(first.value.state.currentStageId).toBe('two');
    const second = engine.complete(first.value.state, 'two', { text: 'plain', next: 'complete' });
    expect(second.ok && second.value.state.currentStageId).toBe('three');
  });

  it('rejects output that does not match the stage schema', () => {
    const engine = engineOf(DEFINITION);
    const started = engine.start('wf', { topic: 'x' });
    if (!started.ok) throw new Error('start failed');
    const bad = engine.complete(started.value, 'one', { wrong: true });
    expect(!bad.ok && bad.error.code).toBe('validation_failed');
  });

  it('retries a failed stage until the budget is spent and then halts', () => {
    const engine = engineOf(DEFINITION);
    const started = engine.start('wf', { topic: 'x' });
    if (!started.ok) throw new Error('start failed');
    const retry = engine.fail(started.value, 'one', 'bad output');
    expect(retry.ok && retry.value.halted).toBe(false);
    if (!retry.ok) throw new Error('retry failed');
    const halted = engine.fail(retry.value, 'one', 'bad output again');
    expect(halted.ok && halted.value.halted).toBe(true);
    if (!halted.ok) throw new Error('halt failed');
    const after = engine.complete(halted.value, 'one', { text: 'late' });
    expect(!after.ok && after.error.code).toBe('conflict');
  });

  it('chains receipts and detects a tampered receipt', () => {
    const engine = engineOf(DEFINITION);
    const state = engine.start('wf', { topic: 'x' });
    if (!state.ok) throw new Error('start failed');
    let current = state.value;
    for (const id of ['one', 'two', 'three', 'four']) {
      const done = engine.complete(current, id, { text: id });
      if (!done.ok) throw new Error('step failed');
      current = done.value.state;
    }
    expect(current.currentStageId).toBe('complete');
    expect(verifyReceiptChain(current.receipts, DEFINITION).ok).toBe(true);

    const tampered = current.receipts.map((receipt, index) =>
      index === 1 ? { ...receipt, outputSha256: `sha256:${'0'.repeat(64)}` } : receipt,
    );
    const result = verifyReceiptChain(tampered, DEFINITION);
    expect(!result.ok && result.error.code).toBe('invariant_violated');

    const dropped = current.receipts.filter((_, index) => index !== 1);
    expect(verifyReceiptChain(dropped, DEFINITION).ok).toBe(false);
  });

  it('rejects invalid definitions', () => {
    const duplicate = createStageEngine({
      id: 'd',
      stages: [
        stage('a', ['complete'], () => 'complete'),
        stage('a', ['complete'], () => 'complete'),
      ],
    });
    expect(duplicate.ok).toBe(false);
    const unknown = createStageEngine({
      id: 'd',
      stages: [stage('a', ['missing'], () => 'missing')],
    });
    expect(unknown.ok).toBe(false);
    const cycle = createStageEngine({
      id: 'd',
      stages: [stage('a', ['b'], () => 'b'), stage('b', ['a', 'complete'], () => 'a')],
    });
    expect(!cycle.ok && cycle.error.details?.['reason']).toBe('cycle');
    const neverCompletes = createStageEngine({ id: 'd', stages: [stage('a', ['a'], () => 'a')] });
    expect(!neverCompletes.ok && neverCompletes.error.details?.['reason']).toBe(
      'complete_unreachable',
    );
    const retryLoop = createStageEngine({
      id: 'd',
      stages: [stage('a', ['a', 'complete'], () => 'complete')],
    });
    expect(retryLoop.ok).toBe(true);
  });
});

function stateWith(...entries: { numbers: readonly number[] }[]): {
  state: CapabilityState;
  handles: string[];
} {
  let state = createCapabilityState();
  let counter = 0;
  const handles: string[] = [];
  for (const [index, entry] of entries.entries()) {
    const registered = registerCitation(
      state,
      {
        citationId: `doc-${index}`,
        locator: `p.${index + 1}`,
        unitRef: `unit-${index}@r1`,
        rawNumbers: entry.numbers,
      },
      { next: () => counter++ },
    );
    state = registered.state;
    handles.push(registered.handle);
  }
  return { state, handles };
}

describe('capability state', () => {
  it('issues sequential handles without mutating the earlier state', () => {
    const empty = createCapabilityState();
    const { state, handles } = stateWith({ numbers: [] }, { numbers: [] });
    expect(handles).toEqual(['REF_0', 'REF_1']);
    expect(empty.entries.size).toBe(0);
    expect(state.entries.size).toBe(2);
  });

  it('resolves known handles to their citation', () => {
    const { state } = stateWith({ numbers: [] });
    const resolved = resolveHandles('See [REF_0] for details.', state);
    expect(resolved).toEqual({ ok: true, value: 'See [doc-0 p.1] for details.' });
  });

  it('rejects a forged handle', () => {
    const { state } = stateWith({ numbers: [] });
    const result = resolveHandles('Claim [REF_9].', state);
    expect(!result.ok && result.error.details?.['reason']).toBe('forged_citation_handle');
    expect(!result.ok && result.error.details?.['handle']).toBe('REF_9');
  });

  it('detects a number the cited source does not contain', () => {
    const { state } = stateWith({ numbers: [12, 3.5] });
    expect(verifyExtractiveNumbers('Rose to 12 and 3.5 [REF_0].', state).ok).toBe(true);
    const drift = verifyExtractiveNumbers('Rose to 13 [REF_0].', state);
    expect(!drift.ok && drift.error.details?.['reason']).toBe('numeric_drift');
    expect(verifyExtractiveNumbers('There were 7 incidents.', state).ok).toBe(false);
  });
});

describe('code primitives', () => {
  it('looks up, intersects, dedupes and counts deterministically', () => {
    const items = [{ k: 'a' }, { k: 'b' }, { k: 'a' }];
    expect(exactLookup(items, (item) => item.k, 'a')).toHaveLength(2);
    expect(setIntersection([3, 1, 2, 2], [2, 3, 9])).toEqual([3, 2]);
    expect(dedupeBy(items, (item) => item.k)).toHaveLength(2);
    expect(countBy(items, (item) => item.k)).toEqual([
      { key: 'a', count: 2 },
      { key: 'b', count: 1 },
    ]);
  });

  it('sorts chronologically and keeps equal timestamps stable', () => {
    const events = [
      { id: 1, at: '2026-01-02T00:00:00Z' },
      { id: 2, at: '2026-01-01T00:00:00Z' },
      { id: 3, at: '2026-01-01T00:00:00Z' },
    ];
    const sorted = sortChronological(events, (event) => event.at);
    expect(sorted.ok && sorted.value.map((event) => event.id)).toEqual([2, 3, 1]);
    expect(sortChronological([{ at: 'not a date' }], (event) => event.at).ok).toBe(false);
  });

  it('orders a graph topologically and reports a cycle as a conflict', () => {
    const order = topologicalSort(
      ['c', 'a', 'b'],
      [
        { from: 'a', to: 'c' },
        { from: 'b', to: 'c' },
      ],
    );
    expect(order).toEqual({ ok: true, value: ['a', 'b', 'c'] });
    const cycle = topologicalSort(
      ['a', 'b'],
      [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'a' },
      ],
    );
    expect(!cycle.ok && cycle.error.code).toBe('conflict');
  });

  it('sums and averages without floating drift', () => {
    const values = [0.1, 0.2, 0.3];
    expect(sumBy(values, (value) => value)).toBe(0.6);
    expect(meanBy(values, (value) => value)).toEqual({ ok: true, value: 0.2 });
    expect(meanBy([], (value: number) => value).ok).toBe(false);
  });

  it('enforces the schema and word cap on semantic output', () => {
    const primitive: SemanticPrimitive = {
      id: 'summarise',
      inputSchema: Type.Object({}),
      outputSchema: Type.Object({ text: Type.String() }),
      maxWords: 180,
    };
    expect(checkSemanticOutput({ text: 'short' }, primitive).ok).toBe(true);
    expect(checkSemanticOutput({ wrong: 1 }, primitive).ok).toBe(false);
    const long = checkSemanticOutput(
      { text: Array.from({ length: 181 }, () => 'w').join(' ') },
      primitive,
    );
    expect(!long.ok && long.error.details?.['reason']).toBe('word_cap_exceeded');
  });
});

describe('digest DAG', () => {
  const facts: DigestFact[] = [
    { factId: 'f3', projectId: 'beta', scope: 'ops', handle: 'REF_2' },
    { factId: 'f1', projectId: 'alpha', scope: 'ops', handle: 'REF_0' },
    { factId: 'f2', projectId: 'alpha', scope: 'api', handle: 'REF_1' },
    { factId: 'f4', projectId: 'alpha', scope: 'api', handle: 'REF_3' },
  ];

  it('groups facts by project then scope in sorted order', () => {
    const dag = planDigestDag(facts);
    expect(dag.workers.map((worker) => worker.id)).toEqual([
      'worker:alpha:api',
      'worker:alpha:ops',
      'worker:beta:ops',
    ]);
    expect(dag.workers[0]?.factIds).toEqual(['f2', 'f4']);
    expect(dag.map.inputs).toHaveLength(3);
    expect(dag.synthesizer.inputs).toEqual(['digest-map']);
  });

  it('rejects headline and summary layers that exceed the word caps', () => {
    const { state } = stateWith(
      { numbers: [4] },
      { numbers: [] },
      { numbers: [] },
      { numbers: [] },
    );
    const dag = planDigestDag(facts.slice(1, 3));
    const long = Array.from({ length: 40 }, () => 'word').join(' ');
    const outputs = {
      'worker:alpha:api': { headline: long, summary: long, body: 'Total was 4 [REF_0].' },
      'worker:alpha:ops': { headline: long, summary: long, body: 'Nothing else [REF_1].' },
    };
    const digest = assembleDigest(dag, outputs, state);
    expect(digest.ok).toBe(false);
    if (!digest.ok) {
      expect(digest.error.details?.['reason']).toBe('word_cap_exceeded');
    }
  });

  it('keeps every worker headline in L0 when the combined layer is within the cap', () => {
    const { state } = stateWith({ numbers: [1] }, { numbers: [2] });
    const dag = planDigestDag([
      { factId: 'f2', projectId: 'alpha', scope: 'ops', handle: 'REF_0' },
      { factId: 'f4', projectId: 'alpha', scope: 'api', handle: 'REF_1' },
    ]);
    const outputs = {
      'worker:alpha:api': { headline: 'api ready [REF_1]', summary: 'api ok', body: 'one [REF_1]' },
      'worker:alpha:ops': { headline: 'ops steady [REF_0]', summary: 'ops ok', body: 'two [REF_0]' },
    };
    const digest = assembleDigest(dag, outputs, state);
    expect(digest.ok).toBe(true);
    if (digest.ok) {
      expect(digest.value.L0).toContain('api ready');
      expect(digest.value.L0).toContain('ops steady');
      expect(digest.value.L2).toContain('[doc-0 p.1]');
    }
  });

  it('fails when a worker output is missing or forged', () => {
    const { state } = stateWith({ numbers: [] });
    const dag = planDigestDag(facts.slice(1, 3));
    const missing = assembleDigest(dag, {}, state);
    expect(!missing.ok && missing.error.code).toBe('precondition_failed');
    const forged = assembleDigest(
      planDigestDag([facts[1] as DigestFact]),
      { 'worker:alpha:ops': { headline: 'h', summary: 's', body: 'b [REF_9]' } },
      state,
    );
    expect(forged.ok).toBe(false);
    const oversized = assembleDigest(
      planDigestDag([facts[1] as DigestFact]),
      {
        'worker:alpha:ops': {
          headline: 'h',
          summary: 's',
          body: Array.from({ length: 200 }, () => 'w').join(' '),
        },
      },
      state,
    );
    expect(!oversized.ok && oversized.error.details?.['reason']).toBe('word_cap_exceeded');
  });
});

const RECORDED_HASHES: Readonly<Record<string, string>> = {
  'contradiction-multi-hop':
    'sha256:2bd5c1604a0a3ed04ced603d1b88bf53b3d4bb1c44954bd8d51835973bf97c10',
  'schema-to-doc-audit': 'sha256:c71634da032640496c792fc8345348f4dba5852739b5b30ba3019c086919eff9',
  'project-digest-dag': 'sha256:7a0f0138bad26389fefa9182fbf9f53e0e427fa786c4bee26a3cc56444b7dc5a',
  'blind-comprehension-check':
    'sha256:aff7c75a31c4310d213ce31a549cee7f13aaedcce726d4beb12328dcc75ed594',
};

describe('frozen capability library', () => {
  it('matches the recorded manifest hashes', () => {
    expect(FROZEN_CAPABILITY_LIBRARY.map((manifest) => manifest.id).sort()).toEqual(
      Object.keys(RECORDED_HASHES).sort(),
    );
    for (const manifest of FROZEN_CAPABILITY_LIBRARY) {
      expect(manifest.manifestSha256).toBe(RECORDED_HASHES[manifest.id]);
      expect(verifyCapabilityManifest(manifest).ok).toBe(true);
    }
  });

  it('freezes the library, every manifest and their lists', () => {
    expect(Object.isFrozen(FROZEN_CAPABILITY_LIBRARY)).toBe(true);
    for (const manifest of FROZEN_CAPABILITY_LIBRARY) {
      expect(Object.isFrozen(manifest)).toBe(true);
      expect(Object.isFrozen(manifest.stages)).toBe(true);
      expect(Object.isFrozen(manifest.primitives)).toBe(true);
    }
  });

  it('looks up by id and version and fails closed on a changed manifest', () => {
    const found = getCapability('project-digest-dag');
    expect(found.ok && found.value.version).toBe('1.0.0');
    expect(getCapability('project-digest-dag', '9.9.9').ok).toBe(false);
    expect(getCapability('unknown').ok).toBe(false);
    if (!found.ok) throw new Error('lookup failed');
    const changed = { ...found.value, stages: [...found.value.stages, 'extra'] };
    const result = verifyCapabilityManifest(changed);
    expect(!result.ok && result.error.code).toBe('invariant_violated');
  });
});
