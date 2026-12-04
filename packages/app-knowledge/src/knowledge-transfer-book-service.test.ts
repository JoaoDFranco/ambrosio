// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { AppDeps } from '@ambrosio/app-kit';
import {
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import type { BookAst } from '@ambrosio/book-compiler';
import type { TransferSourceUnit } from '@ambrosio/domain-knowledge';
import { hashPayload } from '@ambrosio/kernel';
import type { BrainScopeValue, Classification } from '@ambrosio/schemas';

import { KnowledgeTransferBookService } from './knowledge-transfer-book-service';
import type { TransferBundleRow } from './ports/transfer-book';
import {
  HashBoundApprovalGate,
  InMemoryTransferBooks,
  InMemoryTransferBundles,
  MutableClock,
  RecordingTransferInjection,
  ScriptedPromotionGate,
  ScriptedTransferDrafter,
  SnapshotUnitOfWork,
  StaticTransferBrains,
  StaticTransferSource,
  StaticTransferTargets,
  sequentialIds,
  testContext,
} from './testing';

function unit(unitKey: string, overrides: Partial<TransferSourceUnit> = {}): TransferSourceUnit {
  return {
    originBrainId: 'team:alpha',
    unitKey,
    rev: 1,
    flavour: 'architecture',
    status: 'accepted',
    withdrawn: false,
    effectiveClassification: 'internal',
    statement: `Statement of ${unitKey}`,
    evidence: [
      {
        originKey: `origin-${unitKey}`,
        synthetic: false,
        quote: `Quote for ${unitKey}`,
        quoteHash: `hash-${unitKey}`,
      },
    ],
    ...overrides,
  };
}

const ctx = testContext();

function setup(
  units: readonly TransferSourceUnit[] = [
    unit('arch-1'),
    unit('secret-1', { effectiveClassification: 'confidential' }),
  ],
  callerCeiling: Classification = 'confidential',
) {
  const clock = new MutableClock();
  const books = new InMemoryTransferBooks();
  const bundles = new InMemoryTransferBundles();
  const injection = new RecordingTransferInjection();
  const approvals = new HashBoundApprovalGate(clock);
  const uow = new SnapshotUnitOfWork([books, bundles, injection, approvals]);
  const deps: AppDeps = {
    clock,
    ids: sequentialIds('cccccccc'),
    uow,
    events: new RecordingEventSink(),
    toggles: new StaticToggles(),
    settings: new StaticSettings(),
    logger: newRecordingLogger(),
  };
  const drafter = new ScriptedTransferDrafter();
  const gate = new ScriptedPromotionGate();
  const targets = new StaticTransferTargets();
  const brains = new StaticTransferBrains(
    [
      { brainId: 'personal', classificationCeiling: 'confidential' },
      { brainId: 'team:alpha', classificationCeiling: 'confidential' },
      { brainId: 'team:beta', classificationCeiling: 'internal' },
    ],
    callerCeiling,
  );
  const service = new KnowledgeTransferBookService(deps, {
    brains,
    source: new StaticTransferSource({
      seeds: units.map((candidate) => candidate.unitKey),
      units,
      edges: [],
    }),
    drafter,
    books,
    bundles,
    targets,
    injection,
    gate,
    approvals,
  });
  return { service, books, bundles, injection, approvals, drafter, gate, targets, uow };
}

type Harness = ReturnType<typeof setup>;

async function drafted(
  s: Harness,
  overrides: {
    target?: BrainScopeValue;
    mode?: 'team_to_personal_onboarding' | 'team_to_team_inject';
    cards?: boolean;
  } = {},
) {
  const mode = overrides.mode ?? 'team_to_team_inject';
  const result = await s.service.draft(ctx, {
    sourceBrainId: 'team:alpha',
    targetBrainId:
      overrides.target ?? (mode === 'team_to_personal_onboarding' ? 'personal' : 'team:beta'),
    topicQuery: 'architecture',
    mode,
    generateOnboardingFsrsCards: overrides.cards === true,
  });
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

function draftSha(s: Harness, transferId: string): string {
  return s.bundles.rows.get(transferId)?.draftBookAstSha256 ?? '';
}

async function reviewed(
  s: Harness,
  transferId: string,
  refs: readonly string[],
): Promise<TransferBundleRow> {
  const result = await s.service.review(
    ctx,
    transferId,
    refs.map((unitRef) => ({ unitRef, decision: 'inject' as const })),
    draftSha(s, transferId),
  );
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

async function approve(s: Harness, row: TransferBundleRow): Promise<string> {
  const payload = await s.service.injectionApprovalPayload(ctx, row.transferId);
  if (!payload.ok) {
    throw new Error(payload.error.message);
  }
  s.approvals.register('approval-1', payload.value, 'brain.promote');
  return 'approval-1';
}

describe('transfer draft', () => {
  it('excludes a confidential unit when the target brain ceiling is internal', async () => {
    const s = setup();
    const result = await drafted(s, { target: 'team:beta' });
    expect(s.drafter.requests[0]?.units.map((candidate) => candidate.unitKey)).toEqual(['arch-1']);
    expect(result.citedUnitRevs).toEqual(['team:alpha:arch-1@r1']);
  });

  it('keeps the confidential unit for a target that may hold it', async () => {
    const s = setup();
    const result = await drafted(s, { target: 'personal', mode: 'team_to_personal_onboarding' });
    expect(result.citedUnitRevs).toEqual(['team:alpha:arch-1@r1', 'team:alpha:secret-1@r1']);
  });

  it('uses the stricter of the caller and the target ceiling', async () => {
    const s = setup(undefined, 'internal');
    const result = await drafted(s, { target: 'personal', mode: 'team_to_personal_onboarding' });
    expect(result.citedUnitRevs).toEqual(['team:alpha:arch-1@r1']);
  });

  it('never lets a restricted unit into a book', async () => {
    const s = setup([unit('arch-1'), unit('hidden', { effectiveClassification: 'restricted' })]);
    const result = await drafted(s, { target: 'personal', mode: 'team_to_personal_onboarding' });
    expect(result.citedUnitRevs).toEqual(['team:alpha:arch-1@r1']);
  });

  it('rejects a sentence that cites nothing and stores neither book nor bundle', async () => {
    const s = setup();
    s.drafter.override = () => ({
      chapters: [
        {
          lens: 'architecture_positions',
          paragraphs: [{ kind: 'paragraph', text: 'An unsupported claim.', citations: [] }],
        },
      ],
    });
    const result = await s.service.draft(ctx, {
      sourceBrainId: 'team:alpha',
      targetBrainId: 'team:beta',
      topicQuery: 'architecture',
      mode: 'team_to_team_inject',
    });
    expect(!result.ok && result.error.code).toBe('validation_failed');
    expect(s.books.rows.size).toBe(0);
    expect(s.bundles.rows.size).toBe(0);
  });

  it('rejects a citation whose quote hash is not pinned to independent evidence', async () => {
    const s = setup();
    s.drafter.override = () => ({
      chapters: [
        {
          lens: 'architecture_positions',
          paragraphs: [
            {
              kind: 'paragraph',
              text: 'Pinned to nothing real.',
              citations: [{ ref: 'team:alpha:arch-1@r1', quoteHash: 'hash-forged' }],
            },
          ],
        },
      ],
    });
    const result = await s.service.draft(ctx, {
      sourceBrainId: 'team:alpha',
      targetBrainId: 'team:beta',
      topicQuery: 'architecture',
      mode: 'team_to_team_inject',
    });
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('persists a transfer-book library row and a draft bundle with the book hash', async () => {
    const s = setup();
    const result = await drafted(s, { target: 'team:beta' });
    const book = s.books.rows.get(result.bookId);
    expect(book?.bookKind).toBe('transfer-book');
    expect(book?.astSha256).toBe(result.bookAstSha256);
    const bundle = s.bundles.rows.get(result.transferId);
    expect(bundle?.status).toBe('draft');
    expect(bundle?.draftBookAstSha256).toBe(result.bookAstSha256);
    expect(bundle?.reviewedBookAstSha256).toBeNull();
    expect(bundle?.chapters).toEqual(['Architecture & Positions']);
  });

  it('refuses mismatched modes, identical brains and an unmounted target', async () => {
    const s = setup();
    const personalToTeam = await s.service.draft(ctx, {
      sourceBrainId: 'team:alpha',
      targetBrainId: 'personal',
      topicQuery: 'x',
      mode: 'team_to_team_inject',
    });
    expect(!personalToTeam.ok && personalToTeam.error.details?.['code']).toBe(
      'transfer_mode_mismatch',
    );
    const same = await s.service.draft(ctx, {
      sourceBrainId: 'team:alpha',
      targetBrainId: 'team:alpha',
      topicQuery: 'x',
      mode: 'team_to_team_inject',
    });
    expect(!same.ok && same.error.code).toBe('validation_failed');
    const missing = await s.service.draft(ctx, {
      sourceBrainId: 'team:alpha',
      targetBrainId: 'team:gamma',
      topicQuery: 'x',
      mode: 'team_to_team_inject',
    });
    expect(!missing.ok && missing.error.code).toBe('not_found');
  });
});

describe('transfer review', () => {
  it('stores the reviewed book hash, the selections and the target base revisions', async () => {
    const s = setup();
    const { transferId, bookAstSha256 } = await drafted(s);
    s.targets.set({
      originBrainId: 'team:alpha',
      unitKey: 'arch-1',
      rev: 4,
      statementHash: 'h',
      originKeys: [],
    });
    const row = await reviewed(s, transferId, ['team:alpha:arch-1@r1']);
    expect(row.status).toBe('reviewed');
    expect(row.reviewedBookAstSha256).toBe(bookAstSha256);
    expect(row.selections).toEqual([{ unitRef: 'team:alpha:arch-1@r1', decision: 'inject' }]);
    expect(row.targetBaseRevisions).toEqual({ 'team:alpha:arch-1@r1': 4 });
  });

  it('rejects a selection of a unit the book does not cite and an adapt without text', async () => {
    const s = setup();
    const { transferId } = await drafted(s);
    const unknown = await s.service.review(
      ctx,
      transferId,
      [{ unitRef: 'team:alpha:other@r1', decision: 'inject' }],
      draftSha(s, transferId),
    );
    expect(!unknown.ok && unknown.error.code).toBe('validation_failed');
    const adapt = await s.service.review(
      ctx,
      transferId,
      [{ unitRef: 'team:alpha:arch-1@r1', decision: 'adapt' }],
      draftSha(s, transferId),
    );
    expect(!adapt.ok && adapt.error.code).toBe('validation_failed');
  });
});

describe('transfer review hash check', () => {
  it('rejects a review whose supplied book hash differs from the stored draft', async () => {
    const s = setup();
    const { transferId } = await drafted(s);
    const result = await s.service.review(
      ctx,
      transferId,
      [{ unitRef: 'team:alpha:arch-1@r1', decision: 'inject' }],
      'sha256:0000',
    );
    expect(!result.ok && result.error.details?.['code']).toBe('payload_hash_mismatch');
  });

  it('rejects a review when the stored book was tampered with after the draft', async () => {
    const s = setup();
    const { transferId, bookId, bookAstSha256 } = await drafted(s);
    const original = s.books.rows.get(bookId)?.ast as BookAst;
    s.books.tamper(bookId, {
      ...original,
      frontmatter: { ...original.frontmatter, title: 'Tampered title' },
    });
    const result = await s.service.review(
      ctx,
      transferId,
      [{ unitRef: 'team:alpha:arch-1@r1', decision: 'inject' }],
      bookAstSha256,
    );
    expect(!result.ok && result.error.details?.['code']).toBe('payload_hash_mismatch');
  });
});

describe('team to team injection', () => {
  it('refuses a book whose content changed after review with a payload hash mismatch', async () => {
    const s = setup();
    const { transferId, bookId } = await drafted(s);
    const row = await reviewed(s, transferId, ['team:alpha:arch-1@r1']);
    const approvalId = await approve(s, row);
    const original = s.books.rows.get(bookId)?.ast as BookAst;
    const [first, ...rest] = original.children;
    s.books.tamper(bookId, {
      ...original,
      children: first === undefined ? rest : [{ ...first, title: 'Quietly rewritten' }, ...rest],
    });
    const result = await s.service.inject(ctx, transferId, { approvalId });
    expect(!result.ok && result.error.code).toBe('conflict');
    expect(!result.ok && result.error.details?.['code']).toBe('payload_hash_mismatch');
    expect(s.injection.teams).toHaveLength(0);
    expect(s.approvals.isConsumed(approvalId)).toBe(false);
  });

  it('refuses a tampered reviewed hash on the bundle', async () => {
    const s = setup();
    const { transferId } = await drafted(s);
    const row = await reviewed(s, transferId, ['team:alpha:arch-1@r1']);
    s.bundles.rows.set(transferId, { ...row, reviewedBookAstSha256: `sha256:${'0'.repeat(64)}` });
    const result = await s.service.inject(ctx, transferId, { approvalId: 'approval-1' });
    expect(!result.ok && result.error.details?.['code']).toBe('payload_hash_mismatch');
  });

  it('refuses when the target moved to a new revision after review', async () => {
    const s = setup();
    const { transferId } = await drafted(s);
    const row = await reviewed(s, transferId, ['team:alpha:arch-1@r1']);
    const approvalId = await approve(s, row);
    s.targets.set({
      originBrainId: 'team:alpha',
      unitKey: 'arch-1',
      rev: 9,
      statementHash: 'h',
      originKeys: [],
    });
    const result = await s.service.inject(ctx, transferId, { approvalId });
    expect(!result.ok && result.error.code).toBe('conflict');
    expect(!result.ok && result.error.details?.['code']).toBe('base_revision_changed');
    expect(s.injection.teams).toHaveLength(0);
  });

  it('needs an approval bound to the exact reviewed payload', async () => {
    const s = setup();
    const { transferId } = await drafted(s);
    await reviewed(s, transferId, ['team:alpha:arch-1@r1']);
    const none = await s.service.inject(ctx, transferId);
    expect(!none.ok && none.error.code).toBe('approval_required');
    s.approvals.register('approval-x', { something: 'else' }, 'brain.promote');
    const wrong = await s.service.inject(ctx, transferId, { approvalId: 'approval-x' });
    expect(!wrong.ok && wrong.error.code).toBe('approval_invalid');
    expect(s.injection.teams).toHaveLength(0);
  });

  it('stages a changeset bound to the reviewed hash and keeps upstream origin identity', async () => {
    const s = setup();
    const { transferId } = await drafted(s);
    const row = await reviewed(s, transferId, ['team:alpha:arch-1@r1']);
    const approvalId = await approve(s, row);
    const result = await s.service.inject(ctx, transferId, { approvalId });
    expect(result.ok).toBe(true);
    const staged = s.injection.teams[0];
    expect(staged?.reviewedBookAstSha256).toBe(row.reviewedBookAstSha256);
    expect(staged?.targetBrainId).toBe('team:beta');
    expect(staged?.items[0]).toMatchObject({
      originBrainId: 'team:alpha',
      unitKey: 'arch-1',
      originKeys: ['origin-arch-1'],
      updateClass: 'ADD',
    });
    expect(s.bundles.rows.get(transferId)?.status).toBe('injected');
    expect(s.books.shelves.size).toBe(0);
    const again = await s.service.inject(ctx, transferId, { approvalId });
    expect(!again.ok && again.error.details?.['code']).toBe('already_injected');
  });

  it('previews each unit as ADD, DUPLICATE, CORROBORATE or CONTEST and stages all but duplicates', async () => {
    const units = ['u-add', 'u-dup', 'u-cor', 'u-con'].map((key) => unit(key));
    const s = setup(units);
    const { transferId, citedUnitRevs } = await drafted(s);
    const hash = (key: string): string => hashPayload({ statement: `Statement of ${key}` });
    s.targets.set({
      originBrainId: 'team:alpha',
      unitKey: 'u-dup',
      rev: 2,
      statementHash: hash('u-dup'),
      originKeys: ['origin-u-dup'],
    });
    s.targets.set({
      originBrainId: 'team:alpha',
      unitKey: 'u-cor',
      rev: 2,
      statementHash: hash('u-cor'),
      originKeys: ['other-origin'],
    });
    s.targets.set({
      originBrainId: 'team:alpha',
      unitKey: 'u-con',
      rev: 2,
      statementHash: 'different',
      originKeys: ['origin-u-con'],
    });
    const row = await reviewed(s, transferId, citedUnitRevs);
    const approvalId = await approve(s, row);
    const result = await s.service.inject(ctx, transferId, { approvalId });
    expect(
      result.ok &&
        Object.fromEntries(result.value.preview.map((item) => [item.unitRef, item.updateClass])),
    ).toEqual({
      'team:alpha:u-add@r1': 'ADD',
      'team:alpha:u-con@r1': 'CONTEST',
      'team:alpha:u-cor@r1': 'CORROBORATE',
      'team:alpha:u-dup@r1': 'DUPLICATE',
    });
    expect(s.injection.teams[0]?.items.map((item) => item.unitKey)).toEqual([
      'u-add',
      'u-con',
      'u-cor',
    ]);
  });

  it('binds approved entries to the spec shape with an empty binding and the reviewed book hash', async () => {
    const s = setup();
    const { transferId, bookAstSha256 } = await drafted(s);
    const row = await reviewed(s, transferId, ['team:alpha:arch-1@r1']);
    const approvalId = await approve(s, row);
    await s.service.inject(ctx, transferId, { approvalId });
    const request = s.approvals.consumed[0];
    expect(request?.binding).toEqual({});
    expect(request?.payload).toEqual({
      transferId,
      reviewedBookAstSha256: bookAstSha256,
      entries: [
        {
          unitKey: 'arch-1',
          fromScope: 'team:alpha',
          toScope: 'team:beta',
          baseRev: 0,
          payloadHash: hashPayload({
            statement: 'Statement of arch-1',
            body: 'Statement of arch-1',
            tags: [],
          }),
        },
      ],
    });
  });

  it('rejects an approval issued for one adapted statement after a re-review changes it', async () => {
    const s = setup();
    const { transferId } = await drafted(s);
    const first = await s.service.review(
      ctx,
      transferId,
      [{ unitRef: 'team:alpha:arch-1@r1', decision: 'adapt', adaptedStatement: 'First wording.' }],
      draftSha(s, transferId),
    );
    if (!first.ok) {
      throw new Error('review failed');
    }
    const approvalId = await approve(s, first.value);
    const second = await s.service.review(
      ctx,
      transferId,
      [{ unitRef: 'team:alpha:arch-1@r1', decision: 'adapt', adaptedStatement: 'Second wording.' }],
      draftSha(s, transferId),
    );
    expect(second.ok).toBe(true);
    const result = await s.service.inject(ctx, transferId, { approvalId });
    expect(result.ok).toBe(false);
    expect(s.injection.teams).toHaveLength(0);
    expect(s.approvals.isConsumed(approvalId)).toBe(false);
  });

  it('applies an adapted statement and classifies against it', async () => {
    const s = setup();
    const { transferId } = await drafted(s);
    const picked = await s.service.review(
      ctx,
      transferId,
      [
        {
          unitRef: 'team:alpha:arch-1@r1',
          decision: 'adapt',
          adaptedStatement: 'A local rewording.',
        },
      ],
      draftSha(s, transferId),
    );
    if (!picked.ok) {
      throw new Error('review failed');
    }
    const approvalId = await approve(s, picked.value);
    await s.service.inject(ctx, transferId, { approvalId });
    expect(s.injection.teams[0]?.items[0]?.statement).toBe('A local rewording.');
  });

  it('blocks the whole injection when one unit fails the promotion gate and consumes no approval', async () => {
    const s = setup();
    const { transferId } = await drafted(s);
    const row = await reviewed(s, transferId, ['team:alpha:arch-1@r1']);
    const approvalId = await approve(s, row);
    s.gate.blocked.set('arch-1', 'lineage_private');
    const result = await s.service.inject(ctx, transferId, { approvalId });
    expect(!result.ok && result.error.details?.['code']).toBe('transfer_unit_blocked');
    expect(s.injection.teams).toHaveLength(0);
    expect(s.approvals.isConsumed(approvalId)).toBe(false);
    expect(s.bundles.rows.get(transferId)?.status).toBe('reviewed');
  });

  it('skips units the reviewer skipped and refuses an empty selection', async () => {
    const s = setup([unit('a'), unit('b')]);
    const { transferId } = await drafted(s);
    const skipAll = await s.service.review(
      ctx,
      transferId,
      [
        { unitRef: 'team:alpha:a@r1', decision: 'skip' },
        { unitRef: 'team:alpha:b@r1', decision: 'skip' },
      ],
      draftSha(s, transferId),
    );
    expect(skipAll.ok).toBe(true);
    const result = await s.service.inject(ctx, transferId, { approvalId: 'approval-1' });
    expect(!result.ok && result.error.details?.['code']).toBe('nothing_selected');
  });

  it('requires a review before injecting', async () => {
    const s = setup();
    const { transferId } = await drafted(s);
    const result = await s.service.inject(ctx, transferId);
    expect(!result.ok && result.error.details?.['code']).toBe('review_required');
  });
});

describe('team to personal onboarding', () => {
  it('mounts the book on Study & Mastery and stages personal proposals without an approval or gate', async () => {
    const s = setup();
    const { transferId, bookId } = await drafted(s, { mode: 'team_to_personal_onboarding' });
    await reviewed(s, transferId, ['team:alpha:arch-1@r1']);
    const result = await s.service.inject(ctx, transferId);
    expect(result.ok).toBe(true);
    expect(s.books.shelves.get(bookId)).toBe('Study & Mastery');
    expect(s.injection.personal).toHaveLength(1);
    expect(s.injection.personal[0]?.items[0]?.originBrainId).toBe('team:alpha');
    expect(s.injection.personal[0]?.items[0]?.originKeys).toEqual(['origin-arch-1']);
    expect(s.injection.teams).toHaveLength(0);
    expect(s.gate.requests).toHaveLength(0);
    expect(s.injection.cards).toEqual([]);
  });

  it('schedules revision-bound cards only when requested', async () => {
    const s = setup();
    const { transferId } = await drafted(s, { mode: 'team_to_personal_onboarding', cards: true });
    await reviewed(s, transferId, ['team:alpha:arch-1@r1']);
    const result = await s.service.inject(ctx, transferId);
    expect(result.ok && result.value.cardsScheduled).toBe(1);
    expect(s.injection.cards).toEqual([{ unitKey: 'arch-1', rev: 1 }]);
  });

  it('refuses a book that changed after review', async () => {
    const s = setup();
    const { transferId, bookId } = await drafted(s, { mode: 'team_to_personal_onboarding' });
    await reviewed(s, transferId, ['team:alpha:arch-1@r1']);
    const original = s.books.rows.get(bookId)?.ast as BookAst;
    s.books.tamper(bookId, { ...original, children: [] });
    const result = await s.service.inject(ctx, transferId);
    expect(!result.ok && result.error.details?.['code']).toBe('payload_hash_mismatch');
    expect(s.books.shelves.size).toBe(0);
    expect(s.injection.personal).toHaveLength(0);
  });
});
