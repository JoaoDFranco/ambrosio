// SPDX-License-Identifier: Apache-2.0
import { EGM_REVIEW_STAGES, type AstSymbol } from '@ambrosio/domain-work';
import { SINGLE_FAMILY_FALLBACK_BANNER } from '@ambrosio/domain-platform';
import type { Result } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { EgmDriftReporter } from './egm-drift-reporter';
import {
  EGM_SPEC_PATH,
  EgmOrchestratorService,
  parseSpecClauses,
  type EgmSessionView,
} from './egm-orchestrator-service';
import { RunService } from './runs';
import {
  FakeAstSymbolSource,
  FakeOutputLint,
  FakeRepoShadow,
  FakeSourceReader,
  InMemoryEgmSessionRepository,
  buildRunHarness,
  type RunHarness,
} from './testing/harness-fakes';

const SPEC = [
  '# Thing',
  '- [C1] Offers `buildThing` to callers.',
  '- [C2] Offers `retireThing` to callers.',
].join('\n');

const BRAINSTORM_IDEA = 'secret brainstorm idea about retirement';

type Rig = {
  readonly h: RunHarness;
  readonly sessions: InMemoryEgmSessionRepository;
  readonly sources: FakeSourceReader;
  readonly lint: FakeOutputLint;
  readonly ast: FakeAstSymbolSource;
  readonly egm: EgmOrchestratorService;
  readonly drift: EgmDriftReporter;
};

function rig(): Rig {
  const h = buildRunHarness();
  const sessions = new InMemoryEgmSessionRepository();
  const sources = new FakeSourceReader();
  const lint = new FakeOutputLint();
  const ast = new FakeAstSymbolSource();
  const egm = new EgmOrchestratorService(h.base.deps, {
    sessions,
    shadow: new FakeRepoShadow(),
    turns: { runTurn: (ctx, input) => h.service.runEgmTurn(ctx, input) },
    lint,
    sources,
    router: h.router,
    defaults: h.defaults,
  });
  const drift = new EgmDriftReporter(h.base.deps, { sessions, ast });
  sources.files.set(EGM_SPEC_PATH, SPEC);
  sources.files.set('src/a.ts', 'export const a = 1;');
  for (const stage of EGM_REVIEW_STAGES) {
    sources.files.set(`egm/review/${stage}.json`, JSON.stringify({ findings: [] }));
  }
  return { h, sessions, sources, lint, ast, egm, drift };
}

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

function code<T>(result: Result<T>): string {
  if (result.ok) {
    throw new Error('expected a failure');
  }
  return result.error.code;
}

async function drafted(r: Rig): Promise<EgmSessionView> {
  const boot = unwrap(
    await r.egm.bootstrap(r.h.ctx, { workItemId: 'item-1', repoSlug: 'acme-app' }),
  );
  unwrap(await r.egm.brainstorm(r.h.ctx, boot.id, BRAINSTORM_IDEA));
  return unwrap(await r.egm.draft(r.h.ctx, boot.id));
}

async function reviewed(r: Rig): Promise<EgmSessionView> {
  const view = await drafted(r);
  return unwrap(await r.egm.review(r.h.ctx, view.id, { targetFiles: ['src/a.ts'] }));
}

function decisionsFor(view: EgmSessionView): { findingId: string; outcome: 'accepted' }[] {
  return view.findings.map((finding) => ({ findingId: finding.id, outcome: 'accepted' }));
}

function stored(r: Rig, id: string): ReturnType<InMemoryEgmSessionRepository['all']>[number] {
  const row = r.sessions.all().find((entry) => entry.id === id);
  if (row === undefined) {
    throw new Error('missing session');
  }
  return row;
}

describe('EgmOrchestratorService review', () => {
  it('sends a Goldfish only the spec, its hash and the target files', async () => {
    const r = rig();
    await reviewed(r);
    const goldfishTurns = r.h.adapter.turns.slice(2);
    expect(goldfishTurns).toHaveLength(EGM_REVIEW_STAGES.length);
    for (const turn of goldfishTurns) {
      const payload = JSON.parse(turn.spec.prompt) as {
        stage: string;
        input: Record<string, unknown>;
      };
      expect(Object.keys(payload.input).sort()).toEqual([
        'specMarkdown',
        'specSha256',
        'targetFiles',
      ]);
      expect(payload.input['specMarkdown']).toBe(SPEC);
      expect(turn.spec.prompt).not.toContain(BRAINSTORM_IDEA);
      expect(turn.spec.prompt).not.toContain('Write the specification');
    }
    expect(
      goldfishTurns.map((turn) => (JSON.parse(turn.spec.prompt) as { stage: string }).stage),
    ).toEqual([...EGM_REVIEW_STAGES]);
  });

  it('uses a critic from another family than the Elephant', async () => {
    const r = rig();
    const view = await reviewed(r);
    const [elephant, ...rest] = r.h.adapter.turns.slice(1);
    expect(view.phase).toBe('resolve');
    expect(view.banners).toEqual([]);
    for (const turn of rest.slice(1)) {
      expect(turn.request.modelFamily.familyId).not.toBe(elephant?.request.modelFamily.familyId);
    }
  });

  it('records a banner for the single-family fallback and does not fail silently', async () => {
    const r = rig();
    r.h.router.routerContext = {
      ...r.h.router.routerContext,
      available: [
        {
          role: 'carbon_max',
          family: { familyId: 'only-family', kind: 'frontier_cloud' },
          verified: true,
        },
        {
          role: 'opus_max',
          family: { familyId: 'only-family', kind: 'frontier_cloud' },
          verified: true,
        },
      ],
    };
    const view = await drafted(r);
    const reviewedView = unwrap(await r.egm.review(r.h.ctx, view.id, { targetFiles: ['src/a.ts'] }));
    expect(reviewedView.phase).toBe('resolve');
    expect(reviewedView.banners).toContain(SINGLE_FAMILY_FALLBACK_BANNER);
    expect(stored(r, view.id).state.phase).toBe('resolve');
  });

  it('runs Goldfish stages on the harness that matches the critic family', async () => {
    const r = rig();
    r.h.router.routerContext = {
      ...r.h.router.routerContext,
      available: [
        {
          role: 'carbon_max',
          family: { familyId: 'anthropic-claude', kind: 'frontier_cloud' },
          verified: true,
        },
        {
          role: 'opus_max',
          family: { familyId: 'google-gemini', kind: 'frontier_cloud' },
          verified: true,
        },
      ],
    };
    const view = await reviewed(r);
    expect(view.phase).toBe('resolve');
    const goldfishTurns = r.h.adapter.turns.filter((turn) => turn.request.harness === 'gemini');
    expect(goldfishTurns.length).toBeGreaterThan(0);
    expect(goldfishTurns.length).toBe(EGM_REVIEW_STAGES.length);
  });

  it('surfaces a blind paraphrase mismatch as a finding', async () => {
    const r = rig();
    r.sources.files.set(
      'egm/review/blind_paraphrase.json',
      JSON.stringify({
        findings: [],
        mismatches: [{ clauseId: 'C2', text: 'paraphrase drops retirement' }],
      }),
    );
    const view = await reviewed(r);
    expect(
      view.findings.map((finding) => [finding.kind, finding.clauseId, finding.severity]),
    ).toEqual([['paraphrase_mismatch', 'C2', 'high']]);
    expect(view.cards).toHaveLength(1);
  });

  it('rejects a review output that does not match its schema', async () => {
    const r = rig();
    r.sources.files.set('egm/review/initial_zoom_out.json', '{"findings": "none"}');
    const view = await drafted(r);
    const result = await r.egm.review(r.h.ctx, view.id, { targetFiles: ['src/a.ts'] });
    expect(code(result)).toBe('schema_mismatch');
    expect(stored(r, view.id).state.completedReviewStages).toEqual([]);
  });

  it('keeps finished stages when a later stage fails and continues from there', async () => {
    const r = rig();
    const view = await drafted(r);
    r.h.adapter.enqueue({});
    r.h.adapter.enqueue({ status: 'failed' });
    expect(code(await r.egm.review(r.h.ctx, view.id, { targetFiles: ['src/a.ts'] }))).toBe(
      'unavailable',
    );
    expect(stored(r, view.id).state.completedReviewStages).toEqual(['initial_zoom_out']);
    const done = unwrap(await r.egm.review(r.h.ctx, view.id, { targetFiles: ['src/a.ts'] }));
    expect(done.phase).toBe('resolve');
    expect(done.completedReviewStages).toEqual([...EGM_REVIEW_STAGES]);
  });
});

describe('EgmOrchestratorService Elephant', () => {
  it('routes the Elephant to the long-context model at maximum reasoning', async () => {
    const r = rig();
    await drafted(r);
    expect(
      r.h.adapter.turns.map((turn) => [turn.request.modelRole, turn.request.reasoningTier]),
    ).toEqual([
      ['carbon_max', 'max'],
      ['carbon_max', 'max'],
    ]);
  });

  it('routes to a local model when the workspace is air-gapped', async () => {
    const r = rig();
    r.h.router.routerContext = {
      ...r.h.router.routerContext,
      airgapped: true,
      available: [
        { role: 'local_l2', family: { familyId: 'local-x', kind: 'open_weight' }, verified: true },
      ],
    };
    await drafted(r);
    expect(r.h.adapter.turns[0]?.request.modelRole).toBe('local_l2');
  });

  it('gives the Elephant a policy with no write access outside the spec directory', async () => {
    const r = rig();
    await drafted(r);
    for (const turn of r.h.adapter.turns) {
      expect(turn.spec.toolPolicy.writeRoots).toEqual(['/shadow/acme-app/egm']);
      expect(turn.spec.toolPolicy.network).toBe(false);
    }
  });

  it('returns forbidden when the Elephant touched a source file', async () => {
    const r = rig();
    const boot = unwrap(
      await r.egm.bootstrap(r.h.ctx, { workItemId: 'item-1', repoSlug: 'acme-app' }),
    );
    unwrap(await r.egm.brainstorm(r.h.ctx, boot.id, 'idea'));
    r.h.adapter.enqueue({ artifacts: [EGM_SPEC_PATH, 'src/main.ts'] });
    const result = await r.egm.draft(r.h.ctx, boot.id);
    expect(code(result)).toBe('forbidden');
    expect(stored(r, boot.id).state.phase).toBe('draft');
    expect(stored(r, boot.id).specMarkdown).toBeNull();
  });

  it('blocks the draft when the output lint finds a violation', async () => {
    const r = rig();
    r.lint.findings = [{ rule: 'sentence-length', message: 'sentence too long', line: 2 }];
    const boot = unwrap(
      await r.egm.bootstrap(r.h.ctx, { workItemId: 'item-1', repoSlug: 'acme-app' }),
    );
    unwrap(await r.egm.brainstorm(r.h.ctx, boot.id, 'idea'));
    const result = await r.egm.draft(r.h.ctx, boot.id);
    expect(code(result)).toBe('validation_failed');
    expect(stored(r, boot.id).state.phase).toBe('draft');
  });

  it('returns forbidden when the cage blocked a turn', async () => {
    const r = rig();
    const boot = unwrap(
      await r.egm.bootstrap(r.h.ctx, { workItemId: 'item-1', repoSlug: 'acme-app' }),
    );
    r.h.adapter.enqueue({ status: 'blocked_by_cage', cageViolations: ['network'] });
    expect(code(await r.egm.brainstorm(r.h.ctx, boot.id, 'idea'))).toBe('forbidden');
    expect(stored(r, boot.id).state.phase).toBe('brainstorm');
  });

  it('does not accept a step out of order', async () => {
    const r = rig();
    const boot = unwrap(
      await r.egm.bootstrap(r.h.ctx, { workItemId: 'item-1', repoSlug: 'acme-app' }),
    );
    expect(code(await r.egm.draft(r.h.ctx, boot.id))).toBe('conflict');
    expect(code(await r.egm.review(r.h.ctx, boot.id, { targetFiles: [] }))).toBe('conflict');
  });
});

describe('EgmOrchestratorService turns as runs', () => {
  it('runs every turn as the single step of its own run with a fresh cage and token', async () => {
    const r = rig();
    const view = await reviewed(r);
    const runs = r.h.runs.all();
    const turns = 2 + EGM_REVIEW_STAGES.length;
    expect(runs).toHaveLength(turns);
    expect(runs.every((run) => run.workflowKey === 'egm' && run.steps.length === 1)).toBe(true);
    expect(runs.every((run) => run.status === 'succeeded')).toBe(true);
    expect(r.h.cage.prepared).toHaveLength(turns);
    expect(r.h.cage.released).toHaveLength(turns);
    expect(r.h.credentials.issued).toHaveLength(turns);
    expect(r.h.credentials.revoked).toHaveLength(turns);
    expect(view.turnRuns.map((turn) => turn.runId)).toEqual(runs.map((run) => run.id));
    expect(stored(r, view.id).turnRuns.map((turn) => turn.stage)).toEqual([
      'brainstorm',
      'draft',
      ...EGM_REVIEW_STAGES,
    ]);
  });

  it('chooses the harness before the call and never hands the orchestrator a harness adapter', async () => {
    const r = rig();
    await reviewed(r);
    expect(new Set(r.h.adapter.turns.map((turn) => turn.request.harness))).toEqual(
      new Set(['claude-code']),
    );
    new EgmOrchestratorService(r.h.base.deps, {
      sessions: r.sessions,
      shadow: new FakeRepoShadow(),
      turns: { runTurn: (ctx, input) => r.h.service.runEgmTurn(ctx, input) },
      lint: r.lint,
      sources: r.sources,
      router: r.h.router,
      defaults: r.h.defaults,
      // @ts-expect-error the orchestrator takes no harness adapter
      harness: r.h.adapter,
    });
  });

  it('releases the cage after a failed turn and sends the turn again after a restart', async () => {
    const r = rig();
    const boot = unwrap(
      await r.egm.bootstrap(r.h.ctx, { workItemId: 'item-1', repoSlug: 'acme-app' }),
    );
    r.h.adapter.enqueue({ hold: true });
    const pending = r.egm.brainstorm(r.h.ctx, boot.id, 'idea');
    for (let attempt = 0; attempt < 200 && r.h.adapter.handles.length === 0; attempt += 1) {
      await new Promise((tick) => setTimeout(tick, 0));
    }
    const restarted = new RunService(r.h.base.deps, r.h.ports);
    expect(unwrap(await restarted.recoverInterrupted(r.h.ctx))).toEqual({
      failedSteps: 1,
      failedRuns: 1,
    });
    r.h.adapter.handles[0]?.release({
      status: 'failed',
      exitCode: 1,
      artifacts: [],
      cageViolations: [],
    });
    expect(code(await pending)).toBe('unavailable');
    expect(r.h.runs.all()[0]?.steps[0]?.errorCode).toBe('unavailable');
    expect(stored(r, boot.id).state.phase).toBe('brainstorm');

    unwrap(await r.egm.brainstorm(r.h.ctx, boot.id, 'idea'));
    expect(stored(r, boot.id).state.phase).toBe('draft');
    expect(r.h.runs.all().map((run) => run.status)).toEqual(['failed', 'succeeded']);
  });

  it('counts a turn toward the concurrent run limit', async () => {
    const r = rig();
    const boot = unwrap(
      await r.egm.bootstrap(r.h.ctx, { workItemId: 'item-1', repoSlug: 'acme-app' }),
    );
    r.h.base.workItems.setRunningImplementationRuns(2);
    const result = await r.egm.brainstorm(r.h.ctx, boot.id, 'idea');
    expect(code(result)).toBe('precondition_failed');
    expect(r.h.adapter.turns).toHaveLength(0);
  });
});

describe('EgmOrchestratorService resolve', () => {
  it('locks the spec for a person, records who and the hash, and consumes no approval', async () => {
    const r = rig();
    r.sources.files.set(
      'egm/review/adversarial_critic.json',
      JSON.stringify({
        findings: [
          { clauseId: 'C1', kind: 'ambiguity', text: 'What is a thing?', severity: 'medium' },
        ],
      }),
    );
    const view = await reviewed(r);
    const locked = unwrap(
      await r.egm.resolve(r.h.ctx, view.id, {
        decisions: decisionsFor(view),
        specSha256: view.specSha256 ?? '',
      }),
    );
    expect(locked.phase).toBe('implementing');
    expect(locked.lockedSpecSha256).toBe(view.specSha256);
    expect(locked.lockedBy).toBe(r.h.ctx.actor);
    expect(stored(r, view.id).clauses.map((clause) => clause.clauseId)).toEqual(['C1', 'C2']);
    expect(r.h.base.events.events.map((event) => event.type)).not.toContain('approval.consumed');
  });

  it('leaves the session unchanged for a machine actor, a hash mismatch and a second resolve', async () => {
    const r = rig();
    const view = await reviewed(r);
    const input = { decisions: decisionsFor(view), specSha256: view.specSha256 ?? '' };
    const before = stored(r, view.id);

    expect(code(await r.egm.resolve({ ...r.h.ctx, actor: 'agent:goldfish' }, view.id, input))).toBe(
      'forbidden',
    );
    expect(
      code(await r.egm.resolve(r.h.ctx, view.id, { ...input, specSha256: 'sha256:other' })),
    ).toBe('conflict');
    expect(stored(r, view.id)).toBe(before);

    unwrap(await r.egm.resolve(r.h.ctx, view.id, input));
    const locked = stored(r, view.id);
    expect(code(await r.egm.resolve(r.h.ctx, view.id, input))).toBe('conflict');
    expect(stored(r, view.id)).toBe(locked);
  });

  it('refuses to resolve while a finding has no decision', async () => {
    const r = rig();
    r.sources.files.set(
      'egm/review/adversarial_critic.json',
      JSON.stringify({
        findings: [{ clauseId: 'C1', kind: 'gap', text: 'Missing error case', severity: 'high' }],
      }),
    );
    const view = await reviewed(r);
    const result = await r.egm.resolve(r.h.ctx, view.id, {
      decisions: [],
      specSha256: view.specSha256 ?? '',
    });
    expect(code(result)).toBe('precondition_failed');
    expect(stored(r, view.id).state.phase).toBe('resolve');
  });

  it('blocks resolve when the receipt chain was tampered with', async () => {
    const r = rig();
    const view = await reviewed(r);
    const row = stored(r, view.id);
    const engine = row.engine;
    if (engine === null) {
      throw new Error('missing engine state');
    }
    const [first, ...rest] = engine.receipts;
    if (first === undefined) {
      throw new Error('missing receipt');
    }
    await r.h.base.uow.run((tx) =>
      r.sessions.update(
        tx,
        {
          ...row,
          engine: { ...engine, receipts: [{ ...first, outputSha256: 'sha256:forged' }, ...rest] },
          version: row.version + 1,
        },
        row.version,
      ),
    );
    const result = await r.egm.resolve(r.h.ctx, view.id, {
      decisions: decisionsFor(view),
      specSha256: view.specSha256 ?? '',
    });
    expect(code(result)).toBe('invariant_violated');
    expect(stored(r, view.id).state.phase).toBe('resolve');
  });
});

describe('parseSpecClauses', () => {
  it('reads clause ids and the backticked names of each clause line', () => {
    expect(parseSpecClauses(SPEC)).toEqual([
      { clauseId: 'C1', expectedSymbols: ['buildThing'] },
      { clauseId: 'C2', expectedSymbols: ['retireThing'] },
    ]);
  });
});

describe('EgmDriftReporter', () => {
  async function locked(r: Rig): Promise<EgmSessionView> {
    const view = await reviewed(r);
    return unwrap(
      await r.egm.resolve(r.h.ctx, view.id, {
        decisions: decisionsFor(view),
        specSha256: view.specSha256 ?? '',
      }),
    );
  }

  it('requires a locked spec', async () => {
    const r = rig();
    const view = await reviewed(r);
    const result = await r.drift.report(r.h.ctx, view.id, { worktreePath: '/wt', paths: ['src'] });
    expect(code(result)).toBe('precondition_failed');
  });

  it('flags an unimplemented clause and an undocumented endpoint without running a model', async () => {
    const r = rig();
    const view = await locked(r);
    const symbols: AstSymbol[] = [
      { name: 'buildThing', kind: 'function', exported: true, path: 'src/a.ts' },
      { name: 'GET /extra', kind: 'endpoint', exported: true, path: 'src/routes.ts' },
      { name: 'helper', kind: 'function', exported: false },
    ];
    r.ast.symbolList = symbols;
    const turnsBefore = r.h.adapter.turns.length;
    const report = unwrap(
      await r.drift.report(r.h.ctx, view.id, { worktreePath: '/wt', paths: ['src'] }),
    );
    expect(report.entries).toEqual([
      { kind: 'unimplemented', clauseId: 'C2', missingSymbols: ['retireThing'] },
      {
        kind: 'undocumented_scope',
        symbol: 'GET /extra',
        symbolKind: 'endpoint',
        path: 'src/routes.ts',
      },
    ]);
    expect(r.h.adapter.turns).toHaveLength(turnsBefore);
    expect(stored(r, view.id).state.phase).toBe('drift_report');
    expect(stored(r, view.id).driftReport).toEqual(report);
  });

  it('reports the same result when asked again', async () => {
    const r = rig();
    const view = await locked(r);
    r.ast.symbolList = [{ name: 'buildThing', kind: 'function', exported: true }];
    const first = unwrap(
      await r.drift.report(r.h.ctx, view.id, { worktreePath: '/wt', paths: [] }),
    );
    const second = unwrap(
      await r.drift.report(r.h.ctx, view.id, { worktreePath: '/wt', paths: [] }),
    );
    expect(second).toEqual(first);
  });
});
