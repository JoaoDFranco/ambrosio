// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  EGM_REVIEW_STAGES,
  buildGoldfishInput,
  computeSpecDrift,
  createEgmState,
  dedupeGoldfishFindings,
  transitionEgm,
  type EgmEvent,
  type EgmFinding,
  type EgmState,
} from './egm-workflow';

const SPEC_SHA = `sha256:${'b'.repeat(64)}`;

function finding(id: string, over: Partial<EgmFinding> = {}): EgmFinding {
  return {
    id,
    clauseId: 'C1',
    kind: 'ambiguity',
    text: 'Term is unclear.',
    severity: 'low',
    ...over,
  };
}

function apply(state: EgmState, event: EgmEvent): EgmState {
  const result = transitionEgm(state, event);
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

function reachReview(): EgmState {
  let state = createEgmState('wf-1');
  state = apply(state, { kind: 'bootstrap_completed', shadowFiles: 12 });
  state = apply(state, { kind: 'brainstorm_completed' });
  return apply(state, {
    kind: 'draft_submitted',
    specSha256: SPEC_SHA,
    touchedSourceFiles: [],
    ste100Violations: 0,
    elephantFamily: 'anthropic-claude',
    elephantFamilyKind: 'frontier_cloud',
  });
}

function reachResolve(): EgmState {
  let state = reachReview();
  EGM_REVIEW_STAGES.forEach((stage, index) => {
    state = apply(state, {
      kind: 'review_stage_completed',
      stage,
      goldfishFamily: 'google-gemini',
      findings: index === 0 ? [finding('f1'), finding('f2', { clauseId: 'C2' })] : [],
    });
  });
  return state;
}

describe('EGM workflow transitions', () => {
  it('walks the full happy path to closed and locks the spec hash', () => {
    let state = reachResolve();
    expect(state.phase).toBe('resolve');
    state = apply(state, {
      kind: 'resolve_completed',
      approvedSpecSha256: SPEC_SHA,
      decisions: [
        { findingId: 'f1', outcome: 'accepted' },
        { findingId: 'f2', outcome: 'rejected', note: 'out of scope' },
      ],
    });
    expect(state.phase).toBe('implementing');
    expect(state.lockedSpecSha256).toBe(SPEC_SHA);
    state = apply(state, { kind: 'implementation_finished' });
    state = apply(state, { kind: 'drift_reported', report: { entries: [] } });
    expect(state.phase).toBe('closed');
  });

  it('rejects a draft where the author touched a source file', () => {
    let state = createEgmState('wf-2');
    state = apply(state, { kind: 'bootstrap_completed', shadowFiles: 1 });
    state = apply(state, { kind: 'brainstorm_completed' });
    const result = transitionEgm(state, {
      kind: 'draft_submitted',
      specSha256: SPEC_SHA,
      touchedSourceFiles: ['src/a.ts'],
      ste100Violations: 0,
      elephantFamily: 'anthropic-claude',
      elephantFamilyKind: 'frontier_cloud',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('forbidden');
      expect(result.error.details?.['reason']).toBe('elephant_wrote_code');
    }
  });

  it('rejects a draft with terse-output violations', () => {
    let state = createEgmState('wf-3');
    state = apply(state, { kind: 'bootstrap_completed', shadowFiles: 1 });
    state = apply(state, { kind: 'brainstorm_completed' });
    const result = transitionEgm(state, {
      kind: 'draft_submitted',
      specSha256: SPEC_SHA,
      touchedSourceFiles: [],
      ste100Violations: 2,
      elephantFamily: 'anthropic-claude',
      elephantFamilyKind: 'frontier_cloud',
    });
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('rejects out-of-order and repeated review stages', () => {
    const state = reachReview();
    const skipped = transitionEgm(state, {
      kind: 'review_stage_completed',
      stage: 'adversarial_critic',
      goldfishFamily: 'google-gemini',
      findings: [],
    });
    expect(!skipped.ok && skipped.error.code).toBe('conflict');
    const first = apply(state, {
      kind: 'review_stage_completed',
      stage: 'initial_zoom_out',
      goldfishFamily: 'google-gemini',
      findings: [],
    });
    const repeated = transitionEgm(first, {
      kind: 'review_stage_completed',
      stage: 'initial_zoom_out',
      goldfishFamily: 'google-gemini',
      findings: [],
    });
    expect(!repeated.ok && repeated.error.code).toBe('conflict');
  });

  it('rejects a reviewer from the same family as the author', () => {
    const result = transitionEgm(reachReview(), {
      kind: 'review_stage_completed',
      stage: 'initial_zoom_out',
      goldfishFamily: 'anthropic-claude',
      findings: [],
    });
    expect(!result.ok && result.error.code).toBe('invariant_violated');
    if (!result.ok) expect(result.error.details?.['reason']).toBe('same_family_critic');
  });

  it('allows the same family when the review declared a single-family fallback', () => {
    const result = transitionEgm(reachReview(), {
      kind: 'review_stage_completed',
      stage: 'initial_zoom_out',
      goldfishFamily: 'anthropic-claude',
      findings: [],
      allowSameFamily: true,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.completedReviewStages).toEqual(['initial_zoom_out']);
    }
  });

  it('rejects resolve with a mismatched spec hash or undecided findings', () => {
    const state = reachResolve();
    const mismatch = transitionEgm(state, {
      kind: 'resolve_completed',
      approvedSpecSha256: `sha256:${'c'.repeat(64)}`,
      decisions: [
        { findingId: 'f1', outcome: 'accepted' },
        { findingId: 'f2', outcome: 'accepted' },
      ],
    });
    expect(mismatch.ok).toBe(false);
    const undecided = transitionEgm(state, {
      kind: 'resolve_completed',
      approvedSpecSha256: SPEC_SHA,
      decisions: [{ findingId: 'f1', outcome: 'accepted' }],
    });
    expect(!undecided.ok && undecided.error.code).toBe('precondition_failed');
  });

  it('rejects resolve before all review stages complete', () => {
    const result = transitionEgm(reachReview(), {
      kind: 'resolve_completed',
      approvedSpecSha256: SPEC_SHA,
      decisions: [],
    });
    expect(!result.ok && result.error.details?.['reason']).toBe('egm_transition_invalid');
  });

  it('rejects an event that does not fit the current phase', () => {
    const result = transitionEgm(createEgmState('wf-4'), { kind: 'implementation_finished' });
    expect(!result.ok && result.error.code).toBe('conflict');
  });
});

describe('Goldfish input', () => {
  it('carries only the spec and target files', () => {
    const input = buildGoldfishInput({ markdown: '# Spec', sha256: SPEC_SHA }, [
      { path: 'a.ts', content: 'export {}' },
    ]);
    expect(Object.keys(input).sort()).toEqual(['specMarkdown', 'specSha256', 'targetFiles']);
    expect(Object.keys(input.targetFiles[0] ?? {}).sort()).toEqual(['content', 'path']);
  });

  it('drops extra fields smuggled into target files', () => {
    const smuggled = { path: 'a.ts', content: 'x', transcript: 'secret' };
    const input = buildGoldfishInput({ markdown: '# Spec', sha256: SPEC_SHA }, [smuggled]);
    expect(JSON.stringify(input)).not.toContain('secret');
  });
});

describe('dedupeGoldfishFindings', () => {
  it('merges duplicates, keeps the highest severity and orders by severity then clause', () => {
    const cards = dedupeGoldfishFindings([
      finding('a', { text: 'Term is   unclear!', severity: 'low' }),
      finding('b', { text: 'term is unclear', severity: 'high' }),
      finding('c', { clauseId: 'C0', text: 'Another gap', kind: 'gap', severity: 'medium' }),
    ]);
    expect(cards).toHaveLength(2);
    expect(cards[0]?.severity).toBe('high');
    expect(cards[0]?.findingIds).toEqual(['a', 'b']);
    expect(cards[0]?.L2).toHaveLength(2);
    expect(cards[1]?.clauseId).toBe('C0');
  });
});

describe('computeSpecDrift', () => {
  it('reports an unimplemented clause and an undocumented endpoint in sorted order', () => {
    const report = computeSpecDrift({
      lockedClauses: [
        { clauseId: 'C2', expectedSymbols: ['missingFn'] },
        { clauseId: 'C1', expectedSymbols: ['presentFn'] },
      ],
      implementedSymbols: [
        { name: 'presentFn', kind: 'function', exported: true },
        { name: 'GET /api/orders/extra', kind: 'endpoint', exported: false },
        { name: 'internalHelper', kind: 'function', exported: false },
      ],
    });
    expect(report.entries).toEqual([
      { kind: 'unimplemented', clauseId: 'C2', missingSymbols: ['missingFn'] },
      { kind: 'undocumented_scope', symbol: 'GET /api/orders/extra', symbolKind: 'endpoint' },
    ]);
  });
});
