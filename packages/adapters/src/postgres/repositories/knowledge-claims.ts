// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL repositories of the claim sweep: code anchors, claim checks and sweep runs. Anchors
 * are written on the review pool (the only role that writes `brain`); checks and sweep runs live in
 * `public` and are written on the application pool. Every role reads all three.
 *
 * The anchor table has no column for expectations or the quoted document, so both travel inside
 * `watch_globs` as entries that start with a reserved `@` marker. Real watch globs never start with
 * that marker, and the repository strips the entries again when it reads an anchor.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  AnchorExpectations,
  AnchorDocumentSource,
  AnchorRepository,
  ClaimAnchor,
  ClaimCheckRepository,
  ClaimCheckRow,
  ClaimMethod,
  ClaimResult,
  SweepRunRepository,
  SweepRunRow,
} from '@ambrosio/app-knowledge';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { isUuid, requireWorkspace } from './knowledge-rows.js';
import { errOf, isoOf, jsonbOf } from './repository-support.js';

const SYMBOL_MARKER = '@expect:symbol';
const PATTERN_MARKER = '@expect:pattern:';
const DOCUMENT_URI_MARKER = '@doc:uri:';
const DOCUMENT_QUOTE_MARKER = '@doc:quote:';

type AnchorRow = {
  id: string;
  unit_id: string;
  repo: string;
  path: string;
  symbol: string | null;
  line_start: number | null;
  line_end: number | null;
  blob_sha: string;
  snippet_hash: string;
  watch_globs: string[];
  last_verified_sha: string | null;
};

function encodeGlobs(anchor: Omit<ClaimAnchor, 'id'>): string[] {
  const globs = [...anchor.watchGlobs];
  if (anchor.expectations.symbolPresent) {
    globs.push(SYMBOL_MARKER);
  }
  for (const pattern of anchor.expectations.patterns) {
    globs.push(`${PATTERN_MARKER}${pattern}`);
  }
  if (anchor.document !== null) {
    globs.push(`${DOCUMENT_URI_MARKER}${anchor.document.sourceUri}`);
    globs.push(`${DOCUMENT_QUOTE_MARKER}${anchor.document.quote}`);
  }
  return globs;
}

function anchorFromRow(row: AnchorRow): ClaimAnchor {
  const watchGlobs: string[] = [];
  const patterns: string[] = [];
  let symbolPresent = false;
  let sourceUri: string | null = null;
  let quote: string | null = null;
  for (const entry of row.watch_globs) {
    if (entry === SYMBOL_MARKER) {
      symbolPresent = true;
    } else if (entry.startsWith(PATTERN_MARKER)) {
      patterns.push(entry.slice(PATTERN_MARKER.length));
    } else if (entry.startsWith(DOCUMENT_URI_MARKER)) {
      sourceUri = entry.slice(DOCUMENT_URI_MARKER.length);
    } else if (entry.startsWith(DOCUMENT_QUOTE_MARKER)) {
      quote = entry.slice(DOCUMENT_QUOTE_MARKER.length);
    } else {
      watchGlobs.push(entry);
    }
  }
  const expectations: AnchorExpectations = { symbolPresent, patterns };
  const document: AnchorDocumentSource | null =
    sourceUri !== null && quote !== null ? { sourceUri, quote } : null;
  return {
    id: String(row.id),
    unitId: row.unit_id,
    repo: row.repo,
    path: row.path,
    symbol: row.symbol,
    lineStart: row.line_start,
    lineEnd: row.line_end,
    blobSha: row.blob_sha,
    snippetHash: row.snippet_hash,
    watchGlobs,
    lastVerifiedSha: row.last_verified_sha,
    expectations,
    document,
  };
}

/** Code anchors; writes need the review role, reads work on any runtime role. */
export class PgAnchorRepository implements AnchorRepository {
  async listForUnit(tx: Tx, unitId: string): Promise<Result<readonly ClaimAnchor[]>> {
    if (!isUuid(unitId)) {
      return ok([]);
    }
    try {
      const result = await sql<AnchorRow>`
        SELECT a.id::text AS id, a.unit_id, a.repo, a.path, a.symbol, a.line_start, a.line_end,
               a.blob_sha, a.snippet_hash, a.watch_globs, a.last_verified_sha
        FROM brain.code_anchor a
        WHERE a.unit_id = ${unitId}::uuid
        ORDER BY a.id
      `.execute(txOf(tx));
      return ok(result.rows.map(anchorFromRow));
    } catch (error) {
      return errOf(error);
    }
  }

  async index(tx: Tx, repo: string): Promise<Result<readonly ClaimAnchor[]>> {
    try {
      const result = await sql<AnchorRow>`
        SELECT a.id::text AS id, a.unit_id, a.repo, a.path, a.symbol, a.line_start, a.line_end,
               a.blob_sha, a.snippet_hash, a.watch_globs, a.last_verified_sha
        FROM brain.code_anchor a
        WHERE a.repo = ${repo}
        ORDER BY a.path, a.id
      `.execute(txOf(tx));
      return ok(result.rows.map(anchorFromRow));
    } catch (error) {
      return errOf(error);
    }
  }

  /** Anchors of the workspace's units on one path, served by the repo and path index. */
  async anchorsForPath(
    tx: Tx,
    workspaceId: string,
    repo: string,
    path: string,
  ): Promise<Result<readonly ClaimAnchor[]>> {
    const checked = requireWorkspace(workspaceId);
    if (!checked.ok) {
      return checked;
    }
    try {
      const result = await sql<AnchorRow>`
        SELECT a.id::text AS id, a.unit_id, a.repo, a.path, a.symbol, a.line_start, a.line_end,
               a.blob_sha, a.snippet_hash, a.watch_globs, a.last_verified_sha
        FROM brain.code_anchor a
        JOIN brain.knowledge_unit u ON u.id = a.unit_id
        WHERE u.workspace_id = ${workspaceId}::uuid AND a.repo = ${repo} AND a.path = ${path}
        ORDER BY a.id
      `.execute(txOf(tx));
      return ok(result.rows.map(anchorFromRow));
    } catch (error) {
      return errOf(error);
    }
  }

  async register(tx: Tx, anchor: Omit<ClaimAnchor, 'id'>): Promise<Result<{ anchorId: string }>> {
    if (!isUuid(anchor.unitId)) {
      return err(appError('validation_failed', 'the anchor unit id must be a UUID'));
    }
    try {
      const result = await sql<{ id: string }>`
        INSERT INTO brain.code_anchor (
          unit_id, repo, path, symbol, line_start, line_end, blob_sha, snippet_hash, watch_globs,
          last_verified_sha
        ) VALUES (
          ${anchor.unitId}::uuid, ${anchor.repo}, ${anchor.path}, ${anchor.symbol},
          ${anchor.lineStart}, ${anchor.lineEnd}, ${anchor.blobSha}, ${anchor.snippetHash},
          ${encodeGlobs(anchor)}::text[], ${anchor.lastVerifiedSha}
        )
        RETURNING id::text AS id
      `.execute(txOf(tx));
      const row = result.rows[0];
      return row === undefined
        ? err(appError('unavailable', 'the anchor insert returned no row'))
        : ok({ anchorId: row.id });
    } catch (error) {
      return errOf(error);
    }
  }
}

const STORED_METHOD: Readonly<Record<ClaimMethod, string>> = {
  deterministic: 'anchor_hash',
  judge: 'judge_agent',
  second_judge: 'judge_agent',
};

const STORED_RESULT: Readonly<Record<ClaimResult, string>> = {
  verified: 'verified',
  contradicted: 'disputed',
  inconclusive: 'inferred',
  judge_unavailable: 'failed',
};

const CLAIM_METHODS: readonly ClaimMethod[] = ['deterministic', 'judge', 'second_judge'];
const CLAIM_RESULTS: readonly ClaimResult[] = [
  'verified',
  'contradicted',
  'inconclusive',
  'judge_unavailable',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function methodOf(value: unknown): ClaimMethod | null {
  return CLAIM_METHODS.find((candidate) => candidate === value) ?? null;
}

function resultOf(value: unknown): ClaimResult | null {
  return CLAIM_RESULTS.find((candidate) => candidate === value) ?? null;
}

function fallbackMethod(stored: string): ClaimMethod {
  return stored === 'judge_agent' ? 'judge' : 'deterministic';
}

function fallbackResult(stored: string): ClaimResult {
  switch (stored) {
    case 'verified':
      return 'verified';
    case 'disputed':
      return 'contradicted';
    case 'failed':
      return 'judge_unavailable';
    default:
      return 'inconclusive';
  }
}

type CheckRow = {
  id: string;
  unit_id: string;
  method: string;
  sha: string | null;
  result: string;
  verdict_json: unknown;
  at: Date | string;
};

function checkFromRow(row: CheckRow): ClaimCheckRow {
  const envelope = isRecord(row.verdict_json) ? row.verdict_json : null;
  const method = envelope === null ? null : methodOf(envelope['method']);
  const result = envelope === null ? null : resultOf(envelope['result']);
  const wrapped = envelope !== null && method !== null && result !== null && 'verdict' in envelope;
  return {
    id: row.id,
    unitId: row.unit_id,
    method: wrapped ? method : fallbackMethod(row.method),
    sha: row.sha,
    result: wrapped ? result : fallbackResult(row.result),
    verdictJson: wrapped ? envelope['verdict'] : row.verdict_json,
    at: isoOf(row.at),
  };
}

/**
 * Claim checks on the application pool. The stored method and result use the narrower vocabulary of
 * the table, so the row keeps the original method, result and verdict in its verdict document and
 * reads them back from there.
 */
export class PgClaimCheckRepository implements ClaimCheckRepository {
  async insert(tx: Tx, row: ClaimCheckRow): Promise<Result<void>> {
    if (row.result === 'verified' && (row.sha === null || row.sha.length === 0)) {
      return err(appError('validation_failed', 'a verified claim check needs the commit it saw'));
    }
    if (!isUuid(row.unitId) || !isUuid(row.id)) {
      return err(appError('validation_failed', 'the claim check ids must be UUIDs'));
    }
    const verdict = jsonbOf<unknown>({
      method: row.method,
      result: row.result,
      verdict: row.verdictJson ?? null,
    });
    if (!verdict.ok) {
      return verdict;
    }
    try {
      await sql`
        INSERT INTO public.claim_check (id, unit_id, method, sha, result, verdict_json, at)
        VALUES (
          ${row.id}::uuid, ${row.unitId}::uuid, ${STORED_METHOD[row.method]}, ${row.sha},
          ${STORED_RESULT[row.result]}, ${verdict.value}, ${row.at}::timestamptz
        )
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async listForUnit(tx: Tx, unitId: string): Promise<Result<readonly ClaimCheckRow[]>> {
    if (!isUuid(unitId)) {
      return ok([]);
    }
    try {
      const result = await sql<CheckRow>`
        SELECT c.id, c.unit_id, c.method, c.sha, c.result, c.verdict_json, c.at
        FROM public.claim_check c
        WHERE c.unit_id = ${unitId}::uuid
        ORDER BY c.at, c.id
      `.execute(txOf(tx));
      return ok(result.rows.map(checkFromRow));
    } catch (error) {
      return errOf(error);
    }
  }

  /** The newest check of the unit, or null when it has none. */
  async latestCheck(tx: Tx, unitId: string): Promise<Result<ClaimCheckRow | null>> {
    if (!isUuid(unitId)) {
      return ok(null);
    }
    try {
      const result = await sql<CheckRow>`
        SELECT c.id, c.unit_id, c.method, c.sha, c.result, c.verdict_json, c.at
        FROM public.claim_check c
        WHERE c.unit_id = ${unitId}::uuid
        ORDER BY c.at DESC, c.id DESC
        LIMIT 1
      `.execute(txOf(tx));
      const row = result.rows[0];
      return ok(row === undefined ? null : checkFromRow(row));
    } catch (error) {
      return errOf(error);
    }
  }
}

/** Sweep runs on the application pool; the newest run of a repository is its watermark. */
export class PgSweepRunRepository implements SweepRunRepository {
  async lastWatermark(tx: Tx, repo: string): Promise<Result<string | null>> {
    try {
      const result = await sql<{ to_sha: string }>`
        SELECT s.to_sha
        FROM public.sweep_run s
        WHERE s.repo = ${repo}
        ORDER BY s.created_at DESC, s.id DESC
        LIMIT 1
      `.execute(txOf(tx));
      return ok(result.rows[0]?.to_sha ?? null);
    } catch (error) {
      return errOf(error);
    }
  }

  async complete(tx: Tx, row: SweepRunRow): Promise<Result<void>> {
    if (!isUuid(row.id) || !isUuid(row.reportId)) {
      return err(appError('validation_failed', 'the sweep run ids must be UUIDs'));
    }
    if (!Number.isInteger(row.hits) || row.hits < 0) {
      return err(appError('validation_failed', 'the sweep hit count must be a whole number'));
    }
    try {
      await sql`
        INSERT INTO public.sweep_run (id, repo, from_sha, to_sha, hits, report_id, created_at)
        VALUES (
          ${row.id}::uuid, ${row.repo}, ${row.fromSha}, ${row.toSha}, ${row.hits},
          ${row.reportId}::uuid, clock_timestamp()
        )
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }
}
