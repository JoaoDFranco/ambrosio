// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL knowledge bag repositories. The pool is chosen by the transaction each method
 * receives, and the database grants enforce it:
 *
 * - review pool: `insert`, `lockForUpdate` and `decideUpdate`, which write the decision columns
 *   (status, body, pointers, applies-when, revision, updated-at) and the history entry;
 * - meta pool: `recordLearning`, which appends the signal row, updates only the learning columns
 *   and appends the history entry in one transaction;
 * - any runtime pool: the read methods.
 *
 * A reference row has no author, reviewer or person column, and nothing here aggregates by
 * person. A reference whose source is merged code never lives on the public layer.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  RecordLearningInput,
  ReferenceHistoryEntry,
  ReferenceListQuery,
  ReferenceRepository,
  ReferenceSignalDelta,
  ReferenceSignalRepository,
  ReferenceSignalRow,
  StoredReferenceRow,
} from '@ambrosio/app-blueprints';
import {
  appError,
  clampLimit,
  err,
  ok,
  type AppError,
  type Page,
  type Result,
} from '@ambrosio/kernel';
import { KnowledgeReference, REFERENCE_STATUSES } from '@ambrosio/schemas';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { sql, type Insertable, type Selectable } from 'kysely';

import type {
  BrainKnowledgeReferenceHistoryTable,
  BrainKnowledgeReferenceTable,
  ReferenceSignalTable,
} from '../db-types.js';
import { txOf } from '../unit-of-work.js';
import {
  cursorText,
  decodePageCursor,
  decodeStored,
  errOf,
  isoOf,
  jsonbOf,
  pageOf,
  throwFailure,
  type ConstraintRule,
} from './repository-support.js';

/** Smallest and largest weight a reference may hold; the domain clips, the store refuses. */
export const REFERENCE_WEIGHT_MIN = 0.05;
export const REFERENCE_WEIGHT_MAX = 0.95;

const HALF_LIFE_OUTCOMES: Readonly<Record<StoredReferenceRow['reference']['layer'], number>> = {
  personal: 8,
  team: 20,
  public: 30,
};

const REFERENCE_RULES: readonly ConstraintRule[] = [
  {
    constraint: 'knowledge_reference_check',
    code: 'invariant_violated',
    message: 'a merged-code reference cannot live on the public layer',
  },
];

const KEY_REVISION_SUFFIX = /@r[1-9][0-9]*$/;

const PairSchema = Type.Object(
  { before: Type.Number(), after: Type.Number() },
  { additionalProperties: false },
);

const SignalDeltaSchema = Type.Object(
  {
    weight: Type.Optional(PairSchema),
    injected: Type.Optional(PairSchema),
    cited: Type.Optional(PairSchema),
    lastVerifiedSha: Type.Optional(
      Type.Object(
        { before: Type.Union([Type.String(), Type.Null()]), after: Type.String() },
        { additionalProperties: false },
      ),
    ),
    status: Type.Optional(
      Type.Object({ before: Type.String(), after: Type.String() }, { additionalProperties: false }),
    ),
  },
  { additionalProperties: false },
);

function weightInRange(weight: number): boolean {
  return (
    Number.isFinite(weight) && weight >= REFERENCE_WEIGHT_MIN && weight <= REFERENCE_WEIGHT_MAX
  );
}

function outOfRange(): Result<never> {
  return err(
    appError(
      'validation_failed',
      `weight must be between ${REFERENCE_WEIGHT_MIN} and ${REFERENCE_WEIGHT_MAX}`,
    ),
  );
}

function referenceRowOf(row: Selectable<BrainKnowledgeReferenceTable>): StoredReferenceRow {
  const key = row.key.replace(KEY_REVISION_SUFFIX, `@r${row.revision}`);
  const candidate = {
    key,
    agents: row.agent_keys,
    kind: row.kind,
    body: row.body,
    pointers: row.pointers,
    appliesWhen: row.applies_when,
    origin: row.origin,
    status: row.status,
    weight: row.weight,
    usage: { injected: row.injected_count, cited: row.cited_count },
    ...(row.last_verified_sha === null ? {} : { lastVerifiedSha: row.last_verified_sha }),
    layer: row.layer,
    source: { kind: row.source_kind },
  };
  if (!Value.Check(KnowledgeReference, candidate)) {
    throwFailure('schema_mismatch', 'stored knowledge reference does not match its schema');
  }
  const mergedPr =
    row.source_kind === 'merged_code'
      ? candidate.pointers.find((pointer) => pointer.kind === 'pr')
      : undefined;
  return {
    id: row.id,
    reference: candidate,
    revision: row.revision,
    ...(mergedPr !== undefined && mergedPr.kind === 'pr' ? { mergedPrRef: mergedPr.ref } : {}),
    createdAt: isoOf(row.created_at),
  };
}

function historyOf(row: Selectable<BrainKnowledgeReferenceHistoryTable>): ReferenceHistoryEntry {
  const status = REFERENCE_STATUSES.find((known) => known === row.status);
  if (status === undefined) {
    throwFailure('schema_mismatch', 'stored reference history status is not a known status');
  }
  return {
    at: isoOf(row.at),
    status,
    revision: row.revision,
    ...(row.note === null ? {} : { note: row.note }),
  };
}

function historyValues(
  referenceId: string,
  entry: ReferenceHistoryEntry,
): Insertable<BrainKnowledgeReferenceHistoryTable> {
  return {
    reference_id: referenceId,
    at: entry.at,
    status: entry.status,
    revision: entry.revision,
    note: entry.note ?? null,
  };
}

function signalOf(row: Selectable<ReferenceSignalTable>): ReferenceSignalRow {
  const delta = decodeStored(SignalDeltaSchema, row.detail, 'reference signal detail');
  if (!delta.ok) {
    throwFailure('schema_mismatch', delta.error.message);
  }
  return {
    id: row.id,
    referenceId: row.reference_id,
    kind: row.kind,
    ref: row.ref ?? '',
    delta: delta.value as ReferenceSignalDelta,
    applied: row.applied,
    at: isoOf(row.at),
  };
}

function signalValues(row: ReferenceSignalRow): Result<Insertable<ReferenceSignalTable>> {
  const detail = jsonbOf<ReferenceSignalTable['detail']>(row.delta);
  if (!detail.ok) {
    return detail;
  }
  const weight = row.delta.weight;
  return ok({
    id: row.id,
    reference_id: row.referenceId,
    kind: row.kind,
    ref: row.ref,
    delta: weight === undefined ? 0 : weight.after - weight.before,
    applied: row.applied,
    detail: detail.value,
    at: row.at,
  });
}

function guarded<T>(read: () => T): Result<T, AppError> {
  try {
    return ok(read());
  } catch (error) {
    return errOf(error);
  }
}

/** Kysely implementation of {@link ReferenceRepository}; the transaction decides the pool. */
export class PgReferenceRepository implements ReferenceRepository {
  async list(
    tx: Tx,
    query: ReferenceListQuery,
  ): Promise<Result<Page<StoredReferenceRow>, AppError>> {
    const limit = clampLimit(query.limit);
    const position = decodePageCursor(query.cursor);
    if (!position.ok) {
      return position;
    }
    let afterKey: string | null = null;
    if (position.value !== null) {
      const key = cursorText(position.value, 'key');
      if (!key.ok) {
        return key;
      }
      afterKey = key.value;
    }
    try {
      let select = txOf(tx)
        .selectFrom('brain.knowledge_reference')
        .selectAll()
        .where(sql<boolean>`agent_keys @> ARRAY[${query.agentKey}]::text[]`);
      if (query.layer !== undefined) {
        select = select.where('layer', '=', query.layer);
      }
      if (query.status !== undefined) {
        select = select.where('status', '=', query.status);
      }
      if (afterKey !== null) {
        select = select.where('key', '>', afterKey);
      }
      const rows = await select
        .orderBy('key', 'asc')
        .limit(limit + 1)
        .execute();
      return guarded(() => pageOf(rows, limit, referenceRowOf, (row) => ({ key: row.key })));
    } catch (error) {
      return errOf(error);
    }
  }

  /** References whose bag names any of the agents. */
  async listForAgents(
    tx: Tx,
    agentKeys: readonly string[],
  ): Promise<Result<readonly StoredReferenceRow[], AppError>> {
    if (agentKeys.length === 0) {
      return ok([]);
    }
    try {
      const rows = await txOf(tx)
        .selectFrom('brain.knowledge_reference')
        .selectAll()
        .where(sql<boolean>`agent_keys && ${[...agentKeys]}::text[]`)
        .orderBy('key', 'asc')
        .execute();
      return guarded(() => rows.map(referenceRowOf));
    } catch (error) {
      return errOf(error);
    }
  }

  async get(tx: Tx, id: string): Promise<Result<StoredReferenceRow | null, AppError>> {
    try {
      const row = await txOf(tx)
        .selectFrom('brain.knowledge_reference')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      return guarded(() => (row === undefined ? null : referenceRowOf(row)));
    } catch (error) {
      return errOf(error);
    }
  }

  /** Inserts a reference and its first history entry in the caller's transaction. */
  async insert(
    tx: Tx,
    row: StoredReferenceRow,
    history: ReferenceHistoryEntry,
  ): Promise<Result<void, AppError>> {
    const { reference } = row;
    if (reference.source.kind === 'merged_code' && reference.layer === 'public') {
      return err(appError('invariant_violated', REFERENCE_RULES[0]?.message ?? ''));
    }
    if (!weightInRange(reference.weight)) {
      return outOfRange();
    }
    const pointers = jsonbOf<BrainKnowledgeReferenceTable['pointers']>(reference.pointers);
    const appliesWhen = jsonbOf<BrainKnowledgeReferenceTable['applies_when']>(
      reference.appliesWhen,
    );
    if (!pointers.ok) {
      return err(pointers.error);
    }
    if (!appliesWhen.ok) {
      return err(appliesWhen.error);
    }
    const values: Insertable<BrainKnowledgeReferenceTable> = {
      id: row.id,
      key: reference.key,
      agent_keys: [...reference.agents],
      layer: reference.layer,
      kind: reference.kind,
      body: reference.body,
      pointers: pointers.value,
      applies_when: appliesWhen.value,
      origin: reference.origin,
      source_kind: reference.source.kind,
      status: reference.status,
      weight: reference.weight,
      injected_count: reference.usage.injected,
      cited_count: reference.usage.cited,
      last_verified_sha: reference.lastVerifiedSha ?? null,
      revision: row.revision,
      half_life_outcomes: HALF_LIFE_OUTCOMES[reference.layer],
      created_at: row.createdAt,
    };
    try {
      const trx = txOf(tx);
      const inserted = await trx
        .insertInto('brain.knowledge_reference')
        .values(values)
        .onConflict((conflict) => conflict.doNothing())
        .returning('id')
        .executeTakeFirst();
      if (inserted === undefined) {
        return err(appError('conflict', 'a reference with this id or key already exists'));
      }
      await trx
        .insertInto('brain.knowledge_reference_history')
        .values(historyValues(row.id, history))
        .execute();
      return ok(undefined);
    } catch (error) {
      return errOf(error, REFERENCE_RULES);
    }
  }

  /** Reads one reference under a row lock so a single decision sees a stable revision. */
  async lockForUpdate(tx: Tx, id: string): Promise<Result<StoredReferenceRow | null, AppError>> {
    try {
      const row = await txOf(tx)
        .selectFrom('brain.knowledge_reference')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      return guarded(() => (row === undefined ? null : referenceRowOf(row)));
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * Writes the decision columns and appends the history entry. The write is a compare-and-set
   * on the stored revision: the row must carry the revision it was read at, and the stored
   * revision moves up by exactly one.
   */
  async decideUpdate(
    tx: Tx,
    row: StoredReferenceRow,
    history: ReferenceHistoryEntry | null,
  ): Promise<Result<void, AppError>> {
    const pointers = jsonbOf<BrainKnowledgeReferenceTable['pointers']>(row.reference.pointers);
    const appliesWhen = jsonbOf<BrainKnowledgeReferenceTable['applies_when']>(
      row.reference.appliesWhen,
    );
    if (!pointers.ok) {
      return err(pointers.error);
    }
    if (!appliesWhen.ok) {
      return err(appliesWhen.error);
    }
    try {
      const trx = txOf(tx);
      const current = await trx
        .selectFrom('brain.knowledge_reference')
        .select('revision')
        .where('id', '=', row.id)
        .executeTakeFirst();
      if (current === undefined) {
        return err(appError('not_found', 'reference not found'));
      }
      if (row.revision !== current.revision) {
        return err(appError('conflict', 'reference revision changed since it was read'));
      }
      const updated = await trx
        .updateTable('brain.knowledge_reference')
        .set({
          status: row.reference.status,
          body: row.reference.body,
          pointers: pointers.value,
          applies_when: appliesWhen.value,
          revision: current.revision + 1,
          updated_at: new Date(),
        })
        .where('id', '=', row.id)
        .where('revision', '=', row.revision)
        .returning('revision')
        .executeTakeFirst();
      if (updated === undefined) {
        return err(appError('conflict', 'reference revision changed since it was read'));
      }
      if (history !== null) {
        await trx
          .insertInto('brain.knowledge_reference_history')
          .values(historyValues(row.id, { ...history, revision: updated.revision }))
          .execute();
      }
      return ok(undefined);
    } catch (error) {
      return errOf(error, REFERENCE_RULES);
    }
  }

  /**
   * Meta-pool write. In one transaction it stores or marks the signal applied, updates the
   * learning columns and appends the history entry. The signal id is the idempotency key: a
   * signal that is already applied changes nothing, and an unapplied signal is applied once.
   * No decision column is touched.
   */
  async recordLearning(tx: Tx, input: RecordLearningInput): Promise<Result<void, AppError>> {
    const { counters, signal } = input;
    if (signal.referenceId !== input.referenceId) {
      return err(appError('validation_failed', 'signal belongs to a different reference'));
    }
    if (!weightInRange(counters.weight)) {
      return outOfRange();
    }
    const values = signalValues(signal);
    if (!values.ok) {
      return err(values.error);
    }
    try {
      const trx = txOf(tx);
      const exists = await trx
        .selectFrom('brain.knowledge_reference')
        .select('id')
        .where('id', '=', input.referenceId)
        .executeTakeFirst();
      if (exists === undefined) {
        return err(appError('not_found', 'reference not found'));
      }
      const stored = await trx
        .selectFrom('public.reference_signal')
        .select(['reference_id', 'applied'])
        .where('id', '=', signal.id)
        .forUpdate()
        .executeTakeFirst();
      if (stored === undefined) {
        await trx
          .insertInto('public.reference_signal')
          .values({ ...values.value, applied: true })
          .execute();
      } else {
        if (stored.reference_id !== input.referenceId) {
          return err(appError('conflict', 'signal id belongs to a different reference'));
        }
        if (stored.applied) {
          return ok(undefined);
        }
        const marked = await trx
          .updateTable('public.reference_signal')
          .set({ applied: true })
          .where('id', '=', signal.id)
          .where('applied', '=', false)
          .returning('id')
          .executeTakeFirst();
        if (marked === undefined) {
          return ok(undefined);
        }
      }
      await trx
        .updateTable('brain.knowledge_reference')
        .set({
          weight: counters.weight,
          injected_count: counters.injectedCount,
          cited_count: counters.citedCount,
          last_verified_sha: counters.lastVerifiedSha,
          outcomes: counters.outcomes,
          exploration_n: counters.explorationN,
          updated_at: new Date(),
        })
        .where('id', '=', input.referenceId)
        .execute();
      if (input.history !== null) {
        await trx
          .insertInto('brain.knowledge_reference_history')
          .values(historyValues(input.referenceId, input.history))
          .execute();
      }
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async history(tx: Tx, id: string): Promise<Result<readonly ReferenceHistoryEntry[], AppError>> {
    try {
      const rows = await txOf(tx)
        .selectFrom('brain.knowledge_reference_history')
        .selectAll()
        .where('reference_id', '=', id)
        .orderBy('at', 'asc')
        .orderBy('revision', 'asc')
        .orderBy('id', 'asc')
        .execute();
      return guarded(() => rows.map(historyOf));
    } catch (error) {
      return errOf(error);
    }
  }

  /** Reference hiding is not persisted, so the answer fails closed instead of claiming none. */
  hiddenKeys(tx: Tx, agentKey: string): Promise<Result<readonly string[], AppError>> {
    void tx;
    return Promise.resolve(
      err(appError('unsupported', 'reference hiding is not persisted yet', { agentKey })),
    );
  }

  /** Counts merged-code references that point at one pull request. */
  async countMergedCodeForPr(tx: Tx, prRef: string): Promise<Result<number, AppError>> {
    const pointer = jsonbOf<BrainKnowledgeReferenceTable['pointers']>([{ kind: 'pr', ref: prRef }]);
    if (!pointer.ok) {
      return err(pointer.error);
    }
    try {
      const row = await txOf(tx)
        .selectFrom('brain.knowledge_reference')
        .select(sql<string>`count(*)`.as('total'))
        .where('source_kind', '=', 'merged_code')
        .where(sql<boolean>`pointers @> ${pointer.value}`)
        .executeTakeFirstOrThrow();
      return ok(Number(row.total));
    } catch (error) {
      return errOf(error);
    }
  }
}

/** Kysely implementation of {@link ReferenceSignalRepository}; wire it with the meta pool. */
export class PgReferenceSignalRepository implements ReferenceSignalRepository {
  /**
   * Appends one unapplied signal; `recordLearning` applies it. A signal that is already applied
   * is refused, and a signal id that is already stored is left as it is.
   */
  async append(tx: Tx, row: ReferenceSignalRow): Promise<Result<void, AppError>> {
    if (row.applied) {
      return err(appError('validation_failed', 'a signal is appended unapplied'));
    }
    const values = signalValues(row);
    if (!values.ok) {
      return err(values.error);
    }
    try {
      await txOf(tx)
        .insertInto('public.reference_signal')
        .values(values.value)
        .onConflict((conflict) => conflict.column('id').doNothing())
        .execute();
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async listForReference(
    tx: Tx,
    referenceId: string,
  ): Promise<Result<readonly ReferenceSignalRow[], AppError>> {
    try {
      const rows = await txOf(tx)
        .selectFrom('public.reference_signal')
        .selectAll()
        .where('reference_id', '=', referenceId)
        .orderBy('at', 'asc')
        .orderBy('id', 'asc')
        .execute();
      return guarded(() => rows.map(signalOf));
    } catch (error) {
      return errOf(error);
    }
  }
}
