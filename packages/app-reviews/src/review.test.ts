// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, ApprovalGate, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import type { Clock, Result } from '@ambrosio/kernel';
import { appError, err, ok } from '@ambrosio/kernel';
import type { ExplainerDocument, PostedReviewPayload, ReviewFinding } from '@ambrosio/schemas';
import { describe, expect, it, vi } from 'vitest';

import { ReviewService } from './review';
import type { GitHubPort } from './ports/github';
import type {
  BagSignals,
  FixerLauncher,
  LensRequest,
  ReviewAgents,
  ReviewBundle,
  ReviewBundleSource,
  ReviewPorts,
  ReviewRepository,
  StoredFinding,
  StoredReview,
  StoredReviewInstruction,
  WriterStepBundle,
} from './ports/review-agents';

const ctx: UseCaseContext = {
  actor: 'test.actor',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

const HEAD = 'a'.repeat(40);
const NEW_HEAD = 'b'.repeat(40);
const POLICY = 'policy@1';
const HASH = 'sha256:' + 'c'.repeat(64);
const PR_ID = 'pr-1';

class MutableClock implements Clock {
  private current: Date;

  constructor(current: Date) {
    this.current = current;
  }

  now(): Date {
    return this.current;
  }
}

function sampleFinding(overrides: Partial<ReviewFinding> = {}): ReviewFinding {
  return {
    fingerprint: 'sha256:' + 'f'.repeat(64),
    round: 1,
    headSha: HEAD,
    policyVersion: POLICY,
    dimension: 'correctness',
    severity: 'important',
    class: 'logic-error',
    location: { path: 'src/a.ts', startLine: 10, endLine: 12 },
    claim: 'Possible logic issue',
    scenario: 'Inputs are empty and the guard is skipped',
    references: [{ kind: 'ku', ref: 'acme/demo@r1' }],
    status: 'verified',
    humanVerdict: null,
    verifier: { votes: 3, agree: 3, checkedBy: ['reading'] },
    ...overrides,
  };
}

function sampleBundle(overrides: Partial<ReviewBundle> = {}): ReviewBundle {
  return {
    prId: PR_ID,
    repo: 'acme/app',
    number: 10,
    headSha: HEAD,
    baseSha: 'd'.repeat(40),
    title: '[DEMO-1] Example change',
    prBody: ['## Summary', '## Test plan', '## Agent Summary', 'Details'].join('\n'),
    policyVersion: POLICY,
    diffText: '+const value = 1;\n',
    changedPaths: ['src/a.ts'],
    diffLineCount: 1,
    ciState: { state: 'passing', failing: [] },
    ticketSpec: 'ticket spec text',
    planSummary: 'plan summary',
    runManifest: [{ kind: 'ku', ref: 'acme/demo@r1' }],
    acceptanceCriteria: [{ id: 'ac-1', text: 'behaviour works' }],
    writerSelfAssessment: [{ ruleId: 'rule-a', verdict: 'pass' }],
    reviewerRuleVerdicts: [{ ruleId: 'rule-a', verdict: 'fail' }],
    ...overrides,
  };
}

class InMemoryReviews implements ReviewRepository {
  private reviews = new Map<string, StoredReview>();
  private findings = new Map<string, StoredFinding>();
  private instructions = new Map<string, StoredReviewInstruction>();
  private idSeq = 0;

  private nextId(prefix: string): string {
    this.idSeq += 1;
    return `${prefix}-${this.idSeq}`;
  }

  async insertReview(
    _tx: Tx,
    review: Omit<StoredReview, 'id' | 'createdAt'>,
  ): Promise<StoredReview> {
    await Promise.resolve();
    const row: StoredReview = {
      ...review,
      id: this.nextId('review'),
      createdAt: new Date(),
    };
    this.reviews.set(row.id, row);
    return row;
  }

  async updateReview(_tx: Tx, reviewId: string, patch: Partial<StoredReview>): Promise<void> {
    await Promise.resolve();
    const current = this.reviews.get(reviewId);
    if (current === undefined) {
      return;
    }
    this.reviews.set(reviewId, { ...current, ...patch });
  }

  async findReview(_tx: Tx, reviewId: string): Promise<StoredReview | null> {
    await Promise.resolve();
    return this.reviews.get(reviewId) ?? null;
  }

  async listRounds(_tx: Tx, prId: string): Promise<readonly StoredReview[]> {
    await Promise.resolve();
    return [...this.reviews.values()].filter((review) => review.prId === prId);
  }

  async insertFinding(_tx: Tx, finding: Omit<StoredFinding, 'id'>): Promise<StoredFinding> {
    await Promise.resolve();
    const row: StoredFinding = { ...finding, id: this.nextId('finding') };
    this.findings.set(row.id, row);
    return row;
  }

  async updateFinding(_tx: Tx, findingId: string, patch: Partial<StoredFinding>): Promise<void> {
    await Promise.resolve();
    const current = this.findings.get(findingId);
    if (current === undefined) {
      return;
    }
    this.findings.set(findingId, { ...current, ...patch });
  }

  async findFinding(_tx: Tx, findingId: string): Promise<StoredFinding | null> {
    await Promise.resolve();
    return this.findings.get(findingId) ?? null;
  }

  async listFindings(_tx: Tx, reviewId: string): Promise<readonly StoredFinding[]> {
    await Promise.resolve();
    return [...this.findings.values()].filter((row) => row.reviewId === reviewId);
  }

  async insertInstruction(
    _tx: Tx,
    instruction: Omit<StoredReviewInstruction, 'id' | 'createdAt'>,
  ): Promise<StoredReviewInstruction> {
    await Promise.resolve();
    const row: StoredReviewInstruction = {
      ...instruction,
      id: this.nextId('instruction'),
      createdAt: new Date(),
    };
    this.instructions.set(row.id, row);
    return row;
  }

  async listInstructions(_tx: Tx, reviewId: string): Promise<readonly StoredReviewInstruction[]> {
    await Promise.resolve();
    return [...this.instructions.values()].filter((row) => row.reviewId === reviewId);
  }

  async updateInstruction(
    _tx: Tx,
    instructionId: string,
    patch: Partial<StoredReviewInstruction>,
  ): Promise<void> {
    await Promise.resolve();
    const current = this.instructions.get(instructionId);
    if (current === undefined) {
      return;
    }
    this.instructions.set(instructionId, { ...current, ...patch });
  }

  seedReview(review: StoredReview): void {
    this.reviews.set(review.id, review);
  }
}

class StaticBundleSource implements ReviewBundleSource {
  private readonly writer: WriterStepBundle;
  private readonly bundle: ReviewBundle;
  private readonly rangeDiffs = new Map<string, string>();

  constructor(writer: WriterStepBundle, bundle: ReviewBundle) {
    this.writer = writer;
    this.bundle = bundle;
  }

  setRangeDiff(fromSha: string, toSha: string, diff: string): void {
    this.rangeDiffs.set(`${fromSha}...${toSha}`, diff);
  }

  async loadWriterStep(_tx: Tx, _prId: string): Promise<WriterStepBundle> {
    void _tx;
    void _prId;
    await Promise.resolve();
    return this.writer;
  }

  async loadBundle(_tx: Tx, _prId: string): Promise<ReviewBundle> {
    void _tx;
    void _prId;
    await Promise.resolve();
    return this.bundle;
  }

  async loadRangeDiff(_tx: Tx, _prId: string, fromSha: string, toSha: string): Promise<string> {
    void _tx;
    void _prId;
    await Promise.resolve();
    const key = `${fromSha}...${toSha}`;
    return this.rangeDiffs.get(key) ?? '+incremental change\n';
  }
}

function buildAgents(runLens?: ReviewAgents['runLens']): ReviewAgents {
  return {
    runLens:
      runLens ??
      vi.fn(async () => {
        await Promise.resolve();
        return ok([] as const);
      }),
    verify: vi.fn(async (finding: ReviewFinding) => {
      await Promise.resolve();
      return ok({
        votes: 3,
        agree: 3,
        checkedBy: finding.verifier?.checkedBy ?? ['reading'],
      });
    }),
    explain: vi.fn(async (): Promise<Result<ExplainerDocument>> => {
      await Promise.resolve();
      return ok({
        explainerId: '00000000-0000-4000-8000-000000000001',
        subject: { kind: 'pr', ref: 'acme/app#10' },
        blocks: [{ type: 'paragraph', text: 'walkthrough' }],
        freeform: false,
      });
    }),
    classifyComment: vi.fn(async () => {
      await Promise.resolve();
      return ok('one_off_fix' as const);
    }),
    designReview: vi.fn(async () => {
      await Promise.resolve();
      return ok({ summary: 'design ok' });
    }),
  };
}

function buildFixer(started: { calls: number }): FixerLauncher {
  return {
    startFixerStep: vi.fn(async () => {
      await Promise.resolve();
      started.calls += 1;
      return ok({ stepId: 'fixer-step' });
    }),
  };
}

type BagSignalInput = Parameters<BagSignals['record']>[0];

function buildSignals(recorded: BagSignalInput[]): BagSignals {
  return {
    record: vi.fn(async (signal: BagSignalInput) => {
      await Promise.resolve();
      recorded.push(signal);
    }),
  };
}

function buildGithub(fetchPr?: GitHubPort['fetchPr']): GitHubPort {
  return {
    fetchSnapshotBatch: vi.fn(),
    fetchPr:
      fetchPr ??
      vi.fn(async () => {
        await Promise.resolve();
        return ok({ reviews: [] } as unknown as Awaited<ReturnType<GitHubPort['fetchPr']>> extends {
          value: infer V;
        }
          ? V
          : never);
      }),
    listOpenPrs: vi.fn(),
    findIssueCommentByMarker: vi.fn(),
    postIssueComment: vi.fn(),
    addLabel: vi.fn(),
    createCommentReview: vi.fn(async () => {
      await Promise.resolve();
      return ok({ reviewId: 99 });
    }),
  };
}

function buildApprovals(consume: ApprovalGate['consume']): ApprovalGate {
  return { consume };
}

function buildService(
  toggles: StaticToggles,
  ports: ReviewPorts,
  events = new RecordingEventSink(),
): { service: ReviewService; deps: AppDeps; events: RecordingEventSink } {
  const clock = new MutableClock(new Date('2026-01-01T00:00:00.000Z'));
  const deps: AppDeps = {
    clock,
    ids: { next: () => '00000000-0000-4000-8000-000000000099' },
    uow: new InMemoryUnitOfWork(),
    events,
    settings: new StaticSettings(),
    toggles,
    logger: newRecordingLogger(),
  };
  return { service: new ReviewService(deps, ports), deps, events };
}

describe('ReviewService', () => {
  it('returns invariant_violated and runs no lens when writer and reviewer bundles differ', async () => {
    const agents = buildAgents();
    const writer = { policyBundleHash: HASH, brainWatermark: 'brain-a' };
    const bundles = new StaticBundleSource(writer, sampleBundle());
    const ports: ReviewPorts = {
      agents,
      reviews: new InMemoryReviews(),
      bundles,
      fixer: buildFixer({ calls: 0 }),
      signals: buildSignals([]),
      github: buildGithub(),
      approvals: buildApprovals(vi.fn()),
    };
    const { service } = buildService(new StaticToggles(), ports);
    const result = await service.startReview(ctx, {
      prId: PR_ID,
      reviewerPolicyBundleHash: 'sha256:' + 'd'.repeat(64),
      reviewerBrainWatermark: 'brain-b',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invariant_violated');
    }
    // eslint-disable-next-line @typescript-eslint/unbound-method -- vitest spy on mock method
    expect(agents.runLens).not.toHaveBeenCalled();
  });

  it('returns stale for an old headSha and marks earlier findings stale after a new commit', async () => {
    const reviews = new InMemoryReviews();
    const review = await reviews.insertReview({} as Tx, {
      prId: PR_ID,
      round: 1,
      headSha: HEAD,
      policyVersion: POLICY,
      riskTier: 'small',
      status: 'complete',
      roundCap: 3,
      walkthrough: null,
      githubPostState: 'local',
    });
    const finding = await reviews.insertFinding({} as Tx, {
      reviewId: review.id,
      finding: sampleFinding(),
      humanVerdict: null,
      verdictReason: null,
      posted: false,
    });

    const bundles = new StaticBundleSource(
      { policyBundleHash: HASH, brainWatermark: 'brain-a' },
      sampleBundle(),
    );
    const ports: ReviewPorts = {
      agents: buildAgents(),
      reviews,
      bundles,
      fixer: buildFixer({ calls: 0 }),
      signals: buildSignals([]),
      github: buildGithub(),
      approvals: buildApprovals(vi.fn()),
    };
    const { service } = buildService(new StaticToggles(), ports);

    const staleVerdict = await service.recordVerdict(ctx, {
      findingId: finding.id,
      verdict: 'accepted',
      headSha: NEW_HEAD,
    });
    expect(staleVerdict.ok).toBe(false);
    if (!staleVerdict.ok) {
      expect(staleVerdict.error.code).toBe('stale');
    }

    const synced = await service.syncHeadSha(ctx, review.id, NEW_HEAD);
    expect(synced.ok).toBe(true);
    if (synced.ok) {
      expect(synced.value[0]?.finding.status).toBe('stale');
    }
  });

  it('keeps a finding stale after a new commit so a verdict on the new head is refused', async () => {
    const reviews = new InMemoryReviews();
    const review = await reviews.insertReview({} as Tx, {
      prId: PR_ID,
      round: 1,
      headSha: HEAD,
      policyVersion: POLICY,
      riskTier: 'small',
      status: 'complete',
      roundCap: 3,
      walkthrough: null,
      githubPostState: 'local',
    });
    const finding = await reviews.insertFinding({} as Tx, {
      reviewId: review.id,
      finding: sampleFinding(),
      humanVerdict: null,
      verdictReason: null,
      posted: false,
    });
    const ports: ReviewPorts = {
      agents: buildAgents(),
      reviews,
      bundles: new StaticBundleSource(
        { policyBundleHash: HASH, brainWatermark: 'brain-a' },
        sampleBundle({ headSha: NEW_HEAD }),
      ),
      fixer: buildFixer({ calls: 0 }),
      signals: buildSignals([]),
      github: buildGithub(),
      approvals: buildApprovals(vi.fn()),
    };
    const { service } = buildService(new StaticToggles(), ports);

    const synced = await service.syncHeadSha(ctx, review.id, NEW_HEAD);
    expect(synced.ok).toBe(true);

    const verdict = await service.recordVerdict(ctx, {
      findingId: finding.id,
      verdict: 'accepted',
      headSha: NEW_HEAD,
    });
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.error.code).toBe('stale');
    }
    const after = await reviews.findFinding({} as Tx, finding.id);
    expect(after?.finding.status).toBe('stale');
  });

  it('refuses a fourth fixer instruction even when only one review exists', async () => {
    const reviews = new InMemoryReviews();
    const review = await reviews.insertReview({} as Tx, {
      prId: PR_ID,
      round: 1,
      headSha: HEAD,
      policyVersion: POLICY,
      riskTier: 'small',
      status: 'complete',
      roundCap: 3,
      walkthrough: null,
      githubPostState: 'local',
    });

    const fixerStarted = { calls: 0 };
    const ports: ReviewPorts = {
      agents: buildAgents(),
      reviews,
      bundles: new StaticBundleSource(
        { policyBundleHash: HASH, brainWatermark: 'brain-a' },
        sampleBundle(),
      ),
      fixer: buildFixer(fixerStarted),
      signals: buildSignals([]),
      github: buildGithub(),
      approvals: buildApprovals(vi.fn()),
    };
    const { service } = buildService(new StaticToggles(), ports);

    for (let index = 0; index < 3; index += 1) {
      const accepted = await service.addInstruction(ctx, review.id, 'Please fix the guard clause.');
      expect(accepted.ok).toBe(true);
    }
    const result = await service.addInstruction(ctx, review.id, 'Please fix the guard clause.');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('budget_exceeded');
      expect(result.error.details?.['recommendation']).toBe('reconsider_approach');
    }
    expect(fixerStarted.calls).toBe(3);
  });

  it('discards findings with unresolved references and marks a lens with invalid output partial', async () => {
    const lensFor = (dimension: string): Result<readonly ReviewFinding[]> => {
      if (dimension === 'correctness') {
        return ok([
          sampleFinding(),
          sampleFinding({ references: [{ kind: 'ku', ref: 'acme/unknown@r9' }] }),
          sampleFinding({
            references: [
              { kind: 'ku', ref: 'acme/demo@r1' },
              { kind: 'ku', ref: 'acme/unknown@r9' },
            ],
          }),
        ]);
      }
      if (dimension === 'ticket-conformance') {
        return ok([{ bogus: true } as unknown as ReviewFinding]);
      }
      return ok([]);
    };
    const runLens = vi.fn(async (request: { readonly dimension: string }) => {
      await Promise.resolve();
      return lensFor(request.dimension);
    }) as unknown as ReviewAgents['runLens'];
    const ports: ReviewPorts = {
      agents: buildAgents(runLens),
      reviews: new InMemoryReviews(),
      bundles: new StaticBundleSource(
        { policyBundleHash: HASH, brainWatermark: 'brain-a' },
        sampleBundle({ diffLineCount: 400, changedPaths: ['src/a.ts', 'src/b.ts', 'src/c.ts'] }),
      ),
      fixer: buildFixer({ calls: 0 }),
      signals: buildSignals([]),
      github: buildGithub(),
      approvals: buildApprovals(vi.fn()),
    };
    const { service } = buildService(new StaticToggles(), ports);
    const result = await service.startReview(ctx, {
      prId: PR_ID,
      reviewerPolicyBundleHash: HASH,
      reviewerBrainWatermark: 'brain-a',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const lensFindings = result.value.findings.filter(
        (row) =>
          row.finding.dimension === 'correctness' && row.finding.claim === 'Possible logic issue',
      );
      expect(lensFindings).toHaveLength(1);
      expect(result.value.failedDimensions).toContain('ticket-conformance');
      expect(result.value.review.status).toBe('partial');
    }
  });

  it('postReview does not consume approval or post when the existing-review lookup fails', async () => {
    const reviews = new InMemoryReviews();
    const review = await reviews.insertReview({} as Tx, {
      prId: PR_ID,
      round: 1,
      headSha: HEAD,
      policyVersion: POLICY,
      riskTier: 'small',
      status: 'complete',
      roundCap: 3,
      walkthrough: null,
      githubPostState: 'unknown',
    });
    const finding = await reviews.insertFinding({} as Tx, {
      reviewId: review.id,
      finding: sampleFinding(),
      humanVerdict: null,
      verdictReason: null,
      posted: false,
    });
    const github = buildGithub(
      vi.fn(async () => {
        await Promise.resolve();
        return err(appError('timeout', 'github unreachable'));
      }),
    );
    const consume = vi.fn() as unknown as ApprovalGate['consume'];
    const ports: ReviewPorts = {
      agents: buildAgents(),
      reviews,
      bundles: new StaticBundleSource(
        { policyBundleHash: HASH, brainWatermark: 'brain-a' },
        sampleBundle(),
      ),
      fixer: buildFixer({ calls: 0 }),
      signals: buildSignals([]),
      github,
      approvals: buildApprovals(consume),
    };
    const { service } = buildService(new StaticToggles({ 'github.posting.enabled': 'on' }), ports);
    const result = await service.postReview(ctx, {
      reviewId: review.id,
      findingIds: [finding.id],
      headSha: HEAD,
      approvalId: 'approval-1',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unknown_outcome');
    }
    expect(vi.mocked(consume)).not.toHaveBeenCalled();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- vitest spy on mock method
    expect(github.createCommentReview).not.toHaveBeenCalled();
  });

  it('postReview stays local when github posting is off and posts COMMENT reviews when enabled', async () => {
    const reviews = new InMemoryReviews();
    const bundle = sampleBundle();
    const review = await reviews.insertReview({} as Tx, {
      prId: PR_ID,
      round: 1,
      headSha: HEAD,
      policyVersion: POLICY,
      riskTier: 'small',
      status: 'complete',
      roundCap: 3,
      walkthrough: null,
      githubPostState: 'local',
    });
    const finding = await reviews.insertFinding({} as Tx, {
      reviewId: review.id,
      finding: sampleFinding(),
      humanVerdict: null,
      verdictReason: null,
      posted: false,
    });

    const github = buildGithub();
    const consume = vi.fn(async () => {
      await Promise.resolve();
      return ok({
        approvalId: 'approval-1',
        payloadHash: HASH,
        consumedAt: '2026-01-01T00:00:00.000Z',
      });
    }) as ApprovalGate['consume'];

    const ports: ReviewPorts = {
      agents: buildAgents(),
      reviews,
      bundles: new StaticBundleSource(
        { policyBundleHash: HASH, brainWatermark: 'brain-a' },
        bundle,
      ),
      fixer: buildFixer({ calls: 0 }),
      signals: buildSignals([]),
      github,
      approvals: buildApprovals(consume),
    };

    const togglesOff = new StaticToggles();
    const off = buildService(togglesOff, ports);
    const blocked = await off.service.postReview(ctx, {
      reviewId: review.id,
      findingIds: [finding.id],
      headSha: HEAD,
      approvalId: 'approval-1',
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.error.code).toBe('toggle_off');
    }

    const togglesOn = new StaticToggles({ 'github.posting.enabled': 'on' });
    const enabled = buildService(togglesOn, ports);
    const posted = await enabled.service.postReview(ctx, {
      reviewId: review.id,
      findingIds: [finding.id],
      headSha: HEAD,
      approvalId: 'approval-1',
    });
    expect(posted.ok).toBe(true);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- vitest spy on mock method
    expect(github.createCommentReview).toHaveBeenCalled();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- vitest spy on mock method
    const payload = vi.mocked(github.createCommentReview).mock.calls[0]?.[1] as PostedReviewPayload;
    expect(payload.event).toBe('COMMENT');
    expect(payload.commit_id).toBe(HEAD);
    const consumeMock = consume;
    expect(vi.mocked(consumeMock)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'github.review.own',
        binding: { headSha: HEAD },
      }),
    );
  });

  it('refuses to post a review that was created in preflight mode', async () => {
    const reviews = new InMemoryReviews();
    const review = await reviews.insertReview({} as Tx, {
      prId: PR_ID,
      round: 1,
      headSha: HEAD,
      policyVersion: POLICY,
      riskTier: 'non_trivial',
      mode: 'preflight',
      status: 'complete',
      roundCap: 3,
      walkthrough: null,
      githubPostState: 'local',
    });
    const github = buildGithub();
    const ports: ReviewPorts = {
      agents: buildAgents(),
      reviews,
      bundles: new StaticBundleSource(
        { policyBundleHash: HASH, brainWatermark: 'brain-a' },
        sampleBundle(),
      ),
      fixer: buildFixer({ calls: 0 }),
      signals: buildSignals([]),
      github,
      approvals: buildApprovals(vi.fn()),
    };
    const { service } = buildService(new StaticToggles({ 'github.posting.enabled': 'on' }), ports);
    const result = await service.postReview(ctx, {
      reviewId: review.id,
      findingIds: [],
      headSha: HEAD,
      approvalId: 'approval-1',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
    // eslint-disable-next-line @typescript-eslint/unbound-method -- vitest spy on mock method
    expect(github.createCommentReview).not.toHaveBeenCalled();
  });

  it('follow-up round excludes posted fingerprints and uses incremental diff', async () => {
    const reviews = new InMemoryReviews();
    const postedFinding = sampleFinding({
      fingerprint: 'sha256:' + 'a'.repeat(64),
      headSha: HEAD,
    });
    const firstReview = await reviews.insertReview({} as Tx, {
      prId: PR_ID,
      round: 1,
      headSha: HEAD,
      policyVersion: POLICY,
      riskTier: 'small',
      mode: 'standard',
      status: 'complete',
      roundCap: 3,
      walkthrough: null,
      githubPostState: 'local',
    });
    await reviews.insertFinding({} as Tx, {
      reviewId: firstReview.id,
      finding: postedFinding,
      humanVerdict: null,
      verdictReason: null,
      posted: true,
    });

    const newFinding = sampleFinding({
      fingerprint: 'sha256:' + 'b'.repeat(64),
      headSha: NEW_HEAD,
    });
    const duplicateFinding = sampleFinding({
      fingerprint: postedFinding.fingerprint,
      headSha: NEW_HEAD,
    });

    const bundleSource = new StaticBundleSource(
      { policyBundleHash: HASH, brainWatermark: 'brain-a' },
      sampleBundle({
        headSha: NEW_HEAD,
        changedPaths: ['src/a.ts', 'src/a.test.ts'],
      }),
    );
    bundleSource.setRangeDiff(HEAD, NEW_HEAD, '+new incremental line\n');

    const lensRunCount = { count: 0 };
    const runLens = vi.fn(async (request: LensRequest) => {
      lensRunCount.count += 1;
      expect(request.diff).toBe('+new incremental line\n');
      await Promise.resolve();
      return ok([newFinding, duplicateFinding] as const);
    });

    const ports: ReviewPorts = {
      agents: buildAgents(runLens),
      reviews,
      bundles: bundleSource,
      fixer: buildFixer({ calls: 0 }),
      signals: buildSignals([]),
      github: buildGithub(),
      approvals: buildApprovals(vi.fn()),
    };

    const { service } = buildService(new StaticToggles(), ports);
    const result = await service.startReview(ctx, {
      prId: PR_ID,
      reviewerPolicyBundleHash: HASH,
      reviewerBrainWatermark: 'brain-a',
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.review.round).toBe(2);
      expect(result.value.findings).toHaveLength(1);
      expect(result.value.findings[0]?.finding.fingerprint).toBe(newFinding.fingerprint);
      expect(lensRunCount.count).toBeGreaterThan(0);
    }
  });

  it('failed fixer launch rolls back instruction and does not consume a round', async () => {
    const reviews = new InMemoryReviews();
    reviews.seedReview({
      id: 'review-1',
      prId: PR_ID,
      round: 1,
      headSha: HEAD,
      policyVersion: POLICY,
      riskTier: 'small',
      mode: 'standard',
      status: 'complete',
      roundCap: 3,
      walkthrough: null,
      githubPostState: 'local',
      createdAt: new Date(),
    });

    const fixerError = appError('external_failed', 'fixer not available');
    const fixer: FixerLauncher = {
      async startFixerStep() {
        await Promise.resolve();
        return err(fixerError);
      },
    };

    const bundleSource = new StaticBundleSource(
      { policyBundleHash: HASH, brainWatermark: 'brain-a' },
      sampleBundle(),
    );

    const ports: ReviewPorts = {
      agents: buildAgents(),
      reviews,
      bundles: bundleSource,
      fixer,
      signals: buildSignals([]),
      github: buildGithub(),
      approvals: buildApprovals(vi.fn()),
    };

    const { service } = buildService(new StaticToggles(), ports);

    const firstAttempt = await service.addInstruction(ctx, 'review-1', 'fix the bug');
    expect(firstAttempt.ok).toBe(false);
    if (!firstAttempt.ok) {
      expect(firstAttempt.error.code).toBe('external_failed');
    }

    const instructions = await reviews.listInstructions({} as Tx, 'review-1');
    expect(instructions).toHaveLength(1);
    expect(instructions[0]?.fixerStepId).toBeNull();

    const secondFixer: FixerLauncher = {
      async startFixerStep() {
        await Promise.resolve();
        return ok({ stepId: 'step-1' });
      },
    };

    const workingPorts: ReviewPorts = {
      ...ports,
      fixer: secondFixer,
    };
    const { service: workingService } = buildService(new StaticToggles(), workingPorts);

    const secondAttempt = await workingService.addInstruction(ctx, 'review-1', 'fix the bug');
    expect(secondAttempt.ok).toBe(true);
    if (secondAttempt.ok) {
      expect(secondAttempt.value.stepId).toBe('step-1');
    }

    const secondAttemptInstructions = await reviews.listInstructions({} as Tx, 'review-1');
    expect(secondAttemptInstructions).toHaveLength(2);
    const successfulInstruction = secondAttemptInstructions.find(
      (instr) => instr.fixerStepId === 'step-1',
    );
    expect(successfulInstruction).toBeDefined();
  });
});
