// SPDX-License-Identifier: Apache-2.0
// Transfer books: draft, review and inject knowledge between brains through a citation-pinned book.

import type { AppDeps, ApprovalGate, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  bookAstHash,
  compileBookToHtml,
  compileBookToMarkdown,
  parseHtmlToBook,
  parseMarkdownToBook,
  type BookAst,
} from '@ambrosio/book-compiler';
import {
  CLASSIFICATION_RANK,
  compileTransferBookAst,
  formatTransferCitation,
  selectTransferUnits,
  type TransferSourceUnit,
} from '@ambrosio/domain-knowledge';
import { appError, err, hashPayload, ok, slugify, toIso, type Result } from '@ambrosio/kernel';
import {
  BrainScopeSchema,
  TransferModeSchema,
  validate,
  type BrainScopeValue,
  type Classification,
  type TransferMode,
} from '@ambrosio/schemas';

import type { PromotionGatePort } from './ports/admission';
import type {
  InjectionItem,
  TargetUnitState,
  TransferBookDrafter,
  TransferBrainDirectory,
  TransferBundleRepository,
  TransferBundleRow,
  TransferInjectionPort,
  TransferLibraryBooks,
  TransferSelection,
  TransferSourceReader,
  TransferTargetReader,
  TransferUnitSnapshot,
  UpdateClassPreview,
} from './ports/transfer-book';
import { runOrRollback } from './tx-abort';

export const ONBOARDING_SHELF = 'Study & Mastery' as const;

export type TransferBookPorts = {
  readonly brains: TransferBrainDirectory;
  readonly source: TransferSourceReader;
  readonly drafter: TransferBookDrafter;
  readonly books: TransferLibraryBooks;
  readonly bundles: TransferBundleRepository;
  readonly targets: TransferTargetReader;
  readonly injection: TransferInjectionPort;
  readonly gate: PromotionGatePort;
  readonly approvals: ApprovalGate;
};

export type DraftTransferRequest = {
  readonly sourceBrainId: BrainScopeValue;
  readonly targetBrainId: BrainScopeValue;
  readonly topicQuery: string;
  readonly mode: TransferMode;
  readonly generateOnboardingFsrsCards?: boolean;
};

export type DraftTransferOutcome = {
  readonly transferId: string;
  readonly bookId: string;
  readonly bookAstSha256: string;
  readonly citedUnitRevs: readonly string[];
};

export type UnitPreview = {
  readonly unitRef: string;
  readonly updateClass: UpdateClassPreview;
};

export type InjectOutcome = {
  readonly transferId: string;
  readonly mode: TransferMode;
  readonly preview: readonly UnitPreview[];
  readonly proposalIds: readonly string[];
  readonly changesetId: string | null;
  readonly cardsScheduled: number;
};

const DECISIONS: ReadonlySet<string> = new Set(['inject', 'skip', 'adapt']);

function minClassification(a: Classification, b: Classification): Classification {
  return CLASSIFICATION_RANK[a] <= CLASSIFICATION_RANK[b] ? a : b;
}

function unitRef(unit: Pick<TransferSourceUnit, 'originBrainId' | 'unitKey' | 'rev'>): string {
  return formatTransferCitation(unit);
}

function snapshot(unit: TransferSourceUnit): TransferUnitSnapshot {
  return {
    unitRef: unitRef(unit),
    originBrainId: unit.originBrainId,
    unitKey: unit.unitKey,
    rev: unit.rev,
    statement: unit.statement,
    statementHash: hashPayload({ statement: unit.statement }),
    originKeys: [...new Set(unit.evidence.map((item) => item.originKey))].sort(),
  };
}

function classify(
  unit: TransferUnitSnapshot,
  target: TargetUnitState | undefined,
): UpdateClassPreview {
  if (target === undefined || target.rev === null || target.statementHash === null) {
    return 'ADD';
  }
  if (target.statementHash !== unit.statementHash) {
    return 'CONTEST';
  }
  const known: ReadonlySet<string> = new Set(target.originKeys);
  return unit.originKeys.every((key) => known.has(key)) ? 'DUPLICATE' : 'CORROBORATE';
}

function bookSha(ast: BookAst): string {
  return `sha256:${bookAstHash(ast)}`;
}

/** The HTML and Markdown renderings must both parse back to the exact tree that was hashed. */
function verifyRenderingIdentity(ast: BookAst, exportedAt: string): Result<void> {
  const expected = bookAstHash(ast);
  const markdown = parseMarkdownToBook(compileBookToMarkdown(ast));
  const html = parseHtmlToBook(compileBookToHtml(ast, { exportedAt }));
  if (
    !markdown.ok ||
    !html.ok ||
    bookAstHash(markdown.value) !== expected ||
    bookAstHash(html.value) !== expected
  ) {
    return err(
      appError('invariant_violated', 'the book renderings do not match the book tree', {
        code: 'rendering_identity_failed',
      }),
    );
  }
  return ok(undefined);
}

/** The exact payload a human approves before a transfer is injected into a team brain. */
export function transferInjectionApprovalPayload(
  row: TransferBundleRow,
  items: readonly InjectionItem[],
): Readonly<Record<string, unknown>> {
  return {
    transferId: row.transferId,
    reviewedBookAstSha256: row.reviewedBookAstSha256,
    entries: items.map((item) => ({
      unitKey: item.unitKey,
      fromScope: item.originBrainId,
      toScope: row.targetBrainId,
      baseRev: row.targetBaseRevisions[`${item.originBrainId}:${item.unitKey}@r${item.rev}`] ?? 0,
      payloadHash: item.payloadHash,
    })),
  };
}

export class KnowledgeTransferBookService {
  private readonly deps: AppDeps;
  private readonly ports: TransferBookPorts;

  constructor(deps: AppDeps, ports: TransferBookPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async draft(
    ctx: UseCaseContext,
    request: DraftTransferRequest,
  ): Promise<Result<DraftTransferOutcome>> {
    for (const brainId of [request.sourceBrainId, request.targetBrainId]) {
      const valid = validate(BrainScopeSchema, brainId);
      if (!valid.ok) {
        return valid;
      }
    }
    const mode = validate(TransferModeSchema, request.mode);
    if (!mode.ok) {
      return mode;
    }
    if (request.sourceBrainId === request.targetBrainId) {
      return err(appError('validation_failed', 'source and target brain must differ'));
    }
    if (request.topicQuery.trim() === '') {
      return err(appError('validation_failed', 'a topic query is required'));
    }
    const modeFits =
      request.mode === 'team_to_personal_onboarding'
        ? request.targetBrainId === 'personal' && request.sourceBrainId !== 'personal'
        : request.targetBrainId !== 'personal' && request.sourceBrainId !== 'personal';
    if (!modeFits) {
      return err(
        appError('validation_failed', 'the transfer mode does not fit the brains', {
          code: 'transfer_mode_mismatch',
        }),
      );
    }
    const caller = await this.ports.brains.callerCeiling(ctx);
    if (!caller.ok) {
      return caller;
    }
    const target = await this.deps.uow.read((tx) =>
      this.ports.brains.brain(tx, request.targetBrainId),
    );
    if (!target.ok) {
      return target;
    }
    if (target.value === null) {
      return err(appError('not_found', 'target brain is not mounted'));
    }
    const ceiling = minClassification(caller.value, target.value.classificationCeiling);
    const candidates = await this.ports.source.candidates(ctx, {
      sourceBrainId: request.sourceBrainId,
      topicQuery: request.topicQuery,
    });
    if (!candidates.ok) {
      return candidates;
    }
    const eligible = selectTransferUnits({
      seeds: candidates.value.seeds,
      units: candidates.value.units.filter((unit) => unit.originBrainId === request.sourceBrainId),
      edges: candidates.value.edges,
      callerCeiling: caller.value,
      targetCeiling: target.value.classificationCeiling,
    }).filter(
      (unit) => CLASSIFICATION_RANK[unit.effectiveClassification] <= CLASSIFICATION_RANK[ceiling],
    );
    if (eligible.length === 0) {
      return err(
        appError('precondition_failed', 'no unit can be transferred under the ceiling', {
          code: 'transfer_empty',
        }),
      );
    }
    const drafted = await this.ports.drafter.draft(ctx, {
      units: eligible,
      mode: request.mode,
      topicQuery: request.topicQuery,
    });
    if (!drafted.ok) {
      return drafted;
    }
    const transferId = this.deps.ids.next();
    const slug = `${slugify(`transfer ${request.topicQuery}`).slice(0, 48).replace(/-+$/u, '')}-${transferId.replace(/-/g, '').slice(0, 8)}`;
    const compiled = compileTransferBookAst({
      draft: drafted.value,
      eligibleUnits: eligible,
      transferMode: request.mode,
      slug,
      title: `Transfer: ${request.topicQuery.trim()}`,
    });
    if (!compiled.ok) {
      return compiled;
    }
    const { ast, bookAstSha256, lineage } = compiled.value;
    if (bookSha(ast) !== bookAstSha256) {
      return err(appError('invariant_violated', 'the book hash is not reproducible'));
    }
    const identity = verifyRenderingIdentity(ast, toIso(this.deps.clock.now()));
    if (!identity.ok) {
      return identity;
    }
    const citedKeys: ReadonlySet<string> = new Set(
      lineage.map((item) => `${item.originBrainId}:${item.unitKey}@r${item.rev}`),
    );
    const cited = eligible.filter((unit) => citedKeys.has(unitRef(unit)));
    const citedUnitRevs = cited.map(unitRef);
    const bookId = this.deps.ids.next();
    return runOrRollback(this.deps.uow, async (tx) => {
      const inserted = await this.ports.books.insert(tx, {
        id: bookId,
        slug,
        title: ast.frontmatter.title,
        bookKind: 'transfer-book',
        shelf: ast.frontmatter.shelf,
        ast,
        astSha256: bookAstSha256,
      });
      if (!inserted.ok) {
        return inserted;
      }
      const row: TransferBundleRow = {
        transferId,
        sourceBrainId: request.sourceBrainId,
        targetBrainId: request.targetBrainId,
        transferMode: request.mode,
        topicQuery: request.topicQuery,
        bookId,
        bookSlug: slug,
        draftBookAstSha256: bookAstSha256,
        reviewedBookAstSha256: null,
        chapters: ast.children.map((chapter) => chapter.title),
        citedUnitRevs,
        units: cited.map(snapshot),
        selections: [],
        targetBaseRevisions: {},
        generateOnboardingFsrsCards: request.generateOnboardingFsrsCards === true,
        status: 'draft',
      };
      const stored = await this.ports.bundles.insert(tx, row);
      if (!stored.ok) {
        return stored;
      }
      return ok({ transferId, bookId, bookAstSha256, citedUnitRevs });
    });
  }

  async review(
    ctx: UseCaseContext,
    bundleId: string,
    selections: readonly TransferSelection[],
    reviewedBookAstSha256: string,
  ): Promise<Result<TransferBundleRow>> {
    void ctx;
    return runOrRollback(this.deps.uow, async (tx) => {
      const bundle = await this.requireBundle(tx, bundleId);
      if (!bundle.ok) {
        return bundle;
      }
      if (bundle.value.status === 'injected') {
        return err(
          appError('conflict', 'the transfer was already injected', { code: 'already_injected' }),
        );
      }
      const cited: ReadonlySet<string> = new Set(bundle.value.citedUnitRevs);
      const seen = new Set<string>();
      for (const selection of selections) {
        if (
          !cited.has(selection.unitRef) ||
          seen.has(selection.unitRef) ||
          !DECISIONS.has(selection.decision)
        ) {
          return err(
            appError('validation_failed', 'selection does not match a cited unit', {
              unitRef: selection.unitRef,
            }),
          );
        }
        seen.add(selection.unitRef);
        if (
          selection.decision === 'adapt' &&
          (selection.adaptedStatement === undefined || selection.adaptedStatement.trim() === '')
        ) {
          return err(appError('validation_failed', 'an adapted unit needs its statement'));
        }
      }
      const ast = await this.ports.books.getAst(tx, bundle.value.bookId);
      if (!ast.ok) {
        return ast;
      }
      if (ast.value === null) {
        return err(appError('not_found', 'transfer book is missing'));
      }
      const storedSha = bookSha(ast.value);
      if (reviewedBookAstSha256 !== storedSha || storedSha !== bundle.value.draftBookAstSha256) {
        return err(
          appError('conflict', 'the book differs from the one the reviewer saw', {
            code: 'payload_hash_mismatch',
          }),
        );
      }
      const bases = await this.currentBases(tx, bundle.value);
      if (!bases.ok) {
        return bases;
      }
      const updated: TransferBundleRow = {
        ...bundle.value,
        selections: [...selections],
        reviewedBookAstSha256: storedSha,
        targetBaseRevisions: bases.value,
        status: 'reviewed',
      };
      const saved = await this.ports.bundles.update(tx, updated);
      if (!saved.ok) {
        return saved;
      }
      return ok(updated);
    });
  }

  async inject(
    ctx: UseCaseContext,
    bundleId: string,
    approval?: { readonly approvalId: string },
  ): Promise<Result<InjectOutcome>> {
    return runOrRollback(this.deps.uow, async (tx) => {
      const bundle = await this.requireBundle(tx, bundleId);
      if (!bundle.ok) {
        return bundle;
      }
      const row = bundle.value;
      if (row.status === 'injected') {
        return err(
          appError('conflict', 'the transfer was already injected', { code: 'already_injected' }),
        );
      }
      if (row.status !== 'reviewed' || row.reviewedBookAstSha256 === null) {
        return err(
          appError('precondition_failed', 'the transfer must be reviewed first', {
            code: 'review_required',
          }),
        );
      }
      const ast = await this.ports.books.getAst(tx, row.bookId);
      if (!ast.ok) {
        return ast;
      }
      if (ast.value === null || bookSha(ast.value) !== row.reviewedBookAstSha256) {
        return err(
          appError('conflict', 'the book changed after review', { code: 'payload_hash_mismatch' }),
        );
      }
      const bases = await this.currentBases(tx, row);
      if (!bases.ok) {
        return bases;
      }
      const stale = row.units.find(
        (unit) => bases.value[unit.unitRef] !== (row.targetBaseRevisions[unit.unitRef] ?? null),
      );
      if (stale !== undefined) {
        return err(
          appError('conflict', 'the target changed after review', {
            code: 'base_revision_changed',
            unitRef: stale.unitRef,
          }),
        );
      }
      const items = await this.buildItems(tx, ctx, row);
      if (!items.ok) {
        return items;
      }
      const chosen = items.value;
      const preview = chosen.previews;
      if (row.transferMode === 'team_to_personal_onboarding') {
        return this.injectPersonal(tx, row, chosen.items, preview);
      }
      return this.injectTeam(tx, ctx, row, chosen.items, preview, approval);
    });
  }

  async preview(ctx: UseCaseContext, bundleId: string): Promise<Result<readonly UnitPreview[]>> {
    return this.deps.uow.read(async (tx) => {
      const bundle = await this.requireBundle(tx, bundleId);
      if (!bundle.ok) {
        return bundle;
      }
      const items = await this.buildItems(tx, ctx, bundle.value, false);
      if (!items.ok) {
        return items;
      }
      return ok(items.value.previews);
    });
  }

  /** The payload an approver signs for a reviewed team transfer, as inject will recompute it. */
  async injectionApprovalPayload(
    ctx: UseCaseContext,
    bundleId: string,
  ): Promise<Result<Readonly<Record<string, unknown>>>> {
    return this.deps.uow.read(async (tx) => {
      const bundle = await this.requireBundle(tx, bundleId);
      if (!bundle.ok) {
        return bundle;
      }
      const items = await this.buildItems(tx, ctx, bundle.value, false);
      if (!items.ok) {
        return items;
      }
      return ok(transferInjectionApprovalPayload(bundle.value, items.value.items));
    });
  }

  private async injectPersonal(
    tx: Tx,
    row: TransferBundleRow,
    items: readonly InjectionItem[],
    preview: readonly UnitPreview[],
  ): Promise<Result<InjectOutcome>> {
    const mounted = await this.ports.books.mountOnShelf(tx, row.bookId, ONBOARDING_SHELF);
    if (!mounted.ok) {
      return mounted;
    }
    const staged = await this.ports.injection.stagePersonalProposals(tx, {
      transferId: row.transferId,
      reviewedBookAstSha256: row.reviewedBookAstSha256 ?? '',
      items,
    });
    if (!staged.ok) {
      return staged;
    }
    let cardsScheduled = 0;
    if (row.generateOnboardingFsrsCards && items.length > 0) {
      const cards = items.map((item) => ({ unitKey: item.unitKey, rev: item.rev }));
      const scheduled = await this.ports.injection.scheduleOnboardingCards(tx, cards);
      if (!scheduled.ok) {
        return scheduled;
      }
      cardsScheduled = cards.length;
    }
    const done = await this.markInjected(tx, row);
    if (!done.ok) {
      return done;
    }
    return ok({
      transferId: row.transferId,
      mode: row.transferMode,
      preview,
      proposalIds: staged.value.proposalIds,
      changesetId: null,
      cardsScheduled,
    });
  }

  private async injectTeam(
    tx: Tx,
    ctx: UseCaseContext,
    row: TransferBundleRow,
    items: readonly InjectionItem[],
    preview: readonly UnitPreview[],
    approval: { readonly approvalId: string } | undefined,
  ): Promise<Result<InjectOutcome>> {
    const reviewed = row.reviewedBookAstSha256 ?? '';
    const consumed = await this.ports.approvals.consume(tx, {
      approvalId: approval?.approvalId,
      action: 'brain.promote',
      payload: transferInjectionApprovalPayload(row, items),
      binding: {},
    });
    if (!consumed.ok) {
      return consumed;
    }
    for (const item of items) {
      const gate = await this.ports.gate.check(ctx, {
        sourceBrainId: item.originBrainId,
        targetBrainId: row.targetBrainId,
        unitKey: item.unitKey,
        baseRev: row.targetBaseRevisions[`${item.originBrainId}:${item.unitKey}@r${item.rev}`] ?? 0,
        statement: item.statement,
        body: item.statement,
        tags: [],
      });
      if (!gate.ok) {
        return err(
          appError('unavailable', 'the promotion gate could not run', { unitKey: item.unitKey }),
        );
      }
      if (!gate.value.pass) {
        return err(
          appError('forbidden', 'a unit failed the promotion gate', {
            code: 'transfer_unit_blocked',
            unitKey: item.unitKey,
            reason: gate.value.reason,
          }),
        );
      }
    }
    const stageable = items.filter((item) => item.updateClass !== 'DUPLICATE');
    let changesetId: string | null = null;
    if (stageable.length > 0) {
      const changeset = await this.ports.injection.stageTeamChangeset(tx, {
        transferId: row.transferId,
        targetBrainId: row.targetBrainId,
        reviewedBookAstSha256: reviewed,
        items: stageable,
      });
      if (!changeset.ok) {
        return changeset;
      }
      changesetId = changeset.value.changesetId;
    }
    const done = await this.markInjected(tx, row);
    if (!done.ok) {
      return done;
    }
    return ok({
      transferId: row.transferId,
      mode: row.transferMode,
      preview,
      proposalIds: [],
      changesetId,
      cardsScheduled: 0,
    });
  }

  private async markInjected(tx: Tx, row: TransferBundleRow): Promise<Result<void>> {
    return this.ports.bundles.update(tx, { ...row, status: 'injected' });
  }

  private async buildItems(
    tx: Tx,
    ctx: UseCaseContext,
    row: TransferBundleRow,
    requireSelection = true,
  ): Promise<Result<{ items: InjectionItem[]; previews: UnitPreview[] }>> {
    void ctx;
    const decisions = new Map(
      row.selections.map((selection) => [selection.unitRef, selection] as const),
    );
    const chosen = row.units.filter((unit) => {
      const decision = decisions.get(unit.unitRef)?.decision;
      return decision === 'inject' || decision === 'adapt';
    });
    if (requireSelection && chosen.length === 0) {
      return err(
        appError('precondition_failed', 'no unit is selected for injection', {
          code: 'nothing_selected',
        }),
      );
    }
    const found = await this.ports.targets.lookup(tx, row.targetBrainId, chosen);
    if (!found.ok) {
      return found;
    }
    const states = new Map(
      found.value.map((state) => [`${state.originBrainId}:${state.unitKey}`, state] as const),
    );
    const items: InjectionItem[] = [];
    const previews: UnitPreview[] = [];
    for (const unit of chosen) {
      const selection = decisions.get(unit.unitRef);
      const statement =
        selection?.decision === 'adapt' && selection.adaptedStatement !== undefined
          ? selection.adaptedStatement
          : unit.statement;
      const adapted = { ...unit, statementHash: hashPayload({ statement }) };
      const updateClass = classify(adapted, states.get(`${unit.originBrainId}:${unit.unitKey}`));
      previews.push({ unitRef: unit.unitRef, updateClass });
      items.push({
        originBrainId: unit.originBrainId,
        unitKey: unit.unitKey,
        rev: unit.rev,
        originKeys: unit.originKeys,
        statement,
        updateClass,
        payloadHash: hashPayload({ statement, body: statement, tags: [] }),
      });
    }
    return ok({ items, previews });
  }

  private async currentBases(
    tx: Tx,
    row: TransferBundleRow,
  ): Promise<Result<Record<string, number | null>>> {
    const found = await this.ports.targets.lookup(tx, row.targetBrainId, row.units);
    if (!found.ok) {
      return found;
    }
    const states = new Map(
      found.value.map((state) => [`${state.originBrainId}:${state.unitKey}`, state] as const),
    );
    const bases: Record<string, number | null> = {};
    for (const unit of row.units) {
      bases[unit.unitRef] = states.get(`${unit.originBrainId}:${unit.unitKey}`)?.rev ?? null;
    }
    return ok(bases);
  }

  private async requireBundle(tx: Tx, bundleId: string): Promise<Result<TransferBundleRow>> {
    const bundle = await this.ports.bundles.get(tx, bundleId);
    if (!bundle.ok) {
      return bundle;
    }
    if (bundle.value === null) {
      return err(appError('not_found', 'transfer bundle not found', { bundleId }));
    }
    return ok(bundle.value);
  }
}
