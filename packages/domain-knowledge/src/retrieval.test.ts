// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  applyPolicyFilters,
  buildManifestReason,
  DEFAULT_MAX_HOPS,
  fuseRrf,
  rankCandidates,
  scoreCandidate,
  type RetrievalCandidate,
} from './retrieval';
import { EMPTY_WORKSPACE_LINK_POLICY, type WorkspaceLinkPolicy } from './relations';

const workspace = 'ws-main';
const now = '2026-06-01T12:00:00.000Z';

function candidate(
  overrides: Partial<RetrievalCandidate> & Pick<RetrievalCandidate, 'unitKey' | 'revision'>,
): RetrievalCandidate {
  return {
    workspaceId: workspace,
    classification: 'internal',
    status: 'accepted',
    hops: 1,
    confidence: 'supported',
    humanConfirmed: false,
    lastVerifiedAt: '2026-05-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('fuseRrf and rankCandidates', () => {
  it('combines lexical, trigram, structural and graph channels with deterministic tie-breaking', () => {
    const alpha = candidate({ unitKey: 'alpha/rule', revision: 1 });
    const beta = candidate({ unitKey: 'beta/rule', revision: 2 });
    const gamma = candidate({ unitKey: 'gamma/rule', revision: 1 });

    const ranked = rankCandidates({
      queryWorkspaceId: workspace,
      linkPolicy: EMPTY_WORKSPACE_LINK_POLICY,
      now,
      semanticEnabled: false,
      channels: {
        structural: [alpha, beta],
        lexical: [beta, gamma],
        trigram: [gamma, alpha],
        graph: [alpha],
      },
    });

    expect(ranked.length).toBe(3);
    const top = ranked[0];
    expect(top).toBeDefined();
    if (!top) {
      return;
    }
    expect(ranked.map((item) => item.unitKey)).toEqual(['alpha/rule', 'beta/rule', 'gamma/rule']);
    expect([...top.channels].sort()).toEqual(['graph', 'structural', 'trigram']);
    expect(buildManifestReason(top)).toContain('channels:');
  });

  it('ignores semantic candidates when semanticEnabled is false', () => {
    const onlySemantic = candidate({ unitKey: 'semantic/only', revision: 1 });
    const fused = fuseRrf({ semantic: [onlySemantic] }, false);
    expect(fused.size).toBe(0);

    const ranked = rankCandidates({
      queryWorkspaceId: workspace,
      linkPolicy: EMPTY_WORKSPACE_LINK_POLICY,
      now,
      semanticEnabled: false,
      channels: {
        semantic: [onlySemantic],
        lexical: [candidate({ unitKey: 'lexical/one', revision: 1 })],
      },
    });
    expect(ranked.map((item) => item.unitKey)).toEqual(['lexical/one']);
  });
});

describe('applyPolicyFilters', () => {
  it('drops restricted and other-workspace candidates unless a link is allowed', () => {
    const restricted = candidate({
      unitKey: 'secret/rule',
      revision: 1,
      classification: 'restricted',
    });
    const foreign = candidate({
      unitKey: 'foreign/rule',
      revision: 1,
      workspaceId: 'ws-forbidden',
    });
    const linked = candidate({
      unitKey: 'linked/rule',
      revision: 1,
      workspaceId: 'ws-other',
    });
    const policy: WorkspaceLinkPolicy = {
      allowed: [{ fromWorkspaceId: workspace, toWorkspaceId: 'ws-other' }],
    };

    const filtered = applyPolicyFilters([restricted, foreign, linked], {
      queryWorkspaceId: workspace,
      linkPolicy: policy,
    });

    expect(filtered.map((item) => item.unitKey)).toEqual(['linked/rule']);
  });
});

describe('score ordering', () => {
  it('ranks accepted above proposed and penalises extra hops with equal inputs', () => {
    const shared = {
      confidence: 'supported' as const,
      humanConfirmed: false,
      lastVerifiedAt: '2026-05-15T00:00:00.000Z' as const,
      hops: 1,
    };
    const proposed = candidate({
      unitKey: 'same/key',
      revision: 1,
      status: 'proposed',
      ...shared,
    });
    const accepted = candidate({
      unitKey: 'same/key',
      revision: 2,
      status: 'accepted',
      ...shared,
    });
    const twoHop = candidate({
      unitKey: 'two/hop',
      revision: 1,
      status: 'accepted',
      ...shared,
      hops: 2,
    });
    const oneHop = candidate({
      unitKey: 'one/hop',
      revision: 1,
      status: 'accepted',
      ...shared,
      hops: 1,
    });

    const statusRanked = rankCandidates({
      queryWorkspaceId: workspace,
      linkPolicy: EMPTY_WORKSPACE_LINK_POLICY,
      now,
      semanticEnabled: false,
      channels: { lexical: [proposed, accepted] },
    });
    expect(statusRanked[0]?.status).toBe('accepted');

    const hopRanked = rankCandidates({
      queryWorkspaceId: workspace,
      linkPolicy: EMPTY_WORKSPACE_LINK_POLICY,
      now,
      semanticEnabled: false,
      channels: { lexical: [twoHop, oneHop] },
    });
    expect(hopRanked[0]?.unitKey).toBe('one/hop');
  });

  it('drops candidates above maxHops unless maxHops is overridden', () => {
    const overLimit = candidate({
      unitKey: 'far/hop',
      revision: 1,
      hops: DEFAULT_MAX_HOPS + 1,
    });
    const within = candidate({
      unitKey: 'near/hop',
      revision: 1,
      hops: DEFAULT_MAX_HOPS,
    });

    const defaultMax = rankCandidates({
      queryWorkspaceId: workspace,
      linkPolicy: EMPTY_WORKSPACE_LINK_POLICY,
      now,
      semanticEnabled: false,
      channels: { lexical: [overLimit, within] },
    });
    expect(defaultMax.map((item) => item.unitKey)).toEqual(['near/hop']);

    const raised = rankCandidates({
      queryWorkspaceId: workspace,
      linkPolicy: EMPTY_WORKSPACE_LINK_POLICY,
      now,
      semanticEnabled: false,
      maxHops: DEFAULT_MAX_HOPS + 1,
      channels: { lexical: [overLimit, within] },
    });
    expect(raised.map((item) => item.unitKey)).toContain('far/hop');
    expect(raised.map((item) => item.unitKey)).toContain('near/hop');
  });

  it('drops rejected, deprecated and superseded units', () => {
    for (const status of ['rejected', 'deprecated', 'superseded'] as const) {
      const blocked = candidate({ unitKey: `status/${status}`, revision: 1, status });
      const kept = candidate({ unitKey: `ok/${status}`, revision: 1 });
      const ranked = rankCandidates({
        queryWorkspaceId: workspace,
        linkPolicy: EMPTY_WORKSPACE_LINK_POLICY,
        now,
        semanticEnabled: false,
        channels: { lexical: [blocked, kept] },
      });
      expect(ranked.map((item) => item.unitKey)).toEqual([`ok/${status}`]);
    }
  });

  it('ranks stale and disputed candidates below otherwise-equal ones', () => {
    const base = {
      confidence: 'supported' as const,
      humanConfirmed: false,
      lastVerifiedAt: '2026-05-15T00:00:00.000Z' as const,
      hops: 1,
    };
    const fresh = candidate({ unitKey: 'tie/fresh', revision: 1, ...base });
    const stale = candidate({ unitKey: 'tie/stale', revision: 1, ...base, stale: true });
    const disputed = candidate({ unitKey: 'tie/disputed', revision: 1, ...base, disputed: true });

    const staleRanked = rankCandidates({
      queryWorkspaceId: workspace,
      linkPolicy: EMPTY_WORKSPACE_LINK_POLICY,
      now,
      semanticEnabled: false,
      channels: { lexical: [stale, fresh] },
    });
    expect(staleRanked[0]?.unitKey).toBe('tie/fresh');

    const disputedRanked = rankCandidates({
      queryWorkspaceId: workspace,
      linkPolicy: EMPTY_WORKSPACE_LINK_POLICY,
      now,
      semanticEnabled: false,
      channels: { lexical: [disputed, fresh] },
    });
    expect(disputedRanked[0]?.unitKey).toBe('tie/fresh');
  });

  it('uses rerankScores instead of the computed score when provided', () => {
    const low = candidate({ unitKey: 'low/score', revision: 1 });
    const high = candidate({ unitKey: 'high/score', revision: 1 });
    const ranked = rankCandidates({
      queryWorkspaceId: workspace,
      linkPolicy: EMPTY_WORKSPACE_LINK_POLICY,
      now,
      semanticEnabled: false,
      channels: { lexical: [high, low] },
      rerankScores: new Map([
        ['low/score@r1', 10],
        ['high/score@r1', 1],
      ]),
    });
    expect(ranked[0]?.unitKey).toBe('low/score');
  });

  it('boosts more recently verified units when now is injected', () => {
    const older = candidate({
      unitKey: 'freshness/older',
      revision: 1,
      lastVerifiedAt: '2026-01-01T00:00:00.000Z',
    });
    const newer = candidate({
      unitKey: 'freshness/newer',
      revision: 1,
      lastVerifiedAt: '2026-05-20T00:00:00.000Z',
    });
    const olderScore = scoreCandidate(older, now, 1);
    const newerScore = scoreCandidate(newer, now, 1);
    expect(newerScore).toBeGreaterThan(olderScore);
  });

  it('does not let policy-blocked candidates consume fusion rank slots', () => {
    const restricted = candidate({
      unitKey: 'block/one',
      revision: 1,
      classification: 'restricted',
    });
    const allowed = candidate({ unitKey: 'allow/one', revision: 1 });
    const ranked = rankCandidates({
      queryWorkspaceId: workspace,
      linkPolicy: EMPTY_WORKSPACE_LINK_POLICY,
      now,
      semanticEnabled: false,
      channels: { lexical: [restricted, allowed] },
    });
    expect(ranked).toHaveLength(1);
    expect(ranked[0]?.unitKey).toBe('allow/one');
    const blockedFirst = rankCandidates({
      queryWorkspaceId: workspace,
      linkPolicy: EMPTY_WORKSPACE_LINK_POLICY,
      now,
      semanticEnabled: false,
      channels: { lexical: [allowed, restricted] },
    });
    expect(blockedFirst[0]?.unitKey).toBe('allow/one');
  });
});
