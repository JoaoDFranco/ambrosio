// SPDX-License-Identifier: Apache-2.0
// Consumer-owned ports for runs: persistence, worktrees, the execution cage, bundles and context.

import type { ApprovalGate, Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { BranchLock, Gate, Run, RunState, RunStep } from '@ambrosio/domain-work';
import type { RouterContext } from '@ambrosio/domain-platform';
import type { ErrorCode, Iso8601, Result } from '@ambrosio/kernel';
import type {
  ContextManifestV2,
  HarnessArtifactBundle,
  HarnessKind,
  ToolPolicy,
} from '@ambrosio/schemas';

import type { StalenessCheckResult } from '../intake';

import type { HarnessAdapterPort } from './harness-adapter-port';
import type { PlanRepository } from './orchestrator';
import type { PrLookup, WorkItemRepository } from './work-items';

export type RunUsage = {
  readonly turns: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
};

export type StoredRunStep = RunStep & {
  readonly version: number;
  readonly role: string;
  readonly harness: HarnessKind | null;
  readonly compiledHash: string | null;
  readonly bundleContentHash: string | null;
  readonly policyBundleHash: string | null;
  readonly brainWatermark: number | null;
  readonly errorCode: ErrorCode | null;
  readonly errorMessage: string | null;
  readonly usage: RunUsage;
  readonly artifacts: readonly { readonly path: string; readonly sha256: string }[];
};

export type StoredRun = Run & {
  readonly workspaceId: string;
  readonly ticketKey: string;
  readonly title: string;
  readonly repo: string | null;
  readonly codeRoot: string;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly harness: HarnessKind;
  readonly timeoutSec: number;
  readonly pinnedWatermark: number | null;
  readonly runDir: string | null;
  readonly steps: readonly StoredRunStep[];
  readonly createdAt: Iso8601;
  readonly updatedAt: Iso8601;
  readonly version: number;
};

export type RunFilter = {
  readonly workItemId?: string;
  readonly statuses?: readonly RunState[];
};

export const NOTE_KINDS = [
  'finding',
  'knowledge_gap',
  'question',
  'instruction',
  'decision',
] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];

export type NoteAnchor =
  | { readonly kind: 'work_item'; readonly workItemId: string }
  | { readonly kind: 'run'; readonly runId: string }
  | { readonly kind: 'step'; readonly runId: string; readonly stepId: string }
  | { readonly kind: 'file'; readonly runId: string; readonly path: string }
  | {
      readonly kind: 'line';
      readonly runId: string;
      readonly path: string;
      readonly line: number;
    };

export type NoteInput = {
  readonly kind: NoteKind;
  readonly text: string;
  readonly anchor: NoteAnchor;
};

export type RunNote = NoteInput & {
  readonly id: string;
  readonly workspaceId: string;
  readonly author: string;
  readonly createdAt: Iso8601;
  readonly consumedByStepId: string | null;
};

export interface RunRepository {
  insert(tx: Tx, run: StoredRun): Promise<Result<void>>;
  get(tx: Tx, id: string): Promise<Result<StoredRun | null>>;
  getByStepId(tx: Tx, stepId: string): Promise<Result<StoredRun | null>>;
  list(tx: Tx, filter: RunFilter): Promise<Result<readonly StoredRun[]>>;
  updateRun(tx: Tx, run: StoredRun, expectedVersion: number): Promise<Result<void>>;
  updateStep(tx: Tx, step: StoredRunStep, expectedVersion: number): Promise<Result<void>>;
  insertGate(tx: Tx, gate: Gate): Promise<Result<void>>;
  getGate(tx: Tx, id: string): Promise<Result<Gate | null>>;
  updateGate(tx: Tx, gate: Gate): Promise<Result<void>>;
  insertNote(tx: Tx, note: RunNote): Promise<Result<void>>;
  pendingInstructions(tx: Tx, runId: string): Promise<Result<readonly RunNote[]>>;
  markInstructionsConsumed(
    tx: Tx,
    noteIds: readonly string[],
    stepId: string,
  ): Promise<Result<void>>;
  saveManifest(
    tx: Tx,
    row: {
      readonly id: string;
      readonly runStepId: string;
      readonly manifestSha256: string;
      readonly manifest: ContextManifestV2;
    },
  ): Promise<Result<void>>;
  /** Sets `pinned_watermark` when it is null and returns the stored value, so the first pin wins. */
  pinWatermark(tx: Tx, runId: string, watermark: number): Promise<Result<number>>;
}

export interface WorktreePort {
  create(input: {
    readonly repoPath: string;
    readonly path: string;
    readonly branch: string;
    readonly base: string;
  }): Promise<Result<void>>;
  addExcludes(input: {
    readonly path: string;
    readonly entries: readonly string[];
  }): Promise<Result<void>>;
  writeHooks(input: { readonly path: string }): Promise<Result<void>>;
  stagedPaths(input: { readonly path: string }): Promise<Result<readonly string[]>>;
  remove(input: { readonly path: string; readonly branch: string }): Promise<Result<void>>;
  configuredEmail(input: { readonly path: string }): Promise<Result<string | null>>;
  branchMerged(input: {
    readonly repoPath: string;
    readonly branch: string;
  }): Promise<Result<boolean>>;
}

export interface BranchLockRepository {
  acquire(tx: Tx, lock: BranchLock): Promise<Result<void>>;
  release(tx: Tx, branch: string, runId: string): Promise<Result<void>>;
  holder(tx: Tx, branch: string): Promise<Result<BranchLock | null>>;
}

export type RunBundleFile = {
  readonly path: string;
  readonly sha256: string;
  readonly content: string;
};

export type CompiledRunBundle = {
  readonly contentHash: string;
  readonly files: readonly RunBundleFile[];
};

export type RunBundleReceipt = {
  readonly runDir: string;
  readonly contentHash: string;
  readonly paths: readonly string[];
};

/** What the cage compares before and after a step to detect worktree pollution. */
export type CageSnapshot = {
  readonly ignoredEntries: readonly string[];
  readonly gitConfigSha256: string;
  readonly hooksSha256: string;
};

/** Run files live outside every worktree. */
export interface RunBundleWriter {
  write(runDir: string, bundle: CompiledRunBundle): Promise<Result<RunBundleReceipt>>;
}

export interface McpRegistration {
  forRun(
    ctx: UseCaseContext,
  ): Promise<
    Result<{ readonly enabled: boolean; readonly workspaceSlug: string; readonly apiPort: number }>
  >;
}

export interface RunPaths {
  workspaceRoot(ctx: UseCaseContext): Promise<Result<string>>;
  runDir(ctx: UseCaseContext, runId: string): Promise<Result<string>>;
}

/** The current published brain watermark, read only. */
export interface WatermarkSource {
  current(ctx: UseCaseContext): Promise<Result<number>>;
}

export interface WorkspaceRunDefaults {
  harness(ctx: UseCaseContext): Promise<Result<HarnessKind>>;
  airgapped(ctx: UseCaseContext): Promise<Result<boolean>>;
}

/** The compiled blueprint: its artifact IR is what the mount compiler renders. */
export type CompiledBundleRef = {
  readonly key: string;
  readonly version: string;
  readonly compiledHash: string;
  readonly artifacts: HarnessArtifactBundle;
};

export interface HarnessMountCompiler {
  compile(input: {
    readonly bundle: HarnessArtifactBundle;
    readonly harnesses: readonly HarnessKind[];
  }): Result<readonly RunBundleFile[]>;
}

export type ContextPackFile = {
  readonly path: string;
  readonly sha256: string;
  readonly content: string;
};

export interface RunBundleCompiler {
  compile(input: {
    readonly runId: string;
    readonly stepId: string;
    readonly firstStep: boolean;
    readonly manifest: ContextManifestV2;
    readonly contextPack: ContextPackFile;
    readonly toolPolicy: ToolPolicy;
  }): Result<CompiledRunBundle>;
}

export type HookLogEntry = {
  readonly at: string;
  readonly hook: string;
  readonly decision: 'allow' | 'deny' | 'violation';
  readonly reason: string;
  readonly subject: string;
  readonly policyHash: string;
};

/** Entries are untrusted data. */
export interface HookLogReader {
  read(input: { readonly runDir: string; readonly fromOffset: number }): Promise<
    Result<{
      readonly entries: readonly HookLogEntry[];
      readonly nextOffset: number;
      readonly unparsable: readonly { readonly line: number; readonly reason: string }[];
    }>
  >;
}

export type CageEnvironment = {
  readonly env: Readonly<Record<string, string>>;
  readonly pathPrefix: string;
  readonly allowedSecretKeys: readonly string[];
};

export interface RunCage {
  prepare(input: {
    readonly runDir: string;
    readonly worktreePath: string;
    readonly workspaceRoot: string;
    readonly expectedEmail: string;
    readonly harnesses: readonly HarnessKind[];
    readonly runReadToken: string;
    readonly receipt: RunBundleReceipt;
  }): Promise<Result<Readonly<Record<HarnessKind, CageEnvironment>>>>;
  verifyHooksLayer(runDir: string, harness: HarnessKind, stepId: string): Promise<Result<void>>;
  beforeStep(runDir: string, worktreePath: string, stepId: string): Promise<Result<CageSnapshot>>;
  afterStep(runDir: string, worktreePath: string, before: CageSnapshot): Promise<Result<void>>;
  release(runDir: string): void;
}

/** Run-scoped read-only token; the caller never logs it. */
export interface RunCredentialIssuer {
  issue(input: {
    readonly workspaceSlug: string;
    readonly runId: string;
    readonly ttlSeconds: number;
  }): string;
  revoke(runId: string): void;
}

export interface ContextCompilerPort {
  compile(
    ctx: UseCaseContext,
    input: {
      readonly runId: string;
      readonly stepId: string;
      readonly workItemId: string;
      readonly role: 'writer' | 'reviewer';
      readonly instructions: readonly string[];
      readonly excludeWriterRationale: boolean;
      readonly pinnedWatermark: number;
    },
  ): Promise<
    Result<{
      readonly manifest: ContextManifestV2;
      readonly manifestSha256: string;
      readonly policyBundleHash: string;
      readonly brainWatermark: number;
      readonly file: ContextPackFile;
    }>
  >;
}

export interface BlueprintLookupForRuns {
  compiled(
    ctx: UseCaseContext,
    input: { readonly key: string; readonly version: string },
  ): Promise<Result<CompiledBundleRef>>;
}

export interface WorkspaceIdentity {
  expectedGitEmail(ctx: UseCaseContext): Promise<Result<string>>;
}

export interface RouterContextSource {
  context(ctx: UseCaseContext): Promise<Result<RouterContext>>;
}

/** Behaviour of the intake service that the run service depends on. */
export interface IntakeStaleness {
  checkStaleness(
    ctx: UseCaseContext,
    id: string,
    input: { readonly trigger: 'timer' | 'step_boundary' },
  ): Promise<Result<StalenessCheckResult>>;
}

export type RunPorts = {
  readonly runs: RunRepository;
  readonly plans: PlanRepository;
  readonly intake: IntakeStaleness;
  readonly worktrees: WorktreePort;
  readonly locks: BranchLockRepository;
  readonly bundles: RunBundleWriter;
  readonly context: ContextCompilerPort;
  readonly blueprints: BlueprintLookupForRuns;
  readonly harness: HarnessAdapterPort;
  readonly cage: RunCage;
  readonly paths: RunPaths;
  readonly mcp: McpRegistration;
  readonly watermark: WatermarkSource;
  readonly defaults: WorkspaceRunDefaults;
  readonly mounts: HarnessMountCompiler;
  readonly bundleCompiler: RunBundleCompiler;
  readonly hookLogs: HookLogReader;
  readonly credentials: RunCredentialIssuer;
  readonly router: RouterContextSource;
  readonly prs: PrLookup;
  readonly identity: WorkspaceIdentity;
  readonly workItems: WorkItemRepository;
  readonly approvals: ApprovalGate;
};
