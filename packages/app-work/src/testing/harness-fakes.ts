// SPDX-License-Identifier: Apache-2.0
// In-memory harness adapter and run, worktree, cage and EGM ports for deterministic tests.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { AstSymbol, BranchLock, Gate, WorkItem } from '@ambrosio/domain-work';
import type { RouterContext } from '@ambrosio/domain-platform';
import { appError, err, hashPayload, ok, toIso, type Result } from '@ambrosio/kernel';
import type {
  ContextManifestV2,
  HarnessArtifactBundle,
  HarnessKind,
  HarnessMount,
  HarnessProbeResult,
  HarnessTurnOutcome,
  HarnessTurnRequest,
  PlanStep,
  RunEvent,
  RunStepSpec,
} from '@ambrosio/schemas';
import { HARNESS_KINDS } from '@ambrosio/schemas';

import type { AstSymbolSource } from '../egm-drift-reporter';
import type {
  EgmSessionRepository,
  EgmSessionRow,
  LintFinding,
  OutputLintPort,
  RepoShadowPort,
  SourceReader,
} from '../egm-orchestrator-service';
import type { StalenessCheckResult } from '../intake';
import type { StoredPlan } from '../ports/orchestrator';
import { RunService } from '../runs';
import { WorktreeService } from '../worktrees';
import { buildIntakeHarness, type IntakeHarness, type IntakeHarnessOptions } from './intake-fakes';
import { FakePrLookup } from './work-fakes';
import type {
  HarnessAdapterPort,
  HarnessSpawnContext,
  HarnessTurnHandle,
} from '../ports/harness-adapter-port';
import type {
  BlueprintLookupForRuns,
  BranchLockRepository,
  CageEnvironment,
  CageSnapshot,
  CompiledBundleRef,
  CompiledRunBundle,
  ContextCompilerPort,
  ContextPackFile,
  HarnessMountCompiler,
  HookLogEntry,
  HookLogReader,
  IntakeStaleness,
  McpRegistration,
  RouterContextSource,
  RunBundleCompiler,
  RunBundleFile,
  RunBundleReceipt,
  RunBundleWriter,
  RunCage,
  RunCredentialIssuer,
  RunFilter,
  RunNote,
  RunPaths,
  RunPorts,
  RunRepository,
  StoredRun,
  StoredRunStep,
  WatermarkSource,
  WorkspaceIdentity,
  WorkspaceRunDefaults,
  WorktreePort,
} from '../ports/runs';

const SHA = (seed: string): string => hashPayload(seed);

export type TurnScript = {
  readonly status?: HarnessTurnOutcome['status'];
  readonly exitCode?: number;
  /** Artifact paths to report; defaults to the outputs the step spec asks for. */
  readonly artifacts?: readonly string[];
  readonly cageViolations?: readonly string[];
  /** Keeps the turn open until `release` is called, so a test can cancel it. */
  readonly hold?: boolean;
};

export type RecordedTurn = {
  readonly request: HarnessTurnRequest;
  readonly spec: RunStepSpec;
  readonly spawn: HarnessSpawnContext;
};

class FakeTurnHandle implements HarnessTurnHandle {
  readonly turnId: string;
  readonly cancelReasons: string[] = [];
  private readonly settled: Promise<Result<HarnessTurnOutcome>>;
  private settle: (value: Result<HarnessTurnOutcome>) => void = () => undefined;
  private readonly cancelledOutcome: HarnessTurnOutcome = {
    status: 'cancelled',
    exitCode: 130,
    artifacts: [],
    cageViolations: [],
  };

  constructor(turnId: string, outcome: HarnessTurnOutcome | null) {
    this.turnId = turnId;
    this.settled = new Promise((resolve) => {
      this.settle = resolve;
    });
    if (outcome !== null) {
      this.settle(ok(outcome));
    }
  }

  events(): AsyncIterable<RunEvent> {
    return {
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.resolve({ done: true as const, value: undefined }),
      }),
    };
  }

  result(): Promise<Result<HarnessTurnOutcome>> {
    return this.settled;
  }

  cancel(reason: string): Promise<Result<void>> {
    this.cancelReasons.push(reason);
    this.settle(ok(this.cancelledOutcome));
    return Promise.resolve(ok(undefined));
  }

  release(outcome: HarnessTurnOutcome): void {
    this.settle(ok(outcome));
  }
}

/** Scriptable harness adapter that records every request and enforces the readiness rule. */
export class FakeHarnessAdapter implements HarnessAdapterPort {
  readonly turns: RecordedTurn[] = [];
  readonly mounts: Parameters<HarnessAdapterPort['mount']>[0][] = [];
  readonly handles: FakeTurnHandle[] = [];
  private readonly authReady = new Map<HarnessKind, boolean>();
  private readonly scripts: TurnScript[] = [];
  private counter = 0;

  setAuthReady(harness: HarnessKind, ready: boolean): void {
    this.authReady.set(harness, ready);
  }

  enqueue(script: TurnScript): void {
    this.scripts.push(script);
  }

  probe(): Promise<Result<readonly HarnessProbeResult[]>> {
    return Promise.resolve(
      ok(
        HARNESS_KINDS.map((kind) => ({
          kind,
          binaryFound: true,
          version: '1.0.0',
          versionCompatible: true,
          authReady: this.authReady.get(kind) ?? true,
          checkedAt: '2026-03-01T09:00:00.000Z',
        })),
      ),
    );
  }

  importArtifacts(input: {
    readonly from: HarnessKind;
    readonly path: string;
  }): Promise<Result<HarnessArtifactBundle>> {
    return Promise.resolve(
      ok({ artifacts: [], bundleSha256: SHA(`import:${input.from}:${input.path}`) }),
    );
  }

  mount(input: Parameters<HarnessAdapterPort['mount']>[0]): Promise<Result<HarnessMount>> {
    this.mounts.push(input);
    return Promise.resolve(
      ok({
        runId: input.runId,
        stepId: input.stepId,
        mountRelativeDir: `harness-mount/${input.harness}`,
        readOnlyMounts: [],
      }),
    );
  }

  startTurn(
    request: HarnessTurnRequest,
    spec: RunStepSpec,
    spawn: HarnessSpawnContext,
  ): Promise<Result<HarnessTurnHandle>> {
    if (!(this.authReady.get(request.harness) ?? true)) {
      return Promise.resolve(
        err(
          appError('precondition_failed', 'the harness is not signed in', {
            reason: 'harness_not_ready',
          }),
        ),
      );
    }
    this.turns.push({ request, spec, spawn });
    this.counter += 1;
    const script = this.scripts.shift() ?? {};
    const paths = script.artifacts ?? spec.outputs.map((output) => output.path);
    const outcome: HarnessTurnOutcome = {
      status: script.status ?? 'succeeded',
      exitCode:
        script.exitCode ?? (script.status === undefined || script.status === 'succeeded' ? 0 : 1),
      artifacts: paths.map((path) => ({ path, sha256: SHA(`artifact:${path}`) })),
      cageViolations: [...(script.cageViolations ?? [])],
    };
    const handle = new FakeTurnHandle(
      `turn-${String(this.counter)}`,
      script.hold === true ? null : outcome,
    );
    this.handles.push(handle);
    return Promise.resolve(ok(handle));
  }
}

export class InMemoryRunRepository implements RunRepository {
  private readonly runs = new Map<string, StoredRun>();
  private readonly gates = new Map<string, Gate>();
  readonly notes: RunNote[] = [];
  readonly manifests: {
    id: string;
    runStepId: string;
    manifestSha256: string;
    manifest: ContextManifestV2;
  }[] = [];
  readonly pinCalls: number[] = [];

  all(): readonly StoredRun[] {
    return [...this.runs.values()];
  }

  allGates(): readonly Gate[] {
    return [...this.gates.values()];
  }

  seed(run: StoredRun): void {
    this.runs.set(run.id, run);
  }

  insert(tx: Tx, run: StoredRun): Promise<Result<void>> {
    void tx;
    this.runs.set(run.id, run);
    return Promise.resolve(ok(undefined));
  }

  get(tx: Tx, id: string): Promise<Result<StoredRun | null>> {
    void tx;
    return Promise.resolve(ok(this.runs.get(id) ?? null));
  }

  getByStepId(tx: Tx, stepId: string): Promise<Result<StoredRun | null>> {
    void tx;
    const found = [...this.runs.values()].find((run) =>
      run.steps.some((step) => step.id === stepId),
    );
    return Promise.resolve(ok(found ?? null));
  }

  list(tx: Tx, filter: RunFilter): Promise<Result<readonly StoredRun[]>> {
    void tx;
    return Promise.resolve(
      ok(
        [...this.runs.values()].filter(
          (run) =>
            (filter.workItemId === undefined || run.workItemId === filter.workItemId) &&
            (filter.statuses === undefined || filter.statuses.includes(run.status)),
        ),
      ),
    );
  }

  updateRun(tx: Tx, run: StoredRun, expectedVersion: number): Promise<Result<void>> {
    void tx;
    const current = this.runs.get(run.id);
    if (current === undefined) {
      return Promise.resolve(err(appError('not_found', 'run not found')));
    }
    if (current.version !== expectedVersion) {
      return Promise.resolve(err(appError('conflict', 'run changed concurrently')));
    }
    this.runs.set(run.id, run);
    return Promise.resolve(ok(undefined));
  }

  updateStep(tx: Tx, step: StoredRunStep, expectedVersion: number): Promise<Result<void>> {
    void tx;
    const run = this.runs.get(step.runId);
    const current = run?.steps.find((entry) => entry.id === step.id);
    if (run === undefined || current === undefined) {
      return Promise.resolve(err(appError('not_found', 'step not found')));
    }
    if (current.version !== expectedVersion) {
      return Promise.resolve(err(appError('conflict', 'step changed concurrently')));
    }
    this.runs.set(run.id, {
      ...run,
      steps: run.steps.map((entry) => (entry.id === step.id ? step : entry)),
    });
    return Promise.resolve(ok(undefined));
  }

  insertGate(tx: Tx, gate: Gate): Promise<Result<void>> {
    void tx;
    this.gates.set(gate.id, gate);
    return Promise.resolve(ok(undefined));
  }

  getGate(tx: Tx, id: string): Promise<Result<Gate | null>> {
    void tx;
    return Promise.resolve(ok(this.gates.get(id) ?? null));
  }

  updateGate(tx: Tx, gate: Gate): Promise<Result<void>> {
    void tx;
    this.gates.set(gate.id, gate);
    return Promise.resolve(ok(undefined));
  }

  insertNote(tx: Tx, note: RunNote): Promise<Result<void>> {
    void tx;
    this.notes.push(note);
    return Promise.resolve(ok(undefined));
  }

  pendingInstructions(tx: Tx, runId: string): Promise<Result<readonly RunNote[]>> {
    void tx;
    const run = this.runs.get(runId);
    return Promise.resolve(
      ok(
        this.notes.filter(
          (note) =>
            note.kind === 'instruction' &&
            note.consumedByStepId === null &&
            (note.anchor.kind === 'work_item'
              ? note.anchor.workItemId === run?.workItemId
              : note.anchor.runId === runId),
        ),
      ),
    );
  }

  markInstructionsConsumed(
    tx: Tx,
    noteIds: readonly string[],
    stepId: string,
  ): Promise<Result<void>> {
    void tx;
    for (const [index, note] of this.notes.entries()) {
      if (noteIds.includes(note.id)) {
        this.notes[index] = { ...note, consumedByStepId: stepId };
      }
    }
    return Promise.resolve(ok(undefined));
  }

  saveManifest(
    tx: Tx,
    row: { id: string; runStepId: string; manifestSha256: string; manifest: ContextManifestV2 },
  ): Promise<Result<void>> {
    void tx;
    this.manifests.push(row);
    return Promise.resolve(ok(undefined));
  }

  pinWatermark(tx: Tx, runId: string, watermark: number): Promise<Result<number>> {
    void tx;
    this.pinCalls.push(watermark);
    const run = this.runs.get(runId);
    if (run === undefined) {
      return Promise.resolve(err(appError('not_found', 'run not found')));
    }
    if (run.pinnedWatermark !== null) {
      return Promise.resolve(ok(run.pinnedWatermark));
    }
    this.runs.set(runId, { ...run, pinnedWatermark: watermark });
    return Promise.resolve(ok(watermark));
  }
}

export class InMemoryBranchLockRepository implements BranchLockRepository {
  private readonly locks = new Map<string, BranchLock>();

  all(): readonly BranchLock[] {
    return [...this.locks.values()];
  }

  acquire(tx: Tx, lock: BranchLock): Promise<Result<void>> {
    void tx;
    this.locks.set(lock.branch, lock);
    return Promise.resolve(ok(undefined));
  }

  release(tx: Tx, branch: string, runId: string): Promise<Result<void>> {
    void tx;
    if (this.locks.get(branch)?.runId === runId) {
      this.locks.delete(branch);
    }
    return Promise.resolve(ok(undefined));
  }

  holder(tx: Tx, branch: string): Promise<Result<BranchLock | null>> {
    void tx;
    return Promise.resolve(ok(this.locks.get(branch) ?? null));
  }
}

export class FakeWorktreePort implements WorktreePort {
  readonly created: { repoPath: string; path: string; branch: string; base: string }[] = [];
  readonly excludes: { path: string; entries: readonly string[] }[] = [];
  readonly hooks: string[] = [];
  readonly removed: { path: string; branch: string }[] = [];
  email: string | null = 'dev@example.com';
  staged: readonly string[] = [];
  merged = false;
  failCreate = false;

  create(input: {
    repoPath: string;
    path: string;
    branch: string;
    base: string;
  }): Promise<Result<void>> {
    if (this.failCreate) {
      return Promise.resolve(err(appError('external_failed', 'worktree creation failed')));
    }
    this.created.push(input);
    return Promise.resolve(ok(undefined));
  }

  addExcludes(input: { path: string; entries: readonly string[] }): Promise<Result<void>> {
    this.excludes.push(input);
    return Promise.resolve(ok(undefined));
  }

  writeHooks(input: { path: string }): Promise<Result<void>> {
    this.hooks.push(input.path);
    return Promise.resolve(ok(undefined));
  }

  stagedPaths(): Promise<Result<readonly string[]>> {
    return Promise.resolve(ok(this.staged));
  }

  remove(input: { path: string; branch: string }): Promise<Result<void>> {
    this.removed.push(input);
    return Promise.resolve(ok(undefined));
  }

  configuredEmail(): Promise<Result<string | null>> {
    return Promise.resolve(ok(this.email));
  }

  branchMerged(): Promise<Result<boolean>> {
    return Promise.resolve(ok(this.merged));
  }
}

export class FakeRunBundleWriter implements RunBundleWriter {
  readonly writes: { runDir: string; bundle: CompiledRunBundle }[] = [];

  write(runDir: string, bundle: CompiledRunBundle): Promise<Result<RunBundleReceipt>> {
    this.writes.push({ runDir, bundle });
    return Promise.resolve(
      ok({ runDir, contentHash: bundle.contentHash, paths: bundle.files.map((file) => file.path) }),
    );
  }
}

export class FakeContextCompiler implements ContextCompilerPort {
  readonly calls: Parameters<ContextCompilerPort['compile']>[1][] = [];
  invalidManifest = false;
  reviewerPolicyBundleHash: string | null = null;
  reviewerBrainWatermark: number | null = null;
  readonly policyBundleHash = SHA('policy-bundle');

  compile(
    ctx: UseCaseContext,
    input: Parameters<ContextCompilerPort['compile']>[1],
  ): ReturnType<ContextCompilerPort['compile']> {
    void ctx;
    this.calls.push(input);
    const reviewer = input.role === 'reviewer';
    const brainWatermark =
      reviewer && this.reviewerBrainWatermark !== null
        ? this.reviewerBrainWatermark
        : input.pinnedWatermark;
    const manifest: ContextManifestV2 = {
      stepId: input.stepId,
      workItemId: input.workItemId,
      budgetTokens: 1000,
      usedTokens: 10,
      maxUnits: 5,
      changesetWatermark: brainWatermark,
      asOf: '2026-03-01T09:00:00.000Z',
      baseCommit: null,
      federatedBrainsMounted: [],
      subQueries: [],
      coverage: { ratio: 1, matchedConcepts: [], missingConcepts: [] },
      changesSinceLastRun: [],
      items: [],
      exclusions: { restricted: 0 },
      hash: SHA(`manifest:${input.stepId}`),
    };
    const file: ContextPackFile = {
      path: `context/${input.stepId}/context-pack.md`,
      sha256: SHA(`pack:${input.stepId}`),
      content: `# context for ${input.stepId}`,
    };
    return Promise.resolve(
      ok({
        manifest: this.invalidManifest
          ? ({ ...manifest, stepId: 7 } as unknown as ContextManifestV2)
          : manifest,
        manifestSha256: manifest.hash,
        policyBundleHash:
          reviewer && this.reviewerPolicyBundleHash !== null
            ? this.reviewerPolicyBundleHash
            : this.policyBundleHash,
        brainWatermark,
        file,
      }),
    );
  }
}

export class FakeBlueprintLookupForRuns implements BlueprintLookupForRuns {
  readonly calls: { key: string; version: string }[] = [];
  private readonly drifted = new Set<string>();

  drift(key: string): void {
    this.drifted.add(key);
  }

  compiled(
    ctx: UseCaseContext,
    input: { key: string; version: string },
  ): Promise<Result<CompiledBundleRef>> {
    void ctx;
    this.calls.push(input);
    const salt = this.drifted.has(input.key) ? ':drifted' : '';
    return Promise.resolve(
      ok({
        key: input.key,
        version: input.version,
        compiledHash: SHA(`blueprint:${input.key}@${input.version}${salt}`),
        artifacts: {
          artifacts: [],
          bundleSha256: SHA(`artifacts:${input.key}@${input.version}`),
        },
      }),
    );
  }
}

export class FakeRunCage implements RunCage {
  readonly prepared: Parameters<RunCage['prepare']>[0][] = [];
  readonly beforeCalls: { runDir: string; worktreePath: string; stepId: string }[] = [];
  readonly afterCalls: string[] = [];
  readonly released: string[] = [];
  readonly hookChecks: HarnessKind[] = [];
  pollutionAfterStep = false;
  failBefore = false;

  prepare(
    input: Parameters<RunCage['prepare']>[0],
  ): Promise<Result<Readonly<Record<HarnessKind, CageEnvironment>>>> {
    this.prepared.push(input);
    const environment = (kind: HarnessKind): CageEnvironment => ({
      env: { AMBROSIO_RUN_TOKEN: `token-for-${kind}`, HARNESS: kind },
      pathPrefix: `${input.runDir}/shims`,
      allowedSecretKeys: ['AMBROSIO_RUN_TOKEN'],
    });
    const environments: Record<HarnessKind, CageEnvironment> = {
      cursor: environment('cursor'),
      'claude-code': environment('claude-code'),
      codex: environment('codex'),
      gemini: environment('gemini'),
      opencode: environment('opencode'),
    };
    return Promise.resolve(ok(environments));
  }

  verifyHooksLayer(
    runDir: string,
    harness: HarnessKind,
    stepId: string,
  ): Promise<Result<void>> {
    void runDir;
    void stepId;
    this.hookChecks.push(harness);
    return Promise.resolve(ok(undefined));
  }

  beforeStep(runDir: string, worktreePath: string, stepId: string): Promise<Result<CageSnapshot>> {
    this.beforeCalls.push({ runDir, worktreePath, stepId });
    if (this.failBefore) {
      return Promise.resolve(err(appError('invariant_violated', 'the worktree is not clean')));
    }
    return Promise.resolve(
      ok({ ignoredEntries: [], gitConfigSha256: SHA('git'), hooksSha256: SHA('hooks') }),
    );
  }

  afterStep(runDir: string, worktreePath: string, before: CageSnapshot): Promise<Result<void>> {
    void worktreePath;
    void before;
    this.afterCalls.push(runDir);
    if (this.pollutionAfterStep) {
      return Promise.resolve(
        err(appError('invariant_violated', 'the step left run files in the worktree')),
      );
    }
    return Promise.resolve(ok(undefined));
  }

  release(runDir: string): void {
    this.released.push(runDir);
  }
}

export class FakeRunPaths implements RunPaths {
  workspaceRoot(): Promise<Result<string>> {
    return Promise.resolve(ok('/work'));
  }

  runDir(ctx: UseCaseContext, runId: string): Promise<Result<string>> {
    void ctx;
    return Promise.resolve(ok(`/runs/${runId}`));
  }
}

export class FakeMcpRegistration implements McpRegistration {
  enabled = false;
  workspaceSlug = 'acme';
  apiPort = 4817;

  forRun(): ReturnType<McpRegistration['forRun']> {
    return Promise.resolve(
      ok({ enabled: this.enabled, workspaceSlug: this.workspaceSlug, apiPort: this.apiPort }),
    );
  }
}

export class FakeWatermarkSource implements WatermarkSource {
  value = 7;
  calls = 0;

  current(): Promise<Result<number>> {
    this.calls += 1;
    return Promise.resolve(ok(this.value));
  }
}

export class FakeWorkspaceRunDefaults implements WorkspaceRunDefaults {
  harnessKind: HarnessKind = 'claude-code';
  airgappedValue = false;

  harness(): Promise<Result<HarnessKind>> {
    return Promise.resolve(ok(this.harnessKind));
  }

  airgapped(): Promise<Result<boolean>> {
    return Promise.resolve(ok(this.airgappedValue));
  }
}

export class FakeMountCompiler implements HarnessMountCompiler {
  readonly calls: Parameters<HarnessMountCompiler['compile']>[0][] = [];

  compile(input: Parameters<HarnessMountCompiler['compile']>[0]): Result<readonly RunBundleFile[]> {
    this.calls.push(input);
    return ok(
      input.harnesses.map((kind) => {
        const content = `mount for ${kind}`;
        return {
          path: `harness-mount/${kind}/rules.md`,
          sha256: SHA(content),
          content,
        };
      }),
    );
  }
}

export class FakeRunBundleCompiler implements RunBundleCompiler {
  readonly calls: Parameters<RunBundleCompiler['compile']>[0][] = [];

  compile(input: Parameters<RunBundleCompiler['compile']>[0]): Result<CompiledRunBundle> {
    this.calls.push(input);
    const file = (path: string, content: string): RunBundleFile => ({
      path,
      sha256: SHA(content),
      content,
    });
    const files: RunBundleFile[] = [
      file(input.contextPack.path, input.contextPack.content),
      file(`steps/${input.stepId}/tool-policy.json`, JSON.stringify(input.toolPolicy)),
    ];
    if (input.firstStep) {
      files.push(
        file('hooks.json', '{}'),
        file('run-marker.json', JSON.stringify({ run: input.runId })),
      );
    }
    return ok({ contentHash: SHA(files.map((entry) => entry.path).join(',')), files });
  }
}

export class FakeHookLogReader implements HookLogReader {
  entries: readonly HookLogEntry[] = [];

  read(): ReturnType<HookLogReader['read']> {
    return Promise.resolve(
      ok({ entries: this.entries, nextOffset: this.entries.length, unparsable: [] }),
    );
  }
}

export class FakeCredentialIssuer implements RunCredentialIssuer {
  readonly issued: { workspaceSlug: string; runId: string; ttlSeconds: number }[] = [];
  readonly revoked: string[] = [];

  issue(input: { workspaceSlug: string; runId: string; ttlSeconds: number }): string {
    this.issued.push(input);
    return `run-token-${input.runId}`;
  }

  revoke(runId: string): void {
    this.revoked.push(runId);
  }
}

export class FakeRouterContextSource implements RouterContextSource {
  routerContext: RouterContext = {
    routingPolicy: 'benchmark_max',
    available: [
      {
        role: 'carbon_max',
        family: { familyId: 'family-a', kind: 'frontier_cloud' },
        verified: true,
      },
      {
        role: 'opus_max',
        family: { familyId: 'family-b', kind: 'frontier_cloud' },
        verified: true,
      },
    ],
    airgapped: false,
    externalSidecar: false,
  };

  context(): Promise<Result<RouterContext>> {
    return Promise.resolve(ok(this.routerContext));
  }
}

export class FakeWorkspaceIdentity implements WorkspaceIdentity {
  email = 'dev@example.com';

  expectedGitEmail(): Promise<Result<string>> {
    return Promise.resolve(ok(this.email));
  }
}

/** Answers every staleness check with the next queued result, or "fresh" when none is queued. */
export class FakeIntakeStaleness implements IntakeStaleness {
  readonly calls: { id: string; trigger: 'timer' | 'step_boundary' }[] = [];
  private readonly queue: StalenessCheckResult[] = [];

  enqueue(result: StalenessCheckResult): void {
    this.queue.push(result);
  }

  checkStaleness(
    ctx: UseCaseContext,
    id: string,
    input: { trigger: 'timer' | 'step_boundary' },
  ): Promise<Result<StalenessCheckResult>> {
    void ctx;
    this.calls.push({ id, trigger: input.trigger });
    return Promise.resolve(ok(this.queue.shift() ?? { stale: false, reasons: [] }));
  }
}

export class InMemoryEgmSessionRepository implements EgmSessionRepository {
  private readonly rows = new Map<string, EgmSessionRow>();

  all(): readonly EgmSessionRow[] {
    return [...this.rows.values()];
  }

  insert(tx: Tx, row: EgmSessionRow): Promise<Result<void>> {
    void tx;
    this.rows.set(row.id, row);
    return Promise.resolve(ok(undefined));
  }

  get(tx: Tx, id: string): Promise<Result<EgmSessionRow | null>> {
    void tx;
    return Promise.resolve(ok(this.rows.get(id) ?? null));
  }

  update(tx: Tx, row: EgmSessionRow, expectedVersion: number): Promise<Result<void>> {
    void tx;
    const current = this.rows.get(row.id);
    if (current === undefined) {
      return Promise.resolve(err(appError('not_found', 'session not found')));
    }
    if (current.version !== expectedVersion) {
      return Promise.resolve(err(appError('conflict', 'session changed concurrently')));
    }
    this.rows.set(row.id, row);
    return Promise.resolve(ok(undefined));
  }
}

export class FakeRepoShadow implements RepoShadowPort {
  bootstrap(
    ctx: UseCaseContext,
    input: { repoSlug: string },
  ): Promise<Result<{ shadowPath: string; symbols: number }>> {
    void ctx;
    return Promise.resolve(ok({ shadowPath: `/shadow/${input.repoSlug}`, symbols: 12 }));
  }
}

export class FakeOutputLint implements OutputLintPort {
  findings: readonly LintFinding[] = [];

  lint(): Result<readonly LintFinding[]> {
    return ok(this.findings);
  }
}

/** Serves files by path; `files` is keyed by the path the service asks for. */
export class FakeSourceReader implements SourceReader {
  readonly files = new Map<string, string>();
  readonly reads: { worktreePath: string; paths: readonly string[] }[] = [];

  read(input: {
    worktreePath: string;
    paths: readonly string[];
  }): Promise<Result<readonly { path: string; content: string }[]>> {
    this.reads.push(input);
    const found: { path: string; content: string }[] = [];
    for (const path of input.paths) {
      const content = this.files.get(path);
      if (content !== undefined) {
        found.push({ path, content });
      }
    }
    return Promise.resolve(ok(found));
  }
}

export class FakeAstSymbolSource implements AstSymbolSource {
  symbolList: readonly AstSymbol[] = [];

  symbols(): Promise<Result<readonly AstSymbol[]>> {
    return Promise.resolve(ok(this.symbolList));
  }
}

export type RunHarnessOptions = IntakeHarnessOptions;

export type RunHarness = {
  readonly base: IntakeHarness;
  readonly ctx: UseCaseContext;
  readonly adapter: FakeHarnessAdapter;
  readonly runs: InMemoryRunRepository;
  readonly locks: InMemoryBranchLockRepository;
  readonly worktrees: FakeWorktreePort;
  readonly bundles: FakeRunBundleWriter;
  readonly context: FakeContextCompiler;
  readonly blueprints: FakeBlueprintLookupForRuns;
  readonly cage: FakeRunCage;
  readonly paths: FakeRunPaths;
  readonly mcp: FakeMcpRegistration;
  readonly watermark: FakeWatermarkSource;
  readonly defaults: FakeWorkspaceRunDefaults;
  readonly mounts: FakeMountCompiler;
  readonly bundleCompiler: FakeRunBundleCompiler;
  readonly hookLogs: FakeHookLogReader;
  readonly credentials: FakeCredentialIssuer;
  readonly router: FakeRouterContextSource;
  readonly identity: FakeWorkspaceIdentity;
  readonly staleness: FakeIntakeStaleness;
  readonly prs: FakePrLookup;
  readonly ports: RunPorts;
  readonly service: RunService;
  readonly worktreeService: WorktreeService;
  /** Seeds a planned work item that has a repository. */
  readonly seedItem: () => Promise<WorkItem>;
  /** Seeds an approved plan with the given steps for the item. */
  readonly seedPlan: (item: WorkItem, steps: readonly PlanStep[]) => Promise<StoredPlan>;
};

export const FAKE_PLAN_HASH = hashPayload('plan');

/** Wires every run fake behind the real run and worktree services. */
export function buildRunHarness(options: RunHarnessOptions = {}): RunHarness {
  const base = buildIntakeHarness(options);
  const adapter = new FakeHarnessAdapter();
  const runs = new InMemoryRunRepository();
  const locks = new InMemoryBranchLockRepository();
  const worktrees = new FakeWorktreePort();
  const bundles = new FakeRunBundleWriter();
  const context = new FakeContextCompiler();
  const blueprints = new FakeBlueprintLookupForRuns();
  const cage = new FakeRunCage();
  const paths = new FakeRunPaths();
  const mcp = new FakeMcpRegistration();
  const watermark = new FakeWatermarkSource();
  const defaults = new FakeWorkspaceRunDefaults();
  const mounts = new FakeMountCompiler();
  const bundleCompiler = new FakeRunBundleCompiler();
  const hookLogs = new FakeHookLogReader();
  const credentials = new FakeCredentialIssuer();
  const router = new FakeRouterContextSource();
  const identity = new FakeWorkspaceIdentity();
  const staleness = new FakeIntakeStaleness();
  const prs = new FakePrLookup();
  const ports: RunPorts = {
    runs,
    plans: base.plans,
    intake: staleness,
    worktrees,
    locks,
    bundles,
    context,
    blueprints,
    harness: adapter,
    cage,
    paths,
    mcp,
    watermark,
    defaults,
    mounts,
    bundleCompiler,
    hookLogs,
    credentials,
    router,
    prs,
    identity,
    workItems: base.workItems,
    approvals: base.approvals,
  };

  async function seedItem(): Promise<WorkItem> {
    const item = await base.seedItem();
    const planned: WorkItem = {
      ...item,
      status: 'planned',
      repo: 'acme/app',
      title: 'Add the thing',
    };
    await base.uow.run((tx) => base.workItems.save(tx, planned));
    return planned;
  }

  async function seedPlan(item: WorkItem, steps: readonly PlanStep[]): Promise<StoredPlan> {
    const nowIso = toIso(base.clock.now());
    const plan: StoredPlan = {
      planId: 'plan-1',
      workItem: item.id,
      profile: 'default',
      variant: 'balanced',
      intake: {
        id: 'intake-1',
        origin: 'imported',
        depth: 'deep',
        dossierHash: hashPayload('dossier'),
        openBlockingQuestions: 0,
        assumptions: [],
      },
      steps: [...steps],
      expectedPrs: [],
      prEdges: [],
      policyBundleHash: context.policyBundleHash,
      risks: [],
      questions: [],
      estimate: { minutes: 30, cursorUsage: 'medium' },
      status: 'approved',
      approvalId: 'approval-1',
      previousPlanId: null,
      amendmentReason: null,
      amendmentDiff: null,
      workspaceId: base.ctx.workspaceId,
      workItemId: item.id,
      intakeRunId: 'intake-1',
      planHash: FAKE_PLAN_HASH,
      approvedByToken: 'approval-1',
      rejectionReason: null,
      startedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      version: 1,
    };
    await base.uow.run((tx) => base.plans.insert(tx, plan));
    return plan;
  }

  return {
    base,
    ctx: base.ctx,
    adapter,
    runs,
    locks,
    worktrees,
    bundles,
    context,
    blueprints,
    cage,
    paths,
    mcp,
    watermark,
    defaults,
    mounts,
    bundleCompiler,
    hookLogs,
    credentials,
    router,
    identity,
    staleness,
    prs,
    ports,
    service: new RunService(base.deps, ports),
    worktreeService: new WorktreeService(base.deps, ports),
    seedItem,
    seedPlan,
  };
}
