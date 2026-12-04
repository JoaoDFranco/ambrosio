// SPDX-License-Identifier: Apache-2.0
// Bridges of the work context to the knowledge and policy contexts: the brain watermark, the
// intake and run context, and the policy bundle a plan or a run is pinned to. Each method makes
// one provider call (plus the mapping source it needs) and passes errors through unchanged.

import type { UseCaseContext } from '@ambrosio/app-kit';
import type {
  ChangesetService,
  ContextCompilerService,
  KnowledgeService,
  ProposalCandidate,
  RetrievalService,
  StepContextRequest,
} from '@ambrosio/app-knowledge';
import type { PolicyBundleForInput, PolicyService } from '@ambrosio/app-packs';
import type {
  ContextCompilerPort,
  ContextPackFile,
  KnowledgeHit,
  KnowledgeLookup,
  PolicyLookup,
  WatermarkSource,
} from '@ambrosio/app-work';
import { PAYLOAD_HASH_PREFIX, hashPayload, ok, sha256Hex, type Result } from '@ambrosio/kernel';
import type { Classification } from '@ambrosio/schemas';

import { callProvider } from './bridge-call.js';

/** Reads the current published brain watermark from the changeset service. */
export class ChangesetWatermarkSource implements WatermarkSource {
  private readonly changesets: Pick<ChangesetService, 'currentWatermark'>;

  constructor(changesets: Pick<ChangesetService, 'currentWatermark'>) {
    this.changesets = changesets;
  }

  current(ctx: UseCaseContext): Promise<Result<number>> {
    return callProvider('the brain watermark', () => this.changesets.currentWatermark(ctx));
  }
}

/** Where intake looks for brain units: the scopes it may read and the most it may see. */
export type IntakeLookupOptions = {
  readonly scopes: readonly string[];
  readonly classificationCeiling: Classification;
  readonly limit?: number;
};

type DecisionInput = Parameters<KnowledgeLookup['proposeDecision']>[1];

/**
 * Builds the knowledge proposal that records an answered intake question: the statement, the
 * quote of the answer and its hashes. The mapping is deterministic and does no I/O.
 */
export interface DecisionCandidateBuilder {
  candidateFor(ctx: UseCaseContext, input: DecisionInput): Result<ProposalCandidate>;
}

/** The reference a lookup hit carries: the unit and the exact revision that was read. */
export function brainHitRef(hit: { readonly unitKey: string; readonly rev: number }): string {
  return `${hit.unitKey}@r${hit.rev}`;
}

/**
 * Serves intake from the brain. A lookup is one retrieval call over the ticket's keys and code
 * areas; a hit counts as conflicting when the brain itself marks the unit as disputed or as
 * contradicted by another unit, because the ticket text is not compared here. A recorded
 * decision becomes one proposal through the knowledge service; it is never written directly.
 */
export class KnowledgeLookupBridge implements KnowledgeLookup {
  private readonly retrieval: Pick<RetrievalService, 'retrieve'>;
  private readonly knowledge: Pick<KnowledgeService, 'propose'>;
  private readonly changesets: Pick<ChangesetService, 'currentWatermark'>;
  private readonly candidates: DecisionCandidateBuilder;
  private readonly options: IntakeLookupOptions;

  constructor(
    deps: {
      readonly retrieval: Pick<RetrievalService, 'retrieve'>;
      readonly knowledge: Pick<KnowledgeService, 'propose'>;
      readonly changesets: Pick<ChangesetService, 'currentWatermark'>;
      readonly candidates: DecisionCandidateBuilder;
    },
    options: IntakeLookupOptions,
  ) {
    this.retrieval = deps.retrieval;
    this.knowledge = deps.knowledge;
    this.changesets = deps.changesets;
    this.candidates = deps.candidates;
    this.options = options;
  }

  async lookup(
    ctx: UseCaseContext,
    input: Parameters<KnowledgeLookup['lookup']>[1],
  ): Promise<Result<readonly KnowledgeHit[]>> {
    const retrieved = await callProvider('the intake brain lookup', () =>
      this.retrieval.retrieve(ctx, {
        text: [...input.keys, ...input.codeAreas].join(' '),
        scopes: this.options.scopes,
        classificationCeiling: this.options.classificationCeiling,
        ...(this.options.limit === undefined ? {} : { limit: this.options.limit }),
      }),
    );
    if (!retrieved.ok) {
      return retrieved;
    }
    return ok(
      retrieved.value.hits.map((hit): KnowledgeHit => ({
        ref: brainHitRef(hit),
        summary: hit.statement,
        classification: hit.classification,
        resultHash: hashPayload({ unitKey: hit.unitKey, rev: hit.rev, statement: hit.statement }),
        conflictsWithTicket: hit.disputed || hit.contradictsLabel,
      })),
    );
  }

  async proposeDecision(
    ctx: UseCaseContext,
    input: DecisionInput,
  ): Promise<Result<{ readonly proposalId: string }>> {
    const candidate = this.candidates.candidateFor(ctx, input);
    if (!candidate.ok) {
      return candidate;
    }
    const proposed = await callProvider('the decision proposal', () =>
      this.knowledge.propose(ctx, candidate.value),
    );
    if (!proposed.ok) {
      return proposed;
    }
    return ok({ proposalId: proposed.value });
  }

  watermark(ctx: UseCaseContext): Promise<Result<number>> {
    return callProvider('the brain watermark', () => this.changesets.currentWatermark(ctx));
  }
}

type RunContextInput = Parameters<ContextCompilerPort['compile']>[1];

/**
 * Gathers what one run step needs to compile its context: the task spec, dossier parts, policy
 * bundle, rubrics and skills of the work item, and the retrieval query. The source reads the
 * work item and the bundle; the compiler decides what fits.
 */
export interface RunContextRequestSource {
  requestFor(ctx: UseCaseContext, input: RunContextInput): Promise<Result<StepContextRequest>>;
}

/** The run-relative path of the rendered context pack of one step. */
export function contextPackPath(stepId: string): string {
  return `context/${stepId}/context-pack.md`;
}

/**
 * Compiles the context of a run step with the knowledge context compiler. The pack file is the
 * rendered text with its content hash; the manifest hash, brain watermark and policy bundle hash
 * come from the manifest and the request the compiler worked from.
 */
export class RunContextBridge implements ContextCompilerPort {
  private readonly compiler: Pick<ContextCompilerService, 'compile'>;
  private readonly requests: RunContextRequestSource;

  constructor(
    compiler: Pick<ContextCompilerService, 'compile'>,
    requests: RunContextRequestSource,
  ) {
    this.compiler = compiler;
    this.requests = requests;
  }

  async compile(
    ctx: UseCaseContext,
    input: RunContextInput,
  ): ReturnType<ContextCompilerPort['compile']> {
    const request = await callProvider('the run context request', () =>
      this.requests.requestFor(ctx, input),
    );
    if (!request.ok) {
      return request;
    }
    const compiled = await callProvider('the run context compile', () =>
      this.compiler.compile(ctx, request.value),
    );
    if (!compiled.ok) {
      return compiled;
    }
    const { manifest, rendered } = compiled.value;
    const file: ContextPackFile = {
      path: contextPackPath(input.stepId),
      sha256: `${PAYLOAD_HASH_PREFIX}${sha256Hex(rendered)}`,
      content: rendered,
    };
    return ok({
      manifest,
      manifestSha256: manifest.hash,
      policyBundleHash: request.value.policyBundle.hash,
      brainWatermark: manifest.changesetWatermark,
      file,
    });
  }
}

/** Resolves which bundle keys, repository and labels govern a project's policy bundle. */
export interface ProjectPolicyInputs {
  inputFor(ctx: UseCaseContext, projectId: string): Promise<Result<PolicyBundleForInput>>;
}

/** Reports the hash of the policy bundle the policy service compiles for a project. */
export class ProjectPolicyLookup implements PolicyLookup {
  private readonly policy: Pick<PolicyService, 'bundleFor'>;
  private readonly inputs: ProjectPolicyInputs;

  constructor(policy: Pick<PolicyService, 'bundleFor'>, inputs: ProjectPolicyInputs) {
    this.policy = policy;
    this.inputs = inputs;
  }

  async bundleHash(ctx: UseCaseContext, projectId: string): Promise<Result<string>> {
    const input = await callProvider('the project policy input', () =>
      this.inputs.inputFor(ctx, projectId),
    );
    if (!input.ok) {
      return input;
    }
    const bundle = await callProvider('the policy bundle compile', () =>
      this.policy.bundleFor(ctx, input.value),
    );
    if (!bundle.ok) {
      return bundle;
    }
    return ok(bundle.value.bundleHash);
  }
}

export type WorkBridgeDeps = {
  readonly retrieval: Pick<RetrievalService, 'retrieve'>;
  readonly knowledge: Pick<KnowledgeService, 'propose'>;
  readonly changesets: Pick<ChangesetService, 'currentWatermark'>;
  readonly compiler: Pick<ContextCompilerService, 'compile'>;
  readonly policy: Pick<PolicyService, 'bundleFor'>;
  readonly decisions: DecisionCandidateBuilder;
  readonly runContext: RunContextRequestSource;
  readonly policyInputs: ProjectPolicyInputs;
  readonly intakeLookup: IntakeLookupOptions;
};

export type WorkBridges = {
  readonly watermark: WatermarkSource;
  readonly knowledgeLookup: KnowledgeLookup;
  readonly contextCompiler: ContextCompilerPort;
  readonly policyLookup: PolicyLookup;
};

export function createWorkBridges(deps: WorkBridgeDeps): WorkBridges {
  return {
    watermark: new ChangesetWatermarkSource(deps.changesets),
    knowledgeLookup: new KnowledgeLookupBridge(
      {
        retrieval: deps.retrieval,
        knowledge: deps.knowledge,
        changesets: deps.changesets,
        candidates: deps.decisions,
      },
      deps.intakeLookup,
    ),
    contextCompiler: new RunContextBridge(deps.compiler, deps.runContext),
    policyLookup: new ProjectPolicyLookup(deps.policy, deps.policyInputs),
  };
}
