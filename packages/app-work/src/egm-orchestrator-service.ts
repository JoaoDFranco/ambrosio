// SPDX-License-Identifier: Apache-2.0
// Spec-first EGM loop on harness runs: bootstrap, brainstorm, draft, five-stage review, resolve.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  EGM_REVIEW_STAGES,
  EGM_SEVERITIES,
  buildGoldfishInput,
  createEgmState,
  dedupeGoldfishFindings,
  deriveToolPolicy,
  transitionEgm,
  type EgmDecision,
  type EgmDecisionCard,
  type EgmDriftReport,
  type EgmFinding,
  type EgmPhase,
  type EgmReviewStage,
  type EgmState,
  type SpecClause,
} from '@ambrosio/domain-work';
import {
  routeFrontierTask,
  selectCrossFamilyCritic,
  SINGLE_FAMILY_FALLBACK_BANNER,
} from '@ambrosio/domain-platform';
import {
  COMPLETE_STAGE,
  createStageEngine,
  verifyReceiptChain,
  type StageEngineState,
  type WorkflowDefinitionSpec,
} from '@ambrosio/harnesses';
import {
  appError,
  canonicalJson,
  err,
  ok,
  sha256Hex,
  toIso,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import { validate, type HarnessKind, type ModelFamilyRef, type ToolPolicy } from '@ambrosio/schemas';
import { Type, type Static } from '@sinclair/typebox';

import { runAtomic } from './atomic';
import type { RouterContextSource, WorkspaceRunDefaults } from './ports/runs';
import { isAutomatedActor, type EgmTurnResult, type EgmTurnRunner } from './runs';

export const EGM_SPEC_PATH = 'egm/spec.md';
export const EGM_REVIEW_DIR = 'egm/review';

export type EgmSessionRow = {
  readonly id: string;
  readonly workspaceId: string;
  readonly workItemId: string;
  readonly repoSlug: string;
  readonly shadowPath: string;
  readonly state: EgmState;
  readonly engine: StageEngineState | null;
  readonly specMarkdown: string | null;
  readonly brainstormNotes: readonly string[];
  readonly banners: readonly string[];
  /** The one-step run that carried each turn, in the order the turns ran. */
  readonly turnRuns: readonly { readonly stage: string; readonly runId: string }[];
  readonly lockedBy: string | null;
  readonly clauses: readonly SpecClause[];
  readonly driftReport: EgmDriftReport | null;
  readonly createdAt: Iso8601;
  readonly updatedAt: Iso8601;
  readonly version: number;
};

export interface EgmSessionRepository {
  insert(tx: Tx, row: EgmSessionRow): Promise<Result<void>>;
  get(tx: Tx, id: string): Promise<Result<EgmSessionRow | null>>;
  update(tx: Tx, row: EgmSessionRow, expectedVersion: number): Promise<Result<void>>;
}

/** Writes outside the repository only. */
export interface RepoShadowPort {
  bootstrap(
    ctx: UseCaseContext,
    input: { readonly repoSlug: string },
  ): Promise<Result<{ shadowPath: string; symbols: number }>>;
}

export type LintFinding = {
  readonly rule: string;
  readonly message: string;
  readonly line?: number;
};

/** Wired to the terse-output lint of the sensor DSL. */
export interface OutputLintPort {
  lint(text: string): Result<readonly LintFinding[]>;
}

export interface SourceReader {
  read(input: {
    readonly worktreePath: string;
    readonly paths: readonly string[];
  }): Promise<Result<readonly { path: string; content: string }[]>>;
}

export type EgmOrchestratorPorts = {
  readonly sessions: EgmSessionRepository;
  readonly shadow: RepoShadowPort;
  readonly turns: EgmTurnRunner;
  readonly lint: OutputLintPort;
  readonly sources: SourceReader;
  readonly router: RouterContextSource;
  readonly defaults: WorkspaceRunDefaults;
};

const FAMILY_HARNESS_HINTS: readonly { readonly needle: string; readonly harness: HarnessKind }[] = [
  { needle: 'anthropic', harness: 'claude-code' },
  { needle: 'claude', harness: 'claude-code' },
  { needle: 'openai', harness: 'codex' },
  { needle: 'codex', harness: 'codex' },
  { needle: 'google', harness: 'gemini' },
  { needle: 'gemini', harness: 'gemini' },
  { needle: 'cursor', harness: 'cursor' },
];

/** Maps a model family to the harness that can serve it, falling back to the workspace default. */
export function harnessForModelFamily(
  family: ModelFamilyRef,
  fallback: HarnessKind,
): HarnessKind {
  const id = family.familyId.toLowerCase();
  for (const hint of FAMILY_HARNESS_HINTS) {
    if (id.includes(hint.needle)) {
      return hint.harness;
    }
  }
  return fallback;
}

export type EgmSessionView = {
  readonly id: string;
  readonly workItemId: string;
  readonly phase: EgmPhase;
  readonly specSha256: string | null;
  readonly lockedSpecSha256: string | null;
  readonly lockedBy: string | null;
  readonly banners: readonly string[];
  readonly completedReviewStages: readonly EgmReviewStage[];
  readonly findings: readonly EgmFinding[];
  readonly cards: readonly EgmDecisionCard[];
  readonly turnRuns: EgmSessionRow['turnRuns'];
  readonly driftReport: EgmDriftReport | null;
};

const GoldfishStageOutput = Type.Object(
  {
    findings: Type.Array(
      Type.Object(
        {
          clauseId: Type.String({ minLength: 1 }),
          kind: Type.String({ minLength: 1 }),
          text: Type.String({ minLength: 1 }),
          severity: Type.Union(EGM_SEVERITIES.map((value) => Type.Literal(value))),
        },
        { additionalProperties: false },
      ),
    ),
    mismatches: Type.Optional(
      Type.Array(
        Type.Object(
          { clauseId: Type.String({ minLength: 1 }), text: Type.String({ minLength: 1 }) },
          { additionalProperties: false },
        ),
      ),
    ),
  },
  { additionalProperties: false },
);
type GoldfishStageOutput = Static<typeof GoldfishStageOutput>;

/** The review workflow: five fixed stages whose order the engine owns. */
export function reviewWorkflowDefinition(): WorkflowDefinitionSpec {
  return {
    id: 'egm-review',
    stages: EGM_REVIEW_STAGES.map((id, index) => {
      const following = EGM_REVIEW_STAGES[index + 1] ?? COMPLETE_STAGE;
      return {
        id,
        inputSchema: Type.Unknown(),
        outputSchema: Type.Unknown(),
        maxRetries: 0,
        targets: [following],
        next: () => following,
      };
    }),
  };
}

const CLAUSE_LINE = /^\s*(?:[-*]\s*)?\[([A-Za-z0-9_.-]+)\]\s*(.*)$/;
const BACKTICKED = /`([^`]+)`/g;

/** Reads clauses from lines such as `- [C1] Offers `createThing`.`; backticked names are the symbols. */
export function parseSpecClauses(markdown: string): readonly SpecClause[] {
  const clauses: SpecClause[] = [];
  for (const line of markdown.split('\n')) {
    const match = CLAUSE_LINE.exec(line);
    const id = match?.[1];
    if (match === null || id === undefined) {
      continue;
    }
    const symbols = [...(match[2] ?? '').matchAll(BACKTICKED)]
      .map((entry) => entry[1])
      .filter((entry): entry is string => entry !== undefined);
    clauses.push({ clauseId: id, expectedSymbols: [...new Set(symbols)] });
  }
  return clauses;
}

function specSha(markdown: string): string {
  return `sha256:${sha256Hex(markdown)}`;
}

function turnPolicy(shadowPath: string, writeDir: string): ToolPolicy {
  const base = deriveToolPolicy({
    runId: 'pending',
    stepId: 'pending',
    phase: 'intake',
    hasApprovedPlan: false,
    worktreePath: null,
    blueprint: null,
    lockedPolicy: null,
    userAllowlists: null,
    intakeTools: null,
    activeProfileKey: '',
    passedGateKinds: [],
  });
  return { ...base, writeRoots: [`${shadowPath}/${writeDir}`] };
}

function turnFailure(outcome: EgmTurnResult): Result<EgmTurnResult> {
  if (outcome.status === 'succeeded') {
    return ok(outcome);
  }
  if (outcome.status === 'blocked_by_cage') {
    return err(
      appError('forbidden', 'the cage blocked the turn', {
        cageViolations: outcome.cageViolations,
      }),
    );
  }
  return err(appError('unavailable', 'the turn did not complete', { status: outcome.status }));
}

export function viewOfSession(row: EgmSessionRow): EgmSessionView {
  return {
    id: row.id,
    workItemId: row.workItemId,
    phase: row.state.phase,
    specSha256: row.state.specSha256 ?? null,
    lockedSpecSha256: row.state.lockedSpecSha256 ?? null,
    lockedBy: row.lockedBy,
    banners: row.banners,
    completedReviewStages: row.state.completedReviewStages,
    findings: row.state.findings,
    cards: dedupeGoldfishFindings(row.state.findings),
    turnRuns: row.turnRuns,
    driftReport: row.driftReport,
  };
}

export class EgmOrchestratorService {
  private readonly clock: AppDeps['clock'];
  private readonly ids: AppDeps['ids'];
  private readonly uow: AppDeps['uow'];
  private readonly settings: AppDeps['settings'];
  private readonly ports: EgmOrchestratorPorts;

  constructor(deps: AppDeps, ports: EgmOrchestratorPorts) {
    this.clock = deps.clock;
    this.ids = deps.ids;
    this.uow = deps.uow;
    this.settings = deps.settings;
    this.ports = ports;
  }

  async bootstrap(
    ctx: UseCaseContext,
    input: { workItemId: string; repoSlug: string },
  ): Promise<Result<EgmSessionView>> {
    const shadow = await this.ports.shadow.bootstrap(ctx, { repoSlug: input.repoSlug });
    if (!shadow.ok) {
      return shadow;
    }
    const id = this.ids.next();
    const moved = transitionEgm(createEgmState(id), {
      kind: 'bootstrap_completed',
      shadowFiles: shadow.value.symbols,
    });
    if (!moved.ok) {
      return moved;
    }
    const nowIso = toIso(this.clock.now());
    const row: EgmSessionRow = {
      id,
      workspaceId: ctx.workspaceId,
      workItemId: input.workItemId,
      repoSlug: input.repoSlug,
      shadowPath: shadow.value.shadowPath,
      state: moved.value,
      engine: null,
      specMarkdown: null,
      brainstormNotes: [],
      banners: [],
      turnRuns: [],
      lockedBy: null,
      clauses: [],
      driftReport: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      version: 1,
    };
    const inserted = await runAtomic(this.uow, (tx) => this.ports.sessions.insert(tx, row));
    if (!inserted.ok) {
      return inserted;
    }
    return ok(viewOfSession(row));
  }

  async brainstorm(
    ctx: UseCaseContext,
    sessionId: string,
    prompt: string,
  ): Promise<Result<EgmSessionView>> {
    const loaded = await this.load(ctx, sessionId);
    if (!loaded.ok) {
      return loaded;
    }
    const row = loaded.value;
    if (row.state.phase !== 'brainstorm') {
      return err(appError('conflict', 'the session is not in the brainstorm phase'));
    }
    if (prompt.trim().length === 0) {
      return err(appError('validation_failed', 'a brainstorm needs a prompt'));
    }
    const turn = await this.elephantTurn(ctx, row, prompt, []);
    if (!turn.ok) {
      return turn;
    }
    const moved = transitionEgm(row.state, { kind: 'brainstorm_completed' });
    if (!moved.ok) {
      return moved;
    }
    return this.persist(row, {
      state: moved.value,
      brainstormNotes: [...row.brainstormNotes, prompt],
      banners: mergeBanners(row.banners, turn.value.banners),
      turnRuns: [...row.turnRuns, { stage: 'brainstorm', runId: turn.value.outcome.runId }],
    });
  }

  async draft(ctx: UseCaseContext, sessionId: string): Promise<Result<EgmSessionView>> {
    const loaded = await this.load(ctx, sessionId);
    if (!loaded.ok) {
      return loaded;
    }
    const row = loaded.value;
    if (row.state.phase !== 'draft') {
      return err(appError('conflict', 'the session is not in the draft phase'));
    }
    const prompt = [
      `Write the specification to ${EGM_SPEC_PATH}.`,
      'Write one clause per line as "- [id] text" and put each code name in backticks.',
      ...row.brainstormNotes,
    ].join('\n');
    const turn = await this.elephantTurn(ctx, row, prompt, [
      { path: EGM_SPEC_PATH, schema: 'egm-spec' },
    ]);
    if (!turn.ok) {
      return turn;
    }
    const touched = turn.value.outcome.artifacts
      .map((artifact) => artifact.path)
      .filter((path) => path !== EGM_SPEC_PATH);
    if (touched.length > 0) {
      return err(
        appError('forbidden', 'the drafting model may only write the spec, never source files', {
          reason: 'elephant_wrote_code',
          files: touched,
        }),
      );
    }
    const files = await this.ports.sources.read({
      worktreePath: row.shadowPath,
      paths: [EGM_SPEC_PATH],
    });
    if (!files.ok) {
      return files;
    }
    const markdown = files.value.find((file) => file.path === EGM_SPEC_PATH)?.content;
    if (markdown === undefined) {
      return err(appError('schema_mismatch', 'the draft turn left no spec file'));
    }
    const findings = this.ports.lint.lint(markdown);
    if (!findings.ok) {
      return findings;
    }
    if (findings.value.length > 0) {
      return err(
        appError('validation_failed', 'the draft violates the terse-output contract', {
          reason: 'ste100_violations',
          findings: findings.value,
        }),
      );
    }
    const moved = transitionEgm(row.state, {
      kind: 'draft_submitted',
      specSha256: specSha(markdown),
      touchedSourceFiles: [],
      ste100Violations: 0,
      elephantFamily: turn.value.familyId,
      elephantFamilyKind: turn.value.familyKind,
    });
    if (!moved.ok) {
      return moved;
    }
    return this.persist(row, {
      state: moved.value,
      engine: null,
      specMarkdown: markdown,
      banners: mergeBanners(row.banners, turn.value.banners),
      turnRuns: [...row.turnRuns, { stage: 'draft', runId: turn.value.outcome.runId }],
    });
  }

  async review(
    ctx: UseCaseContext,
    sessionId: string,
    input: { targetFiles: readonly string[] },
  ): Promise<Result<EgmSessionView>> {
    const loaded = await this.load(ctx, sessionId);
    if (!loaded.ok) {
      return loaded;
    }
    let row = loaded.value;
    const { specMarkdown } = row;
    const { specSha256, elephantFamily } = row.state;
    if (
      row.state.phase !== 'review' ||
      specMarkdown === null ||
      specSha256 === undefined ||
      elephantFamily === undefined
    ) {
      return err(appError('conflict', 'the session is not in the review phase'));
    }
    const definition = reviewWorkflowDefinition();
    const engine = createStageEngine(definition);
    if (!engine.ok) {
      return engine;
    }
    let engineState = row.engine;
    if (engineState === null) {
      const started = engine.value.start(row.id, { specSha256, targetFiles: input.targetFiles });
      if (!started.ok) {
        return started;
      }
      engineState = started.value;
    }
    const router = await this.ports.router.context(ctx);
    if (!router.ok) {
      return router;
    }
    const files = await this.ports.sources.read({
      worktreePath: row.shadowPath,
      paths: input.targetFiles,
    });
    if (!files.ok) {
      return files;
    }
    const goldfishInput = buildGoldfishInput(
      { markdown: specMarkdown, sha256: specSha256 },
      files.value,
    );
    const defaultHarness = await this.ports.defaults.harness(ctx);
    if (!defaultHarness.ok) {
      return defaultHarness;
    }
    const author: ModelFamilyRef = {
      familyId: elephantFamily,
      kind: row.state.elephantFamilyKind ?? 'frontier_cloud',
    };

    for (const stage of EGM_REVIEW_STAGES.slice(row.state.completedReviewStages.length)) {
      const critic = selectCrossFamilyCritic(author, router.value);
      if (!critic.ok) {
        return critic;
      }
      const banners = mergeBanners(row.banners, critic.value.banners);
      const allowSameFamily = critic.value.banners.includes(SINGLE_FAMILY_FALLBACK_BANNER);
      const harness = harnessForModelFamily(critic.value.family, defaultHarness.value);
      const turn = await this.ports.turns.runTurn(ctx, {
        sessionId: row.id,
        workItemId: row.workItemId,
        shadowPath: row.shadowPath,
        stage: 'goldfish',
        harness,
        modelRole: critic.value.role,
        modelFamily: critic.value.family.familyId,
        reasoningTier: critic.value.reasoningTier,
        prompt: canonicalJson({ stage, input: goldfishInput }),
        toolPolicy: turnPolicy(row.shadowPath, EGM_REVIEW_DIR),
        outputs: [{ path: `${EGM_REVIEW_DIR}/${stage}.json`, schema: 'egm-review' }],
      });
      if (!turn.ok) {
        return turn;
      }
      const checked = turnFailure(turn.value);
      if (!checked.ok) {
        return checked;
      }
      const output = await this.readStageOutput(row, stage);
      if (!output.ok) {
        return output;
      }
      const findings: EgmFinding[] = [
        ...output.value.findings.map((finding, index) => ({
          id: `${stage}-${String(index + 1)}`,
          ...finding,
        })),
        ...(output.value.mismatches ?? []).map((mismatch, index) => ({
          id: `${stage}-mismatch-${String(index + 1)}`,
          clauseId: mismatch.clauseId,
          kind: 'paraphrase_mismatch',
          text: mismatch.text,
          severity: 'high' as const,
        })),
      ];
      const completed = engine.value.complete(engineState, stage, { findings });
      if (!completed.ok) {
        return completed;
      }
      engineState = completed.value.state;
      const moved = transitionEgm(row.state, {
        kind: 'review_stage_completed',
        stage,
        goldfishFamily: critic.value.family.familyId,
        findings,
        ...(allowSameFamily ? { allowSameFamily: true as const } : {}),
      });
      if (!moved.ok) {
        return moved;
      }
      const persisted = await this.persistRow(row, {
        state: moved.value,
        engine: engineState,
        banners,
        turnRuns: [...row.turnRuns, { stage, runId: turn.value.runId }],
      });
      if (!persisted.ok) {
        return persisted;
      }
      row = persisted.value;
    }
    return ok(viewOfSession(row));
  }

  async resolve(
    ctx: UseCaseContext,
    sessionId: string,
    input: { decisions: readonly EgmDecision[]; specSha256: string },
  ): Promise<Result<EgmSessionView>> {
    if (isAutomatedActor(ctx.actor)) {
      return err(appError('forbidden', 'only a person can lock a spec'));
    }
    const loaded = await this.load(ctx, sessionId);
    if (!loaded.ok) {
      return loaded;
    }
    const row = loaded.value;
    if (row.state.specSha256 !== input.specSha256) {
      return err(
        appError('conflict', 'the spec changed since it was reviewed', {
          reason: 'spec_sha_mismatch',
        }),
      );
    }
    if (row.state.phase === 'resolve') {
      if (row.engine === null) {
        return err(appError('precondition_failed', 'the review has no recorded stages'));
      }
      const chain = verifyReceiptChain(row.engine.receipts, reviewWorkflowDefinition());
      if (!chain.ok) {
        return chain;
      }
    }
    const moved = transitionEgm(row.state, {
      kind: 'resolve_completed',
      decisions: input.decisions,
      approvedSpecSha256: input.specSha256,
    });
    if (!moved.ok) {
      return moved;
    }
    return this.persist(row, {
      state: moved.value,
      lockedBy: ctx.actor,
      clauses: parseSpecClauses(row.specMarkdown ?? ''),
    });
  }

  private async elephantTurn(
    ctx: UseCaseContext,
    row: EgmSessionRow,
    prompt: string,
    outputs: readonly { path: string; schema: string }[],
  ): Promise<
    Result<{
      outcome: EgmTurnResult;
      familyId: string;
      familyKind: ModelFamilyRef['kind'];
      banners: readonly string[];
    }>
  > {
    const router = await this.ports.router.context(ctx);
    if (!router.ok) {
      return router;
    }
    const route = routeFrontierTask('long_context_graph_spec', router.value);
    if (!route.ok) {
      return route;
    }
    const defaultHarness = await this.ports.defaults.harness(ctx);
    if (!defaultHarness.ok) {
      return defaultHarness;
    }
    const turn = await this.ports.turns.runTurn(ctx, {
      sessionId: row.id,
      workItemId: row.workItemId,
      shadowPath: row.shadowPath,
      stage: 'elephant',
      harness: harnessForModelFamily(route.value.family, defaultHarness.value),
      modelRole: route.value.role,
      modelFamily: route.value.family.familyId,
      reasoningTier: route.value.reasoningTier,
      prompt,
      toolPolicy: turnPolicy(row.shadowPath, 'egm'),
      outputs,
    });
    if (!turn.ok) {
      return turn;
    }
    const checked = turnFailure(turn.value);
    if (!checked.ok) {
      return checked;
    }
    return ok({
      outcome: turn.value,
      familyId: route.value.family.familyId,
      familyKind: route.value.family.kind,
      banners: route.value.banners,
    });
  }

  private async readStageOutput(
    row: EgmSessionRow,
    stage: EgmReviewStage,
  ): Promise<Result<GoldfishStageOutput>> {
    const path = `${EGM_REVIEW_DIR}/${stage}.json`;
    const read = await this.ports.sources.read({ worktreePath: row.shadowPath, paths: [path] });
    if (!read.ok) {
      return read;
    }
    const content = read.value.find((file) => file.path === path)?.content;
    if (content === undefined) {
      return err(appError('schema_mismatch', 'the review turn left no output file'));
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      return err(appError('schema_mismatch', 'the review output is not valid JSON'));
    }
    const checked = validate(GoldfishStageOutput, parsed);
    if (!checked.ok) {
      return err(appError('schema_mismatch', 'the review output does not match its schema'));
    }
    return ok(checked.value);
  }

  private async load(ctx: UseCaseContext, id: string): Promise<Result<EgmSessionRow>> {
    const loaded = await this.uow.read((tx) => this.ports.sessions.get(tx, id));
    if (!loaded.ok) {
      return loaded;
    }
    if (loaded.value === null || loaded.value.workspaceId !== ctx.workspaceId) {
      return err(appError('not_found', 'EGM session not found'));
    }
    return ok(loaded.value);
  }

  private async persistRow(
    row: EgmSessionRow,
    patch: Partial<EgmSessionRow>,
  ): Promise<Result<EgmSessionRow>> {
    const next: EgmSessionRow = {
      ...row,
      ...patch,
      updatedAt: toIso(this.clock.now()),
      version: row.version + 1,
    };
    const updated = await runAtomic(this.uow, (tx) =>
      this.ports.sessions.update(tx, next, row.version),
    );
    if (!updated.ok) {
      return updated;
    }
    return ok(next);
  }

  private async persist(
    row: EgmSessionRow,
    patch: Partial<EgmSessionRow>,
  ): Promise<Result<EgmSessionView>> {
    const next = await this.persistRow(row, patch);
    if (!next.ok) {
      return next;
    }
    return ok(viewOfSession(next.value));
  }
}

function mergeBanners(existing: readonly string[], added: readonly string[]): readonly string[] {
  return [...new Set([...existing, ...added])];
}
