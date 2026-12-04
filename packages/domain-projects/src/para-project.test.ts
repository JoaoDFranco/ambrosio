// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  INTERRUPT_KINDS,
  WIP_WARNING_THRESHOLD,
  buildContextResumePacket,
  evaluateIntervention,
  renderResumeView,
  wipWarning,
  type ContextResumePacket,
} from './intervention-and-handoff';
import {
  ROOT_INDEX_TOKEN_CAP,
  TEMPLATE_PRESETS,
  archiveProject,
  compileRootIndex,
  createProject,
  isActiveWip,
  type RootIndexEntry,
} from './para-project';

const base = { id: 'p1', slug: 'my-project', title: 'My project', defaultProvider: 'tracker' };

describe('template presets', () => {
  it('defines five templates with the expected PARA kind, provider and stages', () => {
    expect(Object.keys(TEMPLATE_PRESETS).sort()).toEqual(
      ['feature', 'investigation', 'ops', 'personal', 'study'].sort(),
    );
    expect(TEMPLATE_PRESETS.feature).toMatchObject({
      paraKind: 'project',
      stages: ['plan', 'build', 'review', 'ship'],
      featureTag: true,
    });
    expect(TEMPLATE_PRESETS.study).toMatchObject({
      paraKind: 'project',
      ticketProvider: 'none',
      stages: ['chapters', 'labs', 'review'],
    });
    expect(TEMPLATE_PRESETS.investigation.stages).toEqual(['question', 'evidence', 'conclusion']);
    expect(TEMPLATE_PRESETS.personal).toMatchObject({ paraKind: 'area', ticketProvider: 'none' });
    expect(TEMPLATE_PRESETS.ops).toMatchObject({ paraKind: 'area', ticketProvider: 'local_md' });
  });
});

describe('createProject', () => {
  it('uses the default provider for a feature project', () => {
    const result = createProject({ ...base, template: 'feature' });
    expect(result.ok && result.value.ticketProvider).toBe('tracker');
  });

  it('rejects a study project with a non-local provider', () => {
    const result = createProject({ ...base, template: 'study', ticketProvider: 'tracker' });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('accepts a study project with local_md', () => {
    const result = createProject({ ...base, template: 'study', ticketProvider: 'local_md' });
    expect(result.ok).toBe(true);
  });

  it('rejects an invalid slug', () => {
    const result = createProject({ ...base, slug: 'Bad Slug', template: 'feature' });
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });
});

describe('archiveProject', () => {
  it('removes the project from active work in progress', () => {
    const created = createProject({ ...base, template: 'feature' });
    if (!created.ok) throw new Error('setup failed');
    expect(isActiveWip(created.value)).toBe(true);
    const archived = archiveProject(created.value, new Date('2026-01-01T00:00:00.000Z'));
    expect(archived.paraKind).toBe('archive');
    expect(archived.archivedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(isActiveWip(archived)).toBe(false);
  });
});

function entry(n: number, summaryLength: number): RootIndexEntry {
  return {
    title: `T${n}`,
    path: `p/${String(n).padStart(3, '0')}.md`,
    summary: 'x'.repeat(summaryLength),
    priority: 100 - n,
  };
}

describe('compileRootIndex', () => {
  it('keeps everything when the index lands exactly on the cap', () => {
    const probe = compileRootIndex([entry(1, 0)]);
    const filler = ROOT_INDEX_TOKEN_CAP * 4 - probe.markdown.length;
    const result = compileRootIndex([entry(1, filler)]);
    expect(result.tokens).toBe(ROOT_INDEX_TOKEN_CAP);
    expect(result.markdown).not.toContain('## More');
    expect(result.truncated).toEqual([]);
  });

  it('demotes overflow entries to pointer links under More', () => {
    const entries = [entry(1, 1500), entry(2, 1500), entry(3, 1500)];
    const result = compileRootIndex(entries);
    expect(result.tokens).toBeLessThanOrEqual(ROOT_INDEX_TOKEN_CAP);
    expect(result.markdown).toContain('## More');
    expect(result.markdown).toContain('- [T3](p/003.md)\n'.trim());
    expect(result.truncated).toEqual([]);
  });

  it('reports the remainder when even pointers exceed the cap', () => {
    const entries = Array.from({ length: 300 }, (_, i) => entry(i, 10));
    const result = compileRootIndex(entries);
    expect(result.tokens).toBeLessThanOrEqual(ROOT_INDEX_TOKEN_CAP);
    expect(result.truncated.length).toBeGreaterThan(0);
  });

  it('orders by priority then path', () => {
    const result = compileRootIndex([
      { title: 'B', path: 'b.md', summary: 's', priority: 1 },
      { title: 'A', path: 'a.md', summary: 's', priority: 1 },
      { title: 'C', path: 'c.md', summary: 's', priority: 5 },
    ]);
    expect(result.markdown.indexOf('[C]')).toBeLessThan(result.markdown.indexOf('[A]'));
    expect(result.markdown.indexOf('[A]')).toBeLessThan(result.markdown.indexOf('[B]'));
  });
});

describe('evaluateIntervention', () => {
  const notice = (kind: string, projectId = 'p1') => ({ kind, projectId, ref: 'r', at: 't' });

  it('queues mechanical notices under the intervention policy', () => {
    expect(evaluateIntervention(notice('ci_green'), { focusProjectId: null })).toEqual({
      deliver: 'queue',
      reason: 'intervention_policy',
    });
  });

  it('interrupts for every listed kind when no focus is set', () => {
    for (const kind of INTERRUPT_KINDS) {
      expect(evaluateIntervention(notice(kind), { focusProjectId: null })).toEqual({
        deliver: 'interrupt',
      });
    }
  });

  it('queues another project notice while focus is on, except approvals', () => {
    const ctx = { focusProjectId: 'p2' };
    expect(evaluateIntervention(notice('semantic_contest'), ctx)).toEqual({
      deliver: 'queue',
      reason: 'focus_mode',
    });
    expect(evaluateIntervention(notice('approval_token'), ctx)).toEqual({ deliver: 'interrupt' });
    expect(evaluateIntervention(notice('semantic_contest', 'p2'), ctx)).toEqual({
      deliver: 'interrupt',
    });
  });
});

describe('wipWarning', () => {
  it('warns at three runs but not at two', () => {
    expect(wipWarning(WIP_WARNING_THRESHOLD)).toBe(false);
    expect(wipWarning(3)).toBe(true);
  });
});

const packet: ContextResumePacket = {
  projectId: 'p1',
  breadcrumbNote: 'left off at the parser',
  worktreeState: {
    state: 'ok',
    value: [
      { path: '/b', branch: 'x', dirtyFiles: ['z', 'a'], headSha: 'abc' },
      { path: '/a', branch: 'y', dirtyFiles: [], headSha: 'def' },
    ],
  },
  openPrs: {
    state: 'ok',
    value: [
      { repoSlug: 'r2', number: 1, title: 't', checks: 'passing' },
      { repoSlug: 'r1', number: 9, title: 't', checks: 'failing' },
      { repoSlug: 'r1', number: 2, title: 't', checks: 'pending' },
    ],
  },
  pendingTicketOps: { state: 'unavailable', reason: 'tracker offline' },
  pendingProposals: { state: 'ok', value: 2 },
  pendingContests: { state: 'ok', value: 0 },
  nextStep: { state: 'ok', value: { text: 'finish parser', ref: 'spec@abcdef1' } },
  parkedAt: '2026-01-01T00:00:00.000Z',
};

describe('buildContextResumePacket', () => {
  it('orders worktrees by path and pull requests by repo then number', () => {
    const result = buildContextResumePacket(packet);
    if (!result.ok) throw new Error('expected ok');
    const { worktreeState, openPrs } = result.value;
    expect(worktreeState.state === 'ok' && worktreeState.value.map((t) => t.path)).toEqual([
      '/a',
      '/b',
    ]);
    expect(openPrs.state === 'ok' && openPrs.value.map((p) => `${p.repoSlug}#${p.number}`)).toEqual(
      ['r1#2', 'r1#9', 'r2#1'],
    );
  });

  it('rejects a breadcrumb containing a newline', () => {
    const result = buildContextResumePacket({ ...packet, breadcrumbNote: 'a\nb' });
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('accepts 200 characters and rejects 201', () => {
    expect(buildContextResumePacket({ ...packet, breadcrumbNote: 'a'.repeat(200) }).ok).toBe(true);
    expect(buildContextResumePacket({ ...packet, breadcrumbNote: 'a'.repeat(201) }).ok).toBe(false);
  });
});

describe('renderResumeView', () => {
  it('renders unavailable sections with their reason', () => {
    const view = renderResumeView(packet, [
      {
        kind: 'pr_merged',
        ref: 'r1#2',
        summary: 'merged the parser',
        recordedAt: '2026-01-02T00:00:00.000Z',
      },
    ]);
    expect(view.whereYouLeftOff).toContain('Ticket operations: unavailable: tracker offline');
    expect(view.whatChanged).toEqual(['pr_merged: merged the parser (r1#2)']);
    expect(view.nextStep).toBe('finish parser (spec@abcdef1)');
  });
});
